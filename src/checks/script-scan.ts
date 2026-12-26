/**
 * Shared script-body scanner for the pattern-based certification checks
 * (`hardcoded-identifiers`, `client-script-safety`, …). It reads the script
 * fields of in-scope artifacts through the Table API — the same egress
 * `script-hygiene` and `script-field-exposure` already perform — and tests a
 * list of line regexes against every line, in the view each pattern asks for
 * (code, string literals, or raw — see {@link lexLines}).
 *
 * Output policy: a {@link ScanHit} carries the artifact, the field, the line
 * number and the pattern id — **never the matched text**. Callers must keep it
 * that way in their messages.
 */

import type {
  CheckResult,
  Finding,
  FindingLocation,
  PreflightContext,
} from "../types.js";
import { findingId, makeFinding } from "../findings.js";
import type { TableQueryResult } from "../http/client.js";
import { and, eq } from "../http/query.js";
import { isMissingTable, str, triageZeroRead } from "./cert-common.js";

/** One table whose script fields are scanned. */
export interface ScriptSource {
  table: string;
  /** Column used to label an artifact in messages (falls back to the sys_id). */
  nameField: string;
  scriptFields: readonly string[];
  /**
   * Extra pre-built encoded-query clause ANDed onto the scope + active filter
   * (onto the scope filter alone with {@link ScanOptions.includeInactive}).
   */
  extraQuery?: string;
  /**
   * Per-field gate: a script field listed here is scanned only on rows whose
   * `field` column equals `equals` (the gate column is added to
   * `sysparm_fields`). A gate column the instance does not return makes the
   * gated field unverified rather than silently skipped.
   */
  fieldGates?: Readonly<Record<string, { field: string; equals: string }>>;
  /**
   * Row gate: only rows whose `field` column equals `equals` (trimmed) are
   * scanned and counted in {@link ScanResult.scanned}; the gate column is
   * added to `sysparm_fields`. It re-checks on the client what `extraQuery`
   * asks the server for, so a row that slips through a filter is dropped. A
   * row whose gate column is absent or empty is unverified and not counted:
   * the server matched it on a value this account did not get to see.
   */
  rowGate?: { field: string; equals: string };
  /**
   * The table has no `active` column: every in-scope row is scanned, the
   * `active=true` filter is never sent and `active` is never asked for (so no
   * hit is labelled inactive). An instance either ignores a query term on a
   * column the table lacks or, with `glide.invalid_query.returns_no_rows`,
   * answers no rows at all — a scan that would pass having read nothing.
   */
  noActiveFlag?: true;
  /**
   * A plugin provides the table, so an instance may not have it. A read that
   * finds it missing (see {@link isMissingTable}) is recorded in
   * {@link ScanResult.missing} and the scan goes on; every other failure of
   * the read is thrown as for any source. A check that scans such a source
   * must list the table in `meta.optionalTables`
   * ({@link optionalSourceTables}), or the runner makes its row `error`.
   */
  optional?: true;
}

/**
 * A line pattern. The regex must not use the `g` flag; it is tested per line.
 * Several patterns may share an `id` (alternative spellings of one finding,
 * possibly in different views): a line hits an id at most once.
 */
export interface ScanPattern {
  id: string;
  regex: RegExp;
  /**
   * Optional second stage: when set, the line hits only if `accept` returns
   * true for at least one match of `regex` on it (every non-overlapping match
   * is tried). Use it for what a regex cannot judge reliably, such as the
   * real host of a URL. `line` locates the match: its start `index` in the
   * pattern's view `text`, plus the same line's `code` and `raw` views (the
   * views keep columns, so a literal body blanked in `code` can be read from
   * `raw`).
   */
  accept?: (match: string, line: AcceptLine) => boolean;
  /**
   * The line view the regex is tested against (see {@link lexLines}):
   * `"code"` (default) blanks comments and string, template and regex bodies;
   * `"string"` keeps only string and template bodies; `"raw"` blanks only
   * comments; `"comment"` keeps only comment text (a hit in it is marked
   * {@link ScanHit.inComment}).
   */
  view?: ScanView;
  /**
   * `"raw"` view only: a match counts only when it starts at a code character
   * (not inside a string, template or regex body). Lets bracket access such as
   * `gs["log"](…)` be matched without matching the same text quoted.
   */
  startInCode?: boolean;
  /**
   * Body-level precondition: the pattern is tried on a field's lines only
   * when this regex matches somewhere in the field's whole code view
   * (comments blanked, literal bodies blanked, lines joined with `\n`). Lets a
   * rule pair two names that real code puts on different lines — the
   * evaluator built on one line and called on the next — while the hit still
   * points at the line of the call. Must not use the `g` or `y` flag.
   */
  bodyRequires?: RegExp;
}

