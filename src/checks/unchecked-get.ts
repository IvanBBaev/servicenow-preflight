import { advisoryScanCheck } from "./advisory-scan.js";
import { closingParen, methodCalls } from "./method-calls.js";
import {
  SERVER_SCRIPT_SOURCES,
  type BodyInspection,
  type LexedLines,
} from "./script-scan.js";

/** The pattern id of a hit: one per `get()` call whose result is dropped. */
const PATTERN_ID = "unchecked-get";

/** A receiver the call is made on: `gr`, `this.gr`, `a.b.c`. */
const RECEIVER =
  /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\??\.\s*get\s*$/;

/** True when a statement can start right after the text `before`. */
function statementStart(before: string): boolean {
  const text = before.trimEnd();
  if (text === "") return true;
  const last = text[text.length - 1]!;
  // `)` closes an `if (…)` / `while (…)` header, or ends a statement that
  // has no semicolon: an identifier cannot follow it in one expression.
  if (last === ";" || last === "{" || last === "}" || last === ")") return true;
  return /(?<![.\w$])(?:else|do)$/.test(text);
}

/** True when the expression ends where the call's `)` is, at offset `close`. */
function statementEnd(code: string, close: number): boolean {
  let i = close + 1;
  let newline = false;
  for (; i < code.length && /\s/.test(code[i]!); i++) {
    if (code[i] === "\n") newline = true;
  }
  if (i >= code.length) return true;
  const next = code[i]!;
  if (next === ";" || next === "}") return true;
  // Without a semicolon, a new line that starts with a name starts a new
  // statement, unless the name is an operator.
  if (!newline || !/[A-Za-z_$]/.test(next)) return false;
  return !/^(?:instanceof|in)(?![\w$])/.test(code.slice(i));
}

/**
 * Body rule: every `x.get(…)` call that is a statement of its own, so its
 * result is dropped. The line is the one that names the method.
 */
export function droppedGetCalls(lexed: LexedLines): BodyInspection {
  const { code, calls } = methodCalls(lexed, "get");
  const hits: { line: number; patternId: string }[] = [];
  for (const call of calls) {
    const receiver = RECEIVER.exec(code.slice(0, call.open));
    if (!receiver) continue;
    if (!statementStart(code.slice(0, receiver.index))) continue;
    const close = closingParen(code, call.open);
    if (close === -1 || !statementEnd(code, close)) continue;
    hits.push({ line: call.line, patternId: PATTERN_ID });
  }
  return { hits };
}

/**
 * Certification rule 4.2 (`ci/certification/CHECKLIST.md`) — Medium: test
 * the boolean a GlideRecord `get()` returns. When the record is not found the
 * object stays empty, and an `update()` after it can write a junk record.
 *
 * Server sources are scanned for a `get()` call that is a statement of its
 * own (`gr.get(id);`), so nothing reads what it returned. A call inside a
 * condition, an assignment, a `return` or a larger expression is not
 * reported. Comments and string, template and regex bodies are not code and
 * never match. Messages name the artifact, field and line, never the matched
 * text.
 *
 * Known limits: the scan does not know the type of the object, so a dropped
 * `get()` on anything that is not a GlideRecord is reported too; a result
 * that is stored and never tested (`var ok = gr.get(id);`) is not seen; the
 * bracket form (`gr["get"](id)`), a receiver that is itself a call
 * (`find().get(id)`) and a statement after a line that ends without a
 * semicolon in anything but `)` or `}` are not judged.
 */
export const uncheckedGet = advisoryScanCheck({
  name: "unchecked-get",
  description:
    "No server script drops what a GlideRecord get() returned; test it before using the record. Advisory.",
  rule: "4.2",
  sources: SERVER_SCRIPT_SOURCES,
  inspect: droppedGetCalls,
  counted: "get() call(s) whose result is not tested",
  single: "get() call with a dropped result",
  subject: "get() calls whose result is not tested",
  scripts: "server script",
  advice:
    "get() returns false when the record is not found and leaves the object empty; wrap the call in if (…).",
  remediation:
    "Test the value get() returns before using the record: if (gr.get(id)) { … }. When the record is not found the GlideRecord stays empty, and an update() after it can create or change the wrong record.",
  verdicts: {
    pass: "No get() call is a statement of its own in any in-scope server script, or the scope ships none.",
    warn: "A get() call whose result is dropped (on any object: the scan does not know its type), no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
    fail: "A script table read was security-trimmed.",
  },
});
