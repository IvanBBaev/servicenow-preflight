/**
 * In-memory {@link SnClient} for tests. Every downstream check test uses this
 * instead of hitting a real instance — seed table rows and CI/CD responses,
 * then assert on what the check does. No network, no secrets, deterministic.
 *
 * The fake deliberately mirrors the **shapes** a real ServiceNow Table API
 * returns, so a check that only works against a simplified fixture is caught
 * here rather than in production:
 *
 * - **Reference fields** come back as `{ link, value }` objects, never plain
 *   strings (an empty/unset reference is `""`). Declare which columns are
 *   references per table in {@link REFERENCE_FIELDS}.
 * - **Empty columns** come back as `""`, never a missing key.
 * - **Dot-walked fields** (`ref.field`) appear ONLY when explicitly requested
 *   via `sysparm_fields`, and only when the fixture seeded that exact key.
 * - **Unknown `sysparm_fields` names are dropped** (ServiceNow silently
 *   ignores column names it does not recognise).
 * - **`sysparm_query` is evaluated** by the strict interpreter in
 *   `fake-query.ts`: a row is returned only if it matches, a column the row
 *   did not seed reads empty, and an operator outside the model throws.
 * - **Unknown columns throw** when a `dictionary` is given
 *   (`fake-dictionary.ts`), in `sysparm_fields` as well as in the query.
 *
 * @example
 * ```js
 * import { createFakeSnClient } from "../../build/http/fake.js";
 *
 * const http = createFakeSnClient({
 *   tables: {
 *     sys_update_set: [{ sys_id: "abc", name: "My set", state: "complete" }],
 *   },
 *   cicd: { runTestSuite: { status: "success", resultId: "run-1" } },
 * });
 *
 * const ctx = { instanceUrl: "https://x.service-now.com", http };
 * const result = await updateSetState.run(ctx);
 * ```
 *
 * Forcing errors — seed a `fail` for a specific table/cicd op or globally:
 * ```js
 * const http = createFakeSnClient({
 *   tables: { sys_update_set: [] },
 *   fail: { auth: true }, // every call throws SnAuthError
 * });
 * // or per-op: fail: { table: { sys_update_set: { network: true } } }
 * // a 401/403 raises SnAuthError, exactly like the real client:
 * // fail: { table: { sys_security_acl: { forbidden: true } } } (= { http: 403 })
 * ```
 */

import { diagnoseAuthFailure } from "./diagnose.js";
import { assertInDictionary, type FakeDictionary } from "./fake-dictionary.js";
import { applyEncodedQuery } from "./fake-query.js";
import {
  SnAuthError,
  SnError,
  SnHttpError,
  SnNetworkError,
  SnResponseError,
  SnTruncationError,
  type CicdTestSuiteResult,
  type SnClient,
  type SnRawResponse,
  type SnRequestOptions,
  type SnTable,
  type TableQueryResult,
} from "./client.js";

/**
 * Whether a `sysparm_*` value was really supplied. Mirrors the real client:
 * an empty string means "absent", not "zero".
 */
function paramPresent(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/**
 * Parse a `sysparm_limit` / `sysparm_offset` into a row count. The fake is
 * deliberately stricter than the platform here: production forwards a nonsense
 * value and lets ServiceNow interpret it, but in a test double a bad count is a
 * bug in the test, and silently slicing by NaN would hand back an empty result
 * that looks like a legitimate "no rows".
 */
function parseCount(table: string, param: string, raw: string): number {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0) {
    throw new SnError(
      `Table API query on "${table}" supplied ${param}="${raw.trim()}", ` +
        `which is not a non-negative integer.`,
    );
  }
  return n;
}

/**
 * A forced failure — exactly one kind should be set. Each kind raises the same
 * error class the real client raises for that condition, so a check test
 * asserts the verdict a user would actually see (QA-1).
 */
