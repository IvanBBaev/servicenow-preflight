/**
 * Call sites of one method in a lexed script, for the checks that judge a
 * call as a whole (`rowcount-for-count`, `dynamic-encoded-query`) rather than
 * a line. It works on the script's views joined into one text, so a call
 * split over lines is one call and several calls on a line are several.
 */

import type { LexedLines } from "./script-scan.js";

/** One `.method(` call. */
export interface MethodCall {
  /** 1-based line that names the method. */
  line: number;
  /** Offset of the call's `(` in {@link MethodCalls.code}. */
  open: number;
}

/** The calls of one method in a script, in source order. */
export interface MethodCalls {
  /**
   * The script's code view (comments and literal bodies blanked, delimiters
   * kept), lines joined with `\n`.
   */
  code: string;
  calls: MethodCall[];
}

/**
 * Every call of `method` as a member: `x.method(`, `x?.method(` and
 * `x["method"](` (any quote), with any whitespace, line breaks or comments
 * between the tokens. The receiver is not looked at. Text in a comment or in
 * a string, template or regex body is not code and never matches; a bare
 * `method(`, a longer name (`methodMore(`, `myMethod(`) and a reference that
 * is not called (`x.method`) do not match either. `method` must be a plain
 * identifier.
 */
export function methodCalls(lexed: LexedLines, method: string): MethodCalls {
  const code = lexed.code.join("\n");
  const raw = lexed.raw.join("\n");
  const found = new Map<number, number>(); // offset of `(` → offset of the name
  // `.method(`; a second dot before it would be a spread (`...method(`).
  const dotted = new RegExp(String.raw`(?<!\.)\.\s*${method}\s*\(`, "g");
  for (const match of code.matchAll(dotted)) {
    found.set(
      match.index + match[0].length - 1,
      match.index + match[0].indexOf(method),
    );
  }
  // `["method"](` names the method in a string body, which only the raw view
  // keeps; the match counts when its `[` is code, not text inside a literal.
  const bracketed = new RegExp(
    String.raw`\[\s*(["'\`])${method}\1\s*\]\s*\(`,
    "g",
  );
  for (const match of raw.matchAll(bracketed)) {
    if (code[match.index] !== "[") continue;
    found.set(
      match.index + match[0].length - 1,
      match.index + match[0].indexOf(method),
    );
  }

  const calls: MethodCall[] = [];
  let line = 1;
  let from = 0;
  for (const [open, name] of [...found].sort((a, b) => a[1] - b[1])) {
    for (; from < name; from++) if (code[from] === "\n") line += 1;
    calls.push({ line, open });
  }
  return { code, calls };
}

/**
 * The offset of the `)` that closes the call opened at `open` in `code` (a
 * joined code view, so brackets inside strings and comments are already
 * blanked), or `-1` when the text ends first or a `]` / `}` closes a bracket
 * that the argument list did not open.
 */
export function closingParen(code: string, open: number): number {
  const closers: string[] = [];
  for (let i = open + 1; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "(") closers.push(")");
    else if (ch === "[") closers.push("]");
    else if (ch === "{") closers.push("}");
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (closers.length === 0) return ch === ")" ? i : -1;
      if (closers.pop() !== ch) return -1;
    }
  }
  return -1;
}
