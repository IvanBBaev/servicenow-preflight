import { advisoryScanCheck, lineAt } from "./advisory-scan.js";
import { UI_PAGE_HTML, UNTERMINATED_TAG, parseMarkup } from "./markup-scan.js";
import type { BodyInspection } from "./script-scan.js";

/** The pattern id of a hit: one per unescaped phase-two expression. */
const PATTERN_ID = "unescaped-expression";

/** `$[ … ]` on one line. */
const PHASE_TWO = /\$\[([^\]\n]*)\]/g;
/** An expression that names its escaping: `HTML:`, `JS:`, `JS,HTML:`. */
const ESCAPED = /^\s*(?:HTML|JS)(?:\s*,\s*(?:HTML|JS))*\s*:/;
/** The entity shortcuts: they print one fixed character. */
const ENTITY = /^\s*(?:AMP|AND|LT|GT|SP)\s*$/;
/** Jelly and Glide tags: an expression in their attributes is logic. */
const JELLY_TAG = /^(?:j2?|g2?):/;

/**
 * Rule of the field: every `$[…]` that is output — in text, or in an
 * attribute of an HTML tag — and does not start with `HTML:` or `JS:`.
 */
export function unescapedExpressions(html: string): BodyInspection {
  const markup = parseMarkup(html);
  const logic = markup.tags.filter((tag) => JELLY_TAG.test(tag.name));
  const hits: { line: number; patternId: string }[] = [];
  for (const match of markup.text.matchAll(PHASE_TWO)) {
    const inner = match[1]!;
    if (ESCAPED.test(inner) || ENTITY.test(inner)) continue;
    const at = match.index;
    if (logic.some((tag) => at >= tag.offset && at < tag.end)) continue;
    hits.push({ line: lineAt(markup.text, at), patternId: PATTERN_ID });
  }
  return {
    hits,
    ...(markup.unterminatedTag ? { unverified: UNTERMINATED_TAG } : {}),
  };
}

/**
 * Certification rule 2.4 (`ci/certification/CHECKLIST.md`) — Medium: escape
 * what a UI Page's Jelly prints. A phase-two expression (`$[…]`) that prints
 * a value a user can influence, with no escaping, is a cross-site scripting
 * hole.
 *
 * The `html` of every UI Page in scope is scanned for `$[…]` that is output:
 * in text (the content of a `<script>` included) or in an attribute of an
 * HTML tag. An expression that names its escaping (`$[HTML:…]`, `$[JS:…]`,
 * `$[JS,HTML:…]`) passes, and so do the entity shortcuts (`$[SP]`, `$[AMP]`,
 * `$[AND]`, `$[LT]`, `$[GT]`). An expression in an attribute of a Jelly or
 * Glide tag (`<j2:if test="$[…]">`) is logic, not output, and comments are
 * skipped. Messages name the page and the line, never the expression.
 *
 * Known limits: the scan cannot tell a value a user can influence from a
 * constant, so every unprefixed `$[…]` that is output is reported; an
 * expression split over lines is not seen; an attribute of a Glide tag that
 * ends up printed (a macro argument) is not judged; UI Macros are not read.
 */
export const jellyEscaping = advisoryScanCheck({
  name: "jelly-escaping",
  description:
    "Every phase-two Jelly expression a UI Page prints names its escaping ($[HTML:…], $[JS:…]). Advisory.",
  rule: "2.4",
  sources: [UI_PAGE_HTML],
  inspectText: unescapedExpressions,
  counted: "$[…] expression(s) printed without HTML: or JS: escaping",
  single: "unescaped $[…] output",
  subject: "unescaped Jelly output",
  scripts: "UI Page",
  advice:
    "A value printed with $[…] is not escaped; write $[HTML:…] in markup and $[JS:…] in script, or justify a value no user can influence.",
  remediation:
    "Name the escaping of every value a UI Page prints in phase two: $[HTML:value] in markup and attributes, $[JS:value] inside a script, $[JS,HTML:value] in an inline event handler. Escape on the server (GlideStringUtil) where the value is built into markup.",
  verdicts: {
    pass: "No $[…] is printed without HTML: or JS: in the html of any in-scope UI Page, or the scope ships none.",
    warn: "A $[…] printed without escaping (the scan cannot tell whether a user can influence it), no scope, an ambiguous zero-row read, or a page that could not be fully scanned (html not returned, a tag that never closes).",
    fail: "The UI Page read was security-trimmed.",
  },
});
