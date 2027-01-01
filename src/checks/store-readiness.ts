import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { skipForInput } from "./needs-input.js";
import type { TableQueryResult } from "../http/client.js";
import { and, eq, resolveScope } from "../http/query.js";
import {
  errorResult,
  str,
  subjectFinding,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "store-readiness";
const MODULE_TABLE = "sys_app_module";
const PAGE_TABLE = "sys_ui_page";

/** One Store certification requirement this check looks for. */
interface Requirement {
  rule: string;
  /** What is missing, with its article, as the message names it. */
  what: string;
  /** The finding kind when it is missing. */
  kind: string;
  /** Matched against module titles and UI page names, case-insensitively. */
  pattern: RegExp;
}

const REQUIREMENTS: readonly Requirement[] = [
  {
    rule: "7.1",
    what: "a privacy policy",
    kind: "missing-privacy-policy",
    pattern: /privacy/i,
  },
  {
    rule: "7.2",
    what: "contact support",
    kind: "missing-contact-support",
    pattern: /support|contact/i,
  },
  {
    rule: "7.3",
    what: "an accessibility statement",
    kind: "missing-accessibility-statement",
    pattern: /accessib/i,
  },
];

type Row = Record<string, unknown>;

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `items` as "a, b or c". */
function either(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/**
 * Certification rules 7.1, 7.2 and 7.3 (`ci/certification/CHECKLIST.md`), new
 * in the 2026 Store requirements: an app ships an in-app privacy policy, a
 * contact support page and an accessibility statement. The check looks for
 * them before submission.
 *
 * It reads the active navigator modules (`sys_app_module`, by `title`) and the
 * UI pages (`sys_ui_page`, by `name`) in the target scope and matches the
 * names case-insensitively: `privacy` (7.1), `support` or `contact` (7.2) and
 * `accessib` (7.3). Separators (`link_type` `SEPARATOR`) are headings and do
 * not count. A name match is a heuristic, so the check is advisory. A
 * module or page whose title or name was not returned cannot match, and a
 * requirement is never assumed met.
 *
 * Rule 7.5 (app-specific ACLs over "Scripted REST External Default") is not
 * repeated here: `rest-endpoint-security` already warns on every resource
 * that no gated REST_Endpoint ACL of the app backs.
 *
 * - **warn** — a requirement has no matching module or UI page; a read was
 *   security-trimmed or returned no rows and no pre-trim count while a
 *   requirement is unmet; no scope set.
 * - **pass** — every requirement has a matching module or UI page in scope.
 *
 * Messages carry the rule ids and counts — never titles or page content.
 */
export const storeReadiness: Check = {
  name: NAME,
  description:
    "The app ships a privacy policy, a contact support page and an accessibility statement (Store rules 7.1–7.3).",
  meta: {
    requires: "scope",
    summary:
      "An active module or a UI page in scope names a privacy policy (7.1), contact support (7.2) and an accessibility statement (7.3), as the 2026 Store certification requires; 7.5 (app-specific REST ACLs) is checked by rest-endpoint-security. Advisory — never fails.",
    rule: "7.1",
    severity: "advisory",
    tables: [MODULE_TABLE, PAGE_TABLE],
    remediation:
      "Add an in-app module or UI page for each missing piece before submitting to the Store: a privacy policy stating what data is collected and whether it leaves ServiceNow (7.1), support contact details (7.2) and the accessibility standards the app follows (7.3). Put the word privacy, support or contact, or accessibility in its title.",
    verdicts: {
      pass: "A module or UI page in scope names a privacy policy, contact support and an accessibility statement.",
      warn: "A privacy policy, contact support or accessibility module or page is missing, a read was trimmed or ambiguous, or no scope set.",
      fail: "Never — Store readiness stays advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the Store readiness check");
    }

    try {
      const resolvedScope = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every record in scope.
      const read = async (
        table: string,
        query: string,
        fields: string,
      ): Promise<{ table: string; meta: TableQueryResult }> => ({
        table,
        meta: await ctx.http.table(table).queryWithMeta({
          sysparm_query: query,
          sysparm_fields: fields,
        }),
      });
      const modules = await read(
        MODULE_TABLE,
        and(resolvedScope.clause, eq("active", "true")),
        "sys_id,title,link_type",
      );
      const pages = await read(PAGE_TABLE, resolvedScope.clause, "sys_id,name");
      const reads = [modules, pages];

      const names: string[] = [];
      const collect = (rows: readonly Row[], field: string): number => {
        let unread = 0;
        for (const row of rows) {
          const value = str(row, field);
          if (value === "") unread += 1;
          else names.push(value);
        }
        return unread;
      };
      // A separator is a heading in the navigator: it opens nothing.
      const unreadModules = collect(
        modules.meta.rows.filter(
          (row) => str(row, "link_type").toUpperCase() !== "SEPARATOR",
        ),
        "title",
      );
      const unreadPages = collect(pages.meta.rows, "name");

      const missing = REQUIREMENTS.filter(
        (req) => !names.some((name) => req.pattern.test(name)),
      );
      if (missing.length === 0) {
        return result(
          "pass",
          `Privacy policy (7.1), contact support (7.2) and accessibility statement (7.3) modules or UI pages found in scope "${scope}".`,
        );
      }

      const summary = `Store readiness: no active module or UI page in scope "${scope}" names ${either(
        missing.map((req) => `${req.what} (${req.rule})`),
      )}.`;
      const caveats: string[] = [];
      const trimmed = reads
        .filter((r) => r.meta.securityTrimmed)
        .map((r) => r.table);
      if (trimmed.length > 0) {
        caveats.push(
          `The ${trimmed.join(" and ")} read${
            trimmed.length === 1 ? " was" : "s were"
          } security-trimmed, so a matching record may be hidden — grant the account read access to ${trimmed.join(
            " and ",
          )}.`,
        );
      }
      const ambiguous = reads
        .filter(
          (r) =>
            r.meta.rows.length === 0 && triageZeroRead(r.meta) === "ambiguous",
        )
        .map((r) => r.table);
      if (ambiguous.length > 0) {
        caveats.push(
          `The ${ambiguous.join(" and ")} read${
            ambiguous.length === 1 ? "" : "s"
          } returned no rows and no pre-trim count — "none" cannot be told from "no access".`,
        );
      }
      const unread: string[] = [];
      if (unreadModules > 0) {
        unread.push(`${count(unreadModules, "module")} with no readable title`);
      }
      if (unreadPages > 0) {
        unread.push(`${count(unreadPages, "UI page")} with no readable name`);
      }
      if (unread.length > 0) {
        caveats.push(
          `${unread.join(" and ")} could not be matched, so ${
            unreadModules + unreadPages === 1 ? "it" : "they"
          } may be the missing piece.`,
        );
      }
      // Per-finding reports omit the check message when a finding carries its
      // verdict. Keep the limits of the read with each missing requirement.
      const detail = caveats.length > 0 ? `. ${caveats.join(" ")}` : "";
      const findings: Finding[] = missing.map((req) =>
        subjectFinding(
          NAME,
          `app:${scope}`,
          scope,
          req.kind,
          `${scope}: no active module or UI page names ${req.what} (${req.rule})${detail}`,
        ),
      );
      for (const finding of findings) finding.status = "warn";
      return withFindings(
        result("warn", [summary, ...caveats].join(" ")),
        findings,
      );
    } catch (err) {
      return errorResult(NAME, "Store readiness modules and UI pages", err);
    }
  },
};
