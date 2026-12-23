/**
 * `verify` (N-23): read the seal out of a JSON report. The report is
 * untrusted input — anyone who can write the file chooses its content — so
 * its size is bounded, its shape is checked, and only three things are taken
 * from it: the run's instance origin (to refuse verifying against another
 * instance), the sealed target (update set or scope) and the seal itself.
 * Nothing in the report chooses where a request goes or which credentials
 * are used. Error messages never echo the report's text.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

import { isSafeIdentifier } from "./http/query.js";
import { reportUrl } from "./report/json.js";
import { SEAL_ALGORITHM } from "./seal.js";
import type { ReleaseSeal } from "./types.js";

/** The largest report `verify` reads (32 MiB). */
export const MAX_REPORT_BYTES = 32 * 1024 * 1024;

/** The longest sealed target accepted (a scope name or a sys_id). */
const MAX_TARGET_LENGTH = 100;

/** The most runs a report may hold. */
const MAX_RUNS = 1000;

const DIGEST = /^[0-9a-f]{64}$/;

/** A report `verify` cannot use: unreadable, malformed, ambiguous or unsealed. */
export class SealReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealReportError";
  }
}

/** What `verify` takes from a report: one run's origin, name and seal. */
export interface SealedRun {
  /** The run's instance origin (`https://host`). */
  url: string;
  /** The run's registry instance name, when the report records one. */
  instance?: string;
  seal: ReleaseSeal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** A name safe to print back (registry names are short plain words). */
function printable(name: unknown): string | undefined {
  return typeof name === "string" &&
    name.length <= 64 &&
    /^[A-Za-z0-9_.-]+$/.test(name)
    ? name
    : undefined;
}

/**
 * The seal of one run, checked field by field. A seal that is not complete
 * is refused: it carries no digest to compare.
 */
function checkSeal(raw: unknown): ReleaseSeal {
  if (raw === undefined) {
    throw new SealReportError(
      "The report has no seal: its run had no update set or scope, or it was written by a holdshort release without seals. Run the gate again with --update-set or --scope and --format json.",
    );
  }
  if (!isRecord(raw))
    throw new SealReportError("The report's seal is not an object.");
  if (raw.algorithm !== SEAL_ALGORITHM) {
    throw new SealReportError(
      `The report's seal uses an unknown algorithm; this holdshort verifies ${SEAL_ALGORITHM} seals.`,
    );
  }
  const source = raw.source;
  if (source !== "update set" && source !== "scope") {
    throw new SealReportError(
      'The report\'s seal names no source ("update set" or "scope").',
    );
  }
  const target = raw.target;
  if (
    typeof target !== "string" ||
    target.length > MAX_TARGET_LENGTH ||
    !isSafeIdentifier(target) ||
    target !== target.trim()
  ) {
    throw new SealReportError(
      "The report's seal target is not a valid update set sys_id or scope.",
    );
  }
  if (!isCount(raw.records) || (raw.sets !== undefined && !isCount(raw.sets))) {
    throw new SealReportError("The report's seal has invalid record counts.");
  }
  if (raw.complete !== true) {
    throw new SealReportError(
      `The report's seal of ${source} ${target} is incomplete: the run could not read the release in full, so there is nothing to compare (seal.note in the report says why).`,
    );
  }
  if (typeof raw.digest !== "string" || !DIGEST.test(raw.digest)) {
    throw new SealReportError(
      "The report's seal has no valid digest (64 lower-case hex digits).",
    );
  }
  return {
    algorithm: SEAL_ALGORITHM,
    source,
    target,
    complete: true,
    digest: raw.digest,
    records: raw.records,
    ...(raw.sets !== undefined ? { sets: raw.sets } : {}),
  };
}

/**
 * The run of `envelope` to verify. A report with one run uses it (a name
 * given must match its instance, when it records one). A multi-instance
 * report (`run --all`) needs the instance name and uses the run of that
 * name.
 */
function pickRun(
  runs: readonly unknown[],
  name: string | undefined,
): Record<string, unknown> {
  const instanceOf = (run: Record<string, unknown>): unknown => run.instance;
  const records = runs.filter(isRecord);
  if (records.length !== runs.length) {
    throw new SealReportError("The report has a run that is not an object.");
  }
  if (records.length === 1) {
    const [only] = records as [Record<string, unknown>];
    const recorded = instanceOf(only);
    if (name !== undefined && recorded !== undefined && recorded !== name) {
      const shown = printable(recorded);
      throw new SealReportError(
        `The report's run is for ${shown !== undefined ? `instance "${shown}"` : "another instance"}, not "${name}".`,
      );
    }
    return only;
  }
  const names = records
    .map((r) => printable(instanceOf(r)) ?? "(unnamed)")
    .join(", ");
  if (name === undefined) {
    throw new SealReportError(
      `The report holds ${String(records.length)} runs (${names}); name the instance to verify: holdshort verify <env> --report <file>, once per instance.`,
    );
  }
  const matches = records.filter((r) => instanceOf(r) === name);
  if (matches.length !== 1) {
    throw new SealReportError(
      matches.length === 0
        ? `The report has no run for instance "${name}" (runs: ${names}).`
        : `The report has ${String(matches.length)} runs for instance "${name}".`,
    );
  }
  return matches[0] as Record<string, unknown>;
}

/**
 * Parse a JSON report's text and take the seal of the run to verify
 * (`name`: the instance named on the command line, if any). Throws
 * {@link SealReportError} for a report that is not a holdshort v1 report,
 * has no such run, or whose run has no complete seal or no instance URL.
 */
export function parseSealedRun(
  text: string,
  name: string | undefined,
): SealedRun {
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new SealReportError("The report is not valid JSON.");
  }
  if (
    !isRecord(envelope) ||
    envelope.schemaVersion !== 1 ||
    !isRecord(envelope.tool) ||
    envelope.tool.name !== "holdshort" ||
    !Array.isArray(envelope.runs)
  ) {
    throw new SealReportError(
      "The report is not a holdshort JSON report (schemaVersion 1): write it with run --format json or --output json=<file>.",
    );
  }
  const runs: unknown[] = envelope.runs;
  if (runs.length === 0 || runs.length > MAX_RUNS) {
    throw new SealReportError(
      `The report holds ${String(runs.length)} runs; expected 1 to ${String(MAX_RUNS)}.`,
    );
  }
  const run = pickRun(runs, name);
  if (!isRecord(run.report)) {
    throw new SealReportError("The report's run has no report object.");
  }
  const seal = checkSeal(run.report.seal);
  const url =
    typeof run.url === "string" && run.url.length <= 2048
      ? reportUrl(run.url)
      : undefined;
  if (url === undefined || !/^https?:\/\//.test(url)) {
    throw new SealReportError(
      "The report's run names no instance URL, so it cannot be matched to the instance to verify.",
    );
  }
  const instance = typeof run.instance === "string" ? run.instance : undefined;
  return { url, seal, ...(instance !== undefined ? { instance } : {}) };
}