export interface ForcedFailure {
  /** Throw {@link SnAuthError} with status 401 (credentials refused). */
  auth?: boolean;
  /**
   * Throw {@link SnAuthError} with status 403 — the account authenticates but
   * may not read this table. Same as `http: 403`, named for readability.
   */
  forbidden?: boolean;
  /** Throw {@link SnNetworkError}. */
  network?: boolean;
  /**
   * Fail with this HTTP status (defaults to 500). Like the real client, 401
   * and 403 raise {@link SnAuthError}; every other status raises
   * {@link SnHttpError}.
   */
  http?: number | boolean;
  /**
   * Throw {@link SnResponseError} — the "2xx with a non-JSON body" case a
   * hibernating PDI or an SSO/proxy interstitial produces (status is reported
   * as 200). Lets a check test assert it fails closed rather than reads zero
   * rows from an instance it never truly reached.
   */
  response?: boolean;
  /** Message override for the thrown error. */
  message?: string;
  /**
   * The parsed body an `http` failure carries as {@link SnHttpError.body}.
   * Defaults to the ServiceNow JSON error envelope
   * `{ error: { message, detail: null }, status: "failure" }`, as the instance
   * itself answers. Set it to what the real client keeps for a non-ServiceNow
   * answer — `{ raw: "<html>…" }` for a proxy page, `null` for an empty body —
   * to test that such a 404 is not taken for a missing table (RR-39).
   */
  body?: unknown;
}

/** Fixtures accepted by {@link createFakeSnClient}. */
export interface FakeFixtures {
  /**
   * Seed rows per table name. Each row SHOULD carry a `sys_id`; `table().get`
   * matches on it, `table().query` returns the rows `sysparm_query` selects
   * (see `src/http/fake-query.ts`), so a row must seed every column the query
   * under test filters on. Values are seeded in their "plain" form; the fake
   * applies the Table API shape (reference wrapping, `""` empties, field
   * projection) on the way out — see the file header.
   */
  tables?: Record<string, Record<string, unknown>[]>;
  /** Canned CI/CD responses. */
  cicd?: {
    /** Returned by `cicd.runTestSuite` (for any suite id, unless a map). */
    runTestSuite?: CicdTestSuiteResult | Record<string, CicdTestSuiteResult>;
  };
  /**
   * Canned raw responses for `request(method, path)`, keyed by `"METHOD path"`
   * (e.g. `"GET /api/now/table/x"`). Used when a check calls `request` directly.
   * Without a canned entry, `GET /api/now/table/<name>` is served from
   * `tables` like `table(name).query` (paging, `fail`), with an
   * `x-total-count` header from `totalCounts` or the matching row count.
   */
  requests?: Record<string, SnRawResponse>;
  /**
   * Fault injection only: rewrite the rows of a read, for a condition seeding
   * cannot express (a row appearing between two reads, a page coming back
   * different). It runs on the **raw** rows `sysparm_query` already selected,
   * before the Table API shape is applied. Do not use it to model a query.
   */
  queryFilter?: (
    table: string,
    rows: Record<string, unknown>[],
    params?: Record<string, string>,
  ) => Record<string, unknown>[];
  /**
   * Per-table pre-trim match count, surfaced by `table().queryWithMeta` as
   * `TableQueryResult.totalCount` (the real client reads this from the
   * `X-Total-Count` header). Set it above the number of visible rows to simulate
   * ACL security-trimming, so a test can assert a check reacts to the
   * `securityTrimmed` signal. Also the `x-total-count` header of a raw
   * `GET /api/now/table/<name>` request. Ignored by the array-returning `query`.
   */
  totalCounts?: Record<string, number>;
  /**
   * Extra reference columns per table, merged over the built-in
   * {@link REFERENCE_FIELDS}. Lets a test opt a column into the `{ link, value }`
   * shape without editing the fake.
   */
  referenceFields?: Record<string, string[]>;
  /**
   * The schema to hold reads to: a `sysparm_fields` name, query column or
   * dot-walk hop it does not have throws, where an instance would silently drop
   * it (and, in a query, return every other matching row).
   */
  dictionary?: FakeDictionary;
  /** The instant relative date operators resolve against; defaults to now. */
  now?: Date;
  /**
   * The auto-pagination row cap, like `SnClientConfig.maxRows` (default
   * 100000). An auto-paginated `query`/`queryWithMeta` whose selection holds
   * more rows than this throws an `SnTruncationError` as the real client does,
   * so a check's truncation handling can be tested with a small seed (RR-70).
   * An explicit `sysparm_limit` page is never capped.
   */
  maxRows?: number;
  /** Force failures — globally or scoped to a table / cicd op. */
  fail?: ForcedFailure & {
    table?: Record<string, ForcedFailure>;
    cicd?: ForcedFailure;
  };
}

