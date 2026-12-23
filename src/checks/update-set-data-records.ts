import type {
  Check,
  CheckResult,
  CheckStatus,
  Finding,
  PreflightContext,
} from "../types.js";
import type { TableQueryResult } from "../http/client.js";
import { o } from "../options/dsl.js";
import { skipForInput } from "./needs-input.js";
import {
  assertIdentifier,
  chunk,
  inClause,
  isSafeIdentifier,
} from "../http/query.js";
import { batchIds, type ReadAudit } from "../incremental.js";
import {
  CLASS_TABLE,
  classResolver,
  readClassRows,
  type ClassMatch,
} from "../class-resolver.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "update-set-data-records";
const SET_TABLE = "sys_update_set";
const XML_TABLE = "sys_update_xml";

/**
 * Fields of the `sys_update_xml` read: the record key and the action. The
 * record XML (`payload`) is never requested; the class comes from `name`.
 */
const XML_FIELDS = "sys_id,name,action";

/**
 * Data classes whose rows grant access (a role to a user or group, a group
 * membership). Shipping one grants that access on every target the set is
 * committed to, so a row fails. Order does not matter: the longest match wins.
 */
export const GRANT_CLASSES: readonly string[] = [
  "sys_user_has_role",
  "sys_user_grmember",
  "sys_group_has_role",
];

/** How many record names a message lists per class before "+N more". */
const NAMES_PER_CLASS = 5;

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** Parsed `ctx.options.updateSetDataRecords`. */
interface DataRecordsOptions {
  /** The allow-listed class names, trimmed and lower-cased. */
  allow: Set<string>;
  /** Problems with the option shape or values, phrased for a message. */
  notes: string[];
}

/**
 * Parse `ctx.options.updateSetDataRecords` (`{ allow?: string[] }`). A
 * malformed shape allows nothing, and an entry that is not a table name is
 * dropped; both are noted, so a broken allow-list surfaces in the message and
 * never widens the gate.
 */
function parseOptions(raw: unknown): DataRecordsOptions {
  const out: DataRecordsOptions = { allow: new Set(), notes: [] };
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    out.notes.push(
      "options.updateSetDataRecords is malformed (expected { allow?: string[] }) and was ignored",
    );
    return out;
  }
  const allow = (raw as { allow?: unknown }).allow;
  if (allow === undefined) return out;
  if (!Array.isArray(allow)) {
    out.notes.push(
      "options.updateSetDataRecords.allow is malformed (expected a list of table names) and was ignored",
    );
    return out;
  }
  let invalid = 0;
  for (const entry of allow) {
    if (typeof entry !== "string" || !isSafeIdentifier(entry)) {
      invalid += 1;
      continue;
    }
    out.allow.add(entry.trim().toLowerCase());
  }
  if (invalid > 0) {
    out.notes.push(
      `${invalid} options.updateSetDataRecords.allow entr${
        invalid === 1 ? "y is" : "ies are"
      } not a table name and ${invalid === 1 ? "was" : "were"} ignored`,
    );
  }
  return out;
}

/**
 * The record name a message shows: the update name when it is a plain
 * identifier, else the row's sys_id.
 */
function label(row: Record<string, unknown>): string {
  const name = str(row, "name");
  if (name !== "" && isSafeIdentifier(name)) return name;
  return str(row, "sys_id") || "(unnamed)";
}

/**
 * The class of one update name: the shared resolver's answer, unless the name
 * carries a grant-class prefix that is longer than what the resolver matched
 * (or the resolver matched nothing). That happens only when the table list
 * lacks the grant table; the grant prefix then wins, so a role grant can never
 * pass as a `sys_user` record or as unclassified (fail closed).
 */
function classOf(
  updateName: string,
  resolve: (name: string) => ClassMatch,
): ClassMatch {
  const match = resolve(updateName);
  const name = updateName.trim().toLowerCase();
  const grant = GRANT_CLASSES.filter(
    (t) => name === t || name.startsWith(`${t}_`),
  ).sort((a, b) => b.length - a.length)[0];
  if (
    grant !== undefined &&
    (match.kind === "unclassified" || match.table.length < grant.length)
  ) {
    return { kind: "class", table: grant, metadata: false };
  }
  return match;
}

