import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { o } from "../options/dsl.js";
import { skipForInput, unexamined } from "./needs-input.js";
import {
  and,
  eq,
  isSafeIdentifier,
  isSysId,
  resolveScope,
} from "../http/query.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "oob-table-artifacts";

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** One kind of app artifact that is bound to a table. */
interface Source {
  /** The metadata table the artifacts live in. */
  table: string;
  /** Singular and plural noun for messages. */
  noun: string;
  plural: string;
  /** The column that names the table the artifact acts on. */
  tableField: string;
  /** The column the message names the artifact by. */
  labelField: string;
  /** A business rule changes server-side behaviour: an out-of-scope one fails. */
  blocking: boolean;
  /** An empty table means the artifact applies to every table (a global UI action). */
  emptyIsGlobal: boolean;
  /**
   * The child class (`sys_class_name`) whose records also come back from this
   * table but are bound to a catalog item or variable set: their table is
   * empty by design.
   */
  catalogClass?: string;
}

const SOURCES: readonly Source[] = [
  {
    table: "sys_script",
    noun: "business rule",
    plural: "business rules",
    tableField: "collection",
    labelField: "name",
    blocking: true,
    emptyIsGlobal: false,
  },
  {
    table: "sys_script_client",
    noun: "client script",
    plural: "client scripts",
    tableField: "table",
    labelField: "name",
    blocking: false,
    emptyIsGlobal: false,
    catalogClass: "catalog_script_client",
  },
  {
    table: "sys_ui_action",
    noun: "UI action",
    plural: "UI actions",
    tableField: "table",
    labelField: "name",
    blocking: false,
    emptyIsGlobal: true,
  },
  {
    table: "sys_ui_policy",
    noun: "UI policy",
    plural: "UI policies",
    tableField: "table",
    labelField: "short_description",
    blocking: false,
    emptyIsGlobal: false,
    catalogClass: "catalog_ui_policy",
  },
];

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural: string): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** Parsed `ctx.options.oobTableArtifacts`. */
interface OobOptions {
  /** The allow-listed table names, trimmed and lowercased. */
  allow: Set<string>;
  /** Problems with the option shape or values, phrased for a message. */
  notes: string[];
}

/**
 * Parse `ctx.options.oobTableArtifacts` (`{ allow?: string[] }`). A malformed
 * shape allows nothing, and an entry that is not a table name is dropped and
 * counted; both are noted, so a broken allow-list surfaces in the message and
 * never widens the gate.
 */
function parseOptions(raw: unknown): OobOptions {
  const out: OobOptions = { allow: new Set(), notes: [] };
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    out.notes.push(
      "options.oobTableArtifacts is malformed (expected { allow?: string[] }) and was ignored",
    );
    return out;
  }
  const allow = (raw as { allow?: unknown }).allow;
  if (allow === undefined) return out;
  if (!Array.isArray(allow)) {
    out.notes.push(
      "options.oobTableArtifacts.allow is malformed (expected a list of table names) and was ignored",
    );
    return out;
  }
  let invalid = 0;
  for (const entry of allow) {
    if (typeof entry !== "string" || !isSafeIdentifier(entry.trim())) {
      invalid += 1;
      continue;
    }
    out.allow.add(entry.trim().toLowerCase());
  }
  if (invalid > 0) {
    out.notes.push(
      `${invalid} options.oobTableArtifacts.allow entr${
        invalid === 1 ? "y is" : "ies are"
      } not a table name and ${invalid === 1 ? "was" : "were"} ignored`,
    );
  }
  return out;
}

/** What one source read found. */
interface SourceOutcome {
  source: Source;
  /** `label (table)` of each artifact on a table outside the app. */
  foreign: string[];
  /** Labels of the artifacts whose table column came back unreadable. */
  unreadable: string[];
  /** Artifacts whose table was read (own, foreign or allow-listed). */
  examined: number;
  /** Artifacts on an allow-listed table. */
  allowed: number;
  trimmed: boolean;
  ambiguous: boolean;
}

