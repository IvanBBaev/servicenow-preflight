import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { skipForInput } from "./needs-input.js";
import type { TableQueryResult } from "../http/client.js";
import { resolveScope } from "../http/query.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "flow-hygiene";
const FLOW_TABLE = "sys_hub_flow";
const ACTION_TABLE = "sys_hub_action_type_definition";

const FLOW_FIELDS = "sys_id,name,status,active,run_as,type,sys_class_name";
const ACTION_FIELDS = "sys_id,name,state,active,sys_class_name";

/** At most this many records are named per message part; findings carry all. */
const LISTED = 20;

/**
 * The `sys_hub_flow.type` values shown after a name; a plain `flow` is not
 * labelled and any other value is never echoed.
 */
const SHOWN_TYPES: ReadonlySet<string> = new Set(["subflow", "template"]);

type Row = Record<string, unknown>;

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** The singular or plural form of a verb (or any word pair) for `n`. */
function verb(n: number, one = "is", many = "are"): string {
  return n === 1 ? one : many;
}

/** The first {@link LISTED} entries, then how many more. */
function listing(entries: readonly string[]): string {
  const shown = entries.slice(0, LISTED).join(", ");
  const rest = entries.length - LISTED;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** A record's name, else its sys_id. */
function labelOf(row: Row): string {
  return str(row, "name") || str(row, "sys_id") || "(unnamed)";
}

/** A flow's name, with `(subflow)` / `(template)` when it is one. */
function flowLabel(row: Row): string {
  const type = str(row, "type").toLowerCase();
  return SHOWN_TYPES.has(type) ? `${labelOf(row)} (${type})` : labelOf(row);
}

/**
 * Whether a row is a snapshot (a published copy kept by Flow Designer) rather
 * than the flow or action itself. Snapshots are out of scope; a row whose
 * class cannot be read is kept.
 */
function isSnapshot(row: Row): boolean {
  return str(row, "sys_class_name").toLowerCase().endsWith("_snapshot");
}

/** An explicit `true` / `false`, else `undefined` (empty or unreadable). */
function flag(row: Row, field: string): boolean | undefined {
  const value = str(row, field).toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

/** How one flow or action row was judged. */
interface Judged {
  draft: Row[];
  inactive: Row[];
  /** Status / state empty or not a known value. */
  unknownStatus: Row[];
  /** Published, but the active flag was empty or unreadable. */
  unknownActive: Row[];
  published: number;
}

/**
 * Judge rows by their publish status (`field`): `draft` fails, `published`
 * is checked for `active`, and any other value — empty, unreadable or a
 * value this check does not know — is unverified, never published.
 */
function judge(rows: readonly Row[], field: string): Judged {
  const out: Judged = {
    draft: [],
    inactive: [],
    unknownStatus: [],
    unknownActive: [],
    published: 0,
  };
  for (const row of rows) {
    const status = str(row, field).toLowerCase();
    if (status === "draft") out.draft.push(row);
    else if (status !== "published") out.unknownStatus.push(row);
    else {
      const active = flag(row, "active");
      if (active === true) out.published += 1;
      else if (active === false) out.inactive.push(row);
      else out.unknownActive.push(row);
    }
  }
  return out;
}

/**
 * Release hygiene for Flow Designer: no draft flow, subflow or action ships,
 * no published flow is switched off, and no flow runs as System.
 *
 * The check reads every `sys_hub_flow` (flows, subflows and templates, by
 * `type`) and every `sys_hub_action_type_definition` (custom actions) in the
 * target scope, active or not. Whether a published snapshot exists is
 * approximated by `status` / `state`; snapshot rows are skipped.
 *
 * - **fail** — a flow, subflow or action is `draft` (not published, so
 *   what it holds now does not run on the target); or a read was security-trimmed.
 * - **warn** — a published flow or action is inactive; a flow runs as
 *   System (`run_as=system`: it bypasses the triggering user's ACLs); a
 *   status, state, active flag or run_as that is empty or not a known value
 *   (unverified, never treated as published or as a user); no scope; a
 *   zero-row read without a pre-trim count.
 * - **pass** — every flow and action in scope is published and active and no
 *   flow runs as System, or the instance reports the scope ships none.
 *
 * Messages carry flow and action names, table and field names and counts —
 * never flow definitions or values.
 */
export const flowHygiene: Check = {
  name: NAME,
  description:
    "Flows, subflows and actions are published and active, and no flow runs as System.",
  meta: {
    requires: "scope",
    summary:
      "No draft flow, subflow or action ships (fail); published but inactive flows and actions and flows that run as System (bypassing ACLs) warn.",
    severity: "blocker",
    tables: [FLOW_TABLE, ACTION_TABLE],
    remediation:
      "Publish or remove each draft flow, subflow and action before the release, activate or remove published ones that are switched off, and set Run As to the user who initiates the session unless a flow must run as System.",
    verdicts: {
      pass: "Every flow and action in scope is published and active and no flow runs as System, or the scope ships none.",
      warn: "A published flow or action is inactive, a flow runs as System, a status, active flag or run_as is unknown, no scope set, or an ambiguous read.",
      fail: "A flow, subflow or action is a draft, or a read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the flow hygiene check");
    }

    try {
      const resolvedScope = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every record in scope.
      const read = async (
        table: string,
        fields: string,
      ): Promise<{ table: string; meta: TableQueryResult }> => ({
        table,
        meta: await ctx.http.table(table).queryWithMeta({
          sysparm_query: resolvedScope.clause,
          sysparm_fields: fields,
        }),
      });
      const flowRead = await read(FLOW_TABLE, FLOW_FIELDS);
      const actionRead = await read(ACTION_TABLE, ACTION_FIELDS);
      const reads = [flowRead, actionRead];

      const total = reads.reduce((n, r) => n + r.meta.rows.length, 0);
      if (total === 0) {
        const trimmed = reads.filter(
          (r) => triageZeroRead(r.meta) === "trimmed",
        );
        if (trimmed.length > 0) {
          const tables = trimmed.map((r) => r.table).join(" and ");
          return result(
            "fail",
            `Cannot inspect flows and actions in scope "${scope}": rows of ${tables} match but 0 are visible — the read was security-trimmed, so they cannot be verified. Grant the account read access to ${tables}.`,
          );
        }
        if (reads.every((r) => triageZeroRead(r.meta) === "empty")) {
          return result(
            "pass",
            `No flows or actions in scope "${scope}" — nothing to check.`,
          );
        }
      }

      const flows = flowRead.meta.rows.filter((row) => !isSnapshot(row));
      const actions = actionRead.meta.rows.filter((row) => !isSnapshot(row));
      const flow = judge(flows, "status");
      const action = judge(actions, "state");
      const system: Row[] = [];
      const unknownRunAs: Row[] = [];
      for (const row of flows) {
        const runAs = str(row, "run_as").toLowerCase();
        if (runAs === "system") system.push(row);
        else if (runAs !== "user") unknownRunAs.push(row);
      }

      const fails: string[] = [];
      const warns: string[] = [];
      const findings: Finding[] = [];
      const add = (
        rows: readonly Row[],
        table: string,
        kind: string,
        label: (row: Row) => string,
        status: CheckStatus,
      ): void => {
        for (const row of rows) {
          const finding = rowFinding(NAME, table, row, kind, label);
          finding.status = status;
          findings.push(finding);
        }
      };

      if (flow.draft.length > 0) {
        fails.push(
          `${count(flow.draft.length, "flow/subflow", "flows/subflows")} ${verb(
            flow.draft.length,
          )} draft (not published, so what ${verb(
            flow.draft.length,
            "it holds",
            "they hold",
          )} now does not run): ${listing(flow.draft.map(flowLabel))}.`,
        );
        add(flow.draft, FLOW_TABLE, "flow-draft", flowLabel, "fail");
      }
      if (action.draft.length > 0) {
        fails.push(
          `${count(action.draft.length, "action")} ${verb(
            action.draft.length,
          )} draft: ${listing(action.draft.map(labelOf))}.`,
        );
        add(action.draft, ACTION_TABLE, "action-draft", labelOf, "fail");
      }
      const trimmed = reads
        .filter((r) => r.meta.securityTrimmed)
        .map((r) => r.table);
      if (trimmed.length > 0) {
        fails.push(
          `The ${trimmed.join(" and ")} read${
            trimmed.length === 1 ? " was" : "s were"
          } security-trimmed — records this account cannot see were not checked, so the flows and actions cannot be verified. Grant it read access to ${trimmed.join(
            " and ",
          )}.`,
        );
      }
      if (flow.inactive.length > 0) {
        warns.push(
          `${count(flow.inactive.length, "published flow")} ${verb(
            flow.inactive.length,
          )} inactive: ${listing(flow.inactive.map(flowLabel))}.`,
        );
        add(flow.inactive, FLOW_TABLE, "flow-inactive", flowLabel, "warn");
      }
      if (system.length > 0) {
        warns.push(
          `${count(system.length, "flow")} run${
            system.length === 1 ? "s" : ""
          } as System (bypasses ACLs): ${listing(system.map(flowLabel))}.`,
        );
        add(system, FLOW_TABLE, "flow-runs-as-system", flowLabel, "warn");
      }
      if (action.inactive.length > 0) {
        warns.push(
          `${count(action.inactive.length, "published action")} ${verb(
            action.inactive.length,
          )} inactive: ${listing(action.inactive.map(labelOf))}.`,
        );
        add(action.inactive, ACTION_TABLE, "action-inactive", labelOf, "warn");
      }
      if (flow.unknownStatus.length > 0) {
        warns.push(
          `${count(flow.unknownStatus.length, "flow")} returned an empty or unknown status (not draft or published), so ${verb(
            flow.unknownStatus.length,
            "it",
            "they",
          )} could not be verified: ${listing(flow.unknownStatus.map(flowLabel))}.`,
        );
        add(
          flow.unknownStatus,
          FLOW_TABLE,
          "flow-status-unverified",
          flowLabel,
          "warn",
        );
      }
      if (action.unknownStatus.length > 0) {
        warns.push(
          `${count(action.unknownStatus.length, "action")} returned an empty or unknown state (not draft or published), so ${verb(
            action.unknownStatus.length,
            "it",
            "they",
          )} could not be verified: ${listing(action.unknownStatus.map(labelOf))}.`,
        );
        add(
          action.unknownStatus,
          ACTION_TABLE,
          "action-state-unverified",
          labelOf,
          "warn",
        );
      }
      const unknownActive = [
        ...flow.unknownActive.map(flowLabel),
        ...action.unknownActive.map(labelOf),
      ];
      if (unknownActive.length > 0) {
        warns.push(
          `${count(unknownActive.length, "published flow or action", "published flows or actions")} returned no readable active flag, so ${verb(
            unknownActive.length,
            "it",
            "they",
          )} could not be verified: ${listing(unknownActive)}.`,
        );
        add(
          flow.unknownActive,
          FLOW_TABLE,
          "flow-active-unverified",
          flowLabel,
          "warn",
        );
        add(
          action.unknownActive,
          ACTION_TABLE,
          "action-active-unverified",
          labelOf,
          "warn",
        );
      }
      if (unknownRunAs.length > 0) {
        warns.push(
          `${count(unknownRunAs.length, "flow")} returned an empty or unknown run_as (not system or user), so whether ${verb(
            unknownRunAs.length,
            "it runs",
            "they run",
          )} as System could not be verified: ${listing(unknownRunAs.map(flowLabel))}.`,
        );
        add(
          unknownRunAs,
          FLOW_TABLE,
          "flow-run-as-unverified",
          flowLabel,
          "warn",
        );
      }
      const ambiguous = reads
        .filter(
          (r) =>
            r.meta.rows.length === 0 && triageZeroRead(r.meta) === "ambiguous",
        )
        .map((r) => r.table);
      if (ambiguous.length > 0) {
        warns.push(
          `The ${ambiguous.join(" and ")} read${
            ambiguous.length === 1 ? "" : "s"
          } returned no rows and no pre-trim count — "none" cannot be told from "no access", so ${
            ambiguous.length === 1 ? "that table" : "those tables"
          } could not be verified.`,
        );
      }

      if (fails.length > 0 || warns.length > 0) {
        return withFindings(
          result(
            fails.length > 0 ? "fail" : "warn",
            [...fails, ...warns].join(" "),
          ),
          findings,
        );
      }
      return result(
        "pass",
        `${count(flow.published, "flow")} and ${count(
          action.published,
          "action",
        )} in scope "${scope}" are published and active, none runs as System.`,
      );
    } catch (err) {
      return errorResult(NAME, "flows and actions", err);
    }
  },
};
