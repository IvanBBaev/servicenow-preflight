/**
 * Control mapping (N-27): a user-supplied JSON file that maps each control of
 * a framework (an ITGC, an ISO 27001 annex item, a SOC 2 criterion, …) to the
 * checks that evidence it. The markdown report renders it as a control →
 * checks → status table. The project ships no framework content: every
 * control name and every mapping comes from the file.
 *
 * The file is untrusted input: its size is bounded, its shape is checked
 * strictly, and error messages never echo its content beyond a check name
 * that looks like one.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

import { defaultChecks } from "./checks/index.js";
import { closestNames } from "./catalogue.js";
import { UsageError } from "./config.js";
import { partialReasonsOf } from "./report/partial.js";
import type { CheckStatus, PreflightReport } from "./types.js";

/** The largest mapping file read (1 MiB). */
export const MAX_CONTROLS_BYTES = 1024 * 1024;

/** The most controls one file may map. */
const MAX_CONTROLS = 1000;

/** The longest control name accepted. */
const MAX_CONTROL_NAME = 200;

/** What a check name looks like; anything else is never echoed. */
const CHECK_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** One control and the checks that evidence it, in file order. */
export interface MappedControl {
  /** The control's name as the file gives it (user text, not markup). */
  name: string;
  /** The checks that evidence the control: distinct, known check names. */
  checks: readonly string[];
}

/** A parsed control mapping file: its controls, in file order. */
export type ControlMapping = readonly MappedControl[];

/**
 * A mapped check's status in one run: its row's status, or `"not run"` when
 * the report has no row for it (deselected, skipped by `--changed-since`, or
 * the run stopped before it).
 */
export type MappedCheckStatus = CheckStatus | "not run";

/** A control's state in one run (see {@link controlStates}). */
export interface ControlState {
  name: string;
  /**
   * `pass` only when every mapped check ran and passed. Otherwise the worst
   * of its checks: `error`, then `fail` (an unknown status counts as one),
   * then `not run`, then `warn` (which includes skips and baselined rows).
   */
  status: MappedCheckStatus;
  checks: readonly { name: string; status: MappedCheckStatus }[];
}

/** Rank of a mapped status, worst first. */
function rank(status: MappedCheckStatus): number {
  switch (status) {
    case "error":
      return 0;
    case "fail":
      return 1;
    case "not run":
      return 2;
    case "warn":
      return 3;
    default:
      return 4;
  }
}

/** A row status as one of the four; an unknown one counts as `fail`. */
function known(status: unknown): CheckStatus {
  return status === "pass" || status === "warn" || status === "error"
    ? status
    : "fail";
}

/**
 * The state of every mapped control in `report`. A check's status is the
 * worst of its rows (a name can repeat); a check with no row is `not run`.
 * A control is `pass` only when all of its checks passed, so a skipped,
 * deselected, errored or warned check never reads as satisfied. A pass that
 * examined nothing (`examined: false`) counts as `warn`. In a report
 * whose request budget ran out (`partialReasons` has `max-requests`) a
 * passing row counts as `not run`, so no control passes there.
 */
export function controlStates(
  report: PreflightReport,
  mapping: ControlMapping,
): ControlState[] {
  // N-29: in a run whose request budget ran out, a check may have caught a
  // refused read and passed anyway, so no pass of it is trusted: `not run`.
  const spent = partialReasonsOf(report).includes("max-requests");
  const worst = new Map<string, MappedCheckStatus>();
  for (const row of report.results) {
    const seen = known(row.status);
    let status: MappedCheckStatus = seen;
    if (seen === "pass") {
      if (spent) status = "not run";
      // Not applicable here: nothing was examined, so nothing is evidenced.
      else if (row.examined === false) status = "warn";
    }
    const before = worst.get(row.name);
    if (before === undefined || rank(status) < rank(before)) {
      worst.set(row.name, status);
    }
  }
  return mapping.map((control) => {
    const checks = control.checks.map((name) => ({
      name,
      status: worst.get(name) ?? ("not run" as const),
    }));
    let status: MappedCheckStatus = "pass";
    for (const c of checks) {
      if (rank(c.status) < rank(status)) status = c.status;
    }
    return { name: control.name, status, checks };
  });
}