/**
 * Certification rule 4.9 (`ci/certification/CHECKLIST.md`): an app must not
 * attach logic to out-of-box or other apps' tables. A business rule the app
 * ships onto `incident` changes how every incident behaves on the customer
 * instance, silently.
 *
 * Reads the active business rules (`sys_script.collection`), client scripts
 * (`sys_script_client.table`), UI actions (`sys_ui_action.table`) and UI
 * policies (`sys_ui_policy.table`) in scope. A table is the app's own when its
 * name starts with the app namespace plus an underscore (`x_acme_app_`), so a
 * sibling app `x_acme_app2` never counts as the app's own. `global` and a UI
 * action with an empty table (it shows on every table) are outside the app.
 * Catalog client scripts and catalog UI policies extend the client script and
 * UI policy tables but are bound to a catalog item, so their empty table is
 * skipped.
 * Tables listed in `options.oobTableArtifacts.allow` (case-insensitive) are
 * accepted as intended, for example an extension of `task`.
 *
 * The namespace is the scope name of the resolved `sys_scope` row: a scope
 * that does not resolve, or resolves without a name, warns and reads nothing,
 * so an unknown scope never passes. The `global` scope warns as well.
 *
 * - **fail** — a business rule runs on a table outside the app or its table
 *   column is unreadable, or a read was security-trimmed.
 * - **warn** — only client scripts, UI actions or UI policies run on tables
 *   outside the app or have an unreadable table column; no scope, an unknown
 *   or global scope, an ambiguous zero-row read, or a malformed option.
 * - **pass** — every active artifact in scope targets an app table or an
 *   allow-listed one, or the instance reports the scope ships none.
 *
 * Messages carry artifact names, table names, sys_ids and counts only.
 */
