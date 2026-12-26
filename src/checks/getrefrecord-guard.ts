import { advisoryScanCheck, escapeRegex } from "./advisory-scan.js";
import { closingParen, methodCalls } from "./method-calls.js";
import {
  SERVER_SCRIPT_SOURCES,
  type BodyInspection,
  type LexedLines,
} from "./script-scan.js";

/** The pattern id of a hit: one per unguarded `getRefRecord()` call. */
const PATTERN_ID = "unguarded-ref-record";

/**
 * The plain variable a `getRefRecord()` call is assigned to, read from the
 * text that ends with the method's name: `var rec = current.caller_id
 * .getRefRecord` gives `rec`. Only a receiver chain may stand between the
 * `=` and the method (names, `[…]` and calls without nested brackets), so a
 * record that is an argument or one arm of a larger expression has no target.
 */
const TARGET =
  /(?<![.\w$])([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*|\s*\[[^\][]*\]|\s*\([^()]*\))*\s*\??\.\s*getRefRecord\s*$/;

/** `.isValidRecord(` right after a call. */
const GUARD_AFTER = /^\s*\??\.\s*isValidRecord\s*\(/;
/** Any other member read right after a call. */
const MEMBER_AFTER = /^\s*(?:\??\.(?!\.)|\[)/;

/**
 * Body rule: a `getRefRecord()` call is a hit when its record is used with
 * no `isValidRecord()` test — assigned to a variable the script never calls
 * `isValidRecord()` on, or read from in the same expression.
 */
export function unguardedRefRecords(lexed: LexedLines): BodyInspection {
  const { code, calls } = methodCalls(lexed, "getRefRecord");
  const hits: { line: number; patternId: string }[] = [];
  for (const call of calls) {
    const close = closingParen(code, call.open);
    if (close === -1) continue;
    const after = code.slice(close + 1);
    if (GUARD_AFTER.test(after)) continue;
    let unguarded = MEMBER_AFTER.test(after);
    if (!unguarded) {
      const target = TARGET.exec(code.slice(0, call.open))?.[1];
      if (target === undefined) continue;
      const guard = new RegExp(
        String.raw`(?<![.\w$])${escapeRegex(target)}\s*\??\.\s*isValidRecord\s*\(`,
      );
      unguarded = !guard.test(code);
    }
    if (unguarded) hits.push({ line: call.line, patternId: PATTERN_ID });
  }
  return { hits };
}

/**
 * Certification rule 4.1 (`ci/certification/CHECKLIST.md`) — Medium: after
 * `getRefRecord()`, test `isValidRecord()` before using the record. An empty
 * reference gives an empty GlideRecord, not `null`.
 *
 * Server sources are scanned for `getRefRecord()` calls. A call is reported
 * when its record goes into a plain variable and the script never calls
 * `isValidRecord()` on that variable, or when the record is read from in the
 * same expression (`x.getRefRecord().getValue(…)`). A call followed directly
 * by `.isValidRecord()` passes. Comments and string, template and regex
 * bodies are not code and never match. Messages name the artifact, field and
 * line, never the matched text.
 *
 * Known limits: the guard is looked for anywhere in the script field, not on
 * the path to the use, so a guard in another function clears the call; a
 * record that is returned, passed to a function or stored in a property is
 * not judged; a variable reused for a second record is cleared by one guard.
 */
export const getrefrecordGuard = advisoryScanCheck({
  name: "getrefrecord-guard",
  description:
    "Every record a server script takes from getRefRecord() is tested with isValidRecord() before it is used. Advisory.",
  rule: "4.1",
  sources: SERVER_SCRIPT_SOURCES,
  inspect: unguardedRefRecords,
  counted: "getRefRecord() call(s) with no isValidRecord() test",
  single: "getRefRecord() call without an isValidRecord() test",
  subject: "getRefRecord() calls without an isValidRecord() test",
  scripts: "server script",
  advice:
    "An empty reference gives an empty record, not null; test isValidRecord() before using it.",
  remediation:
    "Keep the record in a variable and test it before use: var rec = current.field.getRefRecord(); if (rec.isValidRecord()) { … }. getRefRecord() on an empty reference returns an empty GlideRecord, never null.",
  verdicts: {
    pass: "Every getRefRecord() record kept in a variable is tested with isValidRecord() somewhere in its script and none is read from directly, or the scope ships no server script.",
    warn: "A getRefRecord() record that is never tested with isValidRecord(), no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
    fail: "A script table read was security-trimmed.",
  },
});
