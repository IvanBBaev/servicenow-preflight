import type { Check, CheckResult, CheckStatus } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { eq, resolveScope } from "../http/query.js";
import { errorResult } from "./cert-common.js";
import {
  CLIENT_SCRIPTS,
  blindNote,
  describeHits,
  hitsToFindings,
  scanScripts,
  type BodyInspection,
  type LexedLines,
  type ScriptSource,
} from "./script-scan.js";

const NAME = "onchange-isloading";

/**
 * Active onChange client scripts only: the server filters on `type=onChange`
 * and the row gate re-checks it, so an onLoad or onSubmit row that slips
 * through is never judged and a row without a readable `type` is never
 * cleared.
 */
export const ONCHANGE_CLIENT_SCRIPTS: ScriptSource = {
  ...CLIENT_SCRIPTS,
  extraQuery: eq("type", "onChange"),
  rowGate: { field: "type", equals: "onChange" },
};

/** A top-level `function onChange(` declaration (not `x.onChange`). */
const HANDLER = /(?<![\w$.])function\s+onChange\s*\(/g;

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const OPENERS = "([{";
const CLOSERS = ")]}";

/** Index of the bracket that closes the one opened just before `from`, or -1. */
function closing(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (OPENERS.includes(ch)) depth++;
    else if (CLOSERS.includes(ch)) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Index where the statement starting at `from` ends: its `;` (exclusive) or
 * the line break that ends it, both outside brackets; `text.length` at the end.
 */
function statementEnd(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (OPENERS.includes(ch)) depth++;
    else if (CLOSERS.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === ";" || ch === "\n")) return i;
  }
  return text.length;
}

/**
 * Like {@link statementEnd} for a `var`/`let`/`const` declaration, which goes
 * on over a line break after or before a `,` or `=`
 * (`var a = 1,` and `b = 2;` on the next line are one statement).
 */
function declarationEnd(text: string, from: number): number {
  let end = statementEnd(text, from);
  while (
    text[end] === "\n" &&
    (/[,=]\s*$/.test(text.slice(from, end)) || /^\s*[,=]/.test(text.slice(end)))
  ) {
    end = statementEnd(text, skipBlankSpace(text, end));
  }
  return end;
}

/** `expr` split at each top-level `op` (`||` or `&&`). */
function splitTop(expr: string, op: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (OPENERS.includes(ch)) depth++;
    else if (CLOSERS.includes(ch)) depth--;
    else if (depth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i));
      start = i + op.length;
      i += op.length - 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

/** `term` without white space and without parentheses that wrap all of it. */
function bare(term: string): string {
  let t = term.replace(/\s+/g, "");
  while (t.startsWith("(") && closing(t, 1) === t.length - 1) {
    t = t.slice(1, -1);
  }
  return t;
}

/** The term is true exactly when `p` is: `p`, `!!p`, `p == true`, `p !== false`. */
function isTrueTerm(term: string, p: string): boolean {
  const t = bare(term);
  if (t === p) return true;
  if (t.startsWith("!!")) return bare(t.slice(2)) === p;
  return (
    t === `${p}==true` ||
    t === `${p}===true` ||
    t === `true==${p}` ||
    t === `true===${p}` ||
    t === `${p}!=false` ||
    t === `${p}!==false`
  );
}

/** The term is true exactly when `p` is false: `!p`, `p == false`, `p !== true`. */
function isFalseTerm(term: string, p: string): boolean {
  const t = bare(term);
  if (t.startsWith("!") && !t.startsWith("!=") && !t.startsWith("!!")) {
    return bare(t.slice(1)) === p;
  }
  return (
    t === `${p}==false` ||
    t === `${p}===false` ||
    t === `false==${p}` ||
    t === `false===${p}` ||
    t === `${p}!=true` ||
    t === `${p}!==true`
  );
}

/** Offset of the first character at or after `from` that is not white space or `;`. */
function skipBlank(text: string, from: number): number {
  let i = from;
  while (i < text.length && /[\s;]/.test(text[i]!)) i++;
  return i;
}

/**
 * The `if` statement at `at` in `body` (code view): its test, its
 * consequent, whether an `else` follows and where the statement ends, or
 * `undefined` when it cannot be read.
 */
