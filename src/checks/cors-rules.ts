import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { skipForInput } from "./needs-input.js";
import {
  and,
  chunk,
  eq,
  inClause,
  isSafeIdentifier,
  resolveScope,
} from "../http/query.js";
import type { TableQueryResult } from "../http/client.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "cors-rules";

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** Display handle for a CORS rule in messages — never the domain value. */
function ruleLabel(row: Record<string, unknown>): string {
  return str(row, "name") || str(row, "sys_id") || "(unnamed)";
}

/**
 * Registrable suffixes under which anyone can own a name: a second-level
 * country registry (`co.uk`, `com.au`, …) or a shared hosting domain where
 * every tenant gets a sub-domain. A wildcard over one of these trusts sites of
 * unrelated owners, so it is judged like `*.com` (ACL-19). A curated subset of
 * the Public Suffix List, not the whole list.
 */
const SECOND_LEVEL_REGISTRY =
  /^(?:co|com|net|org|gov|edu|ac|or|ne|go|gob|mil|ltd|plc|sch)\.[a-z]{2}$/;
const SHARED_HOSTING_SUFFIXES: ReadonlySet<string> = new Set([
  "github.io",
  "gitlab.io",
  "herokuapp.com",
  "netlify.app",
  "vercel.app",
  "pages.dev",
  "workers.dev",
  "web.app",
  "firebaseapp.com",
  "appspot.com",
  "azurewebsites.net",
  "cloudfront.net",
  "amazonaws.com",
  "blogspot.com",
  "onrender.com",
  "ngrok.io",
  "ngrok-free.app",
  "fly.dev",
  "surge.sh",
  "service-now.com",
  "servicenowservices.com",
]);

/** Whether `suffix` is a public suffix this check knows (see above). */
function isPublicSuffix(suffix: string): boolean {
  const s = suffix.toLowerCase();
  return SECOND_LEVEL_REGISTRY.test(s) || SHARED_HOSTING_SUFFIXES.has(s);
}

/** How permissive one CORS rule's origin is. */
export type CorsOriginVerdict = "wildcard" | "wildcard-subdomain" | "exact";

/**
 * Classify a `sys_cors_rule.domain` value. An optional scheme (`https://`) and
 * trailing slashes are ignored, so `https://*` is judged like `*`.
 *
 * - `"wildcard"` — empty, `*`, a wildcard over a bare top-level label
 *   (`*.com`, `*com`), or over a public suffix (`*.co.uk`, `*.github.io`):
 *   any site, or any tenant of a shared host, can call the app's REST APIs.
 * - `"wildcard-subdomain"` — a `*` anywhere else (`*.example.com`): every
 *   sub-domain of one owner is trusted.
 * - `"exact"` — a fully named origin.
 */
export function classifyCorsDomain(domain: string): CorsOriginVerdict {
  const origin = domain
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/+$/, "");
  if (origin === "" || /^\*\.?[^.]*$/.test(origin)) return "wildcard";
  const over = /^\*\.?(.+)$/.exec(origin)?.[1];
  if (over !== undefined && isPublicSuffix(over)) return "wildcard";
  if (origin.includes("*")) return "wildcard-subdomain";
  return "exact";
}

/**
 * Certification rule 2.7 (`ci/certification/CHECKLIST.md`) — High: a CORS rule
 * must name an exact origin. A wildcard origin lets any web site call the app's
 * REST APIs from a signed-in user's browser.
 *
 * The check inspects every active `sys_cors_rule` in the target scope, plus
 * every active rule in any scope (a global one included) whose `rest_api`
 * belongs to the app — such a rule opens the app's API even though the app
 * does not ship it (ACL-19). `rest_api` is a plain string holding a
 * `sys_ws_definition` sys_id, not a reference, so it cannot be dot-walked: the
 * app's APIs are read first and the rules are matched by id (GA-2):
 *
 * - **fail** — a rule's domain is empty, `*`, or a wildcard over a bare
 *   top-level label (`*.com`) or a public suffix (`*.co.uk`, `*.github.io`);
 *   or a read was security-trimmed (a partially visible table cannot clear
 *   the gate).
 * - **warn** — a rule uses a wildcard sub-domain (`*.example.com`), the scope
 *   is unset, or a zero-row read could not be distinguished from missing read
 *   access.
 * - **pass** — every active rule names an exact origin, or the instance itself
 *   reports the scope ships none.
 *
 * Messages name rules only: the domain value is never echoed (TM-1).
 */