/** Where an {@link ScanPattern.accept} match sits on its line. */
export interface AcceptLine {
  /** Start of the match in `text`. */
  index: number;
  /** The pattern's view of the line (the text the regex ran on). */
  text: string;
  /** The line's code view (comments and literal bodies blanked). */
  code: string;
  /** The line's raw view (only comments blanked). */
  raw: string;
}

/** One pattern match: where it is, never what it matched. */
export interface ScanHit {
  table: string;
  sysId: string;
  name: string;
  field: string;
  /** 1-based line number inside the field. */
  line: number;
  patternId: string;
  /**
   * Set when the row is inactive (`active` is not `true`). Only a scan with
   * {@link ScanOptions.includeInactive} reads such rows.
   */
  inactive?: true;
  /** Set when the pattern matched in the `"comment"` view. */
  inComment?: true;
}

/** Options of {@link scanScripts}. */
export interface ScanOptions {
  /**
   * Read inactive rows too: the `active=true` filter is dropped, `active` is
   * added to `sysparm_fields` and hits on inactive rows carry
   * {@link ScanHit.inactive}. For checks about what ships in the application
   * (an inactive record is still in the package), not about what runs.
   */
  includeInactive?: boolean;
  /**
   * Body-level rule, run once per scanned script field after the line
   * patterns, for what a per-line regex cannot judge (the shape of a whole
   * function). It gets the field's lexed views; its hits join the line
   * patterns' hits (same cap, artifacts and findings) and an `unverified`
   * reason makes the field unverified, so a body the rule cannot read never
   * passes. It must not echo script text in a reason.
   */
  inspectBody?: (lexed: LexedLines) => BodyInspection;
  /**
   * The fields hold markup (Jelly, HTML), not script: each scanned field's
   * text goes to this rule as written and is not lexed as JavaScript, so the
   * line patterns and {@link ScanOptions.inspectBody} do not run on it and an
   * unterminated literal is not looked for. Its result is taken as for
   * `inspectBody`.
   */
  inspectText?: (text: string) => BodyInspection;
}

/** What a {@link ScanOptions.inspectBody} rule found in one script field. */
export interface BodyInspection {
  /** Hits as a 1-based line and a pattern id. */
  hits?: readonly { line: number; patternId: string }[];
  /**
   * Why the field cannot be cleared, shown as
   * `<name> (<table>.<field>: <reason>)` in {@link ScanResult.unverified}.
   */
  unverified?: string;
}

/** What one {@link scanScripts} call saw. */
export interface ScanResult {
  /** At most {@link MAX_SCAN_HITS} hits, in read order. */
  hits: ScanHit[];
  /** Artifacts (rows) scanned across every source. */
  scanned: number;
  /** Sources whose read was security-trimmed — the caller fails closed. */
  trimmed: string[];
  /** Sources with a zero-row read and no pre-trim count (none vs. no access). */
  ambiguous: string[];
  /**
   * Script fields the scan could not clear, as
   * `<name> (<table>.<field>: <reason>)`: the field was not returned for the
   * row (a field-level ACL, or a column the instance does not have), or the
   * lexer hit an unterminated literal that may hide code (see
   * {@link LexedLines.unterminatedLine}). The caller degrades a clean verdict
   * to `warn`.
   */
  unverified: string[];
  /**
   * Tables of {@link ScriptSource.optional} sources the instance does not
   * have (the plugin is not installed): nothing to scan there. The caller
   * says so in its message ({@link missingNote}); the verdict is unchanged.
   */
  missing: string[];
  /** Hits found beyond the cap and not kept in `hits`. */
  dropped: number;
  /** {@link dropped}, counted per pattern id (a caller that judges by pattern). */
  droppedByPattern: Record<string, number>;
  /** `dropped > 0`: `hits` is not the full list. */
  truncated: boolean;
  /** Distinct artifacts (`table:sys_id`) with at least one hit, cap ignored. */
  artifacts: string[];
}

/** Global copies of the patterns' regexes, built once per pattern. */
const GLOBAL_REGEX = new WeakMap<ScanPattern, RegExp>();

function globalRegex(pattern: ScanPattern): RegExp {
  let global = GLOBAL_REGEX.get(pattern);
  if (!global) {
    const flags = pattern.regex.flags.replace(/[gy]/g, "");
    global = new RegExp(pattern.regex.source, `${flags}g`);
    GLOBAL_REGEX.set(pattern, global);
  }
  return global;
}

/**
 * True when `pattern` hits the line `text` (its view of the line): the regex
 * matches and, when set, `accept` takes the match. `code` and `raw` are the
 * same line's code and raw views (see {@link AcceptLine}). For a `"raw"`
 * pattern with `startInCode`, a match starting where `code` differs from
 * `text` (inside a literal body) does not count.
 */
