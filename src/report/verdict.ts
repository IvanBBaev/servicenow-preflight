import type { FailOn } from "../config.js";
import type {
  CheckResult,
  CheckStatus,
  Finding,
  PreflightReport,
} from "../types.js";

/** A baseline accepts the row, including its explicit failure findings. */
export function findingVerdict(
  row: CheckResult,
  finding: Finding,
): CheckStatus {
  const status = finding.status ?? row.status;
  if (row.kind === "baseline" && row.status === "warn" && status === "fail") {
    return "warn";
  }
  return status;
}

/** Compare verdicts before a threshold or output format merges them. */
export function sameVerdict(row: CheckResult, finding: Finding): boolean {
  return findingVerdict(row, finding) === row.status;
}

/** A blank finding can otherwise hide the only explanation of a failed check. */
export function findingMessage(row: CheckResult, finding: Finding): string {
  const text = messageOf(finding);
  if (text.trim()) return text;
  if (sameVerdict(row, finding)) {
    const reason = messageOf(row);
    if (reason.trim()) return reason;
  }
  return typeof finding.kind === "string" ? finding.kind : text;
}

/** A truncated or hand-built report can lose every row explaining a failure. */
export function missingFailure(report: PreflightReport): boolean {
  if (report.ok !== false) return false;
  // Even --fail-on warn cannot make a baseline warning fail the gate.
  return report.results.every(
    (r) =>
      r.status === "pass" || (r.status === "warn" && r.kind === "baseline"),
  );
}

/** A custom check can legitimately be named "holdshort". */
export function runFailureName(report: PreflightReport): string {
  const names = new Set(report.results.map((r) => r.name));
  if (!names.has("holdshort")) return "holdshort";
  // Use the runner's reserved namespace, even for hand-built reports.
  const base = "preflight:run-failure";
  let name = base;
  for (let n = 2; names.has(name); n++) name = `${base}:${n}`;
  return name;
}

/** Keep the gate failure visible to CI without changing the source report. */
export function withRunFailure(report: PreflightReport): PreflightReport {
  if (!missingFailure(report)) return report;
  const failure: CheckResult = {
    name: runFailureName(report),
    kind: "runner",
    status: "fail",
    message: "The run failed, but no row explains why. See the job log.",
  };
  return { ...report, results: [...report.results, failure] };
}

/** Options every row-level reporter (JUnit, SARIF, GitHub annotations) takes. */
export interface ReportFormatOptions {
  /**
   * The run's `--fail-on` threshold. With `"warn"`, a `warn` row that no
   * baseline accepted decided the exit code, so it renders as a failure
   * (JUnit `<failure>`, SARIF level `error`, `::error`) rather than as a note.
   * Defaults to `"fail"`.
   */
  failOn?: FailOn;
}

/**
 * How a reporter renders one row: `pass`, `warn` or `error` as they are, and
 * `fail` for a fail, for an unknown status (the summary counts one as a
 * failure, RR-70) and for a warn that gated the run under `failOn: "warn"`.
 * The warn test mirrors `applyFailOn`: a baseline row never gates.
 */
export function renderedStatus(
  result: Pick<CheckResult, "status" | "kind">,
  opts?: ReportFormatOptions,
): CheckStatus {
  return statusOf(result.status, result.kind === "baseline", opts);
}

/** {@link renderedStatus} for a bare status (a finding's own verdict). */
export function statusOf(
  status: unknown,
  baselined: boolean,
  opts?: ReportFormatOptions,
): CheckStatus {
  if (status === "pass" || status === "error") return status;
  if (status === "warn") {
    return opts?.failOn === "warn" && !baselined ? "fail" : "warn";
  }
  return "fail";
}

/**
 * A row's message as text. The runner already fails a result without a
 * message string, but a report a library caller builds by hand may lack one;
 * a reporter must still render it rather than throw (RR-70, REL-8).
 */
export function messageOf(value: { message?: unknown }): string {
  const message = value.message;
  if (typeof message === "string") return message;
  if (
    typeof message === "number" ||
    typeof message === "boolean" ||
    typeof message === "bigint"
  ) {
    return String(message);
  }
  if (message === undefined || message === null) return "";
  try {
    return JSON.stringify(message) ?? "";
  } catch {
    return "";
  }
}