/**
 * Read the report at `path` (a regular file of at most
 * {@link MAX_REPORT_BYTES}) and {@link parseSealedRun} it. The read itself
 * is bounded, so a file that grows after the size check is refused too.
 */
export function readSealedRun(
  path: string,
  name: string | undefined,
): SealedRun {
  const tooLarge = (): SealReportError =>
    new SealReportError(
      `The report ${path} is larger than ${String(MAX_REPORT_BYTES / 1024 / 1024)} MiB.`,
    );
  let text: string;
  let fd: number | undefined;
  try {
    // Checked before the open, so a FIFO or a device never blocks it.
    if (!statSync(path).isFile()) {
      throw new SealReportError(`The report ${path} is not a regular file.`);
    }
    fd = openSync(path, "r");
    if (fstatSync(fd).size > MAX_REPORT_BYTES) throw tooLarge();
    const buffer = Buffer.allocUnsafe(MAX_REPORT_BYTES + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
      if (length > MAX_REPORT_BYTES) throw tooLarge();
    }
    text = buffer.toString("utf8", 0, length);
  } catch (err) {
    if (err instanceof SealReportError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    throw new SealReportError(
      `Cannot read the report ${path}${typeof code === "string" ? ` (${code})` : ""}.`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return parseSealedRun(text, name);
}