export function patternMatches(
  pattern: ScanPattern,
  text: string,
  code?: string,
  raw?: string,
): boolean {
  const inCode =
    pattern.startInCode === true &&
    pattern.view === "raw" &&
    code !== undefined;
  if (!pattern.accept && !inCode) {
    pattern.regex.lastIndex = 0; // harmless guard against a stray g/y flag
    return pattern.regex.test(text);
  }
  for (const match of text.matchAll(globalRegex(pattern))) {
    if (inCode && code[match.index] !== text[match.index]) continue;
    if (
      !pattern.accept ||
      pattern.accept(match[0], {
        index: match.index,
        text,
        code: code ?? text,
        raw: raw ?? text,
      })
    ) {
      return true;
    }
  }
  return false;
}

/** Hits kept per scan; the rest are only counted (`dropped`). */
export const MAX_SCAN_HITS = 500;

/** What a {@link ScanPattern} is tested against (see {@link lexLines}). */
export type ScanView = "code" | "string" | "raw" | "comment";

/** One script, split into lines, in each {@link ScanView}. */
export interface LexedLines {
  /** Comments blanked; string, template and regex bodies replaced by spaces. */
  code: string[];
  /** Only string and template literal bodies; everything else blanked. */
  strings: string[];
  /** Comments blanked; everything else as written (the pre-lexer behaviour). */
  raw: string[];
  /** Only comment text (delimiters included); everything else blanked. */
  comments: string[];
  /**
   * 1-based line where the first unterminated literal starts — a quote string
   * or regex literal cut off by a line end, or a template literal, `${…}` part
   * or block comment still open at the end of the script — or `0` when every
   * literal is closed. Text after such a literal may be code the views hide,
   * so a scan that relies on them cannot clear the script.
   */
  unterminatedLine: number;
}

/** Keywords after which a `/` starts a regex literal rather than a division. */
const REGEX_AFTER_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
]);

/** Keywords whose parenthesised head (`if (…)`) may be followed by a regex. */
const REGEX_AFTER_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

/** The JavaScript line terminators: LF, CR, LINE SEPARATOR, PARAGRAPH SEPARATOR. */
function isLineTerminator(ch: string | undefined): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

/** How one source character shows up in each view. */
type Role = "code" | "comment" | "body" | "delim" | "regex";

function isIdentChar(ch: string): boolean {
  return /[\w$]/.test(ch) || ch.charCodeAt(0) > 127;
}

/**
 * Lex `script` once into three line views — line `i` of every view is line
 * `i + 1` of the source, and every source character keeps its column (blanked
 * text becomes spaces; a CRLF line ending is dropped like LF). Every
 * JavaScript line terminator ends a line: LF, CRLF, a lone CR, U+2028 and
 * U+2029. A heuristic lexer, not a parser:
 * - `//` comments end at the line end; block comments may span lines;
 * - '…' and "…" end at the newline when unterminated (a backslash-newline
 *   continues them); template literals may span lines, and their `${…}`
 *   parts are code (brace depth is tracked, so `}` inside a nested string or
 *   object literal does not end them);
 * - a `/` opens a regex literal when the previous significant token is a
 *   punctuator other than `)` `]`, a `}`, the `)` that closes an `if` /
 *   `while` / `for` / `with` head, one of `return typeof instanceof in of new
 *   delete void throw case do else`, or the start of the script; `[…]` classes
 *   are tracked so a `/` inside one does not close it. Otherwise — after an
 *   operand, a `)` `]` or a postfix `++` / `--` — it is a division;
 * - an unterminated literal is reported in `unterminatedLine`.
 */
