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
import { SEAL_KEY_ENV, signatureState } from "./seal-signature.js";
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

/** What a report without a usable seal still says about its release. */
export interface UnsealedDetail {
  source: ReleaseSeal["source"];
  target: string;
  records: number;
  sets?: number;
}

/**
 * A holdshort report whose run carries no seal `verify` can compare: no seal
 * at all, an incomplete one, one without a valid digest or of an unknown
 * algorithm, or a partial run. `verify --json` reports it as the `unsealed`
 * outcome. `detail`, `url` and `instance` are set only from fields that
 * passed the same checks a sealed run's fields pass.
 */
export class UnsealedReportError extends SealReportError {
  /** The release the seal names, when the seal got that far. */
  detail?: UnsealedDetail;
  /** The run's instance origin, when it records a valid one. */
  url?: string;
  /** The run's registry instance name, when it is a printable one. */
  instance?: string;
  constructor(message: string, detail?: UnsealedDetail) {
    super(message);
    this.name = "UnsealedReportError";
    if (detail !== undefined) this.detail = detail;
  }
}

/** What `verify` takes from a report: one run's origin, name and seal. */
export interface SealedRun {
  /** The run's instance origin (`https://host`). */
  url: string;
  /** The run's registry instance name, when the report records one. */
  instance?: string;
  seal: ReleaseSeal;
  /**
   * The run's signature: `verified` under the key given, `unchecked` when
   * the run is signed and no key was given, `absent` when it is unsigned
   * (possible only without a key: with one, an unsigned run is refused).
   */
  signature: "verified" | "unchecked" | "absent";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** A name safe to print back (registry names are short plain words). */
export function printable(name: unknown): string | undefined {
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
    throw new UnsealedReportError(
      "The report has no seal: its run had no update set or scope, or it was written by a holdshort release without seals. Run the gate again with --update-set or --scope and --format json.",
    );
  }
  if (!isRecord(raw))
    throw new SealReportError("The report's seal is not an object.");
  if (raw.algorithm !== SEAL_ALGORITHM) {
    throw new UnsealedReportError(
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
  const detail: UnsealedDetail = {
    source,
    target,
    records: raw.records,
    ...(raw.sets !== undefined ? { sets: raw.sets } : {}),
  };
  if (raw.complete !== true) {
    throw new UnsealedReportError(
      `The report's seal of ${source} ${target} is incomplete: the run could not read the release in full, so there is nothing to compare (seal.note in the report says why).`,
      detail,
    );
  }
  if (typeof raw.digest !== "string" || !DIGEST.test(raw.digest)) {
    throw new UnsealedReportError(
      "The report's seal has no valid digest (64 lower-case hex digits).",
      detail,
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

/** Makes the error a report reader throws (its message is user-facing). */
export type ReportErrorClass = new (message: string) => Error;

/**
 * The run of `envelope` to use. A report with one run uses it (a name given
 * must match its instance, when it records one). A multi-instance report
 * (`run --all`) needs the instance name and uses the run of that name;
 * `hint` ends the "name the instance" message. Shared with
 * `run --rerun-failed` (N-31).
 */
export function pickRun(
  runs: readonly unknown[],
  name: string | undefined,
  hint = "name the instance to verify: holdshort verify <env> --report <file>, once per instance",
  Err: ReportErrorClass = SealReportError,
): Record<string, unknown> {
  const instanceOf = (run: Record<string, unknown>): unknown => run.instance;
  const records = runs.filter(isRecord);
  if (records.length !== runs.length) {
    throw new Err("The report has a run that is not an object.");
  }
  if (records.length === 1) {
    const [only] = records as [Record<string, unknown>];
    const recorded = instanceOf(only);
    if (name !== undefined && recorded !== undefined && recorded !== name) {
      const shown = printable(recorded);
      throw new Err(
        `The report's run is for ${shown !== undefined ? `instance "${shown}"` : "another instance"}, not "${name}".`,
      );
    }
    return only;
  }
  const names = records
    .map((r) => printable(instanceOf(r)) ?? "(unnamed)")
    .join(", ");
  if (name === undefined) {
    throw new Err(
      `The report holds ${String(records.length)} runs (${names}); ${hint}.`,
    );
  }
  const matches = records.filter((r) => instanceOf(r) === name);
  if (matches.length !== 1) {
    throw new Err(
      matches.length === 0
        ? `The report has no run for instance "${name}" (runs: ${names}).`
        : `The report has ${String(matches.length)} runs for instance "${name}".`,
    );
  }
  return matches[0] as Record<string, unknown>;
}

/**
 * The envelope of a holdshort v1 JSON report's text: valid JSON, the
 * envelope's `schemaVersion`, tool name and a `runs` array of 1 to 1000
 * entries. Throws `Err` (default {@link SealReportError}) otherwise; the
 * message never echoes the text.
 */
export function parseReportEnvelope(
  text: string,
  Err: ReportErrorClass = SealReportError,
): Record<string, unknown> & { runs: unknown[] } {
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Err("The report is not valid JSON.");
  }
  if (
    !isRecord(envelope) ||
    envelope.schemaVersion !== 1 ||
    !isRecord(envelope.tool) ||
    envelope.tool.name !== "holdshort" ||
    !Array.isArray(envelope.runs)
  ) {
    throw new Err(
      "The report is not a holdshort JSON report (schemaVersion 1): write it with run --format json or --output json=<file>.",
    );
  }
  const runs: unknown[] = envelope.runs;
  if (runs.length === 0 || runs.length > MAX_RUNS) {
    throw new Err(
      `The report holds ${String(runs.length)} runs; expected 1 to ${String(MAX_RUNS)}.`,
    );
  }
  return { ...envelope, runs };
}

/** The runs of a holdshort v1 JSON report's text ({@link parseReportEnvelope}). */
export function parseReportRuns(
  text: string,
  Err: ReportErrorClass = SealReportError,
): unknown[] {
  return parseReportEnvelope(text, Err).runs;
}

/** The most result rows a report's run may hold. */
const MAX_ROWS = 10_000;

/** The longest row name accepted. */
const MAX_NAME_LENGTH = 200;

const ROW_STATUSES: readonly string[] = ["pass", "warn", "fail", "error"];

/** One result row of a report's run, checked: a name and a known status. */
export interface ReportRow extends Record<string, unknown> {
  name: string;
  status: "pass" | "warn" | "fail" | "error";
}

/**
 * The result rows of one run (see {@link pickRun}): the run holds a report
 * object with a `results` list of at most 10 000 rows, each an object with a
 * name of 1 to 200 characters and a status of pass, warn, fail or error.
 * Throws `Err` otherwise. Shared by `run --rerun-failed` (N-31) and `diff`.
 */
export function reportRows(
  run: Record<string, unknown>,
  Err: ReportErrorClass = SealReportError,
): ReportRow[] {
  const report = run.report;
  if (!isRecord(report) || !Array.isArray(report.results)) {
    throw new Err("The report's run has no report object with a results list.");
  }
  const results: unknown[] = report.results;
  if (results.length > MAX_ROWS) {
    throw new Err(
      `The report's run holds more than ${String(MAX_ROWS)} result rows.`,
    );
  }
  for (const row of results) {
    if (
      !isRecord(row) ||
      typeof row.name !== "string" ||
      row.name === "" ||
      row.name.length > MAX_NAME_LENGTH ||
      typeof row.status !== "string" ||
      !ROW_STATUSES.includes(row.status)
    ) {
      throw new Err(
        "The report has a result row that is not a holdshort result (a name and a status of pass, warn, fail or error).",
      );
    }
  }
  return results as ReportRow[];
}

/**
 * The instance origin (`https://host`) a run records, or `undefined` when it
 * records none or one that is not an http(s) URL.
 */
export function runOrigin(run: Record<string, unknown>): string | undefined {
  const url =
    typeof run.url === "string" && run.url.length <= 2048
      ? reportUrl(run.url)
      : undefined;
  return url !== undefined && /^https?:\/\//.test(url) ? url : undefined;
}

/**
 * Parse a JSON report's text and take the seal of the run to verify
 * (`name`: the instance named on the command line, if any). Throws
 * {@link SealReportError} for a report that is not a holdshort v1 report,
 * has no such run, or whose run has no complete seal or no instance URL.
 *
 * With a `key` (`SNPF_SEAL_KEY`) the run's signature is checked first, and a
 * run that is unsigned or does not match is refused before anything else in
 * it is used.
 */
export function parseSealedRun(
  text: string,
  name: string | undefined,
  key?: string,
): SealedRun {
  const run = pickRun(parseReportRuns(text), name);
  if (!isRecord(run.report)) {
    throw new SealReportError("The report's run has no report object.");
  }
  const signature = signatureState(run, key);
  if (signature === "mismatch") {
    throw new SealReportError(
      `The report's signature does not match: the run was changed after it was written, or it was signed with another key than ${SEAL_KEY_ENV} holds. Run the gate again.`,
    );
  }
  if (key !== undefined && signature === "absent") {
    throw new SealReportError(
      `The report's run is not signed, and ${SEAL_KEY_ENV} is set: write the report with ${SEAL_KEY_ENV} set in the environment of the run (a run without an update set or scope has no seal to sign).`,
    );
  }
  // N-31 / N-29: a partial run did not gate the release in full. Its seal is
  // incomplete already; the marker is refused too, so neither alone decides.
  const url = runOrigin(run);
  let seal: ReleaseSeal;
  try {
    if (run.report.partial !== undefined) {
      throw new UnsealedReportError(
        "The report is of a partial run (--rerun-failed or a spent --max-requests budget): it did not gate the release in full, so there is nothing to verify. Verify the report of a full run.",
      );
    }
    seal = checkSeal(run.report.seal);
  } catch (err) {
    if (err instanceof UnsealedReportError) {
      const shown = printable(run.instance);
      if (url !== undefined) err.url = url;
      if (shown !== undefined) err.instance = shown;
    }
    throw err;
  }
  if (url === undefined) {
    throw new SealReportError(
      "The report's run names no instance URL, so it cannot be matched to the instance to verify.",
    );
  }
  const instance = typeof run.instance === "string" ? run.instance : undefined;
  return {
    url,
    seal,
    signature,
    ...(instance !== undefined ? { instance } : {}),
  };
}

/**
 * Read the report at `path` (a regular file of at most
 * {@link MAX_REPORT_BYTES}) and {@link parseSealedRun} it. The read itself
 * is bounded, so a file that grows after the size check is refused too.
 */
export function readSealedRun(
  path: string,
  name: string | undefined,
  key?: string,
): SealedRun {
  return parseSealedRun(readReportText(path), name, key);
}

/**
 * The text of the report at `path`: a regular file of at most
 * {@link MAX_REPORT_BYTES}, read with a bounded read, so a file that grows
 * after the size check is refused too. Throws `Err` (default
 * {@link SealReportError}) for anything else.
 */
export function readReportText(
  path: string,
  Err: ReportErrorClass = SealReportError,
): string {
  const tooLarge = (): Error =>
    new Err(
      `The report ${path} is larger than ${String(MAX_REPORT_BYTES / 1024 / 1024)} MiB.`,
    );
  let text: string;
  let fd: number | undefined;
  try {
    // Checked before the open, so a FIFO or a device never blocks it.
    if (!statSync(path).isFile()) {
      throw new Err(`The report ${path} is not a regular file.`);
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
    if (err instanceof Err) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    throw new Err(
      `Cannot read the report ${path}${typeof code === "string" ? ` (${code})` : ""}.`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return text;
}