/** `true` for a plain JSON object (not an array, not null). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a control mapping: a JSON object whose keys are control names and
 * whose values are non-empty lists of check names, e.g.
 * `{ "CM-3": ["update-set-state", "table-crud-acl"] }`. `known` are the check
 * names a mapping may use (default: the default suite). Throws
 * {@link UsageError} (exit 2) on malformed JSON, a wrong shape, an empty
 * file or control, a duplicate check in one control, or an unknown check
 * name; `label` prefixes each message (default `"The control mapping"`).
 */
export function parseControlMapping(
  text: string,
  known: readonly string[] = defaultChecks.map((c) => c.name),
  label = "The control mapping",
): ControlMapping {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`${label} is not valid JSON.`);
  }
  if (!isObject(parsed)) {
    throw new UsageError(
      `${label} must be a JSON object that maps each control name to a list of check names.`,
    );
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new UsageError(`${label} maps no controls.`);
  }
  if (entries.length > MAX_CONTROLS) {
    throw new UsageError(
      `${label} maps ${String(entries.length)} controls; at most ${String(MAX_CONTROLS)} are allowed.`,
    );
  }
  const knownSet = new Set(known);
  const mapping: MappedControl[] = [];
  const unknown = new Set<string>();
  entries.forEach(([name, value], i) => {
    const at = `control #${String(i + 1)}`;
    if (name.trim() === "") {
      throw new UsageError(`${label}: ${at} has an empty name.`);
    }
    if (name.length > MAX_CONTROL_NAME) {
      throw new UsageError(
        `${label}: the name of ${at} is longer than ${String(MAX_CONTROL_NAME)} characters.`,
      );
    }
    if (!Array.isArray(value) || value.length === 0) {
      throw new UsageError(
        `${label}: ${at} must map to a non-empty list of check names.`,
      );
    }
    const checks: string[] = [];
    for (const item of value as unknown[]) {
      if (typeof item !== "string" || !CHECK_NAME.test(item)) {
        throw new UsageError(
          `${label}: ${at} lists a value that is not a check name.`,
        );
      }
      if (checks.includes(item)) {
        throw new UsageError(`${label}: ${at} lists ${item} twice.`);
      }
      if (!knownSet.has(item)) unknown.add(item);
      checks.push(item);
    }
    mapping.push({ name, checks });
  });
  if (unknown.size > 0) {
    const names = [...unknown];
    const hints = names
      .map((n) => ({ n, s: closestNames(n, known) }))
      .filter(({ s }) => s.length > 0)
      .map(({ n, s }) => `"${n}" → ${s.join(", ")}`);
    const hint = hints.length > 0 ? ` Did you mean: ${hints.join("; ")}?` : "";
    throw new UsageError(
      `${label} names unknown check(s): ${names.join(", ")}. Run "holdshort list".${hint}`,
    );
  }
  return mapping;
}

/**
 * Read and {@link parseControlMapping} the file at `path`: a regular file of
 * at most {@link MAX_CONTROLS_BYTES}, read with a bounded read so a file that
 * grows after the size check is refused too. Every problem is a
 * {@link UsageError} naming the path, never the content.
 */
export function readControlMapping(
  path: string,
  known: readonly string[] = defaultChecks.map((c) => c.name),
): ControlMapping {
  const label = `The control mapping ${path}`;
  const tooLarge = (): UsageError =>
    new UsageError(
      `${label} is larger than ${String(MAX_CONTROLS_BYTES / 1024 / 1024)} MiB.`,
    );
  let text: string;
  let fd: number | undefined;
  try {
    // Checked before the open, so a FIFO or a device never blocks it.
    if (!statSync(path).isFile()) {
      throw new UsageError(`${label} is not a regular file.`);
    }
    fd = openSync(path, "r");
    if (fstatSync(fd).size > MAX_CONTROLS_BYTES) throw tooLarge();
    const buffer = Buffer.allocUnsafe(MAX_CONTROLS_BYTES + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
      if (length > MAX_CONTROLS_BYTES) throw tooLarge();
    }
    text = buffer.toString("utf8", 0, length).replace(/^\uFEFF/, "");
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    throw new UsageError(
      `Cannot read ${label.charAt(0).toLowerCase()}${label.slice(1)}${typeof code === "string" ? ` (${code})` : ""}.`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (text.trim() === "") throw new UsageError(`${label} is empty.`);
  return parseControlMapping(text, known, label);
}