export function lexLines(script: string): LexedLines {
  const out: LexedLines = {
    code: [],
    strings: [],
    raw: [],
    comments: [],
    unterminatedLine: 0,
  };
  let code = "";
  let strings = "";
  let raw = "";
  let comments = "";
  let state: "code" | "line" | "block" | "'" | '"' | "`" | "regex" = "code";
  // Open `${…}` expressions, innermost last: the `{` depth inside each.
  const templates: number[] = [];
  // The line each enclosing template literal of an open `${…}` started on.
  const templateStarts: number[] = [];
  let inClass = false;
  // The previous significant code token, for the regex-or-division decision.
  let prev: "start" | "punct" | "close" | "word" | "literal" = "start";
  let word = "";
  let inWord = false;
  // The last character was a backslash-newline inside a quote string.
  let continued = false;
  // Open `(`, innermost last: whether it starts an `if`/`while`/`for` head.
  const parens: boolean[] = [];
  // 1-based line where the current string, template, regex or block comment
  // (or the outermost open `${…}`) started.
  let openedAt = 0;
  const line = (): number => out.code.length + 1;
  const unterminated = (at: number): void => {
    if (out.unterminatedLine === 0) out.unterminatedLine = at;
  };

  const emit = (ch: string, role: Role): void => {
    raw += role === "comment" ? " " : ch;
    code += role === "code" || role === "delim" ? ch : " ";
    strings += role === "body" ? ch : " ";
    comments += role === "comment" ? ch : " ";
  };
  const endLine = (): void => {
    out.code.push(code);
    out.strings.push(strings);
    out.raw.push(raw);
    out.comments.push(comments);
    code = strings = raw = comments = "";
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    const next = script[i + 1];
    if (ch === "\r" && next === "\n") continue;
    if (isLineTerminator(ch)) {
      endLine();
      inWord = false;
      if (state === "line") state = "code";
      else if (continued) continued = false;
      else if (state === "'" || state === '"' || state === "regex") {
        unterminated(openedAt);
        state = "code";
        prev = "literal";
      }
      continue;
    }
    switch (state) {
      case "line":
      case "block":
        if (state === "block" && ch === "*" && next === "/") {
          emit(ch, "comment");
          emit(next, "comment");
          i++;
          state = "code";
        } else {
          emit(ch, "comment");
        }
        break;
      case "'":
      case '"':
      case "`":
        if (ch === "\\" && next !== undefined) {
          emit(ch, "body");
          // A backslash-newline continues the literal on the next line.
          if (!isLineTerminator(next)) {
            emit(next, "body");
            i++;
          } else if (state !== "`") {
            continued = true;
          }
        } else if (ch === state) {
          emit(ch, "delim");
          state = "code";
          prev = "literal";
        } else if (state === "`" && ch === "$" && next === "{") {
          emit(ch, "code");
          emit(next, "code");
          i++;
          // Remember where the template started, to report it if it never closes.
          templates.push(0);
          templateStarts.push(openedAt);
          state = "code";
          prev = "punct";
        } else {
          emit(ch, "body");
        }
        break;
      case "regex":
        if (ch === "\\" && next !== undefined && !isLineTerminator(next)) {
          emit(ch, "regex");
          emit(next, "regex");
          i++;
        } else if (ch === "/" && !inClass) {
          emit(ch, "delim");
          state = "code";
          prev = "literal";
        } else {
          if (ch === "[") inClass = true;
          else if (ch === "]") inClass = false;
          emit(ch, "regex");
        }
        break;
      default: {
        if (ch === "/" && next === "/") {
          emit(ch, "comment");
          emit(next, "comment");
          i++;
          state = "line";
          inWord = false;
          break;
        }
        if (ch === "/" && next === "*") {
          emit(ch, "comment");
          emit(next, "comment");
          i++;
          state = "block";
          openedAt = line();
          inWord = false;
          break;
        }
        if (isIdentChar(ch)) {
          word = inWord ? word + ch : ch;
          inWord = true;
          prev = "word";
          emit(ch, "code");
          break;
        }
        inWord = false;
        if (/\s/.test(ch)) {
          emit(ch, "code");
          break;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
          emit(ch, "delim");
          state = ch;
          openedAt = line();
          break;
        }
        if (ch === "/") {
          const regexAllowed =
            prev === "start" ||
            prev === "punct" ||
            (prev === "word" && REGEX_AFTER_KEYWORDS.has(word));
          if (regexAllowed) {
            emit(ch, "delim");
            state = "regex";
            openedAt = line();
            inClass = false;
            break;
          }
        }
        if ((ch === "+" || ch === "-") && next === ch) {
          // `++` / `--` right after an operand is postfix: the expression
          // stays an operand, so a following `/` is a division.
          const operand: boolean =
            prev === "close" ||
            prev === "literal" ||
            (prev === "word" && !REGEX_AFTER_KEYWORDS.has(word));
          emit(ch, "code");
          emit(next, "code");
          i++;
          prev = operand ? "close" : "punct";
          break;
        }
        if (templates.length > 0 && (ch === "{" || ch === "}")) {
          const depth = templates[templates.length - 1]!;
          if (ch === "{") templates[templates.length - 1] = depth + 1;
          else if (depth > 0) templates[templates.length - 1] = depth - 1;
          else {
            // The `}` that closes a `${…}`: back inside the template literal.
            templates.pop();
            openedAt = templateStarts.pop() ?? openedAt;
            emit(ch, "code");
            state = "`";
            break;
          }
        }
        if (ch === "(") {
          parens.push(prev === "word" && REGEX_AFTER_PAREN_KEYWORDS.has(word));
        }
        // A `)` closing an `if (…)`-style head, or a `}` closing a block, ends
        // a statement part: a `/` after it starts a regex literal.
        prev =
          ch === ")"
            ? parens.pop() === true
              ? "punct"
              : "close"
            : ch === "]"
              ? "close"
              : "punct";
        emit(ch, "code");
      }
    }
  }
  if (state !== "code" && state !== "line") unterminated(openedAt);
  else if (templates.length > 0) {
    unterminated(templateStarts[0] ?? 1);
  }
  endLine();
  return out;
}