export const oobTableArtifacts: Check = {
  name: NAME,
  description:
    "The app attaches no business rules, client scripts, UI actions or UI policies to tables outside its scope.",
  optionsSchema: o.object({
    oobTableArtifacts: o.optional(
      o.object({
        allow: o.optional(
          o.array(o.string({ nonEmpty: true }), {
            description:
              "Table names outside the app scope that its artifacts may target on purpose (case-insensitive).",
          }),
        ),
      }),
    ),
  }),
  meta: {
    requires: "scope",
    summary:
      "No active business rule, client script, UI action or UI policy in scope targets a table outside the app namespace, unless options.oobTableArtifacts.allow lists it; business rules fail, the rest warn.",
    rule: "4.9",
    severity: "blocker",
    tables: SOURCES.map((s) => s.table),
    remediation:
      "Move logic off out-of-box and other apps' tables: run it on the app's own tables, or extend the table in scope. When an artifact on a shared table is intended, add that table to options.oobTableArtifacts.allow.",
    verdicts: {
      pass: "Every active artifact in scope targets an app table or an allow-listed one, or the scope ships none.",
      warn: "Only client scripts, UI actions or UI policies on outside tables, no scope, an unknown or global scope, an ambiguous read, or a malformed option.",
      fail: "A business rule runs on a table outside the app or has no readable table, or a read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the OOB table artifact check");
    }
    const options = parseOptions(ctx.options?.oobTableArtifacts);
    const noteText =
      options.notes.length > 0 ? ` (${options.notes.join("; ")}.)` : "";

    try {
      const resolved = await resolveScope(ctx, scope);
      // The namespace comes only from a resolved sys_scope row: an input that
      // matched no row is not proof of a name, and its fallback clause would
      // read zero rows and pass.
      const namespace = resolved.sysId
        ? (resolved.name ?? (isSysId(scope) ? "" : scope)).toLowerCase()
        : "";
      if (namespace === "") {
        return unexamined(
          result(
            "warn",
            `Scope "${scope}" did not resolve to a scope name in sys_scope, so the app namespace is unknown and the OOB table artifact check was skipped. Check the scope, or grant the account read access to sys_scope.${noteText}`,
          ),
          "insufficientRights",
        );
      }
      if (namespace === "global") {
        return unexamined(
          result(
            "warn",
            `Scope "${scope}" is the global scope, where artifacts on shared tables are normal, so the OOB table artifact check was skipped — it applies to scoped apps.${noteText}`,
          ),
          "notApplicable",
        );
      }
      const prefix = `${namespace}_`;

      const outcomes: SourceOutcome[] = [];
      const findings: Finding[] = [];
      let total = 0;
      for (const source of SOURCES) {
        // No `sysparm_limit`: auto-pagination inspects every artifact in scope.
        const meta = await ctx.http.table(source.table).queryWithMeta({
          sysparm_query: and(resolved.clause, eq("active", "true")),
          sysparm_fields: `sys_id,${source.labelField},${source.tableField}${
            source.catalogClass ? ",sys_class_name" : ""
          }`,
        });
        const outcome: SourceOutcome = {
          source,
          foreign: [],
          unreadable: [],
          examined: 0,
          allowed: 0,
          trimmed: meta.securityTrimmed,
          ambiguous:
            meta.rows.length === 0 && triageZeroRead(meta) === "ambiguous",
        };
        outcomes.push(outcome);
        total += meta.rows.length;
        const labelOf = (row: Record<string, unknown>): string =>
          str(row, source.labelField) || str(row, "sys_id") || "(unnamed)";
        const status: CheckStatus = source.blocking ? "fail" : "warn";

        for (const row of meta.rows) {
          const label = labelOf(row);
          const raw = row[source.tableField];
          let target = str(row, source.tableField).toLowerCase();
          if (raw !== undefined && target === "" && source.emptyIsGlobal) {
            target = "global";
          }
          if (
            raw !== undefined &&
            target === "" &&
            source.catalogClass !== undefined &&
            str(row, "sys_class_name") === source.catalogClass
          ) {
            continue; // Bound to a catalog item, not to a table.
          }
          if (target === "") {
            // Not returned, or empty where the platform requires a table: the
            // row read nothing, so it is neither examined nor cleared.
            outcome.unreadable.push(label);
            const finding = rowFinding(
              NAME,
              source.table,
              row,
              "table-unreadable",
              labelOf,
              `${label} (${source.table}): ${source.tableField} is empty or not readable`,
            );
            finding.status = status;
            findings.push(finding);
            continue;
          }
          outcome.examined += 1;
          if (target.startsWith(prefix)) continue;
          if (options.allow.has(target)) {
            outcome.allowed += 1;
            continue;
          }
          outcome.foreign.push(`${label} (${target})`);
          const finding = rowFinding(
            NAME,
            source.table,
            row,
            "oob-table",
            labelOf,
            `${label} (${source.table}): runs on ${target}, outside the app scope`,
          );
          finding.status = status;
          findings.push(finding);
        }
      }

      const failParts: string[] = [];
      const warnParts: string[] = [];
      for (const out of outcomes) {
        const { source } = out;
        const parts = source.blocking ? failParts : warnParts;
        if (out.foreign.length > 0) {
          parts.push(
            `${count(out.foreign.length, source.noun, source.plural)} ${
              out.foreign.length === 1 ? "runs" : "run"
            } on tables outside the app scope: ${out.foreign.join(", ")}.`,
          );
        }
        if (out.unreadable.length > 0) {
          parts.push(
            `${count(out.unreadable.length, source.noun, source.plural)} returned no readable ${source.tableField}, so ${
              out.unreadable.length === 1 ? "its" : "their"
            } table could not be checked: ${out.unreadable.join(", ")}.`,
          );
        }
        if (out.trimmed) {
          failParts.push(
            `The ${source.table} read was security-trimmed — the ${source.plural} this account cannot see were not checked.`,
          );
        }
        if (out.ambiguous) {
          warnParts.push(
            `No ${source.plural} visible in scope and no pre-trim count arrived — either the app ships none, or the account cannot read ${source.table}.`,
          );
        }
      }

      const allowed = outcomes.reduce((n, out) => n + out.allowed, 0);
      const examined = outcomes.reduce((n, out) => n + out.examined, 0);
      const allowedNote =
        allowed > 0
          ? ` ${count(allowed, "artifact targets an allow-listed table", "artifacts target allow-listed tables")}.`
          : "";
      const done = (status: CheckStatus, message: string): CheckResult =>
        withFindings(result(status, message), findings);
      const where = `In scope "${scope}": `;

      if (failParts.length > 0) {
        return done(
          "fail",
          `${where}${[...failParts, ...warnParts].join(" ")}${allowedNote}${noteText}`,
        );
      }
      if (warnParts.length > 0) {
        return done(
          "warn",
          `${where}${warnParts.join(" ")}${allowedNote}${noteText}`,
        );
      }
      const summary =
        total === 0
          ? `No active business rules, client scripts, UI actions or UI policies in scope "${scope}" — nothing to check.`
          : `Every in-scope artifact targets an app-owned table (${examined} checked in scope "${scope}").${allowedNote}`;
      if (options.notes.length > 0)
        return done("warn", `${summary}${noteText}`);
      return done("pass", summary);
    } catch (err) {
      return errorResult(NAME, "artifacts on OOB tables", err);
    }
  },
};
