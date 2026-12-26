import {
  advisoryScanCheck,
  constructedNames,
  escapeRegex,
  lineAt,
} from "./advisory-scan.js";
import { closingParen } from "./method-calls.js";
import {
  BUSINESS_RULES,
  UI_ACTIONS_SERVER,
  type BodyInspection,
  type LexedLines,
  type ScriptSource,
} from "./script-scan.js";

/** The pattern id of a hit: one per synchronous `execute()` call. */
const PATTERN_ID = "sync-execute";

/** The outbound message classes, with or without their namespace. */
const MESSAGE = String.raw`(?:sn_ws\s*\.\s*)?(?:RESTMessageV2|SOAPMessageV2)`;

/**
 * Business rules that run inside the user's transaction. An async rule
 * (`async_always`, or the older `async`) runs in the background, where a
 * synchronous call holds up nobody.
 * live-unverified: the stored values of `sys_script.when` are taken from the
 * documentation (`before`, `after`, `async`, `async_always`, `display`).
 */
export const SYNC_BUSINESS_RULES: ScriptSource = {
  ...BUSINESS_RULES,
  extraQuery: "whenINbefore,after,display",
};

/**
 * Body rule: `execute()` called on an outbound REST or SOAP message — on a
 * variable the script assigns a `new RESTMessageV2(…)` / `new
 * SOAPMessageV2(…)` to, or directly on the `new` expression. The line is the
 * one that names `execute`.
 */
export function synchronousExecutes(lexed: LexedLines): BodyInspection {
  const code = lexed.code.join("\n");
  const offsets = new Set<number>();
  const messages = constructedNames(code, MESSAGE);
  if (messages.length > 0) {
    const onVariable = new RegExp(
      String.raw`(?<![.\w$])(?:${messages.map(escapeRegex).join("|")})\s*\??\.\s*execute\s*\(`,
      "g",
    );
    for (const match of code.matchAll(onVariable)) {
      offsets.add(match.index + match[0].lastIndexOf("execute"));
    }
  }
  const created = new RegExp(String.raw`(?<![.\w$])new\s+${MESSAGE}\s*\(`, "g");
  for (const match of code.matchAll(created)) {
    const close = closingParen(code, match.index + match[0].length - 1);
    if (close === -1) continue;
    const chained = /^\s*\??\.\s*execute\s*\(/.exec(code.slice(close + 1));
    if (chained) offsets.add(close + 1 + chained[0].indexOf("execute"));
  }
  return {
    hits: [...offsets]
      .sort((a, b) => a - b)
      .map((offset) => ({ line: lineAt(code, offset), patternId: PATTERN_ID })),
  };
}

/**
 * Certification rule 3.3 (`ci/certification/CHECKLIST.md`) — Medium: an
 * outbound REST or SOAP call in a business rule or a UI action is
 * asynchronous. `execute()` holds the user's transaction until the remote
 * system answers or the call times out.
 *
 * Active before, after and display business rules and server UI action
 * scripts are scanned for `execute()` on a `RESTMessageV2` or `SOAPMessageV2`
 * (with or without `sn_ws.`): on a plain variable the same script field
 * assigns the `new` message to, or directly on the `new` expression.
 * `executeAsync()` is never a hit. Async business rules are not read. Comments
 * and string, template and regex bodies are not code and never match.
 * Messages name the artifact, field and line, never the matched text.
 *
 * Known limits: a message built elsewhere (a Script Include the rule calls, a
 * function parameter, a property) is not seen, and neither is an `execute()`
 * chained after another call on the `new` expression
 * (`new sn_ws.RESTMessageV2().setEndpoint(u).execute()`) or the older
 * `RESTMessage` / `SOAPMessage` API.
 */
export const syncOutboundRest = advisoryScanCheck({
  name: "sync-outbound-rest",
  description:
    "No business rule or UI action that runs in the user's transaction calls execute() on an outbound REST or SOAP message; use executeAsync(). Advisory.",
  rule: "3.3",
  sources: [SYNC_BUSINESS_RULES, UI_ACTIONS_SERVER],
  inspect: synchronousExecutes,
  counted: "synchronous execute() call(s) on an outbound REST or SOAP message",
  single: "synchronous execute() call on an outbound REST or SOAP message",
  subject: "synchronous outbound REST and SOAP calls",
  scripts: "business rule and UI action script",
  advice:
    "execute() holds the user's transaction until the remote system answers; use executeAsync(), or move the call to an async business rule or an event.",
  remediation:
    "Call executeAsync() instead of execute() on a RESTMessageV2 or SOAPMessageV2 in a before, after or display business rule and in a UI action, or move the call to an async business rule, an event or a scheduled job.",
  verdicts: {
    pass: "No execute() call on a RESTMessageV2 or SOAPMessageV2 the script creates, in any in-scope before, after or display business rule or server UI action script, or the scope ships none.",
    warn: "A synchronous execute() on an outbound REST or SOAP message, no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
    fail: "A script table read was security-trimmed.",
  },
});