/**
 * Columns the real Table API returns as `{ link, value }` reference objects
 * (rather than plain strings) for the tables the checks read. Keeping this
 * explicit is what forces a check to unwrap references the way it must against
 * a live instance. Tests can extend it via `fixtures.referenceFields`.
 */
const REFERENCE_FIELDS: Record<string, ReadonlySet<string>> = {
  sys_update_set: new Set(["parent", "base_update_set", "sys_scope"]),
  sys_update_xml: new Set(["update_set"]),
  sys_atf_test_result: new Set(["test", "parent"]),
  sys_atf_test_suite_result: new Set(["parent", "test_suite"]),
  sys_security_acl_role: new Set(["sys_user_role", "sys_security_acl"]),
  // `type` / `operation` reference sys_security_type / sys_security_operation,
  // whose out-of-box records carry readable sys_ids ("record", "read", …).
  sys_security_acl: new Set(["type", "operation"]),
  sys_db_object: new Set(["super_class"]),
  sys_ui_action_role: new Set(["sys_ui_action", "sys_user_role"]),
  sys_app_module: new Set(["application"]),
  sys_user_role_contains: new Set(["role", "contains"]),
};

/** Origin used to synthesise reference `link` URLs — never contacted. */
const FAKE_ORIGIN = "https://fake.service-now.com";

/** Build the per-table set of reference columns, folding in any test overrides. */
function referenceFieldsFor(
  table: string,
  overrides?: Record<string, string[]>,
): ReadonlySet<string> {
  const base = REFERENCE_FIELDS[table];
  const extra = overrides?.[table];
  if (!extra || extra.length === 0) return base ?? new Set<string>();
  const merged = new Set<string>(base);
  for (const field of extra) merged.add(field);
  return merged;
}

/** Synthesise the API `link` a real reference object carries. */
function refLink(table: string, value: string): string {
  return `${FAKE_ORIGIN}/api/now/table/${table}/${value}`;
}

/**
 * Render a seeded primitive (`string` / `number` / `boolean`) as a string; a
 * `null`/`undefined` or a non-primitive becomes `""`. Avoids calling `String()`
 * on an `unknown` that could stringify to `"[object Object]"`.
 */
function primitiveToString(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

/**
 * Wrap a raw seeded value as the Table API reference shape (`{ link, value }`),
 * or `""` when the reference is empty/unset — exactly what the real API returns
 * for a reference column (never a bare string).
 */
function wrapReference(table: string, raw: unknown): unknown {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as {
      value?: unknown;
      link?: unknown;
      display_value?: unknown;
    };
    const value = primitiveToString(o.value);
    if (value === "") return "";
    const ref: { link: string; value: string; display_value?: string } = {
      link:
        typeof o.link === "string" && o.link.trim() !== ""
          ? o.link
          : refLink(table, value),
      value,
    };
    if (typeof o.display_value === "string")
      ref.display_value = o.display_value;
    return ref;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    return { link: refLink(table, raw), value: raw };
  }
  return "";
}

/** Coerce a non-reference seeded scalar; an absent/empty value becomes `""`. */
function coerceScalar(raw: unknown): unknown {
  if (raw === undefined || raw === null) return "";
  return raw;
}

/**
 * The plain string an encoded query compares for `field`: a reference by its
 * `value`, a dot-walked field by its seeded key. An unseeded column reads `""`,
 * so a row only matches a filter on a column it really seeded.
 */
