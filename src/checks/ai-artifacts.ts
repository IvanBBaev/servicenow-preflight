import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { skipForInput, unexamined } from "./needs-input.js";
import type { SnClient, TableQueryResult } from "../http/client.js";
import {
  and,
  chunk,
  eq,
  inClause,
  isSafeIdentifier,
  resolveScope,
} from "../http/query.js";
import {
  ACL_SCOPE_FIELDS,
  aclInScope,
  aclOperation,
  errorResult,
  isMissingTable,
  isTruthy,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "ai-artifacts";
const AGENT_TABLE = "sn_aia_agent";
const CONFIG_TABLE = "sn_aia_agent_config";
const TOOL_LINK_TABLE = "sn_aia_agent_tool_m2m";
const ACL_TABLE = "sys_security_acl";

const AGENT_FIELDS = "sys_id,name,internal_name";
const CONFIG_FIELDS = "sys_id,agent,active,run_as_user,agent_descriptor";
const TOOL_LINK_FIELDS = "sys_id,agent,active,tool,tool.type";
const ACL_FIELDS = `sys_id,name,operation,operation.name,active,${ACL_SCOPE_FIELDS}`;

/**
 * The `sys_security_type` of an AI agent's invocation ACL (`gen_ai_agent`).
 * `sys_security_acl.type` references it, so the Table API returns this
 * sys_id; the record ships with the AI Agents plugin.
 */
const AGENT_ACL_TYPE = "fc55e9f79f8222109570e67e8a0a1c34";

/** The operation an invocation ACL gates. */
const EXECUTE = "execute";

/** `sn_aia_agent_config.agent_descriptor` of an agent a build agent made. */
const BUILD_AGENT = "created_by_build_agent";

/** `sn_aia_tool.type` of a tool that runs a server script. */
const SCRIPT_TOOL = "script";

/** At most this many agents are named per message part; findings carry all. */
const LISTED = 20;

type Row = Record<string, unknown>;

/** One table read: its rows, and whether any chunk was trimmed or ambiguous. */
interface Read {
  table: string;
  rows: Row[];
  trimmed: boolean;
  /**
   * No rows came back, for the read or one of its chunks, and no pre-trim
   * count proved there are none.
   */
  ambiguous: boolean;
  /** Rows that came back without the field they were matched on. */
  unattributed?: number;
}

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** The singular or plural form of a verb (or any word pair) for `n`. */
function verb(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** The first {@link LISTED} entries, then how many more. */
function listing(entries: readonly string[]): string {
  const shown = entries.slice(0, LISTED).join(", ");
  const rest = entries.length - LISTED;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** An agent's name, else its sys_id. */
function labelOf(row: Row): string {
  return str(row, "name") || str(row, "sys_id") || "(unnamed)";
}

/** An explicit `true` / `false`, else `undefined` (empty or unreadable). */
function flag(row: Row, field: string): boolean | undefined {
  const value = str(row, field).toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

/** Whether a read returned `field` at all (a stripped column is absent). */
function returned(row: Row, field: string): boolean {
  return field in row;
}

/**
 * Rows of `table` whose `field` is one of `ids`, in IN-clause chunks. A row
 * whose `field` is not one of `ids` is dropped; one whose `field` was not
 * returned is counted as unattributed.
 */
async function readByField(
  http: SnClient,
  table: string,
  field: string,
  ids: readonly string[],
  fields: string,
): Promise<Read> {
  const wanted = new Set(ids);
  const out: Read = { table, rows: [], trimmed: false, ambiguous: false };
  let unattributed = 0;
  for (const batch of chunk([...wanted])) {
    // No `sysparm_limit`: the client auto-paginates.
    const meta = await http.table(table).queryWithMeta({
      sysparm_query: inClause(field, batch),
      sysparm_fields: fields,
    });
    out.trimmed = out.trimmed || meta.securityTrimmed;
    if (meta.rows.length === 0 && triageZeroRead(meta) === "ambiguous") {
      out.ambiguous = true;
    }
    for (const row of meta.rows) {
      const key = str(row, field);
      if (wanted.has(key)) out.rows.push(row);
      else if (key === "") unattributed += 1;
    }
  }
  out.unattributed = unattributed;
  return out;
}

/** `rows` grouped by their `field` value. */
function groupBy(rows: readonly Row[], field: string): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const row of rows) {
    const key = str(row, field);
    const list = out.get(key);
    if (list) list.push(row);
    else out.set(key, [row]);
  }
  return out;
}

/**
 * Basic AI governance for apps that ship AI Agents (`sn_aia_agent`): who may
 * invoke each agent, whose identity it acts with, which tools run code, and
 * which agents a build agent generated.
 *
 * The check reads the agents in the target scope, their configuration
 * (`sn_aia_agent_config`: `active`, `run_as_user`, `agent_descriptor`), their
 * tool links (`sn_aia_agent_tool_m2m` with the tool's `type`), and the
 * invocation ACLs in scope: `sys_security_acl` rows of the AI agent type
 * (`gen_ai_agent`) gating `execute`, named after the agent's `internal_name`.
 *
 * When the instance answers that `sn_aia_agent` does not exist (the AI
 * Agents plugin is not installed) the check passes as a skip. Only
 * ServiceNow's own missing-table answer counts: an authentication or
 * permission failure, or a 404 from a proxy, is an `error` row.
 *
 * - **warn** — an agent that is not switched off has no active `execute`
 *   invocation ACL of the app; an agent runs as a fixed user
 *   (`run_as_user` set: it acts with that user's rights, not the caller's);
 *   an agent was generated by a build agent (`agent_descriptor`
 *   `created_by_build_agent`: review it); an agent uses a script tool; a
 *   configuration, internal name or tool type that was not returned
 *   (unverified, never a pass); a security-trimmed or ambiguous read; no
 *   scope set.
 * - **pass** — every agent in scope clears all four, the scope ships no
 *   agents, or the AI Agents tables are not installed.
 *
 * `agent_descriptor` is not on every release. When configuration rows came
 * back and none of them carries the column, the release is taken not to have
 * it: build-agent origin is not checked, and the message says so (a pass
 * then claims only the other three). When some rows carry it and others do
 * not, the others stay unverified. A missing `run_as_user`, or an agent with
 * no configuration row, is always unverified.
 *
 * Messages carry agent names and counts — never instructions, scripts,
 * user ids or ACL names.
 */
export const aiArtifacts: Check = {
  name: NAME,
  description:
    "AI agents in scope have an invocation ACL, run as the caller, use no script tools and are not unreviewed build-agent output.",
  meta: {
    requires: "scope",
    summary:
      "Each AI agent in scope (sn_aia_agent) has an active execute ACL of the AI agent type named after it, does not run as a fixed user, uses no script tool and was not generated by a build agent (checked only on releases whose sn_aia_agent_config has agent_descriptor; otherwise the message says it was not checked). Skipped when the AI Agents plugin is not installed. Advisory — never fails.",
    severity: "advisory",
    tables: [AGENT_TABLE, CONFIG_TABLE, TOOL_LINK_TABLE, ACL_TABLE],
    // The AI Agents plugin provides these tables.
    optionalTables: [AGENT_TABLE, CONFIG_TABLE, TOOL_LINK_TABLE],
    remediation:
      "Give every AI agent an execute ACL (AI Agent Studio > Define security controls) bound to an app role, leave Run as user empty so the agent acts with the caller's rights unless a fixed identity is intended, review script tools and agents a build agent generated, and ship the ACLs with the app.",
    verdicts: {
      pass: "Every AI agent in scope has an invocation ACL, runs as the caller, uses no script tool and, where the release has agent_descriptor, is not build-agent output; or the scope ships none, or the plugin is not installed.",
      warn: "An agent lacks an invocation ACL, runs as a fixed user, uses a script tool, was generated by a build agent or could not be verified, a read was trimmed or ambiguous, or no scope set.",
      fail: "Never — AI governance findings stay advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the AI artifacts check");
    }

    try {
      const resolvedScope = await resolveScope(ctx, scope);
      let agentMeta: TableQueryResult;
      try {
        // No `sysparm_limit`: auto-pagination inspects every agent in scope.
        agentMeta = await ctx.http.table(AGENT_TABLE).queryWithMeta({
          sysparm_query: resolvedScope.clause,
          sysparm_fields: AGENT_FIELDS,
        });
      } catch (err) {
        // Only ServiceNow's own "no such table" answer; an auth failure
        // (SnAuthError) or a proxy 404 falls through to `errorResult`.
        if (isMissingTable(err)) {
          return unexamined(
            result(
              "pass",
              `AI Agent tables not installed on the instance (${AGENT_TABLE} not found) — skipped; nothing was read.`,
            ),
            "notApplicable",
          );
        }
        throw err;
      }

      const agents = agentMeta.rows;
      if (agents.length === 0) {
        switch (triageZeroRead(agentMeta)) {
          case "trimmed":
            return result(
              "warn",
              `Cannot inspect AI agents in scope "${scope}": ${
                agentMeta.totalCount ?? "some"
              } match but 0 are visible — the ${AGENT_TABLE} read was security-trimmed. Grant the account read access to ${AGENT_TABLE}.`,
            );
          case "empty":
            return result(
              "pass",
              `No AI agents in scope "${scope}" — nothing to check.`,
            );
          case "ambiguous":
            return result(
              "warn",
              `No AI agents visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read ${AGENT_TABLE}. Cannot confirm AI governance.`,
            );
        }
      }

      const ids = agents
        .map((row) => str(row, "sys_id"))
        .filter((id) => id !== "" && isSafeIdentifier(id));
      const configs = await readByField(
        ctx.http,
        CONFIG_TABLE,
        "agent",
        ids,
        CONFIG_FIELDS,
      );
      const links = await readByField(
        ctx.http,
        TOOL_LINK_TABLE,
        "agent",
        ids,
        TOOL_LINK_FIELDS,
      );
      const aclMeta = await ctx.http.table(ACL_TABLE).queryWithMeta({
        sysparm_query: and(resolvedScope.clause, eq("type", AGENT_ACL_TYPE)),
        sysparm_fields: ACL_FIELDS,
      });
      const acls: Read = {
        table: ACL_TABLE,
        rows: aclMeta.rows,
        trimmed: aclMeta.securityTrimmed,
        ambiguous:
          aclMeta.rows.length === 0 && triageZeroRead(aclMeta) === "ambiguous",
      };
      // Active execute ACLs that ship with the app, by lowercased name.
      const aclNames = new Set(
        acls.rows
          .filter(
            (acl) =>
              aclOperation(acl) === EXECUTE &&
              isTruthy(acl, "active") &&
              aclInScope(acl, resolvedScope),
          )
          .map((acl) => str(acl, "name").toLowerCase())
          .filter((name) => name !== ""),
      );

      // No configuration row returned `agent_descriptor`: this release does
      // not have the column, so build-agent origin is not checked (and said).
      const descriptorAbsent =
        configs.rows.length > 0 &&
        configs.rows.every((c) => !returned(c, "agent_descriptor"));
      const configsOf = groupBy(configs.rows, "agent");
      const linksOf = groupBy(links.rows, "agent");
      const noAcl: Row[] = [];
      const aclUnverified: Row[] = [];
      const fixedUser: Row[] = [];
      const buildAgent: Row[] = [];
      const scriptTools: Row[] = [];
      const configUnverified: Row[] = [];
      const toolUnverified: Row[] = [];
      let off = 0;
      for (const agent of agents) {
        const id = str(agent, "sys_id");
        const own = configsOf.get(id) ?? [];
        // Switched off only when every configuration says so; a missing or
        // unreadable flag counts as on (fail closed).
        const inactive =
          own.length > 0 && own.every((c) => flag(c, "active") === false);
        if (inactive) off += 1;

        if (own.some((c) => str(c, "run_as_user") !== "")) {
          fixedUser.push(agent);
        }
        if (
          own.some(
            (c) => str(c, "agent_descriptor").toLowerCase() === BUILD_AGENT,
          )
        ) {
          buildAgent.push(agent);
        }
        if (
          own.length === 0 ||
          own.some(
            (c) =>
              !returned(c, "run_as_user") ||
              (!descriptorAbsent && !returned(c, "agent_descriptor")),
          )
        ) {
          configUnverified.push(agent);
        }

        const tools = (linksOf.get(id) ?? []).filter(
          (link) => flag(link, "active") !== false,
        );
        const types = tools.map((link) => str(link, "tool.type").toLowerCase());
        if (types.includes(SCRIPT_TOOL)) scriptTools.push(agent);
        else if (types.includes("")) toolUnverified.push(agent);

        if (inactive) continue;
        const internal = str(agent, "internal_name").toLowerCase();
        if (internal === "") aclUnverified.push(agent);
        else if (!aclNames.has(internal)) noAcl.push(agent);
      }

      const warns: string[] = [];
      const findings: Finding[] = [];
      const report = (
        rows: readonly Row[],
        kind: string,
        message: (n: number) => string,
      ): void => {
        if (rows.length === 0) return;
        warns.push(`${message(rows.length)}: ${listing(rows.map(labelOf))}.`);
        for (const row of rows) {
          const finding = rowFinding(NAME, AGENT_TABLE, row, kind, labelOf);
          finding.status = "warn";
          findings.push(finding);
        }
      };
      report(
        noAcl,
        "no-invocation-acl",
        (n) =>
          `${count(n, "AI agent")} ${verb(n, "has", "have")} no active invocation ACL (gen_ai_agent, execute) in scope`,
      );
      report(
        fixedUser,
        "runs-as-fixed-user",
        (n) =>
          `${count(n, "AI agent")} run${verb(n, "s", "")} as a fixed user (Run as user is set), not as the caller`,
      );
      report(
        scriptTools,
        "script-tool",
        (n) =>
          `${count(n, "AI agent")} invoke${verb(n, "s", "")} a script tool`,
      );
      report(
        buildAgent,
        "created-by-build-agent",
        (n) =>
          `${count(n, "AI agent")} ${verb(n, "was", "were")} generated by a build agent — review ${verb(n, "it", "them")}`,
      );
      report(
        aclUnverified,
        "acl-unverified",
        (n) =>
          `${count(n, "AI agent")} returned no internal name, so ${verb(n, "its", "their")} invocation ACL could not be verified`,
      );
      report(
        configUnverified,
        "config-unverified",
        (n) =>
          `${count(n, "AI agent")} returned no readable configuration (${CONFIG_TABLE} run_as_user or agent_descriptor), so ${verb(n, "it", "they")} could not be fully verified`,
      );
      report(
        toolUnverified,
        "tool-type-unverified",
        (n) =>
          `${count(n, "AI agent")} ${verb(n, "has", "have")} a tool whose type was not returned, so script tools could not be ruled out`,
      );

      const reads: Read[] = [
        {
          table: AGENT_TABLE,
          rows: agents,
          trimmed: agentMeta.securityTrimmed,
          ambiguous: false,
        },
        configs,
        links,
        acls,
      ];
      const trimmed = reads.filter((r) => r.trimmed).map((r) => r.table);
      if (trimmed.length > 0) {
        warns.push(
          `The ${trimmed.join(" and ")} read${
            trimmed.length === 1 ? " was" : "s were"
          } security-trimmed — records this account cannot see were not checked. Grant it read access to ${trimmed.join(
            " and ",
          )}.`,
        );
      }
      const ambiguous = reads.filter((r) => r.ambiguous).map((r) => r.table);
      if (ambiguous.length > 0) {
        warns.push(
          `The ${ambiguous.join(" and ")} read${
            ambiguous.length === 1 ? "" : "s"
          } returned no rows and no pre-trim count — "none" cannot be told from "no access", so ${
            ambiguous.length === 1 ? "that table" : "those tables"
          } could not be verified.`,
        );
      }

      for (const { table, unattributed = 0 } of reads) {
        if (unattributed === 0) continue;
        warns.push(
          `${count(unattributed, `${table} row`)} returned no agent, so ${verb(unattributed, "it", "they")} could not be matched to an AI agent or verified.`,
        );
      }

      const descriptorNote = descriptorAbsent
        ? ` Build-agent origin was not checked: ${CONFIG_TABLE} returned no agent_descriptor column.`
        : "";
      if (warns.length > 0) {
        return withFindings(
          result("warn", warns.join(" ") + descriptorNote),
          findings,
        );
      }
      const offNote =
        off > 0
          ? ` (${count(off, "inactive agent")} not checked for an ACL)`
          : "";
      return result(
        "pass",
        descriptorAbsent
          ? `${count(agents.length, "AI agent")} in scope "${scope}" checked${offNote}: no governance gap — each has an invocation ACL, runs as the caller and uses no script tool.${descriptorNote}`
          : `${count(agents.length, "AI agent")} in scope "${scope}" checked${offNote}: no governance gap — each has an invocation ACL, runs as the caller, uses no script tool and is not build-agent output.`,
      );
    } catch (err) {
      return errorResult(NAME, "AI agents", err);
    }
  },
};
