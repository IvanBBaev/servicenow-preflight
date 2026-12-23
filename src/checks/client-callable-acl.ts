import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { and, eq, isSafeIdentifier, resolveScope } from "../http/query.js";
import {
  errorResult,
  fetchNamedAcls,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "client-callable-acl";

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** One client-callable Script Include and the names its execute ACL may use. */
interface ClientCallableSi {
  /** Display handle for messages: the SI name, falling back to api_name/sys_id. */
  label: string;
  /**
   * The charset-safe candidate ACL names (`name` and `api_name`, deduped).
   * Empty when neither survives validation — that SI cannot be verified.
   */
  candidates: string[];
  /** The `sys_script_include` record, for its finding. */
  row: Record<string, unknown>;
}

/**
 * Certification rule 1.2 (`ci/certification/CHECKLIST.md`) — one of the most
 * systemic findings: every Script Include with **Client callable = true** must
 * be gated by an active
 * `client_callable_script_include` ACL (operation `execute`). Client-callable
 * means reachable from the browser via GlideAjax; without the execute ACL any
 * logged-in user can invoke it.
 *
 * This check verifies the ACL **exists and is active** for every active
 * client-callable Script Include in the target scope, matching the ACL `name`
 * against the SI's `name` and `api_name` (case-insensitive). Whether that ACL
 * is properly role/condition/script-gated is `acl-role-sanity`'s job — an
 * ungated execute ACL already warns there.
 *
 * - **fail** — an SI has no matching active execute ACL (or only an inactive
 *   one), an SI's name cannot be safely queried, or either read was
 *   security-trimmed (a partially visible table cannot clear the gate).
 * - **warn** — the scope is unset, or a zero-row read could not be
 *   distinguished from missing read access.
 * - **pass** — every active client-callable SI in scope has an active execute
 *   ACL, or the instance itself reports the scope ships none.
 */
export const clientCallableAcl: Check = {
  name: NAME,
  description:
    "Every client-callable Script Include is gated by an active execute ACL.",
  meta: {
    requires: "scope",
    rule: "1.2",
    severity: "blocker",
    cwe: [862],
    tables: ["sys_script_include", "sys_security_acl"],
    remediation:
      "Create an active execute ACL of type client_callable_script_include named for each client-callable Script Include and bind it to an app role, or turn off Client callable on includes that the browser never calls.",
    verdicts: {
      pass: "Every client-callable Script Include is gated, or the scope ships none.",
      warn: "No scope set, an unverifiable include name, or an ambiguous zero-row read.",
      fail: "A Script Include lacks an active execute ACL, or the ACL read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(
        result,
        "scope",
        "the client-callable Script Include ACL gate",
      );
    }

    try {
      const resolvedScope = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every SI in the scope.
      const meta = await ctx.http.table("sys_script_include").queryWithMeta({
        sysparm_query: and(
          resolvedScope.clause,
          eq("client_callable", "true"),
          eq("active", "true"),
        ),
        sysparm_fields: "sys_id,name,api_name",
      });

      if (meta.rows.length === 0) {
        switch (triageZeroRead(meta)) {
          case "trimmed":
            return result(
              "fail",
              `Cannot inspect client-callable Script Includes in scope "${scope}": ${
                meta.totalCount ?? "some"
              } match but 0 are visible — the account is security-trimmed. Grant it read access to sys_script_include; a zero-row read is not proof of safety.`,
            );
          case "empty":
            return result(
              "pass",
              `No active client-callable Script Includes in scope "${scope}" — nothing to gate.`,
            );
          case "ambiguous":
            return result(
              "warn",
              `No client-callable Script Includes visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read sys_script_include. Cannot confirm the execute-ACL gate.`,
            );
        }
      }

      // Collect each SI's queryable ACL-name candidates. A name outside the
      // safe encoded-query charset cannot be looked up (the builder would
      // rightly refuse it), so that SI is unverifiable — reported, not skipped.
      const sis: ClientCallableSi[] = meta.rows.map((row) => {
        const name = str(row, "name");
        const apiName = str(row, "api_name");
        const label = name || apiName || str(row, "sys_id") || "(unnamed)";
        const candidates = [...new Set([name, apiName])].filter((n) =>
          isSafeIdentifier(n),
        );
        return { label, candidates, row };
      });

      const unverifiable = sis.filter((si) => si.candidates.length === 0);
      const allCandidates = [...new Set(sis.flatMap((si) => si.candidates))];
      const acls = await fetchNamedAcls(
        ctx.http,
        "client_callable_script_include",
        "execute",
        allCandidates,
        resolvedScope,
      );

      const covered = (si: ClientCallableSi): boolean =>
        si.candidates.some((n) => acls.names.has(n.toLowerCase()));
      const foreignOnly = (si: ClientCallableSi): boolean =>
        si.candidates.some((n) => acls.foreignNames.has(n.toLowerCase()));
      const inactiveOnly = (si: ClientCallableSi): boolean =>
        si.candidates.some((n) => acls.inactiveNames.has(n.toLowerCase()));

      const missing: string[] = [];
      const foreign: string[] = [];
      const inactive: string[] = [];
      const finding = (si: ClientCallableSi, kind: string): Finding =>
        rowFinding(NAME, "sys_script_include", si.row, kind, () => si.label);
      const findings: Finding[] = unverifiable.map((si) =>
        finding(si, "unverifiable"),
      );
      for (const si of sis) {
        if (si.candidates.length === 0 || covered(si)) continue;
        // An ACL that only lives in another scope does not ship with the app:
        // on the target instance the include is ungated (ACL-2).
        if (foreignOnly(si)) {
          foreign.push(si.label);
          findings.push(finding(si, "acl-foreign:execute"));
          continue;
        }
        const off = inactiveOnly(si);
        if (off) inactive.push(si.label);
        else missing.push(si.label);
        findings.push(
          finding(si, off ? "acl-inactive:execute" : "acl-missing:execute"),
        );
      }

      // Concrete findings outrank the trimmed-read verdict: they are already
      // actionable, and the message still flags the incomplete view.
      if (
        missing.length > 0 ||
        foreign.length > 0 ||
        inactive.length > 0 ||
        unverifiable.length > 0
      ) {
        const parts: string[] = [];
        if (missing.length > 0) {
          parts.push(
            `${missing.length} client-callable Script Include(s) have no execute ACL — any logged-in user can invoke them via GlideAjax: ${missing.join(", ")}`,
          );
        }
        if (foreign.length > 0) {
          parts.push(
            `${foreign.length} have an execute ACL that exists but does not ship (it lives in another scope, not "${scope}"): ${foreign.join(", ")}`,
          );
        }
        if (inactive.length > 0) {
          parts.push(
            `${inactive.length} are gated only by an INACTIVE execute ACL (an off gate is no gate): ${inactive.join(", ")}`,
          );
        }
        if (unverifiable.length > 0) {
          parts.push(
            `${unverifiable.length} could not be verified (name is not safely queryable): ${unverifiable
              .map((si) => si.label)
              .join(", ")}`,
          );
        }
        const trimmedNote =
          meta.securityTrimmed || acls.trimmed
            ? " (Note: the read was security-trimmed, so this list may be incomplete.)"
            : "";
        return withFindings(
          result("fail", parts.join("; ") + "." + trimmedNote),
          findings,
        );
      }

      // The SIs this account cannot see are exactly the ones this gate cannot
      // clear — a partially trimmed read never passes (same for the ACL side).
      if (meta.securityTrimmed || acls.trimmed) {
        return result(
          "fail",
          `Cannot fully inspect the client-callable Script Include ACL gate in scope "${scope}" — the ${
            meta.securityTrimmed ? "sys_script_include" : "sys_security_acl"
          } read was security-trimmed. Grant the account read access; the rows it cannot see are the ones this gate cannot clear.`,
        );
      }

      return result(
        "pass",
        `All ${sis.length} active client-callable Script Include(s) in scope "${scope}" are gated by an active execute ACL.`,
      );
    } catch (err) {
      return errorResult(NAME, "client-callable Script Include ACLs", err);
    }
  },
};
