import { advisoryScanCheck, lineAt } from "./advisory-scan.js";
import { UI_PAGE_HTML, UNTERMINATED_TAG, parseMarkup } from "./markup-scan.js";
import type { BodyInspection } from "./script-scan.js";

/** The pattern id of a hit: one per evaluate tag with an interpolation. */
const PATTERN_ID = "interpolated-evaluate";

const EVALUATE = /^g2?:evaluate$/;
/** A Jelly expression of either phase. */
const EXPRESSION = /\$[{[]/;

/**
 * Rule of the field: every `<g:evaluate>` / `<g2:evaluate>` whose script (its
 * content or its `expression` attribute) has a `${…}` or `$[…]` in it.
 */
export function interpolatedEvaluates(html: string): BodyInspection {
  const markup = parseMarkup(html);
  const hits: { line: number; patternId: string }[] = [];
  for (const tag of markup.tags) {
    if (!EVALUATE.test(tag.name)) continue;
    const script = `${tag.attributes.get("expression")?.value ?? ""}\n${tag.content ?? ""}`;
    if (EXPRESSION.test(script)) {
      hits.push({ line: lineAt(html, tag.offset), patternId: PATTERN_ID });
    }
  }
  return {
    hits,
    ...(markup.unterminatedTag ? { unverified: UNTERMINATED_TAG } : {}),
  };
}

/**
 * Certification rule 3.5 (`ci/certification/CHECKLIST.md`): no dynamic JEXL
 * in `<g:evaluate>`. A `${…}` or `$[…]` inside the script is replaced by its
 * value before the script is compiled, so the script is parsed again on every
 * request and a value becomes code. Set `jelly="true"` and read the variable
 * as `jelly.<name>` instead.
 *
 * The `html` of every UI Page in scope is scanned for `<g:evaluate>` and
 * `<g2:evaluate>` tags whose content or `expression` attribute holds a Jelly
 * expression. Each such tag is one finding, on the line of the tag. Comments
 * are skipped. Messages name the page and the line, never the script.
 *
 * Known limits: a `${` inside a JavaScript string or template literal of the
 * script counts as an expression, as Jelly itself would read it; UI Macros
 * are not read.
 */
export const jellyEvaluate = advisoryScanCheck({
  name: "jelly-evaluate",
  description:
    "No <g:evaluate> in a UI Page builds its script from a Jelly expression; read variables as jelly.<name>. Advisory.",
  rule: "3.5",
  sources: [UI_PAGE_HTML],
  inspectText: interpolatedEvaluates,
  counted: "<g:evaluate> tag(s) with a Jelly expression in the script",
  single: "<g:evaluate> with a Jelly expression in its script",
  subject: "Jelly expressions inside <g:evaluate>",
  scripts: "UI Page",
  advice:
    'The expression is pasted into the script before it runs; set jelly="true" on the tag and read the variable as jelly.<name>.',
  remediation:
    'Do not put ${…} or $[…] inside a <g:evaluate> script: add jelly="true" to the tag and read the Jelly variable as jelly.<name>, so the script stays constant and a value never becomes code.',
  verdicts: {
    pass: "No <g:evaluate> or <g2:evaluate> script holds a Jelly expression in any in-scope UI Page, or the scope ships none.",
    warn: "An evaluate tag whose script holds ${…} or $[…], no scope, an ambiguous zero-row read, or a page that could not be fully scanned (html not returned, a tag that never closes).",
    fail: "The UI Page read was security-trimmed.",
  },
});
