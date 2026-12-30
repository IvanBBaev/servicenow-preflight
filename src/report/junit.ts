import type { FailOn } from "../config.js";
import { lacksAtfEvidence } from "../summary.js";
import type { CheckResult, PreflightReport } from "../types.js";
import {
  messageOf,
  renderedStatus,
  withRunFailure,
  type ReportFormatOptions,
} from "./verdict.js";
import { partialNote, partialReasonsOf } from "./partial.js";

// Characters XML 1.0 forbids even when numerically escaped: all C0 controls
// except tab (0x09), LF (0x0A) and CR (0x0D). A raw one — easily present in
// ATF/script output folded into a check message — makes the whole document
// unparseable, so we drop them before escaping the entities.
// eslint-disable-next-line no-control-regex
const XML_INVALID_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

// The rest of what XML 1.0's Char production excludes, and for the same reason:
// the two BMP noncharacters, plus any unpaired surrogate. A surrogate encodes a
// character only as a high+low pair, so a lone one cannot be serialised as UTF-8
// at all — truncating a message mid-astral-character is the usual way one shows
// up. Valid pairs match neither alternative and survive: they are legal XML.
const XML_INVALID_UNICODE =
  /[\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Escape the five XML predefined entities (and strip the characters XML 1.0
 * does not permit at all) so arbitrary check messages and names are safe inside
 * both element text and double-quoted attribute values.
 */
function escapeXml(value: string): string {
  return (
    value
      .replace(XML_INVALID_CHARS, "")
      .replace(XML_INVALID_UNICODE, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
      // XML normalizes literal CR and CRLF to LF, even in element text.
      .replace(/\r/g, "&#13;")
  );
}

/** XML readers turn literal tabs and newlines in attributes into spaces. */
function attributeWhitespace(escaped: string): string {
  return escaped.replace(/\t/g, "&#9;").replace(/\n/g, "&#10;");
}

// Preserve execution errors and warnings promoted to failures by the gate.
function junitStatus(
  result: CheckResult,
  opts?: ReportFormatOptions,
): CheckResult["status"] | "skipped" {
  const status = renderedStatus(result, opts);
  if (status === "fail" || status === "error") return status;
  return lacksAtfEvidence(result) ? "skipped" : status;
}

/**
 * Render a single {@link CheckResult} as a `<testcase>` element. The element
 * follows {@link renderedStatus}: an unknown status and a warn that gated the
 * run under `failOn: "warn"` carry a `<failure>`, like a fail (RR-70).
 */
function renderTestcase(
  result: CheckResult,
  opts: ReportFormatOptions | undefined,
): string {
  const name = attributeWhitespace(escapeXml(result.name));
  const message = escapeXml(messageOf(result));

  switch (junitStatus(result, opts)) {
    case "fail":
      return (
        `    <testcase name="${name}" classname="holdshort">\n` +
        `      <failure message="${attributeWhitespace(message)}">${message}</failure>\n` +
        `    </testcase>`
      );
    case "error":
      // A read that failed verified nothing: JUnit's `<error>` (the test could
      // not run), kept apart from a `<failure>` (the test ran and found a gap).
      return (
        `    <testcase name="${name}" classname="holdshort">\n` +
        `      <error message="${attributeWhitespace(message)}">${message}</error>\n` +
        `    </testcase>`
      );
    case "skipped":
      return (
        `    <testcase name="${name}" classname="holdshort">\n` +
        `      <skipped message="${attributeWhitespace(message)}" />\n` +
        `    </testcase>`
      );
    case "warn":
      // A warning is a pass-with-note: the testcase is not a failure, but the
      // note is surfaced on stdout so CI shows it.
      return (
        `    <testcase name="${name}" classname="holdshort">\n` +
        `      <system-out>${message}</system-out>\n` +
        `    </testcase>`
      );
    case "pass":
      return `    <testcase name="${name}" classname="holdshort" />`;
  }
}

/**
 * Number of failing testcases in a report. Derived from `results` (the source
 * of truth the testcases themselves are rendered from), not `summary.fail`, so
 * the `failures=` attribute can never disagree with the `<failure>` elements
 * actually emitted even if a caller hands in a report whose summary is stale.
 */
function countFailures(
  report: PreflightReport,
  opts: ReportFormatOptions | undefined,
): number {
  return report.results.filter((r) => renderedStatus(r, opts) === "fail")
    .length;
}

/** Number of `error` testcases, derived from `results` like {@link countFailures}. */
function countErrors(report: PreflightReport): number {
  return report.results.filter((r) => r.status === "error").length;
}

function countSkipped(
  report: PreflightReport,
  opts: ReportFormatOptions | undefined,
): number {
  const rows = report.results;
  return rows.filter((r) => junitStatus(r, opts) === "skipped").length;
}

/** Leave the original XML unchanged when all cases have a verdict. */
function skippedAttribute(count: number): string {
  return count ? ` skipped="${count}"` : "";
}

/** Render one `<testsuite>` (name + testcases) for a report. */
function renderSuite(
  name: string,
  report: PreflightReport,
  opts: ReportFormatOptions | undefined,
): string {
  const results = report.results;
  const tests = results.length;
  const failures = countFailures(report, opts);
  const errors = countErrors(report);
  const skipped = countSkipped(report, opts);
  const testcases = results.map((r) => renderTestcase(r, opts)).join("\n");
  // N-29: a partial run says so in the suite's properties (for tools) and
  // its system-out (for people), never as an extra test case.
  const note = partialNote(report);
  const properties =
    note === undefined
      ? ""
      : `    <properties>\n` +
        `      <property name="partial" value="true" />\n` +
        `      <property name="partialReasons" value="${escapeXml(partialReasonsOf(report).join(","))}" />\n` +
        `    </properties>`;
  const out =
    note === undefined ? "" : `    <system-out>${escapeXml(note)}</system-out>`;
  const lines = [properties, testcases, out].filter((l) => l.length > 0);
  const body = lines.length > 0 ? `\n${lines.join("\n")}\n` : "";
  return (
    `  <testsuite name="${attributeWhitespace(escapeXml(name))}" tests="${tests}" failures="${failures}" errors="${errors}"${skippedAttribute(skipped)}>` +
    `${body}` +
    `  </testsuite>`
  );
}

/** Wrap one or more rendered `<testsuite>` blocks in a `<testsuites>` document. */
function wrapSuites(
  suites: string,
  tests: number,
  failures: number,
  errors: number,
  skipped: number,
): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<testsuites tests="${tests}" failures="${failures}" errors="${errors}"${skippedAttribute(skipped)}>\n` +
    `${suites}\n` +
    `</testsuites>\n`
  );
}

/**
 * Format a {@link PreflightReport} as a JUnit XML string (for CI test-report
 * ingestion).
 *
 * Each {@link CheckResult} becomes one `<testcase>`. Status mapping:
 * - `fail` and an unknown status -> `<testcase>` carrying a `<failure>`
 *   (counts toward `failures`).
 * - `error` -> `<testcase>` carrying an `<error>` (counts toward `errors`).
 * - `warn` -> `<skipped>` for an unconfirmed `atf-run`, a passing `<testcase>`
 *   with a `<system-out>` note otherwise. A warning that fails the configured
 *   gate carries a `<failure>` so the document agrees with the exit code.
 * - `pass` -> plain, empty `<testcase>` unless ATF was unexamined.
 *
 * The suite reports `tests` (total), `failures`, `errors` and nonzero `skipped`.
 */
export function formatJUnit(
  report: PreflightReport,
  opts?: ReportFormatOptions,
): string {
  return formatJUnitSuites([{ name: "holdshort", report }], opts);
}

/** One instance's report, tagged with the instance name (for `--all`). */
export interface NamedReport {
  name: string;
  report: PreflightReport;
  /**
   * This instance's `--fail-on` threshold, when it differs per instance;
   * overrides the reporter's `opts.failOn` for this report (RR-70).
   */
  failOn?: FailOn;
}

/** The reporter options for one named report: its own `failOn` wins. */
export function optionsFor(
  named: NamedReport,
  opts: ReportFormatOptions | undefined,
): ReportFormatOptions | undefined {
  return named.failOn !== undefined ? { ...opts, failOn: named.failOn } : opts;
}

/**
 * Format several instance reports as ONE JUnit document: a single
 * `<testsuites>` with one `<testsuite>` per instance (named after it). The
 * totals include tests, failures, errors and skips across all suites. Used by
 * the CLI's `--all --format junit`, so CI ingesters see a single well-formed
 * report rather than concatenated documents.
 */
export function formatJUnitSuites(
  named: NamedReport[],
  opts?: ReportFormatOptions,
): string {
  const reports = named.map((entry) => ({
    ...entry,
    report: withRunFailure(entry.report),
  }));
  const suites = reports
    .map((r) => renderSuite(r.name, r.report, optionsFor(r, opts)))
    .join("\n");
  const tests = reports.reduce((n, r) => n + r.report.results.length, 0);
  const failures = reports.reduce(
    (n, r) => n + countFailures(r.report, optionsFor(r, opts)),
    0,
  );
  const errors = reports.reduce((n, r) => n + countErrors(r.report), 0);
  const skipped = reports.reduce(
    (n, r) => n + countSkipped(r.report, optionsFor(r, opts)),
    0,
  );
  return wrapSuites(suites, tests, failures, errors, skipped);
}