function readIf(
  body: string,
  at: number,
):
  | { test: string; consequent: string; hasElse: boolean; end: number }
  | undefined {
  const head = /^if\s*\(/.exec(body.slice(at));
  if (!head) return undefined;
  const testStart = at + head[0].length;
  const testEnd = closing(body, testStart);
  if (testEnd < 0) return undefined;
  let i = skipBlankSpace(body, testEnd + 1);
  let consequent: string;
  let end: number;
  if (body[i] === "{") {
    const close = closing(body, i + 1);
    if (close < 0) return undefined;
    consequent = body.slice(i + 1, close);
    end = close + 1;
  } else {
    end = statementEnd(body, i);
    consequent = body.slice(i, end);
  }
  i = skipBlank(body, end);
  const hasElse = /^else(?![\w$])/.test(body.slice(i));
  return { test: body.slice(testStart, testEnd), consequent, hasElse, end };
}

/** Offset of the first non-white-space character at or after `from`. */
function skipBlankSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

/**
 * Whether `block` (code view) returns whenever it runs: one of its own
 * statements is a `return`. A `return` under a nested `if`, `else` or loop
 * runs only sometimes, and one inside a function belongs to that function.
 */
function alwaysReturns(block: string): boolean {
  let conditional = false;
  let i = skipBlank(block, 0);
  while (i < block.length) {
    const rest = block.slice(i);
    const head = /^(?:if|for|while|with)\s*\(/.exec(rest);
    const otherwise = /^else(?![\w$])/.exec(rest);
    if (head) {
      const close = closing(block, i + head[0].length);
      if (close < 0) return false;
      conditional = true;
      i = skipBlankSpace(block, close + 1);
      continue;
    }
    if (otherwise) {
      conditional = true;
      i = skipBlankSpace(block, i + otherwise[0].length);
      continue;
    }
    if (!conditional && /^return(?![\w$])/.test(rest)) return true;
    if (block[i] === "{") {
      const close = closing(block, i + 1);
      if (close < 0) return false;
      i = close + 1;
    } else {
      i = statementEnd(block, i);
    }
    conditional = false;
    i = skipBlank(block, i);
  }
  return false;
}

/**
 * Whether the handler `body` (code view) guards the load-time call with its
 * fourth parameter `p` before doing anything else. After an optional
 * directive (`"use strict"`) and declarations that call nothing, the first
 * statement must be an `if` that either returns when `p` is true
 * (`if (p) return;`, `if (p || newValue === '') { return; }`,
 * `if (p == true) …`) or wraps all the remaining work in a test that is false
 * while `p` is true (`if (!p) { … }`, `if (!p && newValue) { … }`), with no
 * `else` and nothing after it.
 */
export function guardsLoading(body: string, p: string): boolean {
  let i = skipBlank(body, 0);
  for (;;) {
    const rest = body.slice(i);
    // A directive: its string body is blanked in the code view.
    const directive = /^(["'])\s*\1/.exec(rest);
    if (directive) {
      i = skipBlank(body, i + directive[0].length);
      continue;
    }
    if (/^(?:var|let|const)(?![\w$])/.test(rest)) {
      const end = declarationEnd(body, i);
      if (body.slice(i, end).includes("(")) return false;
      i = skipBlank(body, end);
      continue;
    }
    break;
  }
  const statement = readIf(body, i);
  if (!statement) return false;
  const { test, consequent, hasElse, end } = statement;
  if (
    splitTop(test, "||").some((term) => isTrueTerm(term, p)) &&
    alwaysReturns(consequent)
  ) {
    return true;
  }
  const conjuncts =
    splitTop(test, "||").length === 1 ? splitTop(test, "&&") : [];
  return (
    conjuncts.some((term) => isFalseTerm(term, p)) &&
    !hasElse &&
    skipBlank(body, end) === body.length
  );
}

/** What one `function onChange(` declaration starting its parameters at `from` shows. */
function judgeHandler(
  code: string,
  from: number,
): "ok" | "no-isloading-guard" | "three-param-onchange" | "unreadable" {
  const paramsEnd = closing(code, from);
  if (paramsEnd < 0) return "unreadable";
  const raw = splitTop(code.slice(from, paramsEnd), ",").map((p) =>
    p.replace(/=[\s\S]*$/, "").trim(),
  );
  if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
  if (raw.some((p) => !IDENTIFIER.test(p))) return "unreadable";
  const open = skipBlankSpace(code, paramsEnd + 1);
  if (code[open] !== "{") return "unreadable";
  const close = closing(code, open + 1);
  if (close < 0) return "unreadable";
  const body = code.slice(open + 1, close);
  // An empty handler does nothing on load.
  if (skipBlank(body, 0) === body.length) return "ok";
  if (raw.length < 4) return "three-param-onchange";
  return guardsLoading(body, raw[3]!) ? "ok" : "no-isloading-guard";
}

/**
 * The body-level rule for one client script field: every top-level
 * `function onChange(` must have a fourth parameter (`isLoading`, any name)
 * and guard on it first (see {@link guardsLoading}). A script with code but
 * no such function, or one whose parameters or braces cannot be read, is
 * unverified rather than passed. Reasons never carry script text.
 */
export function inspectOnChange(lexed: LexedLines): BodyInspection {
  const code = lexed.code.join("\n");
  const hits: { line: number; patternId: string }[] = [];
  let handlers = 0;
  for (const match of code.matchAll(HANDLER)) {
    handlers++;
    const verdict = judgeHandler(code, match.index + match[0].length);
    if (verdict === "unreadable") {
      return { hits, unverified: "onChange function not readable" };
    }
    if (verdict !== "ok") {
      const line = code.slice(0, match.index).split("\n").length;
      hits.push({ line, patternId: verdict });
    }
  }
  if (handlers === 0 && code.trim() !== "") {
    return { unverified: "no onChange function" };
  }
  return { hits };
}

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/**
 * Certification rule 4.6 (`ci/certification/CHECKLIST.md`) — Low: onChange
 * client scripts start with the `isLoading` guard. The platform also calls
 * every onChange script while the form loads, so one that does its work
 * unguarded makes needless server calls and flickers the form.
 *
 * Every active in-scope `sys_script_client` row whose `type` is `onChange` is
 * judged on the code view of its script (comments and literal bodies
 * blanked): its `function onChange(` must take a fourth parameter and guard
 * on it before any other work. A handler with an empty body is fine. Hit ids:
 * `no-isloading-guard`, and `three-param-onchange` for a handler with fewer
 * than four parameters, which cannot guard at all.
 *
 * - **fail** — the client script read was security-trimmed.
 * - **warn** — an unguarded handler, the scope is unset, an ambiguous
 *   zero-row read, or a script that could not be judged (`type` or `script`
 *   not returned, an unterminated literal, no readable onChange function).
 * - **pass** — every onChange client script in scope guards `isLoading`.
 */
export const onchangeIsloading: Check = {
  name: NAME,
  description:
    "onChange client scripts return early while the form loads (the isLoading guard). Advisory.",
  meta: {
    requires: "scope",
    rule: "4.6",
    severity: "advisory",
    tables: ["sys_script_client"],
    remediation:
      "Start every onChange client script with the isLoading guard, for example `if (isLoading || newValue === '') { return; }`, and keep the four-parameter onChange signature so the guard is possible.",
    verdicts: {
      pass: "Every active onChange client script in scope guards isLoading first, or the scope ships none.",
      warn: "An onChange client script that does not return early on isLoading or has fewer than four parameters, no scope, an ambiguous zero-row read, or a script that could not be judged.",
      fail: "The client script read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the onChange isLoading check");
    }

    try {
      const { clause } = await resolveScope(ctx, scope);
      const scan = await scanScripts(
        ctx,
        clause,
        [ONCHANGE_CLIENT_SCRIPTS],
        [],
        { inspectBody: inspectOnChange },
      );
      const total = scan.hits.length + scan.dropped;
      const evidence = hitsToFindings(NAME, scan.hits, scan.dropped);
      const trimmed =
        scan.trimmed.length > 0 ? " The read was security-trimmed." : "";
      const incomplete =
        scan.unverified.length > 0
          ? " Some scripts were not fully scanned."
          : "";
      // Only the trimmed read fails this check. A visible handler stays
      // advisory so per-finding reporters also emit the actual failure.
      for (const finding of evidence.findings ?? []) {
        finding.status = "warn";
        const advice =
          finding.kind === "pattern:three-param-onchange"
            ? "Add isLoading as the fourth parameter and return early when it is true."
            : "Return early when isLoading is true, before doing any work.";
        finding.message = `${advice}${trimmed}${incomplete} ${finding.message}`;
      }
      const scanResult = (
        status: CheckStatus,
        message: string,
      ): CheckResult => ({
        ...result(status, message),
        ...evidence,
      });
      const found =
        total > 0
          ? `${scan.artifacts.length} onChange client script(s) do not return early on isLoading: ${describeHits(scan.hits, scan.dropped)}`
          : "";

      if (scan.trimmed.length > 0) {
        return scanResult(
          "fail",
          `Cannot fully check onChange client scripts in scope "${scope}" — the read of ${scan.trimmed.join(", ")} was security-trimmed. Grant the account read access; the scripts it cannot see are the ones this check cannot clear.` +
            (found ? ` (Found so far: ${found}.)` : ""),
        );
      }

      const blind = blindNote(scan.ambiguous, scan.unverified);
      if (total > 0) {
        return scanResult(
          "warn",
          `${found}. Start each onChange handler with if (isLoading) return;.${blind}`,
        );
      }
      if (blind) {
        return scanResult(
          "warn",
          `Every judged onChange client script guards isLoading (${scan.scanned} in scope "${scope}"), but some scripts could not be confirmed.${blind}`,
        );
      }
      if (scan.scanned === 0) {
        return scanResult(
          "pass",
          `No active onChange client scripts in scope "${scope}" — nothing to check.`,
        );
      }
      return scanResult(
        "pass",
        `Every onChange client script guards isLoading (${scan.scanned} onChange client script(s) in scope "${scope}").`,
      );
    } catch (err) {
      return errorResult(NAME, "onChange client scripts", err);
    }
  },
};