/**
 * The text of every line of `script` with comments blanked out — the `raw`
 * view of {@link lexLines} (strings, templates and regex literals are kept as
 * written). Line `i` of the result is line `i + 1` of the source.
 */
export function codeLines(script: string): string[] {
  return lexLines(script).raw;
}

/**
 * A script field's raw text — NOT trimmed, so line numbers stay exact — or
 * `undefined` when the row does not carry the field at all (absent, as
 * opposed to blank).
 */
function rawScript(
  row: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = row[field];
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : str(row, field);
}

/** `unverified` entries shown in a message; the rest are counted. */
const MAX_UNVERIFIED_SHOWN = 10;

/**
 * The ` (Not confirmed: …)` suffix for the zero-row reads without a pre-trim
 * count (`ambiguous`) and the script fields that could not be cleared
 * (`unverified`), or `""` when both are empty. A check whose scan would
 * otherwise pass returns `warn` when this is non-empty.
 */
export function blindNote(
  ambiguous: readonly string[],
  unverified: readonly string[],
): string {
  const parts: string[] = [];
  if (ambiguous.length > 0) {
    parts.push(`no rows and no pre-trim count for ${ambiguous.join(", ")}`);
  }
  if (unverified.length > 0) {
    const shown = unverified.slice(0, MAX_UNVERIFIED_SHOWN).join(", ");
    const more = unverified.length - MAX_UNVERIFIED_SHOWN;
    parts.push(
      `script not fully scanned in ${shown}${more > 0 ? `, … and ${more} more` : ""}`,
    );
  }
  return parts.length > 0 ? ` (Not confirmed: ${parts.join("; ")}.)` : "";
}

/**
 * The ` (Skipped …)` suffix naming the optional tables a scan found missing
 * ({@link ScanResult.missing}), or `""` when there are none. Informational:
 * an instance without the plugin ships no such scripts.
 */
export function missingNote(missing: readonly string[]): string {
  const tables = [...new Set(missing)];
  if (tables.length === 0) return "";
  return ` (Skipped ${tables.join(", ")}: table not found — the plugin that provides it is not installed.)`;
}

/**
 * Scan the script fields of every active, in-scope row of each source (every
 * in-scope row, active or not, with `options.includeInactive` or for a source
 * whose table has no `active` column).
 * `scopeClause` is the resolved scope filter (`resolveScope(...).clause`).
 * No `sysparm_limit`: the client auto-paginates, so every row is seen.
 */
