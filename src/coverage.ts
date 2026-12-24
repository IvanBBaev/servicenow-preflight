/**
 * The gate coverage summary (N-22): state what the gate did **not** look at.
 *
 * The release's records are grouped by class — the update set's
 * `sys_update_xml` rows through the class resolver (`class-resolver.ts`), or
 * the scope's `sys_metadata` rows by `sys_class_name` — and a class counts as
 * examined when a check that executed lists its table in `meta.tables` or
 * `meta.optionalTables`. "Examined" means a check read that table, not that
 * the record passed.
 *
 * The summary is informational: it never adds a result row, never changes a
 * report's `ok` and never changes the exit code. A read that is trimmed, hits
 * the row cap or fails is reported as incomplete with a note, never as full
 * coverage. `runPreflight` never calls it, so library callers make no extra
 * reads unless they call {@link readGateCoverage} themselves.
 */
import {
  SnAuthError,
  SnHttpError,
  SnNetworkError,
  SnTruncationError,
} from "./http/client.js";
import {
  assertIdentifier,
  chunk,
  inClause,
  isSafeIdentifier,
  resolveScope,
} from "./http/query.js";
import { auditedQuery, batchIds, type ReadAudit } from "./incremental.js";
import { classResolver, readClassRows } from "./class-resolver.js";
import { str } from "./checks/cert-common.js";
import type {
  Check,
  CheckResult,
  CoverageSource,
  CoverageType,
  GateCoverage,
  PreflightContext,
  PreflightReport,
} from "./types.js";

/** How many not-examined types the one-line summary names. */
export const COVERAGE_TOP_TYPES = 3;

/**
 * For custom checks that do not set `examined: false`; the built-in checks do.
 * Wording of a `warn` row that says the check did not run its reads: an input
 * or option is missing, no credentials are configured, a table it reads is
 * not installed, or the read was refused for lack of rights. Rows carrying
 * `needs` are skips too. Matching errs on the side of "not examined", which
 * can only under-report coverage.
 */
const SKIP_WORDING =
  /^Skipped\b|\bwas skipped\b|\bskipping\b|\bnothing to verify\b|^No credentials configured\b|\binsufficient rights\b/i;

/**
 * For custom checks that do not set `examined: false`: wording of the row an
 * opt-in check returns while its option is unset, a check returns when it does
 * not apply to the run, or a check returns when its plugin tables are not
 * installed.
 */
const OFF_WORDING =
  /\b(?:not configured|not installed|does not apply)\b.*\bnothing was read\.$/s;

/**
 * Whether `row` shows its check executing its reads. Runner and baseline rows,
 * `error` rows (the read failed, so nothing was examined) and skip rows
 * (`examined: false`, `needs`, or the wording of a custom check's skip) do not.
 */
export function rowExamines(row: CheckResult): boolean {
  if (row.kind !== undefined && row.kind !== "check") return false;
  if (row.status === "error") return false;
  if (row.examined === false || row.needs !== undefined) return false;
  if (row.status === "warn" && SKIP_WORDING.test(row.message)) return false;
  if (OFF_WORDING.test(row.message)) return false;
  return (
    row.status === "pass" || row.status === "warn" || row.status === "fail"
  );
}

/**
 * The tables examined by a run: the `meta.tables` and `meta.optionalTables`
 * of every check in `checks` whose own row in `results` {@link rowExamines}.
 * A check without a row (deselected by `--only` / `--skip` or policy) examines
 * nothing. Names are lower-cased.
 */
export function examinedTables(
  checks: readonly Check[],
  results: readonly CheckResult[],
): Set<string> {
  const ran = new Set(results.filter(rowExamines).map((r) => r.name));
  const out = new Set<string>();
  for (const check of checks) {
    if (!ran.has(check.name)) continue;
    for (const t of check.meta?.tables ?? []) out.add(t.toLowerCase());
    for (const t of check.meta?.optionalTables ?? []) out.add(t.toLowerCase());
  }
  return out;
}

/** The release's records, grouped by class, as {@link gateCoverage} takes them. */
export interface ReleaseRecords {
  source: CoverageSource;
  /** Record count per class (table name). */
  counts: ReadonlyMap<string, number>;
  /** Records whose class could not be resolved. */
  unclassified: number;
  /** Why the records are incomplete; absent when the read was complete. */
  note?: string;
}