function fieldValue(row: Record<string, unknown>, field: string): string {
  const raw = row[field];
  if (raw && typeof raw === "object") {
    return primitiveToString((raw as { value?: unknown }).value);
  }
  return primitiveToString(raw);
}

/**
 * The known (non-dot-walked) columns of a table: the union of keys across every
 * seeded row, plus the declared reference columns. Used to tell an empty-but-
 * real column (returned as `""`) apart from an unknown `sysparm_fields` name
 * (dropped).
 */
function knownColumns(
  rows: Record<string, unknown>[],
  refs: ReadonlySet<string>,
): Set<string> {
  const cols = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!key.includes(".")) cols.add(key);
    }
  }
  for (const ref of refs) cols.add(ref);
  return cols;
}

/** Split a `sysparm_fields` value into field names, or `undefined` when unset. */
function parseFields(params?: Record<string, string>): string[] | undefined {
  const raw = params?.sysparm_fields;
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  return raw.split(",");
}

/**
 * Project one raw seeded row into the shape the real Table API returns:
 *  - reference columns become `{ link, value }` (or `""` when empty);
 *  - non-reference columns are returned as-is (`""` when empty);
 *  - dot-walked keys appear ONLY when requested via `sysparm_fields`;
 *  - with `sysparm_fields`, unknown column names are dropped;
 *  - without `sysparm_fields`, every known column is present (empties as `""`).
 */
function projectRow(
  table: string,
  row: Record<string, unknown>,
  cols: Set<string>,
  refs: ReadonlySet<string>,
  fields: string[] | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields === undefined) {
    for (const col of cols) {
      out[col] = refs.has(col)
        ? wrapReference(table, row[col])
        : coerceScalar(row[col]);
    }
    return out;
  }
  for (const rawField of fields) {
    const field = rawField.trim();
    if (field === "") continue;
    if (field.includes(".")) {
      // Dot-walked field: surfaced only when the fixture seeded that exact key.
      if (Object.prototype.hasOwnProperty.call(row, field)) {
        out[field] = coerceScalar(row[field]);
      }
      continue;
    }
    if (refs.has(field)) {
      out[field] = wrapReference(table, row[field]);
      continue;
    }
    if (cols.has(field)) {
      out[field] = coerceScalar(row[field]);
    }
    // else: unknown column name → dropped (SN ignores unknown sysparm_fields).
  }
  return out;
}

/**
 * Distinguish a single canned result (a `CicdTestSuiteResult`, identified by a
 * string `status`) from a map of results keyed by suite id.
 */
function isSingleTestSuiteResult(
  value: CicdTestSuiteResult | Record<string, CicdTestSuiteResult>,
): value is CicdTestSuiteResult {
  return typeof (value as { status?: unknown }).status === "string";
}

/**
 * The {@link SnAuthError} the real client raises for a refused request: same
 * message shape and the same diagnosis (a 403 names the table it could not
 * read). The fake has no auth configuration, so it diagnoses as basic auth —
 * the most common CI setup.
 */
function authError(status: 401 | 403, detail: string, path: string) {
  return new SnAuthError(
    `ServiceNow authentication failed (${status}): ${detail}.`,
    status,
    diagnoseAuthFailure({ status, authKind: "basic", path, detail }),
  );
}

/**
 * Throw the error described by `f`, or return without throwing if `f` is falsy.
 * `path` is the REST path the real client would have called, so an auth
 * diagnosis can name the table the way production does.
 */
function maybeThrow(
  f: ForcedFailure | undefined,
  where: string,
  path: string,
): void {
  if (!f) return;
  const msg = f.message ?? `Forced failure (${where})`;
  if (f.auth) {
    throw new SnAuthError(
      msg,
      401,
      diagnoseAuthFailure({ status: 401, authKind: "basic", path }),
    );
  }
  if (f.forbidden) throw authError(403, msg, path);
  if (f.network) throw new SnNetworkError(msg);
  if (f.response) throw new SnResponseError(msg, 200, "");
  if (f.http !== undefined && f.http !== false) {
    const status = typeof f.http === "number" ? f.http : 500;
    if (status === 401 || status === 403) throw authError(status, msg, path);
    const body =
      "body" in f
        ? (f.body ?? undefined)
        : { error: { message: msg, detail: null }, status: "failure" };
    throw new SnHttpError(status, msg, body);
  }
}

