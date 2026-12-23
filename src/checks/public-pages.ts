import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { o } from "../options/dsl.js";
import { skipForInput } from "./needs-input.js";
import { resolveScope } from "../http/query.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "public-pages";
const TABLE = "sys_public";

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** The page a `sys_public` row exposes, falling back to its sys_id. */
function label(row: Record<string, unknown>): string {
  return str(row, "page") || str(row, "sys_id") || "(unnamed)";
}

/**
 * Whether a `sys_public` row is switched off. Only an explicit `false` counts:
 * an empty or unrecognised value cannot be shown to be off, so the row is
 * treated as active (fail closed).
 */
function isInactive(row: Record<string, unknown>): boolean {
  const value = row.active;
  if (typeof value === "boolean") return !value;
  return typeof value === "string" && value.trim().toLowerCase() === "false";
}

/** Parsed `ctx.options.publicPages`. */
interface PublicPagesOptions {
  /** The allow-listed page names, trimmed. */
  allow: Set<string>;
  /** Problems with the option shape or values, phrased for a message. */
  notes: string[];
}

/**
 * Parse `ctx.options.publicPages` (`{ allow?: string[] }`). A malformed shape
 * allows nothing, and a non-string or empty entry is dropped; both are noted,
 * so a broken allow-list surfaces in the message and never widens the gate.
 */
function parseOptions(raw: unknown): PublicPagesOptions {
  const out: PublicPagesOptions = { allow: new Set(), notes: [] };
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    out.notes.push(
      "options.publicPages is malformed (expected { allow?: string[] }) and was ignored",
    );
    return out;
  }
  const allow = (raw as { allow?: unknown }).allow;
  if (allow === undefined) return out;
  if (!Array.isArray(allow)) {
    out.notes.push(
      "options.publicPages.allow is malformed (expected a list of page names) and was ignored",
    );
    return out;
  }
  let invalid = 0;
  for (const entry of allow) {
    if (typeof entry !== "string" || entry.trim() === "") {
      invalid += 1;
      continue;
    }
    out.allow.add(entry.trim());
  }
  if (invalid > 0) {
    out.notes.push(
      `${invalid} options.publicPages.allow entr${
        invalid === 1 ? "y is" : "ies are"
      } not a page name and ${invalid === 1 ? "was" : "were"} ignored`,
    );
  }
  return out;
}

/** `N active public page(s) …: a, b`. */
function listed(labels: readonly string[], state: string): string {
  return `${labels.length} active public page${
    labels.length === 1 ? " is" : "s are"
  } ${state}: ${labels.join(", ")}.`;
}

/**
 * Pages the app makes reachable without login. An active `sys_public` row
 * (Public Pages) lets an unauthenticated visitor open the UI page or
 * processor it names, so every one the app ships must be deliberate.
 * Deliberate ones are allow-listed by page name in
 * `options.publicPages.allow` (exact, case-sensitive match).
 *
 * - **fail** — an active row whose page is not allow-listed (a row with no
 *   page cannot be allow-listed), or the read was security-trimmed.
 * - **warn** — no scope, an ambiguous zero-row read, or a malformed
 *   `options.publicPages` while nothing else fails.
 * - **pass** — every row in scope is inactive or allow-listed, or the
 *   instance reports none.
 *
 * Messages carry page names, sys_ids and counts only.
 */
export const publicPages: Check = {
  name: NAME,
  description:
    "The app ships no active public page (sys_public) that is not allow-listed.",
  optionsSchema: o.object({
    publicPages: o.optional(
      o.object({
        allow: o.optional(
          o.array(o.string({ nonEmpty: true }), {
            description:
              "Page names (the sys_public page value) that may stay reachable without login.",
          }),
        ),
      }),
    ),
  }),
  meta: {
    requires: "scope",
    summary:
      "No active Public Pages record in scope makes a page or processor reachable without login, unless options.publicPages.allow lists it.",
    severity: "blocker",
    cwe: [306],
    tables: [TABLE],
    remediation:
      "Deactivate or delete each listed sys_public record so the page requires login, or, when the page must be public, add its page name to options.publicPages.allow.",
    verdicts: {
      pass: "Every public page in scope is inactive or allow-listed, or the scope ships none.",
      warn: "No scope, an ambiguous zero-row read, or a malformed options.publicPages.",
      fail: "An active public page is not allow-listed, or the read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the public pages check");
    }
    const options = parseOptions(ctx.options?.publicPages);
    const noteText =
      options.notes.length > 0 ? ` (${options.notes.join("; ")}.)` : "";

    try {
      const resolved = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every row in the scope.
      const meta = await ctx.http.table(TABLE).queryWithMeta({
        sysparm_query: resolved.clause,
        sysparm_fields: "sys_id,page,active",
      });

      if (meta.rows.length === 0) {
        switch (triageZeroRead(meta)) {
          case "trimmed":
            return result(
              "fail",
              `Cannot inspect the public pages in scope "${scope}": ${
                meta.totalCount ?? "some"
              } match but 0 are visible — the read was security-trimmed. Grant the account read access to ${TABLE}; a zero-row read is not proof that no page is public.${noteText}`,
            );
          case "empty":
            return result(
              options.notes.length > 0 ? "warn" : "pass",
              `No public pages in scope "${scope}" — nothing to check.${noteText}`,
            );
          case "ambiguous":
            return result(
              "warn",
              `No public pages visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read ${TABLE}.${noteText}`,
            );
        }
      }

      const exposed: string[] = [];
      const allowed: string[] = [];
      let inactive = 0;
      const findings: Finding[] = [];
      for (const row of meta.rows) {
        if (isInactive(row)) {
          inactive += 1;
          continue;
        }
        const page = str(row, "page");
        if (page !== "" && options.allow.has(page)) {
          allowed.push(page);
          continue;
        }
        exposed.push(label(row));
        findings.push(
          rowFinding(
            NAME,
            TABLE,
            row,
            page === "" ? "public-page:no-page" : "public-page",
            label,
          ),
        );
      }

      const done = (status: CheckStatus, message: string): CheckResult =>
        withFindings(result(status, message), findings);
      const allowedNote =
        allowed.length > 0 ? ` ${listed(allowed, "allow-listed")}` : "";
      const trimmedNote = meta.securityTrimmed
        ? " (Note: the read was security-trimmed, so this list may be incomplete.)"
        : "";

      if (exposed.length > 0) {
        return done(
          "fail",
          `${listed(exposed, `reachable without login in scope "${scope}"`)}${allowedNote}${trimmedNote}${noteText}`,
        );
      }

      if (meta.securityTrimmed) {
        return done(
          "fail",
          `Cannot fully inspect the public pages in scope "${scope}" — the ${TABLE} read was security-trimmed. The rows this account cannot see are the ones this gate cannot clear.${noteText}`,
        );
      }

      const summary = `No active public page in scope "${scope}" is outside the allow-list (${meta.rows.length} checked, ${inactive} inactive).${allowedNote}`;
      if (options.notes.length > 0) {
        return done("warn", `${summary}${noteText}`);
      }
      return done("pass", summary);
    } catch (err) {
      return errorResult(NAME, "public pages", err);
    }
  },
};
