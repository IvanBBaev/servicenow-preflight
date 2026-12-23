/**
 * Incremental runs (F-X-14): `--changed-since <duration|ISO date>` limits a run
 * to the checks whose `meta.tables` intersect the tables that changed since a
 * point in time. Selection is fail-safe: a check that declares no tables, runs
 * unconditionally (`requires: "ALWAYS"`) or reads instance state ({@link STATE_TABLES}) is
 * always selected, and a change read that hits the row cap, is ACL-trimmed or
 * returns no rows without a pre-trim count selects everything.
 */
import { SnTruncationError, type TableQueryResult } from "./http/client.js";
import {
  and,
  assertIdentifier,
  chunk,
  eq,
  inClause,
  resolveScope,
} from "./http/query.js";
import type { Check, CheckResult, PreflightContext } from "./types.js";
import { INPUT_HINT } from "./checks/needs-input.js";

/**
 * Tables that hold instance or run state rather than application files: the
 * change journal (update sets and their changes), retrieved sets and their
 * preview problems, ATF results, the app's source control link and the
 * instance's certificates. They never appear as a changed app file, yet a
 * check reading them judges the change as a whole (the set's state, its
 * leaks, the tests that exercise it, the branch it ships from) or the
 * instance it lands on (a certificate that expires with time), so an
 * incremental run always keeps it.
 */
export const STATE_TABLES: readonly string[] = [
  "sys_update_set",
  "sys_update_xml",
  "sys_remote_update_set",
  "sys_update_preview_problem",
  "sys_atf_test_suite_result",
  "sys_atf_test_result",
  "sys_repo_config",
  "sys_certificate",
];

const SYS_ID_SUFFIX = /_[0-9a-f]{32}$/;

/** Where the changed tables were read from. */
export type ChangeSource = "update set" | "scope";

/** The tables changed since a point in time, and how they were found. */
export interface ChangeSet {
  /** Record tables (classes) with at least one change, sorted. */
  tables: string[];
  source: ChangeSource;
  /**
   * Set when the change read hit the client's row cap: the set is incomplete,
   * so selection must run every check.
   */
  truncated?: boolean;
  /**
   * Tables whose change read was ACL security-trimmed (`X-Total-Count` above
   * the visible rows): changes may be hidden, so selection must run every check.
   */
  trimmed?: string[];
  /**
   * Tables whose change read returned no rows and no pre-trim count: "no
   * changes" cannot be told apart from "no access", so selection must run
   * every check.
   */
  ambiguous?: string[];
  /**
   * RR-50 (CLI-5): set when the configured update set (no `sys_update_set`
   * row, with a pre-trim count of 0) or scope (no `sys_scope` row) was not
   * found. "No changes" would be a guess, so selection must run every check
   * and the run must fail.
   */
  missing?: true;
}

/** Collects the reads of one {@link changedTables} call that are not trustworthy. */
export interface ReadAudit {
  trimmed: Set<string>;
  ambiguous: Set<string>;
}

/**
 * Read `table` with `queryWithMeta` and record a trimmed read, or a zero-row
 * read without `X-Total-Count`, in `audit`. Returns the visible rows.
 */
export async function auditedQuery(
  ctx: PreflightContext,
  audit: ReadAudit,
  table: string,
  params: Record<string, string>,
): Promise<TableQueryResult["rows"]> {
  const meta = await ctx.http.table(table).queryWithMeta(params);
  if (meta.securityTrimmed) audit.trimmed.add(table);
  else if (meta.rows.length === 0 && meta.totalCount !== 0) {
    audit.ambiguous.add(table);
  }
  return meta.rows;
}

/** Why a check was selected for an incremental run. */
export type SelectReason = "always" | "no-tables" | "state" | "changed";

/** The outcome of {@link selectByTables}. */
export interface IncrementalSelection {
  selected: Check[];
  /** Reason per selected check name. */
  reasons: Map<string, SelectReason>;
}

/**
 * The table a `sys_update_xml.name` belongs to. The name is
 * `<table>_<sys_id>` for most records but composite for some
 * (`sys_dictionary_<table>_<column>`, `sys_documentation_<table>_<column>_<lang>`),
 * so the longest table in `known` that prefixes the name wins
 * (`sys_security_acl_role_…` is `sys_security_acl_role`, not `sys_security_acl`).
 * An unknown name falls back to the name minus a trailing `_<sys_id>`, else the
 * name itself; such a table matches no check, so it never narrows selection.
 */
export function tableOfUpdateName(
  name: string,
  known: readonly string[],
): string {
  let best = "";
  for (const table of known) {
    if (table.length > best.length && name.startsWith(`${table}_`)) {
      best = table;
    }
  }
  if (best) return best;
  return name.replace(SYS_ID_SUFFIX, "");
}

/** Every table some check declares in `meta.tables`, deduplicated. */
export function declaredTables(checks: readonly Check[]): string[] {
  const out = new Set<string>();
  for (const check of checks) {
    for (const table of check.meta?.tables ?? []) out.add(table);
  }
  return [...out];
}

