import { advisoryScanCheck, lineAt } from "./advisory-scan.js";
import {
  UI_PAGE_HTML,
  UNTERMINATED_TAG,
  WIDGET_TEMPLATE,
  parseMarkup,
} from "./markup-scan.js";
import type { BodyInspection } from "./script-scan.js";

/** The pattern id of a hit: one per link that opens an unprotected tab. */
const PATTERN_ID = "blank-target-without-noopener";

/** Tags whose `target` opens a browsing context. */
const LINKS = /^(?:a|area|form)$/;
/** A `rel` token that cuts the new tab off from its opener. */
const PROTECTED = /(?:^|\s)(?:noopener|noreferrer)(?:\s|$)/i;

/**
 * Rule of the field: every `<a>`, `<area>` and `<form>` with
 * `target="_blank"` whose `rel` has neither `noopener` nor `noreferrer`.
 */
export function unprotectedBlankTargets(html: string): BodyInspection {
  const markup = parseMarkup(html);
  const hits: { line: number; patternId: string }[] = [];
  for (const tag of markup.tags) {
    if (!LINKS.test(tag.name)) continue;
    const target = tag.attributes.get("target")?.value.trim().toLowerCase();
    if (target !== "_blank") continue;
    if (PROTECTED.test(tag.attributes.get("rel")?.value ?? "")) continue;
    hits.push({ line: lineAt(html, tag.offset), patternId: PATTERN_ID });
  }
  return {
    hits,
    ...(markup.unterminatedTag ? { unverified: UNTERMINATED_TAG } : {}),
  };
}

/**
 * Certification rule 7.4 (`ci/certification/CHECKLIST.md`) — Security: a link
 * that opens a new tab carries `rel="noopener noreferrer nofollow"`. Without
 * `noopener` the opened page can reach back through `window.opener` and
 * replace the page the user came from.
 *
 * The `html` of every UI Page and the `template` of every Service Portal
 * widget in scope are scanned for `<a>`, `<area>` and `<form>` tags with
 * `target="_blank"` whose `rel` holds neither `noopener` nor `noreferrer`
 * (which implies it). Comments are skipped. Messages name the artifact,
 * field and line, never the link.
 *
 * Known limits: the rule asks for all three tokens and the scan only for the
 * one that closes the hole; a target set by an expression (`{{…}}`,
 * `ng-attr-target`) or from script (`window.open`) is not seen; UI Macros
 * are not read.
 */
export const tabnabbing = advisoryScanCheck({
  name: "tabnabbing",
  description:
    'Every link a UI Page or widget template opens in a new tab (target="_blank") has rel="noopener". Advisory.',
  rule: "7.4",
  sources: [UI_PAGE_HTML, WIDGET_TEMPLATE],
  inspectText: unprotectedBlankTargets,
  counted: 'target="_blank" link(s) without rel="noopener"',
  single: 'target="_blank" link without rel="noopener"',
  subject: 'target="_blank" links without rel="noopener"',
  scripts: "UI Page and widget template",
  advice:
    'The opened page can reach the opener through window.opener; add rel="noopener noreferrer nofollow".',
  remediation:
    'Add rel="noopener noreferrer nofollow" to every <a>, <area> and <form> that has target="_blank", so the page it opens cannot reach back through window.opener.',
  verdicts: {
    pass: 'Every target="_blank" link has rel="noopener" or rel="noreferrer" in the UI Pages and widget templates in scope, or the scope ships none.',
    warn: 'A target="_blank" link without noopener, no scope, an ambiguous zero-row read, or markup that could not be fully scanned (field not returned, a tag that never closes).',
    fail: "A UI Page or widget read was security-trimmed.",
  },
});
