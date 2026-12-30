import { MAX_FIELD_LENGTH, MAX_MESSAGE_LENGTH, sanitizeText } from "./text.js";
import type {
  CheckResult,
  CheckStatus,
  Finding,
  FindingLocation,
  PreflightReport,
} from "./types.js";

const VALID_STATUSES: readonly string[] = ["pass", "warn", "fail", "error"];

/**
 * The `, N error(s)` tail of a one-line summary: empty when no read failed, so
 * a run without errors keeps its familiar `… passed, … warnings, … failed`.
 */
export function errorTail(summary: { error?: number }): string {
  const n = summary.error ?? 0;
  return n > 0 ? `, ${n} error${n === 1 ? "" : "s"}` : "";
}

/** A check can pass the gate without examining any ATF tests. */
export function lacksAtfEvidence(row: CheckResult): boolean {
  return (
    row.name === "atf-run" &&
    (row.examined === false || row.status === "warn" || row.status === "error")
  );
}

export function atfUnconfirmed(report: PreflightReport): boolean {
  return report.results.some(lacksAtfEvidence);
}

const LOCATION_TEXT_KEYS = [
  "table",
  "sysId",
  "recordName",
  "field",
  "logicalId",
] as const;

function cleanLocation(location: FindingLocation): FindingLocation {
  let out: FindingLocation | undefined;
  for (const key of LOCATION_TEXT_KEYS) {
    const value = location[key];
    if (typeof value !== "string") continue;
    const clean = sanitizeText(value, MAX_FIELD_LENGTH);
    if (clean !== value) (out ??= { ...location })[key] = clean;
  }
  return out ?? location;
}

function cleanFinding(finding: Finding): Finding {
  const message = sanitizeText(finding.message, MAX_FIELD_LENGTH);
  const kind = sanitizeText(finding.kind, MAX_FIELD_LENGTH);
  const location = finding.location && cleanLocation(finding.location);
  if (
    message === finding.message &&
    kind === finding.kind &&
    location === finding.location
  ) {
    return finding;
  }
  return { ...finding, message, kind, ...(location ? { location } : {}) };
}

/**
 * Neutralise the instance-sourced text of a result for output (SEC-5): the
 * message and every finding's message, kind and location strings lose
 * terminal escapes, control and bidi characters and line breaks, and a
 * would-be workflow command (`::error::…`) is defanged. Finding ids were
 * computed before, so they stay stable. A clean result is returned as is.
 */
function cleanResult(result: CheckResult): CheckResult {
  const message = sanitizeText(result.message, MAX_MESSAGE_LENGTH);
  let findings = result.findings;
  if (findings) {
    const cleaned = findings.map(cleanFinding);
    if (cleaned.some((f, i) => f !== findings?.[i])) findings = cleaned;
  }
  if (message === result.message && findings === result.findings) {
    return result;
  }
  return { ...result, message, ...(findings ? { findings } : {}) };
}

/**
 * Summarise check results fail-closed into a `PreflightReport`. An
 * unrecognised status is untrustworthy for a gate, so it is counted (and
 * surfaced) as a failure rather than silently passing or producing a NaN
 * bucket and a vacuous `ok: true`. Shared by `runPreflight` and the CLI's
 * result merging so both verdict paths apply the same rule. Every message is
 * neutralised for output on the way through (see `cleanResult`).
 */
export function summarizeResults(
  results: readonly CheckResult[],
): PreflightReport {
  const summary: Record<CheckStatus, number> = {
    pass: 0,
    warn: 0,
    fail: 0,
    error: 0,
  };
  const normalized: CheckResult[] = results.map((raw) => {
    const result = cleanResult(raw);
    if (VALID_STATUSES.includes(result.status)) {
      summary[result.status] += 1;
      return result;
    }
    summary.fail += 1;
    return {
      name: result.name,
      status: "fail",
      message: `Check "${result.name}" returned an unrecognised status "${sanitizeText(
        String(result.status),
        MAX_FIELD_LENGTH,
      )}"; treated as fail. Original message: ${result.message}`,
    };
  });
  return {
    ok: summary.fail === 0 && summary.error === 0,
    results: normalized,
    summary,
  };
}