export const corsRules: Check = {
  name: NAME,
  description: "CORS rules name an exact origin (no wildcard).",
  meta: {
    requires: "scope",
    summary:
      "Active CORS rules in scope or on the app's REST APIs name an exact origin — never `*`, a bare-TLD or a public-suffix wildcard.",
    rule: "2.7",
    severity: "blocker",
    cwe: [942],
    tables: ["sys_cors_rule", "sys_ws_definition"],
    remediation:
      "Set each CORS rule's Domain to the fully-qualified origin that calls the API (e.g. https://app.customer.example.com) instead of * or a wildcard; ship one rule per trusted origin.",
    verdicts: {
      pass: "Every active CORS rule names an exact origin, or the scope ships none.",
      warn: "A rule uses a wildcard sub-domain, no scope set, or an ambiguous read.",
      fail: "A rule allows any origin (*, empty, *.tld or a public suffix), or a read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the CORS origin gate");
    }

    try {
      const resolvedScope = await resolveScope(ctx, scope);
      const fields = "sys_id,name,domain,rest_api,max_age,active";
      // No `sysparm_limit`: auto-pagination inspects every rule in the scope.
      const own = await ctx.http.table("sys_cors_rule").queryWithMeta({
        sysparm_query: and(resolvedScope.clause, eq("active", "true")),
        sysparm_fields: fields,
      });
      // Rules from any scope that point at one of the app's REST APIs.
      const apis = await ctx.http.table("sys_ws_definition").queryWithMeta({
        sysparm_query: resolvedScope.clause,
        sysparm_fields: "sys_id",
      });
      const apiIds = apis.rows
        .map((row) => str(row, "sys_id"))
        .filter((id) => isSafeIdentifier(id));
      const reads: TableQueryResult[] = [own];
      for (const ids of chunk(apiIds)) {
        reads.push(
          await ctx.http.table("sys_cors_rule").queryWithMeta({
            sysparm_query: and(inClause("rest_api", ids), eq("active", "true")),
            sysparm_fields: fields,
          }),
        );
      }
      const seen = new Set<string>();
      const rows = reads
        .flatMap((r) => r.rows)
        .filter((row) => {
          const id = str(row, "sys_id");
          if (id === "") return true;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
      // An API this account cannot see may carry a rule nobody looked for.
      const trimmedTables = [
        ...(reads.some((r) => r.securityTrimmed) ? ["sys_cors_rule"] : []),
        ...(apis.securityTrimmed ? ["sys_ws_definition"] : []),
      ];
      const anyTrimmed = trimmedTables.length > 0;
      const unreadable = trimmedTables.join(" and ");

      if (rows.length === 0) {
        const triage = reads.map(triageZeroRead);
        if (apis.rows.length === 0) triage.push(triageZeroRead(apis));
        if (apis.securityTrimmed && !triage.includes("trimmed")) {
          triage.push("trimmed");
        }
        if (triage.includes("trimmed")) {
          const hidden = reads.find((r) => r.securityTrimmed);
          const detail = hidden
            ? `${hidden.totalCount ?? "some"} match but 0 are visible`
            : "some of the app's REST APIs are hidden";
          return result(
            "fail",
            `Cannot inspect CORS rules in scope "${scope}": ${detail} — the account is security-trimmed. Grant it read access to ${unreadable}; a zero-row read is not proof of safety.`,
          );
        }
        if (triage.every((t) => t === "empty")) {
          return result(
            "pass",
            `The app ships no CORS rules in scope "${scope}" and no rule targets its REST APIs — nothing to check.`,
          );
        }
        return result(
          "warn",
          `No CORS rules visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read sys_cors_rule or sys_ws_definition. Cannot confirm the CORS origin gate.`,
        );
      }

      const wildcard: string[] = [];
      const subdomain: string[] = [];
      const findings: Finding[] = [];
      for (const row of rows) {
        const verdict = classifyCorsDomain(str(row, "domain"));
        if (verdict === "wildcard") {
          wildcard.push(ruleLabel(row));
          findings.push(
            rowFinding(NAME, "sys_cors_rule", row, "wildcard-origin"),
          );
        } else if (verdict === "wildcard-subdomain") {
          subdomain.push(ruleLabel(row));
          const finding = rowFinding(
            NAME,
            "sys_cors_rule",
            row,
            "wildcard-subdomain",
          );
          // Advisory even when a wildcard origin fails the row.
          finding.status = "warn";
          findings.push(finding);
        }
      }
      const done = (status: CheckStatus, message: string): CheckResult =>
        withFindings(result(status, message), findings);

      const trimmedNote = anyTrimmed
        ? " (Note: the read was security-trimmed, so this list may be incomplete.)"
        : "";
      if (wildcard.length > 0) {
        return done(
          "fail",
          `${wildcard.length} CORS rule(s) allow a wildcard origin: ${wildcard.join(", ")}. Name the exact origin that calls the API.` +
            trimmedNote,
        );
      }

      // The rules this account cannot see are exactly the ones this gate
      // cannot clear — a partially trimmed read never passes.
      if (anyTrimmed) {
        return done(
          "fail",
          `Cannot fully inspect CORS rules in scope "${scope}" — the ${unreadable} read was security-trimmed. Grant the account read access; the rules it cannot see are the ones this gate cannot clear.`,
        );
      }

      // An empty read without a count proves nothing, whatever the other reads
      // returned: it must not hide behind their rows.
      const unproven = [
        ...(reads.some(
          (r) => r.rows.length === 0 && triageZeroRead(r) === "ambiguous",
        )
          ? ["sys_cors_rule"]
          : []),
        ...(apis.rows.length === 0 && triageZeroRead(apis) === "ambiguous"
          ? ["sys_ws_definition"]
          : []),
      ];
      const unprovenNote =
        unproven.length > 0
          ? ` A read of ${unproven.join(" and ")} came back empty without a pre-trim count — either there is nothing to read, or the account cannot read it. Cannot confirm the CORS origin gate.`
          : "";

      if (subdomain.length > 0) {
        return done(
          "warn",
          `${subdomain.length} CORS rule(s) use a wildcard sub-domain: ${subdomain.join(", ")}. Prefer one rule per exact origin.${unprovenNote}`,
        );
      }

      if (unproven.length > 0) {
        return result(
          "warn",
          `Every visible CORS rule names an exact origin (${rows.length} rule(s)), but not every read is proven complete.${unprovenNote}`,
        );
      }

      return result(
        "pass",
        `Every in-scope CORS rule, and every rule on the app's REST APIs, names an exact origin (${rows.length} rule(s)).`,
      );
    } catch (err) {
      return errorResult(NAME, "CORS rules", err);
    }
  },
};
