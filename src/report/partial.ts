/**
 * The partial-run marker (N-29) as every reporter renders it. A partial
 * report (`report.partial`) covered less than the whole gate, so its `ok`
 * says only how the checks that ran ended. Each format states it in its own
 * place, with one wording from {@link partialNote}.
 */
import type { PartialReason, PreflightReport } from "../types.js";

/** The flag behind each reason, as the note names it. */
const REASON_FLAG: Readonly<Record<PartialReason, string>> = {
  "max-requests": "--max-requests",
  "rerun-failed": "--rerun-failed",
};

/** What each reason left out, as a clause. */
const REASON_TEXT: Readonly<Record<PartialReason, string>> = {
  "max-requests":
    "the request budget was spent, so the run stopped before every check finished and what it did not finish verified nothing",
  "rerun-failed":
    "only the checks that failed or errored in an earlier report were run again, so a pass says only that those checks pass now",
};

/** Whether `report` is marked partial. */
export function isPartial(
  report: Pick<PreflightReport, "partial"> | undefined,
): boolean {
  return report?.partial === true;
}

/**
 * The known reasons `report` is partial, in a stable order; empty for a full
 * report (or a partial one that names no reason it knows).
 */
export function partialReasonsOf(
  report: Pick<PreflightReport, "partial" | "partialReasons">,
): PartialReason[] {
  if (!isPartial(report)) return [];
  const given = Array.isArray(report.partialReasons)
    ? report.partialReasons
    : [];
  return (Object.keys(REASON_FLAG) as PartialReason[]).filter((r) =>
    given.includes(r),
  );
}

/**
 * The one-sentence note for a partial report, or `undefined` for a full one:
 * which flags made it partial, what was left out, and that it is not the
 * gate's verdict.
 */
export function partialNote(
  report: Pick<PreflightReport, "partial" | "partialReasons">,
): string | undefined {
  if (!isPartial(report)) return undefined;
  const reasons = partialReasonsOf(report);
  const flags = reasons.map((r) => REASON_FLAG[r]).join(", ");
  const why =
    reasons.map((r) => REASON_TEXT[r]).join("; ") ||
    "the run did not cover the whole gate";
  return `Partial run${flags ? ` (${flags})` : ""}: ${why}. This is not the gate's verdict; run the full gate before deploying.`;
}

/**
 * `report` marked partial for `reasons` (merged with any it already has).
 * `ok`, `results` and `summary` are left as they are.
 */
export function withPartial<R extends PreflightReport>(
  report: R,
  reasons: readonly PartialReason[],
): R {
  if (reasons.length === 0) return report;
  const merged = [...(report.partialReasons ?? []), ...reasons];
  const ordered = (Object.keys(REASON_FLAG) as PartialReason[]).filter((r) =>
    merged.includes(r),
  );
  return { ...report, partial: true, partialReasons: ordered };
}