/** Rows of one bucket, grouped by class (table name). */
type ByClass = Map<string, string[]>;

function add(bucket: ByClass, table: string, name: string): void {
  const names = bucket.get(table) ?? [];
  names.push(name);
  bucket.set(table, names);
}

function size(bucket: ByClass): number {
  let n = 0;
  for (const names of bucket.values()) n += names.length;
  return n;
}

/** `sys_user (2): a, b; core_company (1): c`, largest class first. */
function describe(bucket: ByClass): string {
  return [...bucket]
    .sort(
      ([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : a > b ? 1 : 0),
    )
    .map(([table, names]) => {
      const shown = names.slice(0, NAMES_PER_CLASS);
      const more = names.length - shown.length;
      return `${table} (${names.length}): ${shown.join(", ")}${
        more > 0 ? `, +${more} more` : ""
      }`;
    })
    .join("; ");
}

/** `N record(s)`. */
function records(n: number, what = "record"): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`;
}

/**
 * Read the `sys_update_xml` rows of `sets` in `IN` chunks, folding the pages
 * into one {@link TableQueryResult}: rows concatenated, trimmed if any page
 * was, and a pre-trim count only when every page reported one.
 */
async function readUpdates(
  ctx: PreflightContext,
  sets: readonly string[],
): Promise<TableQueryResult> {
  const rows: Record<string, unknown>[] = [];
  let securityTrimmed = false;
  let totalCount: number | undefined = 0;
  for (const ids of chunk(sets)) {
    // No `sysparm_limit`: auto-pagination reads every record of the sets.
    const page = await ctx.http.table(XML_TABLE).queryWithMeta({
      sysparm_query: inClause("update_set", ids),
      sysparm_fields: XML_FIELDS,
    });
    rows.push(...page.rows);
    securityTrimmed ||= page.securityTrimmed;
    totalCount =
      totalCount === undefined || page.totalCount === undefined
        ? undefined
        : totalCount + page.totalCount;
  }
  return { rows, securityTrimmed, totalCount };
}

/**
 * Data records forced into the update set. An update set is meant to carry
 * application files (`sys_metadata` descendants); a data row in it — a user,
 * a role grant, a group membership, a company — is copied onto every target
 * the set is committed to, by sys_id.
 *
 * Reads the set's `sys_update_xml` rows (and those of every child set batched
 * under it) and resolves each row's class from its `name` with the shared
 * class resolver: the longest `sys_db_object` table name that prefixes it,
 * then the `super_class` chain to tell metadata from data.
 *
 * - **fail** — a row that grants access (`sys_user_has_role`,
 *   `sys_user_grmember`, `sys_group_has_role`) and is not a `DELETE`; the
 *   update set does not exist; or a `sys_update_set`, `sys_update_xml` or
 *   `sys_db_object` read was security-trimmed (a hidden row may be a grant, a
 *   hidden table may resolve a name to the wrong class).
 * - **warn** — any other data row (`sys_user` and every other non-metadata
 *   class), a `DELETE` of a grant row (it revokes access on the target), a
 *   class whose `super_class` chain is broken (not proof of metadata), a name
 *   that matches no table (unclassified), no update set, an ambiguous
 *   zero-row read, or a malformed `options.updateSetDataRecords`.
 * - **pass** — every row is metadata or of an allow-listed class
 *   (`options.updateSetDataRecords.allow`), or the set carries no records.
 *
 * Messages carry class names, record names, sys_ids and counts only — never
 * record XML or field values.
 */
export const updateSetDataRecords: Check = {
  name: NAME,
  description:
    "The target update set carries no data records: no role grants, group memberships, users or other non-metadata rows.",
  optionsSchema: o.object({
    updateSetDataRecords: o.optional(
      o.object({
        allow: o.optional(
          o.array(o.string({ nonEmpty: true }), {
            description:
              "Table names (classes) whose records may travel in the update set; their rows pass.",
          }),
        ),
      }),
    ),
  }),
  meta: {
    requires: "updateSetId",
    summary:
      "No record in the target update set grants a role or group membership; users and other non-metadata records warn, unless options.updateSetDataRecords.allow lists their class.",
    severity: "blocker",
    tables: [SET_TABLE, XML_TABLE, CLASS_TABLE],
    remediation:
      "Remove each listed data record from the update set (delete its Customer Update record) and create the user, role grant or membership on the target by its own process; when a class must travel, add its table name to options.updateSetDataRecords.allow.",
    verdicts: {
      pass: "Every record in the update set is metadata or of an allow-listed class, or the set carries none.",
      warn: "A data record other than a grant, a grant deletion, a class that cannot be traced to sys_metadata, an unclassified record, no update set, an ambiguous read, or a malformed options.updateSetDataRecords.",
      fail: "A record grants a role or group membership, the update set does not exist, or a read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const updateSetId = ctx.updateSetId?.trim();
    if (!updateSetId) {
      return skipForInput(
        result,
        "updateSet",
        "the update-set data records check",
      );
    }
    const options = parseOptions(ctx.options?.updateSetDataRecords);
    const optionNote =
      options.notes.length > 0 ? ` (${options.notes.join("; ")}.)` : "";

    try {
      const root = assertIdentifier(updateSetId, "updateSetId");
      // A mistyped id reads zero records, which must not pass as "carries no
      // data records": prove the set exists first.
      const target = await ctx.http
        .table(SET_TABLE)
        .get(root, { sysparm_fields: "sys_id,name" });
      if (!target) {
        return withFindings(
          result(
            "fail",
            `Update set "${updateSetId}" was not found on the instance — check updateSetId.`,
          ),
          [rowFinding(NAME, SET_TABLE, { sys_id: root }, "not-found")],
        );
      }

      const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
      const sets = await batchIds(ctx, audit, root);
      const subject =
        sets.length > 1
          ? `update set "${updateSetId}" and its ${records(sets.length - 1, "batched child set")}`
          : `update set "${updateSetId}"`;
      const childNote = audit.ambiguous.has(SET_TABLE)
        ? ` A ${SET_TABLE} child-set read returned no rows and no pre-trim count, so a batched child set may not have been inspected.`
        : "";

      const xml = await readUpdates(ctx, sets);
      if (xml.rows.length === 0) {
        switch (triageZeroRead(xml)) {
          case "trimmed":
            return result(
              "fail",
              `Cannot inspect the records of ${subject}: ${
                xml.totalCount ?? "some"
              } match but 0 are visible — the read was security-trimmed. Grant the account read access to ${XML_TABLE}; a zero-row read is not proof that no data record is shipped.${optionNote}`,
            );
          case "ambiguous":
            return result(
              "warn",
              `No records visible in ${subject} and no pre-trim count arrived — either the set carries none, or the account cannot read ${XML_TABLE}.${childNote}${optionNote}`,
            );
          case "empty":
            if (audit.trimmed.size > 0) break;
            return result(
              options.notes.length > 0 || childNote !== "" ? "warn" : "pass",
              `No records in ${subject} — nothing to check.${childNote}${optionNote}`,
            );
        }
      }

      const classes =
        xml.rows.length > 0
          ? await readClassRows(ctx.http)
          : { rows: [], trimmed: false };
      const resolver = classResolver(classes.rows);

      const grants: ByClass = new Map();
      const revokes: ByClass = new Map();
      const data: ByClass = new Map();
      const unverified: ByClass = new Map();
      const allowed: ByClass = new Map();
      const unclassified: string[] = [];
      let metadata = 0;
      const findings: Finding[] = [];
      const finding = (
        row: Record<string, unknown>,
        kind: string,
        status: CheckStatus,
      ): void => {
        const f = rowFinding(NAME, XML_TABLE, row, kind, label);
        if (status !== "fail") f.status = status;
        findings.push(f);
      };

      for (const row of xml.rows) {
        const name = str(row, "name");
        const shown = label(row);
        const match: ClassMatch =
          name === ""
            ? { kind: "unclassified" }
            : classOf(name, (n) => resolver.classify(n));
        if (match.kind === "unclassified") {
          unclassified.push(shown);
          finding(row, "unclassified", "warn");
          continue;
        }
        const { table } = match;
        const grant = GRANT_CLASSES.includes(table);
        if (!grant && match.metadata === true) {
          metadata += 1;
          continue;
        }
        if (options.allow.has(table)) {
          add(allowed, table, shown);
          continue;
        }
        if (grant) {
          // Only an explicit DELETE revokes; any other action, including an
          // empty or unknown one, is treated as shipping the grant.
          if (str(row, "action").toUpperCase() === "DELETE") {
            add(revokes, table, shown);
            finding(row, `grant-delete:${table}`, "warn");
          } else {
            add(grants, table, shown);
            finding(row, `grant:${table}`, "fail");
          }
        } else if (match.metadata === false) {
          add(data, table, shown);
          finding(row, `data:${table}`, "warn");
        } else {
          add(unverified, table, shown);
          finding(row, `unverified-class:${table}`, "warn");
        }
      }

      const trimmed = [...audit.trimmed];
      if (xml.securityTrimmed) trimmed.push(XML_TABLE);
      if (classes.trimmed) trimmed.push(CLASS_TABLE);
      const trimmedNote =
        trimmed.length > 0
          ? ` Cannot fully inspect ${subject}: the ${[...new Set(trimmed)].sort().join(" and ")} read was security-trimmed, so hidden records may grant access or resolve to the wrong class.`
          : "";

      const parts: string[] = [];
      if (size(grants) > 0) {
        parts.push(
          `${records(size(grants))} in ${subject} grant${
            size(grants) === 1 ? "s" : ""
          } a role or group membership: ${describe(grants)}.`,
        );
      }
      if (size(data) > 0) {
        parts.push(
          `${records(size(data), "data record")} ${
            size(data) === 1 ? "travels" : "travel"
          } in ${size(grants) > 0 ? "the same set" : subject}: ${describe(data)}.`,
        );
      }
      if (size(revokes) > 0) {
        parts.push(
          `${records(size(revokes), "grant deletion")} (revoking access on the target): ${describe(revokes)}.`,
        );
      }
      if (size(unverified) > 0) {
        parts.push(
          `${records(size(unverified))} of a class whose super_class chain could not be traced to sys_metadata: ${describe(unverified)}.`,
        );
      }
      if (unclassified.length > 0) {
        const shown = unclassified.slice(0, NAMES_PER_CLASS);
        const more = unclassified.length - shown.length;
        parts.push(
          `${records(unclassified.length)} could not be classified (no ${CLASS_TABLE} table matches the name): ${shown.join(", ")}${
            more > 0 ? `, +${more} more` : ""
          }.`,
        );
      }
      const allowedNote =
        size(allowed) > 0
          ? ` Allow-listed: ${records(size(allowed))} (${describe(allowed)}).`
          : "";
      const message = `${parts.join(" ")}${trimmedNote}${allowedNote}${childNote}${optionNote}`;
      const done = (status: CheckStatus, text: string): CheckResult =>
        withFindings(result(status, text.trim()), findings);

      if (size(grants) > 0 || trimmed.length > 0) return done("fail", message);
      if (parts.length > 0) return done("warn", message);

      const summary = `No data record in ${subject} (${records(
        xml.rows.length,
      )} checked, ${metadata} metadata).${allowedNote}`;
      if (childNote !== "" || options.notes.length > 0) {
        return done("warn", `${summary}${childNote}${optionNote}`);
      }
      return done("pass", summary);
    } catch (err) {
      return errorResult(NAME, "the update set's data records", err);
    }
  },
};
