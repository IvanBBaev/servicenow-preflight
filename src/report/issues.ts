import type {
  CheckResult,
  CheckStatus,
  Finding,
  PreflightReport,
} from "../types.js";
import {
  findingMessage,
  findingVerdict,
  messageOf,
  missingFailure,
  renderedStatus,
  runFailureName,
  sameVerdict,
  statusOf,
} from "./verdict.js";
import type { ReportFormatOptions } from "./verdict.js";
import { partialNote } from "./partial.js";
import { lacksAtfEvidence } from "../summary.js";

/** A rendered status that is reported: everything but `pass`. */
export type IssueStatus = Exclude<CheckStatus, "pass">;

/** One non-pass row and the status it renders as ({@link renderedStatus}). */
export interface NonPassRow {
  result: CheckResult;
  status: IssueStatus;
}

/**
 * The rows a CI format reports, in report order: every row whose rendered
 * status is not `pass` — `fail`, `error`, an unknown status (rendered `fail`)
 * and `warn` (rendered `fail` when it gated the run under `failOn: "warn"`).
 */
export function nonPassRows(
  report: PreflightReport,
  opts: ReportFormatOptions | undefined,
): NonPassRow[] {
  const rows: NonPassRow[] = [];
  for (const result of report.results) {
    const status = renderedStatus(result, opts);
    if (status !== "pass") rows.push({ result, status });
  }
  return rows;
}

/** One issue a per-finding CI format (GitLab, Sonar) emits. */
export interface ReportIssue {
  /** The check (row) name. */
  check: string;
  status: IssueStatus;
  /** The finding's or the row's message. */
  message: string;
  /** The finding behind the issue; absent for a row-level issue. */
  finding?: Finding;
  /** Set on the issue added when no remaining row can explain a failure. */
  synthetic?: true;
  /** The partial-run notice has its own identity, separate from a failed run. */
  partial?: true;
  /** An unexamined ATF pass is a notice, separate from a warning or failure. */
  unexaminedAtf?: true;
}

/**
 * The issues of one report, by the same rule as the SARIF results: a row
 * without findings is one issue; a row with findings is one issue per
 * non-pass finding, plus the row's own issue when no finding carries the
 * row's status (so the verdict that gated is still reported) or when the
 * runner dropped findings past its cap. A failure with no possible cause in
 * the rows yields one synthetic `fail` issue saying so. A partial report
 * (N-29) leads with a `warn` issue carrying the partial-run note.
 */
export function reportIssues(
  report: PreflightReport,
  opts: ReportFormatOptions | undefined,
): ReportIssue[] {
  const out: ReportIssue[] = [];
  for (const result of report.results) {
    const status = renderedStatus(result, opts);
    if (status === "pass") {
      // These formats have no summary field. Preserve a skipped ATF pass
      // as a notice even when ordinary warnings would fail the gate.
      if (lacksAtfEvidence(result)) {
        const reason = messageOf(result).trim();
        out.push({
          check: result.name,
          status: "warn",
          message: `ATF pass unconfirmed.${reason ? ` ${reason}` : ""}`,
          unexaminedAtf: true,
        });
      }
      continue;
    }
    const findings = Array.isArray(result.findings) ? result.findings : [];
    const baselined = result.kind === "baseline";
    const own: ReportIssue[] = [];
    let carriesVerdict = false;
    for (const finding of findings) {
      const findingStatus = statusOf(
        findingVerdict(result, finding),
        baselined,
        opts,
      );
      if (findingStatus === "pass") continue;
      if (sameVerdict(result, finding)) carriesVerdict = true;
      own.push({
        check: result.name,
        status: findingStatus,
        message: findingMessage(result, finding),
        finding,
      });
    }
    const message = messageOf(result);
    const truncated = result.findingsTruncated ?? 0;
    if (truncated > 0) {
      own.push({
        check: result.name,
        status,
        message: `${message} (${truncated} more finding(s) not listed)`,
      });
    } else if (!carriesVerdict) {
      own.push({ check: result.name, status, message });
    }
    out.push(...own);
  }
  if (missingFailure(report)) {
    out.push({
      check: runFailureName(report),
      status: "fail",
      message:
        "The run failed, but no row in the report says why; see the job log.",
      synthetic: true,
    });
  }
  // N-29: a partial run leads with an issue that says so.
  const note = partialNote(report);
  if (note !== undefined) {
    out.unshift({
      check: "holdshort",
      status: "warn",
      message: note,
      partial: true,
    });
  }
  return out;
}

/**
 * Where a finding lives on the instance, as one line of text:
 * `<record name> (<table>/<sys_id>[.<field>][:<line>])`, or the logical id.
 * `undefined` when the finding names no record or subject. This is a
 * ServiceNow record, not a file in the repository.
 */
export function recordLocator(
  finding: Finding | undefined,
): string | undefined {
  const loc = finding?.location;
  if (!loc) return undefined;
  const target =
    loc.table !== undefined && loc.sysId !== undefined
      ? `${loc.table}/${loc.sysId}`
      : (loc.logicalId ?? loc.sysId ?? loc.table);
  if (target === undefined) return undefined;
  const fq =
    target +
    (loc.field !== undefined ? `.${loc.field}` : "") +
    (loc.line !== undefined ? `:${loc.line}` : "");
  const name = loc.recordName;
  return name !== undefined && name !== "" && name !== loc.sysId
    ? `${name} (${fq})`
    : fq;
}

/** The repository-relative file GitLab and Sonar issues are anchored to by default. */
export const DEFAULT_REPORT_PATH = "preflight.config.json";

/** Options of the file-anchored formats (GitLab Code Quality, Sonar). */
export interface AnchoredReportOptions extends ReportFormatOptions {
  /**
   * The repository-relative file every issue is anchored to: findings name
   * ServiceNow records, not files, and both consumers require a path.
   * Default {@link DEFAULT_REPORT_PATH}. Normalised by {@link reportPathOf}.
   */
  path?: string;
}

/**
 * Normalise a report anchor path: trimmed, `\` turned into `/`, a leading
 * `./` dropped. Throws a `TypeError` for an empty, absolute or `..` path, or
 * one with a control character; the CLI checks `SNPF_REPORT_PATH` up front.
 */
export function reportPathOf(path: string | undefined): string {
  if (path === undefined) return DEFAULT_REPORT_PATH;
  const problem = reportPathProblem(path);
  if (problem) throw new TypeError(`Report path ${problem}.`);
  return normalisePath(path);
}

function normalisePath(path: string): string {
  return path
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "");
}

/** Why `path` cannot anchor a report, or `undefined` when it can. */
export function reportPathProblem(path: string): string | undefined {
  const p = normalisePath(path);
  // eslint-disable-next-line no-control-regex -- rejecting controls is the point.
  if (/[\u0000-\u001f\u007f]/.test(path)) return "contains a control character";
  if (p === "") return "is empty";
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) {
    return "must be relative to the repository root, not absolute";
  }
  if (p.split("/").includes("..")) return "must not contain ..";
  return undefined;
}