/**
 * Build an in-memory {@link SnClient} from `fixtures`. See the file header for a
 * usage example. The returned client performs no I/O.
 */
export function createFakeSnClient(fixtures: FakeFixtures = {}): SnClient {
  const tables = fixtures.tables ?? {};
  const globalFail = fixtures.fail;
  const maxRows = fixtures.maxRows ?? 100_000;
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) {
    throw new RangeError(
      `FakeFixtures.maxRows must be a positive integer, got ${String(maxRows)}`,
    );
  }

  function tableRows(name: string): Record<string, unknown>[] {
    return tables[name] ?? [];
  }

  function tableFail(name: string): ForcedFailure | undefined {
    return globalFail?.table?.[name] ?? globalFail;
  }

  /**
   * A raw Table API list read, as the real client answers it: the page the
   * query selects plus the pre-trim `x-total-count`.
   */
  async function rawTableList(
    name: string,
    query: Record<string, string> | undefined,
  ): Promise<SnRawResponse> {
    const result = await client.table(name).query(query);
    const all = await client
      .table(name)
      .query(
        query?.sysparm_query === undefined
          ? undefined
          : { sysparm_query: query.sysparm_query },
      );
    const total = fixtures.totalCounts?.[name] ?? all.length;
    return {
      status: 200,
      body: { result },
      headers: { "x-total-count": String(total) },
    };
  }

  const client: SnClient = {
    table(name: string): SnTable {
      const refs = referenceFieldsFor(name, fixtures.referenceFields);
      const tablePath = `/api/now/table/${name}`;
      // Raw seeded rows for this query: `sysparm_query` selects them the way an
      // instance would, then `queryFilter` may inject a fault. Both see the
      // un-shaped rows, so references compare by their plain value.
      const rawRows = (
        params?: Record<string, string>,
      ): Record<string, unknown>[] => {
        const query = params?.sysparm_query;
        const rows = paramPresent(query)
          ? applyEncodedQuery(
              query,
              tableRows(name),
              fieldValue,
              (fixtures.now ?? new Date()).getTime(),
            )
          : tableRows(name);
        return fixtures.queryFilter
          ? fixtures.queryFilter(name, rows, params)
          : rows;
      };
      // The visible, Table-API-shaped rows for a query. `cols` is derived from
      // ALL seeded rows (the table's schema), not just the filtered subset.
      const shapedRows = (
        params?: Record<string, string>,
      ): Record<string, unknown>[] => {
        const cols = knownColumns(tableRows(name), refs);
        const fields = parseFields(params);
        return rawRows(params).map((r) =>
          projectRow(name, r, cols, refs, fields),
        );
      };
      // The rows a real query would actually return, honouring the caller's
      // paging window. Ignoring `sysparm_limit` here would let a check that
      // pages explicitly pass its tests against every seeded row while seeing
      // only the first page in production — exactly the class of bug this fake
      // exists to catch.
      const pagedRows = (
        params?: Record<string, string>,
      ): Record<string, unknown>[] => {
        assertInDictionary(fixtures.dictionary, name, params);
        const rows = shapedRows(params);
        if (!paramPresent(params?.sysparm_limit)) {
          // A `sysparm_offset` without a `sysparm_limit` is ambiguous, and the
          // real client fails closed rather than return the wrong window. The
          // fake must not quietly answer what production refuses.
          if (paramPresent(params?.sysparm_offset)) {
            throw new SnError(
              `Table API query on "${name}" supplied sysparm_offset=` +
                `"${params.sysparm_offset.trim()}" without a sysparm_limit. ` +
                `Pair an offset with an explicit sysparm_limit to page manually, ` +
                `or drop the offset to let the client auto-paginate.`,
            );
          }
          // RR-70: the real client fails closed once it walks `maxRows` rows
          // with more left; the fake must not hand a check a result the
          // production client would refuse.
          if (rows.length > maxRows) {
            throw new SnTruncationError(
              `Table API query on "${name}" exceeded the ${maxRows}-row ` +
                `pagination cap without reaching the end of the result set; ` +
                `refusing to return a silently truncated result. Narrow ` +
                `sysparm_query, or page explicitly with sysparm_limit/` +
                `sysparm_offset.`,
              maxRows,
            );
          }
          return rows;
        }
        const limit = parseCount(name, "sysparm_limit", params.sysparm_limit);
        const offset = paramPresent(params?.sysparm_offset)
          ? parseCount(name, "sysparm_offset", params.sysparm_offset)
          : 0;
        return rows.slice(offset, offset + limit);
      };
      return {
        get(sysId, params) {
          // RR-38: like the real client, a forced failure (including the
          // `response` case: a 2xx body that is not a record) rejects the
          // returned promise rather than throwing synchronously.
          try {
            maybeThrow(tableFail(name), `table ${name}`, tablePath);
          } catch (err) {
            return Promise.reject(
              err instanceof Error ? err : new Error(String(err)),
            );
          }
          try {
            assertInDictionary(fixtures.dictionary, name, params);
          } catch (err) {
            return Promise.reject(err as Error);
          }
          const all = tableRows(name);
          const raw = all.find((r) => r.sys_id === sysId) ?? null;
          if (!raw) return Promise.resolve(null);
          const cols = knownColumns(all, refs);
          return Promise.resolve(
            projectRow(name, raw, cols, refs, parseFields(params)),
          );
        },
        query(params) {
          maybeThrow(tableFail(name), `table ${name}`, tablePath);
          return Promise.resolve(pagedRows(params));
        },
        queryWithMeta(params): Promise<TableQueryResult> {
          maybeThrow(tableFail(name), `table ${name}`, tablePath);
          // The real client refuses this pairing: `securityTrimmed` compares the
          // pre-trim count against the rows fetched, which says nothing when a
          // limit already capped them.
          if (paramPresent(params?.sysparm_limit)) {
            throw new SnError(
              `Table API queryWithMeta on "${name}" supplied sysparm_limit=` +
                `"${params.sysparm_limit.trim()}". The security-trimmed signal ` +
                `compares the pre-trim X-Total-Count against the rows fetched, ` +
                `which is only meaningful across the full result set. Drop the ` +
                `limit to auto-paginate, or use query() if you only need a page.`,
            );
          }
          const rows = pagedRows(params);
          const totalCount = fixtures.totalCounts?.[name];
          return Promise.resolve({
            rows,
            totalCount,
            securityTrimmed:
              totalCount !== undefined && totalCount > rows.length,
          });
        },
      };
    },
    cicd: {
      runTestSuite(suiteSysId): Promise<CicdTestSuiteResult> {
        maybeThrow(
          globalFail?.cicd ?? globalFail,
          "cicd.runTestSuite",
          "/api/sn_cicd/testsuite/run",
        );
        const canned = fixtures.cicd?.runTestSuite;
        if (!canned) {
          return Promise.resolve({ status: "success" });
        }
        // A single response for any id, or a map keyed by suite id.
        if (isSingleTestSuiteResult(canned)) {
          return Promise.resolve(canned);
        }
        return Promise.resolve(canned[suiteSysId] ?? { status: "not_found" });
      },
    },
    request(
      method: string,
      path: string,
      opts?: SnRequestOptions,
    ): Promise<SnRawResponse> {
      maybeThrow(globalFail, `request ${method} ${path}`, path);
      const key = `${method} ${path}`;
      const canned = fixtures.requests?.[key];
      if (canned) return Promise.resolve(canned);
      const table =
        method === "GET" ? /^\/api\/now\/table\/([^/?]+)$/.exec(path) : null;
      if (table?.[1] !== undefined) {
        return rawTableList(decodeURIComponent(table[1]), opts?.query);
      }
      return Promise.resolve({ status: 404, body: null });
    },
  };
  return client;
}
