import type { Check, CheckResult, CheckStatus } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { resolveScope } from "../http/query.js";
import { errorResult } from "./cert-common.js";
import { methodCalls } from "./method-calls.js";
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

const NAME = "rowcount-for-count";

/** The pattern id of a hit: one per `.getRowCount(` call. */
const PATTERN_ID = "get-row-count";

/** Body rule: every `.getRowCount(` call, on the line that names the method. */
function rowCountCalls(lexed: LexedLines): BodyInspection {
  return {
    hits: methodCalls(lexed, "getRowCount").calls.map((call) => ({
      line: call.line,
      patternId: PATTERN_ID,
    })),
  };
}

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/**
 * Certification rule 3.1 (`ci/certification/CHECKLIST.md`) — Medium: never
 * count rows with `getRowCount()` on a GlideRecord; it loads every matching
 * row to count them. Count with `GlideAggregate` and `addAggregate('COUNT')`.
 *
 * Server sources (business rules, Script Includes, UI Action scripts,
 * scheduled jobs, scripted REST operations, transform maps and scripts) are
 * scanned for every call of a `getRowCount` member: `x.getRowCount(`,
 * `x?.getRowCount(` and `x["getRowCount"](`, also when the call is split over
 * lines. Each call is one finding, on the line that names the method, so
 * several calls on a line are several findings. Comments and string, template
 * and regex bodies are not code and never match. Messages name the artifact,
 * field and line, never the matched text.
 *
 * Known limit: the scan does not know the type of the object the method is
 * called on, so a `getRowCount()` on anything that is not a GlideRecord is
 * reported too. A method reached another way (`var f = gr.getRowCount`, then
 * `f.call(gr)`) is not seen.
 *
 * - **fail** — any script table read was security-trimmed (the scripts the
 *   account cannot see are the ones this check cannot clear). A call found
 *   next to it stays a `warn` finding.
 * - **warn** — a `getRowCount()` call was found, the scope is unset, a
 *   zero-row read was ambiguous, or a script could not be fully scanned.
 * - **pass** — no `getRowCount()` call in any in-scope server script.
 */
export const rowcountForCount: Check = {
  name: NAME,
  description:
    "No server script counts rows with getRowCount(), which loads every matching row; count with GlideAggregate. Advisory.",
  meta: {
    requires: "scope",
    rule: "3.1",
    severity: "advisory",
    tables: sourceTables(SERVER_SCRIPT_SOURCES),
    // Service Portal widgets: an instance without the plugin has no table.
    optionalTables: optionalSourceTables(SERVER_SCRIPT_SOURCES),
    remediation:
      "Count with GlideAggregate and addAggregate('COUNT') (read the result with getAggregate('COUNT')) instead of GlideRecord getRowCount(), which loads every matching row to count them; to learn only whether a row exists, use setLimit(1) and hasNext().",
    verdicts: {
      pass: "No getRowCount() call in any in-scope server script, or the scope ships none.",
      warn: "A getRowCount() call in a server script (on any object: the scan does not know its type), no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
      fail: "A script table read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the getRowCount() scan");
    }

    try {
      const { clause } = await resolveScope(ctx, scope);
      const scan = await scanScripts(ctx, clause, SERVER_SCRIPT_SOURCES, [], {
        inspectBody: rowCountCalls,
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
          ? `${total} getRowCount() call(s) in ${scan.artifacts.length} artifact(s): ${describeHits(scan.hits, scan.dropped)}`
          : "";

      if (scan.trimmed.length > 0) {
        return scanResult(
          "fail",
          `Cannot fully scan scripts in scope "${scope}" for getRowCount() calls — the read of ${scan.trimmed.join(", ")} was security-trimmed. Grant the account read access; the scripts it cannot see are the ones this check cannot clear.` +
            (found ? ` (Found so far: ${found}.)` : ""),
        );
      }

      const blind = blindNote(scan.ambiguous, scan.unverified);
      if (total > 0) {
        return scanResult(
          "warn",
          `${found}. getRowCount() loads every matching row; count with GlideAggregate and addAggregate('COUNT').${blind}`,
        );
      }
      if (blind) {
        return scanResult(
          "warn",
          `No getRowCount() call in ${scan.scanned} server script artifact(s) in scope "${scope}", but some scripts could not be confirmed.${blind}`,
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
        `No getRowCount() call across ${scan.scanned} server script artifact(s) in scope "${scope}".`,
      );
    } catch (err) {
      return errorResult(NAME, "getRowCount() calls in scripts", err);
    }
  },
};
