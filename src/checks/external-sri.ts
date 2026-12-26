import { advisoryScanCheck, lineAt } from "./advisory-scan.js";
import {
  UI_PAGE_HTML,
  UNTERMINATED_TAG,
  WIDGET_TEMPLATE,
  parseMarkup,
} from "./markup-scan.js";
import type { BodyInspection } from "./script-scan.js";

/** The pattern id of a hit: one per external tag without `integrity`. */
const PATTERN_ID = "missing-integrity";

/** A URL on another host: absolute, or protocol-relative. */
const EXTERNAL = /^\s*(?:https?:)?\/\//i;

/**
 * Rule of the field: every `<script src>` and `<link rel="stylesheet" href>`
 * that loads from another host and has no `integrity` value.
 */
export function missingIntegrity(html: string): BodyInspection {
  const markup = parseMarkup(html);
  const hits: { line: number; patternId: string }[] = [];
  for (const tag of markup.tags) {
    const value = (name: string): string =>
      tag.attributes.get(name)?.value ?? "";
    const url =
      tag.name === "script"
        ? value("src")
        : tag.name === "link" &&
            /(?:^|\s)stylesheet(?:\s|$)/i.test(value("rel"))
          ? value("href")
          : "";
    if (!EXTERNAL.test(url) || value("integrity").trim() !== "") continue;
    hits.push({ line: lineAt(html, tag.offset), patternId: PATTERN_ID });
  }
  return {
    hits,
    ...(markup.unterminatedTag ? { unverified: UNTERMINATED_TAG } : {}),
  };
}

/**
 * Certification rule 2.9 (`ci/certification/CHECKLIST.md`): a script or a
 * stylesheet loaded from another host carries a Subresource Integrity hash
 * (`integrity="sha384-…"`), so a changed file on that host does not run.
 *
 * The `html` of every UI Page and the `template` of every Service Portal
 * widget in scope are scanned for `<script src="…">` and
 * `<link rel="stylesheet" href="…">` whose URL names a host (`https://`,
 * `http://` or `//`) and that have no `integrity` value. Comments are
 * skipped. Messages name the artifact, field and line, never the URL.
 *
 * Known limits: the hash itself is not checked; a URL built by an expression
 * (`${…}`, `{{…}}`) is not judged; a file loaded from script
 * (`document.createElement`), from CSS (`@import`) or through a widget
 * dependency record is not seen; UI Macros are not read.
 */
export const externalSri = advisoryScanCheck({
  name: "external-sri",
  description:
    "Every script and stylesheet a UI Page or widget template loads from another host has an integrity (SRI) hash. Advisory.",
  rule: "2.9",
  sources: [UI_PAGE_HTML, WIDGET_TEMPLATE],
  inspectText: missingIntegrity,
  counted: "external script or stylesheet tag(s) without an integrity hash",
  single: "external script or stylesheet without an integrity hash",
  subject: "external scripts and stylesheets without an integrity hash",
  scripts: "UI Page and widget template",
  advice:
    'Add integrity="sha384-…" and crossorigin="anonymous", or ship the file with the app.',
  remediation:
    'Add an integrity attribute with the file\'s hash (integrity="sha384-…" crossorigin="anonymous") to every <script src> and <link rel="stylesheet" href> that loads from another host, or ship the file with the app as a UI Script or a style sheet.',
  verdicts: {
    pass: "Every script and stylesheet loaded from another host has an integrity value in the UI Pages and widget templates in scope, or the scope ships none.",
    warn: "An external script or stylesheet without integrity, no scope, an ambiguous zero-row read, or markup that could not be fully scanned (field not returned, a tag that never closes).",
    fail: "A UI Page or widget read was security-trimmed.",
  },
});
