import type { Check, CheckResult, CheckStatus } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { resolveScope } from "../http/query.js";
import { errorResult } from "./cert-common.js";
import { closingParen, methodCalls } from "./method-calls.js";
import {
  SERVER_SCRIPT_SOURCES,
  missingNote,
  optionalSourceTables,
  blindNote,
  describeHits,
  hitsToFindings,
  scanScripts,
  sourceTables,
  type BodyInspection,
  type LexedLines,
} from "./script-scan.js";

const NAME = "dynamic-encoded-query";

/** The argument is something other than one plain string literal. */
const DYNAMIC_ID = "dynamic-argument";
/** The argument list has no closing parenthesis the scan can find. */
const UNPARSED_ID = "unparsed-argument";

/**
 * One string literal in the code view: an opening quote, a blanked body and
 * the same closing quote. A second literal, an operator, an identifier or the
 * `${` of a template part leaves something else between the quotes.
 */
const ONE_LITERAL = /^(["'`])\s*\1$/;

/**
 * Body rule: every `.addEncodedQuery(` call whose argument list is not one
 * plain string literal, on the line that names the method. An argument list
 * that never closes is reported as {@link UNPARSED_ID}, never skipped.
 */
function dynamicArguments(lexed: LexedLines): BodyInspection {
  const { code, calls } = methodCalls(lexed, "addEncodedQuery");
  const hits: { line: number; patternId: string }[] = [];
  for (const call of calls) {
    const close = closingParen(code, call.open);
    if (close < 0) {
      hits.push({ line: call.line, patternId: UNPARSED_ID });
      continue;
    }
    const argument = code.slice(call.open + 1, close).trim();
    // No argument: nothing is passed, so nothing dynamic reaches the query.
    if (argument === "" || ONE_LITERAL.test(argument)) continue;
    hits.push({ line: call.line, patternId: DYNAMIC_ID });
  }
  return { hits };
}

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/**
 * Certification rule 2.5 (`ci/certification/CHECKLIST.md`) — Medium: never
 * build an encoded query from input. A value that reaches
 * `addEncodedQuery()` can add or remove conditions (`^OR…`, `^NQ…`), so the
 * query no longer returns what the script meant to read.
 *
 * Server sources (business rules, Script Includes, UI Action scripts,
 * scheduled jobs, scripted REST operations, transform maps and scripts) are
 * scanned for every call of an `addEncodedQuery` member: `x.addEncodedQuery(`,
 * `x?.addEncodedQuery(` and `x["addEncodedQuery"](`, also when the call or
 * its argument is split over lines. The argument list runs to the call's
 * closing parenthesis; brackets inside strings and comments do not count.
 *
 * - One string literal — single quotes, double quotes, or a template literal
 *   without a `${…}` part — is fine, and so is a call with no argument.
 * - Anything else is reported as `dynamic-argument`: a concatenation (also of
 *   two literals), a variable or property, a template literal with `${…}`, a
 *   function call, a conditional, a second argument, a literal in
 *   parentheses.
 * - An argument list whose closing parenthesis cannot be found (the script
 *   ends first, or a `]` / `}` closes a bracket it did not open) is reported
 *   as `unparsed-argument`: what the scan cannot read is not cleared.
 *
 * Each call is one finding, on the line that names the method. Messages name
 * the artifact, field and line, never the matched text.
 *
 * Known limits: the scan does not follow values, so a variable that only
 * ever holds a constant is reported, and so is an `addEncodedQuery` on an
 * object that is not a GlideRecord. Not seen: a method reached another way
 * (`gr.addEncodedQuery.call(gr, q)`), and an encoded query passed to another
 * API (the one-argument `addQuery(q)`, `GlideRecord.get`, `GlideFilter`).
 *
 * - **fail** — any script table read was security-trimmed (the scripts the
 *   account cannot see are the ones this check cannot clear). A call found
 *   next to it stays a `warn` finding.
 * - **warn** — a dynamic or unparsed argument was found, the scope is unset,
 *   a zero-row read was ambiguous, or a script could not be fully scanned.
 * - **pass** — every `addEncodedQuery()` call in the in-scope server scripts
 *   passes one string literal.
 */
export const dynamicEncodedQuery: Check = {
  name: NAME,
  description:
    "Every addEncodedQuery() call in a server script passes one plain string literal: no concatenation, variable, template part or function call. Advisory.",
  meta: {
    requires: "scope",
    rule: "2.5",
    severity: "advisory",
    cwe: [943],
    tables: sourceTables(SERVER_SCRIPT_SOURCES),
    // Service Portal widgets: an instance without the plugin has no table.
    optionalTables: optionalSourceTables(SERVER_SCRIPT_SOURCES),
    remediation:
      "Build the query with addQuery() and addOrCondition(), one call per term, so a value stays a value; where an encoded query must be assembled, validate each value against an allow-list before using it. Pass addEncodedQuery() one string literal.",
    verdicts: {
      pass: "Every addEncodedQuery() call in the in-scope server scripts passes one string literal, or the scope ships no script.",
      warn: "An addEncodedQuery() call whose argument is not one plain string literal (a concatenation, variable, template literal with ${}, function call) or cannot be read to its closing parenthesis, no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
      fail: "A script table read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the addEncodedQuery() scan");
    }

    try {
      const { clause } = await resolveScope(ctx, scope);
      const scan = await scanScripts(ctx, clause, SERVER_SCRIPT_SOURCES, [], {
        inspectBody: dynamicArguments,
      });

      const total = scan.hits.length + scan.dropped;
      const findings = hitsToFindings(NAME, scan.hits, scan.dropped);
      const scanResult = (
        status: CheckStatus,
        message: string,
      ): CheckResult => {
        // A call is advisory even on a row that fails for a trimmed read.
        if (status === "fail") {
          for (const f of findings.findings ?? []) f.status = "warn";
        }
        return {
          ...result(status, message + missingNote(scan.missing)),
          ...findings,
        };
      };
      const found =
        total > 0
          ? `${total} dynamic addEncodedQuery() argument(s) in ${scan.artifacts.length} artifact(s): ${describeHits(scan.hits, scan.dropped)}`
          : "";

      if (scan.trimmed.length > 0) {
        return scanResult(
          "fail",
          `Cannot fully scan scripts in scope "${scope}" for dynamic addEncodedQuery() arguments — the read of ${scan.trimmed.join(", ")} was security-trimmed. Grant the account read access; the scripts it cannot see are the ones this check cannot clear.` +
            (found ? ` (Found so far: ${found}.)` : ""),
        );
      }

      const blind = blindNote(scan.ambiguous, scan.unverified);
      if (total > 0) {
        return scanResult(
          "warn",
          `${found}. Input that reaches an encoded query can add or remove conditions; build the query with addQuery() and addOrCondition(), or validate the value against an allow-list first.${blind}`,
        );
      }
      if (blind) {
        return scanResult(
          "warn",
          `No dynamic addEncodedQuery() argument in ${scan.scanned} server script artifact(s) in scope "${scope}", but some scripts could not be confirmed.${blind}`,
        );
      }
      if (scan.scanned === 0) {
        return scanResult(
          "pass",
          `No active server scripts in scope "${scope}" — nothing to scan.`,
        );
      }
      return scanResult(
        "pass",
        `No dynamic addEncodedQuery() argument across ${scan.scanned} server script artifact(s) in scope "${scope}".`,
      );
    } catch (err) {
      return errorResult(NAME, "dynamic addEncodedQuery() arguments", err);
    }
  },
};