/**
 * The encoded-query clause "updated at or after `since`". It is relative
 * (`RELATIVEGE@minute@ago@N`) so it does not depend on the user's time zone;
 * the minute count is rounded up, which can only widen the window.
 */
export function updatedSinceClause(since: Date, now: Date): string {
  const minutes = Math.max(
    1,
    Math.ceil((now.getTime() - since.getTime()) / 60_000),
  );
  return `sys_updated_onRELATIVEGE@minute@ago@${String(minutes)}`;
}

function cell(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && "value" in value) {
    const inner = (value as { value?: unknown }).value;
    if (typeof inner === "string") return inner.trim();
  }
  return "";
}

/** The update set plus every child set batched under it (via `parent`). */
export async function batchIds(
  ctx: PreflightContext,
  audit: ReadAudit,
  rootId: string,
): Promise<string[]> {
  const seen = new Set([rootId]);
  let frontier = [rootId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const ids of chunk(frontier)) {
      const rows = await auditedQuery(ctx, audit, "sys_update_set", {
        sysparm_query: inClause("parent", ids),
        sysparm_fields: "sys_id",
      });
      for (const row of rows) {
        const id = cell(row, "sys_id");
        if (id && !seen.has(id)) {
          seen.add(id);
          next.push(id);
        }
      }
    }
    frontier = next;
  }
  return [...seen];
}

/**
 * Read the tables changed since `since`. With `ctx.updateSetId` the source is
 * the set's (and its batched children's) `sys_update_xml` rows, mapped to a
 * table by name ({@link tableOfUpdateName}); otherwise `sys_metadata` rows of
 * `ctx.scope`, whose `sys_class_name` is the table. Neither configured throws.
 * Every read goes through `queryWithMeta`: a trimmed read is listed in
 * `trimmed`, a zero-row read without a pre-trim count in `ambiguous`.
 * Read errors propagate (the caller treats them as a runtime error).
 * Scope mode sees `sys_metadata` only, so a change that only deletes records
 * (logged in `sys_metadata_delete`) is not detected.
 */
export async function changedTables(
  ctx: PreflightContext,
  since: Date,
  options: { known: readonly string[]; now?: Date },
): Promise<ChangeSet> {
  const now = options.now ?? new Date();
  const window = updatedSinceClause(since, now);
  const updateSetId = ctx.updateSetId?.trim();
  const scope = ctx.scope?.trim();
  const tables = new Set<string>();
  const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
  const done = (source: ChangeSource): ChangeSet => {
    const out: ChangeSet = { tables: [...tables].sort(), source };
    if (audit.trimmed.size > 0) out.trimmed = [...audit.trimmed].sort();
    if (audit.ambiguous.size > 0) out.ambiguous = [...audit.ambiguous].sort();
    return out;
  };
  try {
    if (updateSetId) {
      const root = assertIdentifier(updateSetId, "updateSetId");
      const found = await auditedQuery(ctx, audit, "sys_update_set", {
        sysparm_query: eq("sys_id", root),
        sysparm_fields: "sys_id",
      });
      // A trimmed or count-less zero read is handled as untrusted below; only a
      // clean zero read (X-Total-Count: 0) proves the set does not exist.
      if (found.length === 0 && !audit.trimmed.size && !audit.ambiguous.size) {
        return { tables: [], source: "update set", missing: true };
      }
      const sets = await batchIds(ctx, audit, root);
      for (const ids of chunk(sets)) {
        const rows = await auditedQuery(ctx, audit, "sys_update_xml", {
          sysparm_query: and(inClause("update_set", ids), window),
          sysparm_fields: "name",
        });
        for (const row of rows) {
          const name = cell(row, "name");
          if (name) tables.add(tableOfUpdateName(name, options.known));
        }
      }
      return done("update set");
    }
    if (scope) {
      const resolved = await resolveScope(ctx, scope);
      if (!resolved.sysId)
        return { tables: [], source: "scope", missing: true };
      const rows = await auditedQuery(ctx, audit, "sys_metadata", {
        sysparm_query: and(resolved.clause, window),
        sysparm_fields: "sys_class_name",
      });
      for (const row of rows) {
        const table = cell(row, "sys_class_name");
        if (table) tables.add(table);
      }
      return done("scope");
    }
  } catch (err) {
    if (err instanceof SnTruncationError) {
      return {
        tables: [...tables].sort(),
        source: updateSetId ? "update set" : "scope",
        truncated: true,
      };
    }
    throw err;
  }
  throw new Error(
    `--changed-since needs an update set or a scope to read changes from: ${INPUT_HINT.scopeOrUpdateSet}.`,
  );
}

/**
 * Select the checks an incremental run keeps, in registry order: every check
 * with `requires: "ALWAYS"`, no declared tables, or a state table
 * ({@link STATE_TABLES}), plus every check whose tables intersect `changed`.
 * Unknown means run, so a check is never dropped for lack of metadata.
 */
