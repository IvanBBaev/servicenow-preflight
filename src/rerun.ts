/**
 * `run --rerun-failed <report>` (N-31): the checks to run again, read from a
 * previous JSON report. The report is untrusted input — anyone who can write
 * the file chooses its content — so it is read like `verify` reads one
 * (bounded size, a regular file, the v1 envelope; see `./seal-report.js`),
 * every result row is checked, and only check names and the run's instance
 * origin are taken from it. Nothing in the report chooses where a request
 * goes or which credentials are used. Messages never echo the report's text
 * beyond check names of the suite and short plain names.
 */
import { reportUrl } from "./report/json.js";
import {
  parseReportRuns,
  pickRun,
  printable,
  readReportText,
} from "./seal-report.js";

/** A report `--rerun-failed` cannot use, or one with nothing to re-run. */
export class RerunReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RerunReportError";
  }
}

/** The most result rows a report's run may hold. */
const MAX_ROWS = 10_000;

/** The longest row name accepted. */
const MAX_NAME_LENGTH = 200;

const STATUSES: readonly string[] = ["pass", "warn", "fail", "error"];

/** What `--rerun-failed` takes from a report. */
export interface FailedRun {
  /** The checks whose row failed or errored, in report order, each once. */
  checks: string[];
  /** The run's instance origin (`https://host`), when the report records one. */
  url?: string;
  /** The run's registry instance name, when the report records one. */
  instance?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Rows the runner or the baseline wrote (`preflight`, `preflight:*`,
 * `baseline`): they are not checks, so they cannot be re-run. A run's own
 * rows come back on their own when the cause is still there.
 */
function runLevel(name: string): boolean {
  return (
    name === "preflight" || name === "baseline" || name.startsWith("preflight:")
  );
}

/**
 * Parse a JSON report's text and take the checks to re-run from the run
 * `name` names (any single run when `name` is undefined). `known` is the
 * suite `run` runs. Throws {@link RerunReportError} for a report that is not
 * a holdshort v1 report, has no such run or a malformed row, names a check
 * `known` does not hold, or has no failed or errored check to re-run.
 */
export function parseFailedRun(
  text: string,
  name: string | undefined,
  known: readonly string[],
): FailedRun {
  const run = pickRun(
    parseReportRuns(text, RerunReportError),
    name,
    "name the instance to re-run: holdshort run <env> --rerun-failed <file>",
    RerunReportError,
  );
  const report = run.report;
  if (!isRecord(report) || !Array.isArray(report.results)) {
    throw new RerunReportError(
      "The report's run has no report object with a results list.",
    );
  }
  const results: unknown[] = report.results;
  if (results.length > MAX_ROWS) {
    throw new RerunReportError(
      `The report's run holds more than ${String(MAX_ROWS)} result rows.`,
    );
  }
  const failed: string[] = [];
  const unknown: string[] = [];
  let unprintable = 0;
  let runRows = 0;
  for (const row of results) {
    if (
      !isRecord(row) ||
      typeof row.name !== "string" ||
      row.name === "" ||
      row.name.length > MAX_NAME_LENGTH ||
      typeof row.status !== "string" ||
      !STATUSES.includes(row.status)
    ) {
      throw new RerunReportError(
        "The report has a result row that is not a holdshort result (a name and a status of pass, warn, fail or error).",
      );
    }
    if (row.status !== "fail" && row.status !== "error") continue;
    if (runLevel(row.name)) {
      runRows += 1;
      continue;
    }
    if (known.includes(row.name)) {
      if (!failed.includes(row.name)) failed.push(row.name);
      continue;
    }
    const shown = printable(row.name);
    if (shown === undefined) unprintable += 1;
    else if (!unknown.includes(shown)) unknown.push(shown);
  }
  if (unknown.length > 0 || unprintable > 0) {
    const names = [
      ...unknown,
      ...(unprintable > 0
        ? [`${String(unprintable)} unprintable name(s)`]
        : []),
    ].join(", ");
    throw new RerunReportError(
      `The report's failures name check(s) run does not run: ${names}. Run "holdshort list" for the checks; a drift report is re-run with holdshort drift.`,
    );
  }
  if (failed.length === 0) {
    throw new RerunReportError(
      runRows > 0
        ? `The report's failures are run-level rows (${String(runRows)}), not checks, so there is nothing to re-run: run the full gate.`
        : "The report has no failed or errored check, so there is nothing to re-run.",
    );
  }
  const url =
    typeof run.url === "string" && run.url.length <= 2048
      ? reportUrl(run.url)
      : undefined;
  const instance = typeof run.instance === "string" ? run.instance : undefined;
  return {
    checks: failed,
    ...(url !== undefined && /^https?:\/\//.test(url) ? { url } : {}),
    ...(instance !== undefined ? { instance } : {}),
  };
}

/** Read the report at `path` and {@link parseFailedRun} it. */
export function readFailedRun(
  path: string,
  name: string | undefined,
  known: readonly string[],
): FailedRun {
  return parseFailedRun(readReportText(path, RerunReportError), name, known);
}