export async function scanScripts(
  ctx: PreflightContext,
  scopeClause: string,
  sources: readonly ScriptSource[],
  patterns: readonly ScanPattern[],
  options: ScanOptions = {},
): Promise<ScanResult> {
  const includeInactive = options.includeInactive === true;
  const out: ScanResult = {
    hits: [],
    scanned: 0,
    trimmed: [],
    ambiguous: [],
    unverified: [],
    missing: [],
    dropped: 0,
    droppedByPattern: {},
    truncated: false,
    artifacts: [],
  };
  const artifacts = new Set<string>();
  for (const source of sources) {
    const hasActive = source.noActiveFlag !== true;
    let meta: TableQueryResult;
    try {
      meta = await ctx.http.table(source.table).queryWithMeta({
        sysparm_query: and(
          scopeClause,
          hasActive && !includeInactive ? eq("active", "true") : "",
          source.extraQuery ?? "",
        ),
        sysparm_fields: [
          ...new Set([
            "sys_id",
            source.nameField,
            ...source.scriptFields,
            ...Object.values(source.fieldGates ?? {}).map((g) => g.field),
            ...(source.rowGate ? [source.rowGate.field] : []),
            ...(hasActive && includeInactive ? ["active"] : []),
          ]),
        ].join(","),
      });
    } catch (err) {
      // Only ServiceNow's own "no such table" answer for a plugin's table is
      // a skip; any other failed read is thrown and fails the check closed.
      if (source.optional === true && isMissingTable(err)) {
        out.missing.push(source.table);
        continue;
      }
      throw err;
    }
    const label = `${source.table}.${source.scriptFields.join("/")}`;
    if (meta.securityTrimmed) out.trimmed.push(label);
    else if (meta.rows.length === 0 && triageZeroRead(meta) === "ambiguous") {
      out.ambiguous.push(label);
    }
    for (const row of meta.rows) {
      const sysId = str(row, "sys_id");
      const name = str(row, source.nameField) || sysId || "(unnamed)";
      if (source.rowGate) {
        const gateValue = rawScript(row, source.rowGate.field)?.trim();
        if (!gateValue) {
          out.unverified.push(
            `${name} (${source.table}.${source.rowGate.field}: not returned)`,
          );
          continue;
        }
        if (gateValue !== source.rowGate.equals) continue;
      }
      out.scanned++;
      // An `active` value the row does not carry is not labelled inactive.
      const activeValue =
        hasActive && includeInactive ? rawScript(row, "active") : undefined;
      const inactive =
        activeValue !== undefined && activeValue.trim() !== "true";
      for (const field of source.scriptFields) {
        const gate = source.fieldGates?.[field];
        if (gate) {
          const gateValue = rawScript(row, gate.field);
          if (gateValue === undefined) {
            out.unverified.push(
              `${name} (${source.table}.${gate.field}: not returned)`,
            );
            continue;
          }
          if (gateValue.trim() !== gate.equals) continue;
        }
        const script = rawScript(row, field);
        if (script === undefined) {
          out.unverified.push(
            `${name} (${source.table}.${field}: not returned)`,
          );
          continue;
        }
        if (script.trim() === "") continue;
        const addHit = (
          line: number,
          patternId: string,
          inComment: boolean,
        ): void => {
          artifacts.add(`${source.table}:${sysId || name}`);
          if (out.hits.length >= MAX_SCAN_HITS) {
            out.dropped++;
            out.droppedByPattern[patternId] =
              (out.droppedByPattern[patternId] ?? 0) + 1;
            return;
          }
          const hit: ScanHit = {
            table: source.table,
            sysId,
            name,
            field,
            line,
            patternId,
          };
          if (inactive) hit.inactive = true;
          if (inComment) hit.inComment = true;
          out.hits.push(hit);
        };
        const take = (inspection: BodyInspection): void => {
          for (const hit of inspection.hits ?? []) {
            addHit(hit.line, hit.patternId, false);
          }
          if (inspection.unverified !== undefined) {
            out.unverified.push(
              `${name} (${source.table}.${field}: ${inspection.unverified})`,
            );
          }
        };
        if (options.inspectText) {
          take(options.inspectText(script));
          continue;
        }
        const lexed = lexLines(script);
        if (lexed.unterminatedLine > 0) {
          out.unverified.push(
            `${name} (${source.table}.${field}:${lexed.unterminatedLine}: unterminated literal)`,
          );
        }
        const views: Record<ScanView, string[]> = {
          code: lexed.code,
          string: lexed.strings,
          raw: lexed.raw,
          comment: lexed.comments,
        };
        // Patterns whose body-level precondition this field does not meet.
        let body: string | undefined;
        const active = patterns.filter((pattern) => {
          if (!pattern.bodyRequires) return true;
          body ??= lexed.code.join("\n");
          pattern.bodyRequires.lastIndex = 0; // guard against a stray g/y flag
          return pattern.bodyRequires.test(body);
        });
        lexed.raw.forEach((_, index) => {
          const lineIds = new Set<string>();
          for (const pattern of active) {
            if (lineIds.has(pattern.id)) continue;
            const text = views[pattern.view ?? "code"][index]!;
            if (
              !patternMatches(
                pattern,
                text,
                lexed.code[index],
                lexed.raw[index],
              )
            ) {
              continue;
            }
            lineIds.add(pattern.id);
            addHit(index + 1, pattern.id, pattern.view === "comment");
          }
        });
        if (options.inspectBody) take(options.inspectBody(lexed));
      }
    }
  }
  out.artifacts = [...artifacts];
  out.truncated = out.dropped > 0;
  return out;
}

/** `, inactive record` / `, in a comment` for a hit's {@link ScanHit} markers. */
function hitNotes(hit: ScanHit): string {
  return (
    (hit.inactive ? ", inactive record" : "") +
    (hit.inComment ? ", in a comment" : "")
  );
}

/**
 * `name (field:line, pattern), …` for the hits, with an `… and N more` suffix
 * when `dropped` is positive; a hit on an inactive row or in a comment adds
 * `, inactive record` / `, in a comment` inside its parentheses. Never
 * includes matched text.
 */
export function describeHits(hits: readonly ScanHit[], dropped = 0): string {
  const list = hits
    .map(
      (h) => `${h.name} (${h.field}:${h.line}, ${h.patternId}${hitNotes(h)})`,
    )
    .join(", ");
  return dropped > 0 ? `${list}, … and ${dropped} more` : list;
}

/** The `findings` / `findingsTruncated` pair a scan-based check attaches. */
export type ScanFindings = Pick<CheckResult, "findings" | "findingsTruncated">;

/**
 * One finding per hit: kind `pattern:<patternId>`, location
 * `{table, sysId, recordName, field, line}` and the message
 * `"<patternId> in <table>.<field> of <name> (line N)"` — `(line N, inactive
 * record, in a comment)` when the hit carries those markers — never the
 * matched text. The id leaves the line out (so an edit above a hit keeps it); when the
 * same pattern hits the same field again, the second and later occurrences get
 * an ordinal-salted id so every finding of a result stays distinct.
 * `dropped` (hits beyond the cap) becomes `findingsTruncated`. Returns `{}`
 * when there is nothing to report.
 */