export function selectByTables(
  checks: readonly Check[],
  changed: Iterable<string>,
): IncrementalSelection {
  const changedSet = new Set(changed);
  const selected: Check[] = [];
  const reasons = new Map<string, SelectReason>();
  for (const check of checks) {
    const tables = check.meta?.tables ?? [];
    let reason: SelectReason | undefined;
    if (check.meta?.requires === "ALWAYS") reason = "always";
    else if (tables.length === 0) reason = "no-tables";
    else if (tables.some((t) => STATE_TABLES.includes(t))) reason = "state";
    else if (tables.some((t) => changedSet.has(t))) reason = "changed";
    if (reason) {
      selected.push(check);
      reasons.set(check.name, reason);
    }
  }
  return { selected, reasons };
}

/** The name of the runner row an incremental run adds. */
export const INCREMENTAL_ROW = "preflight:incremental";

/** What an incremental run does, decided before any check runs. */
export interface IncrementalPlan {
  /** Check names to add to the selection's `skip` list. */
  skip: string[];
  /** One line for stderr: how many checks were kept, and why. */
  preamble: string;
  /**
   * A runner row to add to the report: `warn` when there were no changes but
   * some checks still run; `fail` when nothing is left to run, or the update
   * set or scope to read changes from was not found (RR-50).
   */
  row?: CheckResult;
  /**
   * True when the selection had checks but none is left to run; the report is
   * the row alone. An already-empty selection stays with the runner's own
   * fail-closed row.
   */
  empty: boolean;
}

/**
 * Plan an incremental run over `checks` (already narrowed by `--only` /
 * `--skip` / policy): read the changed tables, keep the checks
 * {@link selectByTables} selects and skip the rest. Skipped checks do not
 * appear as rows, the same as `--skip`.
 */
export async function planIncremental(
  ctx: PreflightContext,
  checks: readonly Check[],
  since: Date,
  options: { known: readonly string[]; now?: Date; label?: string },
): Promise<IncrementalPlan> {
  const head = `Incremental${options.label ? ` (${options.label})` : ""}`;
  const iso = since.toISOString();
  const change = await changedTables(ctx, since, options);
  if (change.truncated) {
    return {
      skip: [],
      empty: false,
      preamble: `${head}: the change read hit the row cap; running all ${String(checks.length)} checks.`,
    };
  }
  if (change.missing) {
    const what =
      change.source === "update set"
        ? `update set ${ctx.updateSetId?.trim() ?? ""}`
        : `scope ${ctx.scope?.trim() ?? ""}`;
    return {
      skip: [],
      empty: false,
      preamble: `${head}: the ${what} was not found; running all ${String(checks.length)} checks.`,
      row: {
        name: INCREMENTAL_ROW,
        status: "fail",
        kind: "runner",
        message: `The ${what} to read changes from was not found (or cannot be read), so changes since ${iso} are unknown. Check the update set (--update-set, SNPF_UPDATE_SET or "updateSetId") or the scope (--scope, SNPF_SCOPE or "scope").`,
      },
    };
  }
  if (change.trimmed || change.ambiguous) {
    const why = [
      change.trimmed &&
        `was ACL-trimmed on ${change.trimmed.join(", ")} (changes may be hidden)`,
      change.ambiguous &&
        `returned no rows and no X-Total-Count on ${change.ambiguous.join(", ")} (no changes cannot be told from no access)`,
    ]
      .filter(Boolean)
      .join("; ");
    return {
      skip: [],
      empty: false,
      preamble: `${head}: the change read ${why}; running all ${String(checks.length)} checks.`,
    };
  }
  const { selected } = selectByTables(checks, change.tables);
  const kept = new Set(selected.map((c) => c.name));
  const skip = checks.filter((c) => !kept.has(c.name)).map((c) => c.name);
  const reason =
    change.tables.length > 0
      ? `changed tables: ${change.tables.join(", ")}`
      : `no changes since ${iso} in the ${change.source}`;
  const plan: IncrementalPlan = {
    skip,
    empty: checks.length > 0 && selected.length === 0,
    preamble: `${head}: ${String(selected.length)} of ${String(checks.length)} checks selected (${reason}).`,
  };
  if (change.tables.length === 0) {
    plan.row = {
      name: INCREMENTAL_ROW,
      // RR-50 (CLI-5): a run that checked nothing cannot pass.
      status: plan.empty ? "fail" : "warn",
      kind: "runner",
      message: `No changes since ${iso} in the ${change.source}; ${
        selected.length > 0
          ? "only the checks that always run were selected"
          : "nothing ran"
      }.`,
    };
  } else if (plan.empty) {
    plan.row = {
      name: INCREMENTAL_ROW,
      status: "fail",
      kind: "runner",
      message: `No selected check reads the tables changed since ${iso} (${change.tables.join(", ")}); nothing ran.`,
    };
  }
  return plan;
}
