import { createHash } from "node:crypto";
import type { PreflightReport } from "../types.js";
import { MAX_MESSAGE_LENGTH, sanitizeText } from "../text.js";
import {
  recordLocator,
  reportIssues,
  reportPathOf,
  type AnchoredReportOptions,
  type IssueStatus,
  type ReportIssue,
} from "./issues.js";
import { optionsFor, type NamedReport } from "./junit.js";
import { messageOf } from "./verdict.js";

/** The Code Quality severities this reporter emits. */
type CodeQualitySeverity = "info" | "minor" | "critical" | "blocker";

/** One GitLab Code Quality issue (the fields GitLab processes). */
export interface CodeQualityIssue {
  description: string;
  check_name: string;
  fingerprint: string;
  severity: CodeQualitySeverity;
  location: { path: string; lines: { begin: number } };
}

/**
 * The severity of a rendered status: a `fail` blocks the release
 * (`blocker`), an `error` verified nothing and blocks it too (`critical`, so
 * the two stay apart), a `warn` is `minor`.
 */
function severityOf(status: IssueStatus): CodeQualitySeverity {
  if (status === "fail") return "blocker";
  if (status === "error") return "critical";
  return "minor";
}

/**
 * A fingerprint that is stable across runs and unique in the document: a
 * SHA-256 over the instance, the check and the finding id (or, for a
 * row-level issue, the row marker). Messages are left out, so a row whose
 * message carries a count is not re-reported as new when the count changes.
 */
function fingerprintOf(
  instance: string | undefined,
  issue: ReportIssue,
  seen: Map<string, number>,
): string {
  const finding = issue.finding;
  // Keep the existing run-failure key even when its display name changes.
  // Notices must not take the fingerprint of an actual failure.
  const check = issue.synthetic ? "holdshort" : issue.check;
  const rowSubject = issue.partial
    ? "partial"
    : issue.unexaminedAtf
      ? "unexamined"
      : !issue.synthetic && check === "holdshort"
        ? "check"
        : "row";
  const subject =
    finding === undefined
      ? rowSubject
      : typeof finding.id === "string" && finding.id !== ""
        ? `finding:${finding.id}`
        : `finding:${finding.kind}:${recordLocator(finding) ?? ""}:${messageOf(finding)}`;
  const base = ["holdshort/v1", instance ?? "", check, subject].join("\u0000");
  // Two issues with the same identity (a malformed report) still get two
  // fingerprints: GitLab shows identical fingerprints as one entry.
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  const key = n === 0 ? base : `${base}\u0000${n}`;
  return createHash("sha256").update(key).digest("hex");
}

function descriptionOf(
  issue: ReportIssue,
  instance: string | undefined,
): string {
  const where = recordLocator(issue.finding);
  const head = instance ? `[${instance}] ` : "";
  const tail = where !== undefined ? ` — record: ${where}` : "";
  return sanitizeText(`${head}${issue.message}${tail}`, MAX_MESSAGE_LENGTH);
}

function issuesOf(
  report: PreflightReport,
  instance: string | undefined,
  opts: AnchoredReportOptions | undefined,
  path: string,
  seen: Map<string, number>,
): CodeQualityIssue[] {
  return reportIssues(report, opts).map((issue) => ({
    description: descriptionOf(issue, instance),
    check_name: sanitizeText(issue.check),
    fingerprint: fingerprintOf(instance, issue, seen),
    severity: severityOf(issue.status),
    // The finding's own line is a line in a ServiceNow field, not in this
    // file, so every issue points at line 1 of the anchor.
    location: { path, lines: { begin: 1 } },
  }));
}

/**
 * Format a report as a GitLab Code Quality report: one JSON array (no BOM)
 * for `artifacts:reports:codequality`. Issues follow the SARIF rule — one per
 * non-pass finding, plus a row-level issue when no finding carries the row's
 * status or findings were truncated, one per row without findings — so a
 * `fail` or `error` row is always in the array. An unexplained failure
 * gets one more issue saying so. Each issue has `description` (the
 * message, the instance and the ServiceNow record), `check_name`, a stable
 * SHA-256 `fingerprint`, `severity` (`blocker` fail, `critical` error,
 * `minor` warn) and `location.path` / `location.lines.begin`. Findings name
 * records, not files, so every issue is anchored to line 1 of `opts.path`
 * (default `preflight.config.json`).
 */
export function formatGitLabCodeQuality(
  report: PreflightReport,
  instance?: string,
  opts?: AnchoredReportOptions,
): string {
  const path = reportPathOf(opts?.path);
  const issues = issuesOf(report, instance, opts, path, new Map());
  return `${JSON.stringify(issues, null, 2)}\n`;
}

/**
 * Format several instance reports as ONE Code Quality array: every
 * instance's issues, the instance in each description and fingerprint.
 */
export function formatGitLabCodeQualityAll(
  named: readonly NamedReport[],
  opts?: AnchoredReportOptions,
): string {
  const path = reportPathOf(opts?.path);
  const seen = new Map<string, number>();
  const issues = named.flatMap((n) =>
    issuesOf(n.report, n.name, optionsFor(n, opts), path, seen),
  );
  return `${JSON.stringify(issues, null, 2)}\n`;
}

/**
 * Prepend an `info` issue carrying `note` (a replayed run) to a rendered Code
 * Quality array, so the report is not mistaken for a live verdict.
 */
export function withCodeQualityNote(
  out: string,
  note: string,
  path?: string,
): string {
  const issues = JSON.parse(out) as CodeQualityIssue[];
  const anchor = reportPathOf(path);
  issues.unshift({
    description: sanitizeText(note, MAX_MESSAGE_LENGTH),
    check_name: "holdshort",
    fingerprint: createHash("sha256")
      .update("holdshort/v1\u0000note")
      .digest("hex"),
    severity: "info",
    location: { path: anchor, lines: { begin: 1 } },
  });
  return `${JSON.stringify(issues, null, 2)}\n`;
}
