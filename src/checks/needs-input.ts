import type { CheckResult, MissingInput, SkipReason } from "../types.js";

/**
 * RR-32 (DX-3, CUS-16): one wording for "this check skipped because a run
 * input is missing". The message says what was skipped, why, and every way to
 * supply the input; the row carries `needs` so the pretty report can group
 * the skips into one line.
 */

/** Every way to supply each input, the same on every surface. */
export const INPUT_HINT: Readonly<Record<MissingInput, string>> = {
  scope:
    'pass --scope <app> (the scope name or sys_id), set SNPF_SCOPE, or add "scope" to the config file',
  updateSet:
    'pass --update-set <sys_id>, set SNPF_UPDATE_SET, or add "updateSetId" to the config file',
  scopeOrUpdateSet:
    'pass --scope <app> or --update-set <sys_id> (or set SNPF_SCOPE / SNPF_UPDATE_SET, or "scope" / "updateSetId" in the config file)',
};

/** What is missing, as the start of a sentence. */
const MISSING: Readonly<Record<MissingInput, string>> = {
  scope: "No scope set",
  updateSet: "No update set given",
  scopeOrUpdateSet: "No scope or update set given",
};

/** Why the check cannot run without it. */
const WHY: Readonly<Record<MissingInput, string>> = {
  scope: "it reads only the target app's records",
  updateSet: "it inspects one update set",
  scopeOrUpdateSet: "it needs one of them to know which changes to compare",
};

/** The skip message for `subject` (e.g. "the table namespace check"). */
export function inputSkipMessage(input: MissingInput, subject: string): string {
  return `${MISSING[input]}, so ${subject} was skipped: ${WHY[input]}. To run it, ${INPUT_HINT[input]}.`;
}

/**
 * The `warn` row a check returns when `input` is missing. `result` is the
 * check's own row builder, so the row keeps the check's name.
 */
export function skipForInput(
  result: (status: "warn", message: string) => CheckResult,
  input: MissingInput,
  subject: string,
): CheckResult {
  return {
    ...unexamined(
      result("warn", inputSkipMessage(input, subject)),
      "missingInput",
    ),
    needs: input,
  };
}

/**
 * Mark `row` as one whose check examined nothing. The gate coverage and
 * `--rerun-failed` read this marker, never the message text.
 */
export function unexamined(row: CheckResult, reason: SkipReason): CheckResult {
  return { ...row, examined: false, skipReason: reason };
}

/** A pretty report folds this many or more same-input skips into one line. */
export const SKIP_GROUP_MIN = 3;

/** Why a group was skipped, as a clause after "because". */
const GROUP_REASON: Readonly<Record<MissingInput, string>> = {
  scope: "no scope is set",
  updateSet: "no update set is given",
  scopeOrUpdateSet: "no scope or update set is given",
};

/**
 * The pretty report's result lines (CUS-16, PO-4): every `warn` row that
 * skipped for the same missing input is folded into one line at the first
 * such row's position once there are {@link SKIP_GROUP_MIN} of them, naming
 * the checks and the fix once. Other rows print as `line(row)`. Only the text
 * changes; the rows and the summary counts stay as they are.
 */
export function prettyResultLines(
  results: readonly CheckResult[],
  line: (row: CheckResult) => string,
  icon: string,
): string[] {
  const groups = new Map<MissingInput, CheckResult[]>();
  for (const row of results) {
    if (row.status !== "warn" || row.needs === undefined) continue;
    const group = groups.get(row.needs) ?? [];
    group.push(row);
    groups.set(row.needs, group);
  }
  const out: string[] = [];
  for (const row of results) {
    const group =
      row.status === "warn" && row.needs !== undefined
        ? groups.get(row.needs)
        : undefined;
    if (!group || group.length < SKIP_GROUP_MIN || row.needs === undefined) {
      out.push(line(row));
      continue;
    }
    if (group[0] !== row) continue;
    const names = group.map((r) => r.name).join(", ");
    out.push(
      `${icon} ${group.length} checks skipped because ${GROUP_REASON[row.needs]}: ${names}. To run them, ${INPUT_HINT[row.needs]}.`,
    );
  }
  return out;
}