export function hitsToFindings(
  check: string,
  hits: readonly ScanHit[],
  dropped = 0,
): ScanFindings {
  const seen = new Map<string, number>();
  const findings: Finding[] = hits.map((h) => {
    const kind = `pattern:${h.patternId}`;
    const identity: FindingLocation = { table: h.table, field: h.field };
    if (h.sysId !== "") identity.sysId = h.sysId;
    const finding = makeFinding(
      check,
      kind,
      `${h.patternId} in ${h.table}.${h.field} of ${h.name} (line ${h.line}${hitNotes(h)})`,
      { ...identity, recordName: h.name, line: h.line },
    );
    const occurrence = (seen.get(finding.id) ?? 0) + 1;
    seen.set(finding.id, occurrence);
    if (occurrence > 1) {
      finding.id = findingId(check, kind, {
        ...identity,
        logicalId: `occurrence:${occurrence}`,
      });
    }
    return finding;
  });
  const out: ScanFindings = {};
  if (findings.length > 0) out.findings = findings;
  if (dropped > 0) out.findingsTruncated = dropped;
  return out;
}

/*
 * Standard script sources (ADD-5-0 source table). Field names are the
 * out-of-box dictionary names; the `sys_transform_script` label column is
 * unverified against a live instance.
 */

/** Business rules (`sys_script`). */
export const BUSINESS_RULES: ScriptSource = {
  table: "sys_script",
  nameField: "name",
  scriptFields: ["script"],
};
const SCRIPT_INCLUDES: ScriptSource = {
  table: "sys_script_include",
  nameField: "name",
  scriptFields: ["script"],
};
const SCHEDULED_SCRIPTS: ScriptSource = {
  table: "sysauto_script",
  nameField: "name",
  scriptFields: ["script"],
};
/** Scripted REST operations (`sys_ws_operation.operation_script`). */
export const REST_OPERATIONS: ScriptSource = {
  table: "sys_ws_operation",
  nameField: "name",
  scriptFields: ["operation_script"],
};
const TRANSFORM_MAPS: ScriptSource = {
  table: "sys_transform_map",
  nameField: "name",
  scriptFields: ["script"],
};
// A transform script has no name of its own; label it by its map reference.
const TRANSFORM_SCRIPTS: ScriptSource = {
  table: "sys_transform_script",
  nameField: "map",
  scriptFields: ["script"],
};
/** Client scripts (`sys_script_client`). */
export const CLIENT_SCRIPTS: ScriptSource = {
  table: "sys_script_client",
  nameField: "name",
  scriptFields: ["script"],
};
const UI_SCRIPTS: ScriptSource = {
  table: "sys_ui_script",
  nameField: "name",
  scriptFields: ["script"],
};
const UI_POLICIES: ScriptSource = {
  table: "sys_ui_policy",
  nameField: "short_description",
  scriptFields: ["script_true", "script_false"],
};

/*
 * UI actions (RR-22, SN-16). There is no `client_script` column: with
 * `client=true` the browser code lives in `script` (`onclick` names its entry
 * function), otherwise `script` runs on the server; workspace client code is
 * always in `client_script_v2`. Live-checked 2026-11-25: the dictionary has
 * `script`, `client` (boolean), `client_script_v2` and `onclick` but no
 * `client_script`, and `client=true` / `client!=true^ORclientISEMPTY` split
 * the active rows exactly.
 * live-unverified: a `client=true` script that also carries a server half
 * (the `typeof window == 'undefined'` idiom) is scanned as client code only
 * (RR-L1).
 */
/** UI actions whose `script` runs on the server (`client` is not `true`). */
export const UI_ACTIONS_SERVER: ScriptSource = {
  table: "sys_ui_action",
  nameField: "name",
  scriptFields: ["script"],
  // `!=` skips empty values, so an unset flag is matched explicitly.
  extraQuery: "client!=true^ORclientISEMPTY",
};
const UI_ACTIONS_CLIENT: ScriptSource = {
  table: "sys_ui_action",
  nameField: "name",
  scriptFields: ["script", "client_script_v2"],
  fieldGates: { script: { field: "client", equals: "true" } },
};
const UI_ACTIONS_ALL: ScriptSource = {
  table: "sys_ui_action",
  nameField: "name",
  scriptFields: ["script", "client_script_v2"],
};

/*
 * Service Portal widgets. `script` is the server script; `client_script` (the
 * client controller) and `link` (the link function) run in the browser, so
 * the table is split by side like the UI actions and read once for the
 * combined list. The table has no `active` column, and the Service Portal
 * plugin provides it, so an instance may not have it at all.
 * Column names and the absent `active` match the dictionary export the tests
 * use (test/fixtures/sn-dictionary.australia.json).
 * live-unverified: no scan of these fields has run against a live instance,
 * and the answer of an instance without Service Portal to a read of
 * `sp_widget` is assumed to be the Table API's "Invalid table" (HTTP 400) or
 * a 404 in the ServiceNow error envelope.
 */
