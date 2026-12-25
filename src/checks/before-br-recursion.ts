import type { Check, CheckResult, CheckStatus } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { eq, resolveScope } from "../http/query.js";
import { errorResult } from "./cert-common.js";
import {
  BUSINESS_RULES,
  blindNote,
  describeHits,
  hitsToFindings,
  patternMatches,
  scanScripts,
  type BodyInspection,
  type LexedLines,
  type ScanPattern,
  type ScriptSource,
} from "./script-scan.js";

const NAME = "before-br-recursion";

/**
 * Active `before` business rules only: the server filters on `when=before`
 * and the row gate re-checks it, so a row of another kind that slips through
 * is never scanned and a row without a readable `when` is never cleared.
 */
export const BEFORE_BUSINESS_RULES: ScriptSource = {
  ...BUSINESS_RULES,
  extraQuery: eq("when", "before"),
  rowGate: { field: "when", equals: "before" },
};

/**
 * A call that saves `current` again: `current.update(`, `current.insert(`
 * (also with spaces or line breaks, `?.` or as `current["update"](`). `current` must stand
 * alone — not part of a longer name (`$current`, `currentUser`) and not a
 * property of another object (`gr.current.update(`); `current.parent.update(`
 * saves a different record and does not match. Comments and literal bodies
 * are blanked in the code view, so quoted or commented calls do not match.
 * Run on a whole script, not per line (see {@link inspectBeforeRule}): the
 * lookbehind follows the literal so that it runs only where `current` is.
 * `updateWithReferences` and `insertWithReferences` save `current` too.
 */
export const BEFORE_BR_PATTERNS: readonly ScanPattern[] = [
  {
    id: "current-save",
    regex:
      /current(?<!(?:[\w$]|\.\s*)current)\s*\??\.\s*(?:update|insert)(?:WithReferences)?\s*\(/,
    view: "code",
  },
  {
    id: "current-save",
    regex:
      /current(?<!(?:[\w$]|\.\s*)current)\s*(?:\?\.\s*)?\[\s*(["'`])(?:update|insert)(?:WithReferences)?\1\s*\]\s*\(/,
    view: "raw",
    startInCode: true,
  },
];

/**
 * The body-level rule for one before rule: every {@link BEFORE_BR_PATTERNS}
 * match in the whole script, at the line of its `current`, so a call split
 * over several lines (`current` / `.update()`) is found too. A line counts
 * once.
 */
function inspectBeforeRule(lexed: LexedLines): BodyInspection {
  const code = lexed.code.join("\n");
  const raw = lexed.raw.join("\n");
  const lines = new Set<number>();
  for (const pattern of BEFORE_BR_PATTERNS) {
    const text = pattern.view === "raw" ? raw : code;
    patternMatches(
      {
        ...pattern,
        accept: (_match, { index }) => {
          lines.add(text.slice(0, index).split("\n").length);
          return false; // go on to the next match
        },
      },
      text,
      code,
      raw,
    );
  }
  return {
    hits: [...lines]
      .sort((a, b) => a - b)
      .map((line) => ({ line, patternId: "current-save" })),
  };
}

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/**
 * Certification rule 1.5 (`ci/certification/CHECKLIST.md`) — Critical: a
 * `before` business rule must not call `current.update()` or
 * `current.insert()`. The platform saves `current` after every `before` rule
 * runs, so saving it again inside one runs the rules a second time and can
 * recurse until the transaction hangs.
 *
 * Every active in-scope `sys_script` row whose `when` is `before` is scanned
 * for {@link BEFORE_BR_PATTERNS}. The scan is lexical: a call inside a nested
 * function in the script is still reported. Messages name the rule, field and
 * line, never the matched text.
 *
 * - **fail** — a before business rule saves `current`, or the read was
 *   security-trimmed.
 * - **warn** — the scope is unset, a zero-row read was ambiguous, or a rule
 *   could not be fully scanned (`when` or `script` not returned, an
 *   unterminated literal).
 * - **pass** — no before business rule in scope saves `current`.
 */
export const beforeBrRecursion: Check = {
  name: NAME,
  description:
    "No current.update() or current.insert() in a before business rule, where the save recurses.",
  meta: {
    requires: "scope",
    rule: "1.5",
    severity: "blocker",
    tables: ["sys_script"],
    remediation:
      "Remove current.update() and current.insert() from before business rules: set the fields on current and let the platform save it. If another save is really needed, do it in an after or async business rule.",
    verdicts: {
      pass: "No active before business rule in scope calls current.update() or current.insert(), or the scope ships none.",
      warn: "No scope, an ambiguous zero-row read, or a before business rule that could not be fully scanned (when or script not returned, unterminated literal).",
      fail: "A before business rule calls current.update() or current.insert(), or the business rule read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the before business rule scan");
    }

    try {
      const { clause } = await resolveScope(ctx, scope);
      const scan = await scanScripts(ctx, clause, [BEFORE_BUSINESS_RULES], [], {
        inspectBody: inspectBeforeRule,
      });
      const total = scan.hits.length + scan.dropped;
      const scanResult = (
        status: CheckStatus,
        message: string,
      ): CheckResult => ({
        ...result(status, message),
        ...hitsToFindings(NAME, scan.hits, scan.dropped),
      });
      const found =
        total > 0
          ? `${scan.artifacts.length} before business rule(s) save current: ${describeHits(scan.hits, scan.dropped)}`
          : "";

      if (scan.trimmed.length > 0) {
        return scanResult(
          "fail",
          `Cannot fully scan before business rules in scope "${scope}" — the read of ${scan.trimmed.join(", ")} was security-trimmed. Grant the account read access; the rules it cannot see are the ones this check cannot clear.` +
            (found ? ` (Found so far: ${found}.)` : ""),
        );
      }

      const blind = blindNote(scan.ambiguous, scan.unverified);
      if (total > 0) {
        return scanResult(
          "fail",
          `${found}. Set the fields on current and let the platform save it; save again only in an after or async rule.${blind}`,
        );
      }
      if (blind) {
        return scanResult(
          "warn",
          `No current.update() or current.insert() in ${scan.scanned} before business rule(s) in scope "${scope}", but some rules could not be confirmed.${blind}`,
        );
      }
      if (scan.scanned === 0) {
        return scanResult(
          "pass",
          `No active before business rules in scope "${scope}" — nothing to scan.`,
        );
      }
      return scanResult(
        "pass",
        `No before business rule calls current.update() or current.insert() (${scan.scanned} before business rule(s) in scope "${scope}").`,
      );
    } catch (err) {
      return errorResult(NAME, "before business rules", err);
    }
  },
};