/**
 * Build the coverage summary (pure): mark each class of `records` examined
 * when a check that executed in `results` reads its table.
 */
export function gateCoverage(
  records: ReleaseRecords,
  checks: readonly Check[],
  results: readonly CheckResult[],
): GateCoverage {
  const examined = examinedTables(checks, results);
  const types: CoverageType[] = [...records.counts]
    .filter(([, n]) => n > 0)
    .map(([table, n]) => ({
      table: table.toLowerCase(),
      records: n,
      examined: examined.has(table.toLowerCase()),
    }))
    .sort(
      (a, b) =>
        b.records - a.records ||
        (a.table < b.table ? -1 : a.table > b.table ? 1 : 0),
    );
  let examinedRecords = 0;
  let notExaminedRecords = 0;
  let notExaminedTypes = 0;
  for (const t of types) {
    if (t.examined) examinedRecords += t.records;
    else {
      notExaminedRecords += t.records;
      notExaminedTypes += 1;
    }
  }
  const unclassified = Math.max(0, records.unclassified);
  return {
    source: records.source,
    complete: records.note === undefined,
    records: examinedRecords + notExaminedRecords + unclassified,
    examinedRecords,
    notExaminedRecords,
    notExaminedTypes,
    unclassified,
    types,
    ...(records.note !== undefined ? { note: records.note } : {}),
  };
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** The counts part of the line: "examined N of M records; …". */
function countsText(c: GateCoverage): string {
  if (c.examinedRecords === c.records) {
    return `examined all ${plural(c.records, "record")}`;
  }
  const parts = [
    `examined ${String(c.examinedRecords)} of ${plural(c.records, "record")}`,
  ];
  if (c.notExaminedRecords > 0) {
    const top = c.types
      .filter((t) => !t.examined)
      .slice(0, COVERAGE_TOP_TYPES)
      .map((t) => `${t.table} ${String(t.records)}`);
    const more = c.notExaminedTypes - top.length;
    const list = `${top.join(", ")}${more > 0 ? `, +${plural(more, "more type")}` : ""}`;
    parts.push(
      `${plural(c.notExaminedRecords, "record")} of ${plural(c.notExaminedTypes, "type")} ${c.notExaminedRecords === 1 ? "was" : "were"} not examined by any check (${list})`,
    );
  }
  if (c.unclassified > 0) {
    parts.push(`${plural(c.unclassified, "record")} unclassified`);
  }
  return parts.join("; ");
}

/**
 * The one-line coverage summary, without a status icon, or `undefined` when
 * there is nothing to say (a complete read of a release with no records).
 * Starts with "Coverage (<source>)"; an incomplete summary says so and why.
 */
export function coverageLine(c: GateCoverage | undefined): string | undefined {
  if (!c) return undefined;
  const head = `Coverage (${c.source})`;
  if (c.complete) {
    return c.records === 0 ? undefined : `${head}: ${countsText(c)}.`;
  }
  const why = c.note ?? "the record read was incomplete";
  if (c.records === 0) return `${head}: not available, ${why}.`;
  return `${head}: incomplete, ${why}; ${countsText(c)} of those read.`;
}

/** A coverage read failure, described without its message (no URLs, no payloads). */
export function failureNote(err: unknown): string {
  if (err instanceof SnTruncationError) {
    return `the record read hit the ${String(err.cap)}-row cap`;
  }
  if (err instanceof SnAuthError) {
    return err.status !== undefined
      ? `the record read was refused (HTTP ${String(err.status)})`
      : "the record read was refused";
  }
  if (err instanceof SnHttpError) {
    return `the record read failed (HTTP ${String(err.status)})`;
  }
  if (err instanceof SnNetworkError) {
    return "the record read failed (network)";
  }
  return "the record read failed";
}

/** Why an audited read cannot be trusted, or undefined. */
export function auditNote(audit: ReadAudit): string | undefined {
  const notes: string[] = [];
  if (audit.trimmed.size > 0) {
    notes.push(
      `the read was ACL-trimmed on ${[...audit.trimmed].sort().join(", ")}`,
    );
  }
  if (audit.ambiguous.size > 0) {
    notes.push(
      `${[...audit.ambiguous].sort().join(", ")} returned no rows and no pre-trim count`,
    );
  }
  return notes.length > 0 ? notes.join("; ") : undefined;
}

function bump(counts: Map<string, number>, table: string): void {
  counts.set(table, (counts.get(table) ?? 0) + 1);
}

/** The update set's (and its batched children's) records, by class. */
async function updateSetRecords(
  ctx: PreflightContext,
  updateSetId: string,
): Promise<ReleaseRecords> {
  const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
  const root = assertIdentifier(updateSetId, "updateSetId");
  const sets = await batchIds(ctx, audit, root);
  const names: string[] = [];
  for (const ids of chunk(sets)) {
    const rows = await auditedQuery(ctx, audit, "sys_update_xml", {
      sysparm_query: inClause("update_set", ids),
      sysparm_fields: "name",
    });
    for (const row of rows) names.push(str(row, "name"));
  }
  const counts = new Map<string, number>();
  let unclassified = 0;
  const notes: string[] = [];
  if (names.length > 0) {
    const classes = await readClassRows(ctx.http);
    if (classes.trimmed) {
      notes.push(
        "the table list (sys_db_object) was ACL-trimmed, so some records may be unclassified",
      );
    }
    const resolver = classResolver(classes.rows);
    for (const name of names) {
      const match = name ? resolver.classify(name) : undefined;
      if (match?.kind === "class") bump(counts, match.table);
      else unclassified += 1;
    }
  }
  const audited = auditNote(audit);
  if (audited) notes.unshift(audited);
  return {
    source: "update set",
    counts,
    unclassified,
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
  };
}

/** The scope's `sys_metadata` records, by `sys_class_name`. */
async function scopeRecords(
  ctx: PreflightContext,
  scope: string,
): Promise<ReleaseRecords> {
  const resolved = await resolveScope(ctx, scope);
  if (!resolved.sysId) {
    return {
      source: "scope",
      counts: new Map(),
      unclassified: 0,
      note: "the scope was not found (or cannot be read)",
    };
  }
  const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
  const rows = await auditedQuery(ctx, audit, "sys_metadata", {
    sysparm_query: resolved.clause,
    sysparm_fields: "sys_class_name",
  });
  const counts = new Map<string, number>();
  let unclassified = 0;
  for (const row of rows) {
    const table = str(row, "sys_class_name").toLowerCase();
    if (table !== "" && isSafeIdentifier(table)) bump(counts, table);
    else unclassified += 1;
  }
  const note = auditNote(audit);
  return {
    source: "scope",
    counts,
    unclassified,
    ...(note !== undefined ? { note } : {}),
  };
}

/**
 * Read the release's records and build the coverage summary for a finished
 * run. The release is the update set (`ctx.updateSetId`, with its batched
 * children) when one is configured, otherwise the scope's `sys_metadata`
 * rows (`ctx.scope`). With neither, resolves to `undefined` and reads
 * nothing. Never rejects: a failed read becomes an incomplete summary with a
 * note.
 *
 * Reads: update set mode reads `sys_update_set` (batched children),
 * `sys_update_xml` (`name`) and, when the set has records, every
 * `sys_db_object` row once; scope mode reads `sys_metadata`
 * (`sys_class_name`) of the scope.
 */
export async function readGateCoverage(
  ctx: PreflightContext,
  checks: readonly Check[],
  results: readonly CheckResult[],
): Promise<GateCoverage | undefined> {
  const updateSetId = ctx.updateSetId?.trim();
  const scope = ctx.scope?.trim();
  if (!updateSetId && !scope) return undefined;
  const source: CoverageSource = updateSetId ? "update set" : "scope";
  let records: ReleaseRecords;
  try {
    records = updateSetId
      ? await updateSetRecords(ctx, updateSetId)
      : await scopeRecords(ctx, scope ?? "");
  } catch (err) {
    records = {
      source,
      counts: new Map(),
      unclassified: 0,
      note: failureNote(err),
    };
  }
  return gateCoverage(records, checks, results);
}

/**
 * `report` with `coverage` attached (unchanged when `coverage` is undefined).
 * `ok`, `results` and `summary` are left as they are.
 */
export function withCoverage<R extends PreflightReport>(
  report: R,
  coverage: GateCoverage | undefined,
): R {
  return coverage === undefined ? report : { ...report, coverage };
}