const WIDGET_SOURCE = {
  table: "sp_widget",
  nameField: "name",
  noActiveFlag: true,
  optional: true,
} as const;
/** Service Portal widget server scripts (`sp_widget.script`). */
export const WIDGETS_SERVER: ScriptSource = {
  ...WIDGET_SOURCE,
  scriptFields: ["script"],
};
const WIDGETS_CLIENT: ScriptSource = {
  ...WIDGET_SOURCE,
  scriptFields: ["client_script", "link"],
};
const WIDGETS_ALL: ScriptSource = {
  ...WIDGET_SOURCE,
  scriptFields: ["script", "client_script", "link"],
};

/*
 * Fix scripts. The table has no `active` column (dictionary export, as
 * above): every in-scope fix script ships and is scanned.
 * live-unverified: not yet scanned on a live instance.
 */
const FIX_SCRIPTS: ScriptSource = {
  table: "sys_script_fix",
  nameField: "name",
  scriptFields: ["script"],
  noActiveFlag: true,
};

/*
 * Script actions and inbound email actions: server scripts run by an event
 * and by an incoming email.
 * live-unverified: the tables are not in the dictionary export; `name`,
 * `script` and `active` are the out-of-box column names as documented, not
 * confirmed on a live instance.
 */
const SCRIPT_ACTIONS: ScriptSource = {
  table: "sysevent_script_action",
  nameField: "name",
  scriptFields: ["script"],
};
const INBOUND_EMAIL_ACTIONS: ScriptSource = {
  table: "sysevent_in_email_action",
  nameField: "name",
  scriptFields: ["script"],
};

/*
 * UI pages. `processing_script` runs on the server when the page is
 * submitted, `client_script` in the browser; the table has no `active`
 * column (dictionary export, as above). The Jelly in `html` — its
 * `<g:evaluate>` blocks included — is not scanned.
 * live-unverified: not yet scanned on a live instance.
 */
const UI_PAGE_SOURCE = {
  table: "sys_ui_page",
  nameField: "name",
  noActiveFlag: true,
} as const;
/** UI Page processing scripts (`sys_ui_page.processing_script`). */
export const UI_PAGES_SERVER: ScriptSource = {
  ...UI_PAGE_SOURCE,
  scriptFields: ["processing_script"],
};
const UI_PAGES_CLIENT: ScriptSource = {
  ...UI_PAGE_SOURCE,
  scriptFields: ["client_script"],
};
const UI_PAGES_ALL: ScriptSource = {
  ...UI_PAGE_SOURCE,
  scriptFields: ["processing_script", "client_script"],
};

/** Sources whose script fields run on the server. */
export const SERVER_SCRIPT_SOURCES: readonly ScriptSource[] = [
  BUSINESS_RULES,
  SCRIPT_INCLUDES,
  UI_ACTIONS_SERVER,
  SCHEDULED_SCRIPTS,
  REST_OPERATIONS,
  TRANSFORM_MAPS,
  TRANSFORM_SCRIPTS,
  WIDGETS_SERVER,
  FIX_SCRIPTS,
  SCRIPT_ACTIONS,
  INBOUND_EMAIL_ACTIONS,
  UI_PAGES_SERVER,
];

/** Sources whose script fields run in the browser. */
export const CLIENT_SCRIPT_SOURCES: readonly ScriptSource[] = [
  CLIENT_SCRIPTS,
  UI_SCRIPTS,
  UI_POLICIES,
  UI_ACTIONS_CLIENT,
  WIDGETS_CLIENT,
  UI_PAGES_CLIENT,
];

/** Every source, server and client, reading each table once. */
export const ALL_SCRIPT_SOURCES: readonly ScriptSource[] = [
  BUSINESS_RULES,
  SCRIPT_INCLUDES,
  UI_ACTIONS_ALL,
  SCHEDULED_SCRIPTS,
  REST_OPERATIONS,
  TRANSFORM_MAPS,
  TRANSFORM_SCRIPTS,
  CLIENT_SCRIPTS,
  UI_SCRIPTS,
  UI_POLICIES,
  WIDGETS_ALL,
  FIX_SCRIPTS,
  SCRIPT_ACTIONS,
  INBOUND_EMAIL_ACTIONS,
  UI_PAGES_ALL,
];

/** The distinct table names of `sources`, in order (for `CheckMeta.tables`). */
export function sourceTables(sources: readonly ScriptSource[]): string[] {
  return [...new Set(sources.map((s) => s.table))];
}

/**
 * The distinct tables of the {@link ScriptSource.optional} sources in
 * `sources`, in order (for `CheckMeta.optionalTables`).
 */
export function optionalSourceTables(
  sources: readonly ScriptSource[],
): string[] {
  return sourceTables(sources.filter((s) => s.optional === true));
}
