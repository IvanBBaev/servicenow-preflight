/**
 * `diff <old.json> <new.json>`: what changed between two JSON reports.
 *
 * {@link diffReports} is the pure comparison: per check, every finding of a
 * non-pass row is new, fixed or unchanged by its stable id. It fails closed
 * where a list cannot vouch for an absence: a check that did not run, read
 * nothing, errored or had its findings cut at the cap never makes an old
 * finding count as fixed.
 *
 * The reports are untrusted input — anyone who can write the files chooses
 * their content — so they are read like `verify` reads one (bounded size, a
 * regular file, the v1 envelope; see `./seal-report.js`), every row and
 * finding is checked, and every string kept is neutralised for output
 * (`sanitizeText`). No request is made and no credential is read.
 */
import { effectiveFindings } from "./findings.js";
import { partialReasonsOf } from "./report/partial.js";
import {
  parseReportEnvelope,
  pickRun,
  printable,
  readReportText,
  reportRows,
  runOrigin,
} from "./seal-report.js";
import { MAX_FIELD_LENGTH, MAX_MESSAGE_LENGTH, sanitizeText } from "./text.js";
import type {
  CheckResult,
  CheckStatus,
  Finding,
  FindingLocation,
  PartialReason,
  PreflightReport,
} from "./types.js";

/** The diff document's format version; bumped only on a breaking change. */
export const DIFF_SCHEMA_VERSION = 1;

/** A report `diff` cannot use: unreadable, malformed or of several runs. */
export class DiffReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiffReportError";
  }
}

/** One finding in a diff; `status` is its own verdict, else its row's. */
export interface DiffFinding {
  id: string;
  kind: string;
  message: string;
  status: CheckStatus;
  location?: FindingLocation;
  /** The baseline accepted it (see `Finding.baselined`). */
  baselined?: true;
  /**
   * On an unchanged finding that got worse: its status in the old report,
   * when that was neither `fail` nor `error` and the new one is.
   */
  was?: CheckStatus;
}

/** A report whose list of a check's findings was cut at the cap. */
export type DiffIncomplete = "old-truncated" | "new-truncated";

/**
 * Why the new report cannot say that a finding is gone: the check did not
 * run there, its row is an `error` (the read failed), it examined nothing
 * (`examined: false`), or its findings were cut at the cap.
 */
export type UnconfirmedReason =
  "not-run" | "error" | "not-examined" | "truncated";

/** One check's part of a diff. */
export interface CheckDiff {
  name: string;
  /** The row status in the old report; absent when the check did not run there. */
  oldStatus?: CheckStatus;
  /** The row status in the new report; absent when the check did not run there. */
  newStatus?: CheckStatus;
  /** `true` when the check ran in both reports and its row status differs. */
  statusChanged: boolean;
  /**
   * Non-empty when a report's findings of this check were cut at the cap
   * (`findingsTruncated`): the lists below are then incomplete, and an empty
   * `new` does not mean "no new findings".
   */
  incomplete: DiffIncomplete[];
  /** In the new report only (as the new report lists them). */
  new: DiffFinding[];
  /** In the old report only, and the new report vouches that they are gone. */
  fixed: DiffFinding[];
  /** In both reports (as the new report lists them). */
  unchanged: DiffFinding[];
  /**
   * In the old report only, but the new report cannot say they are gone
   * (`unconfirmedReason`). Never counted as fixed.
   */
  unconfirmed: DiffFinding[];
  /** Present exactly when `unconfirmed` is not empty. */
  unconfirmedReason?: UnconfirmedReason;
}

/** The counts of a diff. */
export interface DiffTotals {
  new: number;
  fixed: number;
  unchanged: number;
  /** Unchanged findings that were not failing and now are (`was`). */
  worsened: number;
  unconfirmed: number;
  /** Checks in either report. */
  checks: number;
  /** Checks whose row status differs between the reports. */
  statusChanged: number;
  /** Checks in the old report only (not run in the new one). */
  notRun: number;
  /** Checks in the new report only. */
  added: number;
  /** Checks with findings cut at the cap in either report. */
  incomplete: number;
}

/** What `--fail-on-new` decides on. */
export interface DiffGate {
  /** `true` when any of the five below is not zero or empty. */
  fail: boolean;
  /** New findings whose status is `fail` or `error`. */
  newFailing: number;
  /** Unchanged findings that were not failing and now are. */
  worsened: number;
  /**
   * Checks with a `fail` or `error` finding in the old report that the new
   * report cannot say is gone (the check did not run there, errored, examined
   * nothing or was cut at the cap).
   */
  unconfirmed: string[];
  /** Checks with findings cut at the cap in either report. */
  incomplete: string[];
  /** Checks whose row is `error` in the new report and was not in the old. */
  becameError: string[];
}

/** The outcome of {@link diffReports}. */
export interface ReportDiff {
  /** Every check of either report: the new report's order, then the old-only ones. */
  checks: CheckDiff[];
  totals: DiffTotals;
  gate: DiffGate;
}

/** One check's rows in one report, taken together. */
interface Side {
  status: CheckStatus;
  findings: DiffFinding[];
  truncated: boolean;
  /** `false` when no row of the check examined anything. */
  examined: boolean;
}

const RANK: Readonly<Record<CheckStatus, number>> = {
  pass: 0,
  warn: 1,
  fail: 2,
  error: 3,
};

function diffFinding(f: Finding, rowStatus: CheckStatus): DiffFinding {
  return {
    id: f.id,
    kind: f.kind,
    message: f.message,
    status: f.status ?? rowStatus,
    ...(f.location !== undefined ? { location: f.location } : {}),
    ...(f.baselined === true ? { baselined: true as const } : {}),
  };
}

/**
 * The rows of a report by check name. Rows that share a name (the baseline's
 * expiry notices, a duplicated check) are one check: the worst status, every
 * row's findings.
 */
function sides(results: readonly CheckResult[]): Map<string, Side> {
  const out = new Map<string, Side>();
  for (const r of results) {
    // A pass row lists no problem, whatever it carries.
    const findings =
      r.status === "pass"
        ? []
        : effectiveFindings(r).map((f) => diffFinding(f, r.status));
    const truncated = (r.findingsTruncated ?? 0) > 0;
    const examined = r.examined !== false;
    const seen = out.get(r.name);
    if (seen === undefined) {
      out.set(r.name, { status: r.status, findings, truncated, examined });
      continue;
    }
    if (RANK[r.status] > RANK[seen.status]) seen.status = r.status;
    seen.findings.push(...findings);
    seen.truncated ||= truncated;
    seen.examined ||= examined;
  }
  return out;
}

/** Why `side` cannot vouch that a finding it does not list is gone. */
function cannotVouch(side: Side | undefined): UnconfirmedReason | undefined {
  if (side === undefined) return "not-run";
  if (side.status === "error") return "error";
  if (!side.examined) return "not-examined";
  if (side.truncated) return "truncated";
  return undefined;
}

const failing = (f: DiffFinding): boolean =>
  f.status === "fail" || f.status === "error";

function diffCheck(
  name: string,
  before: Side | undefined,
  after: Side | undefined,
): CheckDiff {
  // Multiset match: each old finding pairs with at most one new finding of
  // the same id.
  const left = new Map<string, DiffFinding[]>();
  for (const f of before?.findings ?? []) {
    const list = left.get(f.id);
    if (list) list.push(f);
    else left.set(f.id, [f]);
  }
  const fresh: DiffFinding[] = [];
  const unchanged: DiffFinding[] = [];
  for (const f of after?.findings ?? []) {
    const pair = left.get(f.id)?.shift();
    if (pair === undefined) fresh.push(f);
    else
      unchanged.push(
        failing(f) && !failing(pair) ? { ...f, was: pair.status } : f,
      );
  }
  const rest = new Set([...left.values()].flat());
  const gone = (before?.findings ?? []).filter((f) => rest.has(f));
  const reason = cannotVouch(after);
  const incomplete: DiffIncomplete[] = [
    ...(before?.truncated === true ? (["old-truncated"] as const) : []),
    ...(after?.truncated === true ? (["new-truncated"] as const) : []),
  ];
  return {
    name,
    ...(before !== undefined ? { oldStatus: before.status } : {}),
    ...(after !== undefined ? { newStatus: after.status } : {}),
    statusChanged:
      before !== undefined &&
      after !== undefined &&
      before.status !== after.status,
    incomplete,
    new: fresh,
    fixed: reason === undefined ? gone : [],
    unchanged,
    unconfirmed: reason === undefined ? [] : gone,
    ...(reason !== undefined && gone.length > 0
      ? { unconfirmedReason: reason }
      : {}),
  };
}

/**
 * Compare two reports (pure): per check, the findings of its non-pass rows
 * are `new` (in `next` only), `fixed` (in `old` only) or `unchanged` (in
 * both), matched by finding id as a multiset. A non-pass row without findings
 * stands for one implicit `"row"` finding (`effectiveFindings`); a pass row
 * has none.
 *
 * Fail closed: a finding of `old` that `next` does not list is `fixed` only
 * when the check ran in `next`, its row there is not an `error`, examined
 * something and was not cut at the cap. Otherwise it is `unconfirmed`. A
 * check with `findingsTruncated` in either report is `incomplete`. A check
 * only in `next` has all its findings `new`.
 *
 * `gate` is what `diff --fail-on-new` exits 1 on: a new finding whose status
 * (its own, else its row's) is `fail` or `error`, an unchanged finding that
 * was not failing and now is, a failing finding of `old` that `next` cannot
 * say is gone, an incomplete check, or a check whose row became `error`.
 */
export function diffReports(
  old: Pick<PreflightReport, "results">,
  next: Pick<PreflightReport, "results">,
): ReportDiff {
  const before = sides(old.results);
  const after = sides(next.results);
  const names = [
    ...after.keys(),
    ...[...before.keys()].filter((n) => !after.has(n)),
  ];
  const checks = names.map((n) => diffCheck(n, before.get(n), after.get(n)));
  const count = (pick: (c: CheckDiff) => number): number =>
    checks.reduce((sum, c) => sum + pick(c), 0);
  const incomplete = checks.filter((c) => c.incomplete.length > 0);
  const becameError = checks
    .filter((c) => c.newStatus === "error" && c.oldStatus !== "error")
    .map((c) => c.name);
  const newFailing = count((c) => c.new.filter(failing).length);
  const worsened = count(
    (c) => c.unchanged.filter((f) => f.was !== undefined).length,
  );
  const unconfirmed = checks
    .filter((c) => c.unconfirmed.some(failing))
    .map((c) => c.name);
  return {
    checks,
    totals: {
      new: count((c) => c.new.length),
      fixed: count((c) => c.fixed.length),
      unchanged: count((c) => c.unchanged.length),
      worsened,
      unconfirmed: count((c) => c.unconfirmed.length),
      checks: checks.length,
      statusChanged: count((c) => (c.statusChanged ? 1 : 0)),
      notRun: count((c) => (c.newStatus === undefined ? 1 : 0)),
      added: count((c) => (c.oldStatus === undefined ? 1 : 0)),
      incomplete: incomplete.length,
    },
    gate: {
      fail:
        newFailing > 0 ||
        worsened > 0 ||
        unconfirmed.length > 0 ||
        incomplete.length > 0 ||
        becameError.length > 0,
      newFailing,
      worsened,
      unconfirmed,
      incomplete: incomplete.map((c) => c.name),
      becameError,
    },
  };
}

// --- reading a saved report -------------------------------------------------

/** One run of a saved JSON report, checked and neutralised for output. */
export interface DiffSide {
  /** `tool.version` of the report, when it is a short plain string. */
  toolVersion?: string;
  /** `generatedAt` of the report, when it is an ISO 8601 timestamp. */
  generatedAt?: string;
  /** The run's registry instance name, when it is a short plain name. */
  instance?: string;
  /** The run's instance origin (`https://host`), when the report records one. */
  url?: string;
  /** `true` when the run is marked partial. */
  partial: boolean;
  /** The known reasons the run is partial. */
  partialReasons: PartialReason[];
  results: CheckResult[];
}

/** The most findings one row of a saved report may list. */
const MAX_ROW_FINDINGS = 10_000;

const FINDING_ID = /^f1:[0-9a-f]{16}$/;
const STATUSES: readonly string[] = ["pass", "warn", "fail", "error"];
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const LOCATION_KEYS = [
  "table",
  "sysId",
  "recordName",
  "field",
  "logicalId",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function locationOf(raw: unknown): FindingLocation | undefined {
  if (!isRecord(raw)) return undefined;
  const out: FindingLocation = {};
  for (const key of LOCATION_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value !== "") {
      out[key] = sanitizeText(value, MAX_FIELD_LENGTH);
    }
  }
  const line = raw.line;
  if (typeof line === "number" && Number.isSafeInteger(line) && line >= 1) {
    out.line = line;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const BAD_FINDING =
  "The report has a finding that is not a holdshort finding (an id, a kind, a message and, if any, a status of pass, warn, fail or error).";

function findingOf(raw: unknown): Finding {
  if (
    !isRecord(raw) ||
    typeof raw.id !== "string" ||
    !FINDING_ID.test(raw.id) ||
    typeof raw.kind !== "string" ||
    typeof raw.message !== "string" ||
    (raw.status !== undefined &&
      (typeof raw.status !== "string" || !STATUSES.includes(raw.status)))
  ) {
    throw new DiffReportError(BAD_FINDING);
  }
  const location = locationOf(raw.location);
  return {
    id: raw.id,
    kind: sanitizeText(raw.kind, MAX_FIELD_LENGTH),
    message: sanitizeText(raw.message, MAX_FIELD_LENGTH),
    ...(raw.status !== undefined ? { status: raw.status as CheckStatus } : {}),
    ...(location !== undefined ? { location } : {}),
    ...(raw.baselined === true ? { baselined: true as const } : {}),
  };
}

/**
 * Parse a JSON report's text and take the run to compare (`name`: the
 * instance of a multi-run report). Throws {@link DiffReportError} for a
 * report that is not a holdshort v1 report, has no such run, or has a row or
 * a finding that is not well-formed: a malformed entry is never skipped,
 * since a skipped finding would read as a fixed one.
 */
export function parseDiffSide(text: string, name?: string): DiffSide {
  const envelope = parseReportEnvelope(text, DiffReportError);
  const run = pickRun(
    envelope.runs,
    name,
    "name the instance to compare: holdshort diff <old.json> <new.json> --env <name>",
    DiffReportError,
  );
  const results = reportRows(run, DiffReportError).map((row): CheckResult => {
    if (typeof row.message !== "string") {
      throw new DiffReportError(
        "The report has a result row without a message.",
      );
    }
    const raw = row.findings;
    if (
      raw !== undefined &&
      (!Array.isArray(raw) || raw.length > MAX_ROW_FINDINGS)
    ) {
      throw new DiffReportError(
        `The report has a result row whose findings are not a list of at most ${String(MAX_ROW_FINDINGS)} findings.`,
      );
    }
    const cut = row.findingsTruncated;
    if (
      cut !== undefined &&
      !(typeof cut === "number" && Number.isSafeInteger(cut) && cut >= 0)
    ) {
      throw new DiffReportError(
        "The report has a result row whose findingsTruncated is not a count.",
      );
    }
    const findings = (raw as unknown[] | undefined)?.map(findingOf);
    return {
      name: sanitizeText(row.name, MAX_FIELD_LENGTH),
      status: row.status,
      message: sanitizeText(row.message, MAX_MESSAGE_LENGTH),
      ...(row.examined === false ? { examined: false as const } : {}),
      ...(findings !== undefined && findings.length > 0 ? { findings } : {}),
      ...(cut !== undefined && cut > 0 ? { findingsTruncated: cut } : {}),
    };
  });
  // The run was checked by reportRows: its report is an object.
  const report = run.report as Record<string, unknown>;
  // As `verify` reads it: any partial marker counts, not only `true`.
  const partial = report.partial !== undefined;
  const tool = envelope.tool as Record<string, unknown>;
  const toolVersion = printable(tool.version);
  const generatedAt =
    typeof envelope.generatedAt === "string" &&
    ISO_TIME.test(envelope.generatedAt)
      ? envelope.generatedAt
      : undefined;
  const instance = printable(run.instance);
  const url = runOrigin(run);
  return {
    ...(toolVersion !== undefined ? { toolVersion } : {}),
    ...(generatedAt !== undefined ? { generatedAt } : {}),
    ...(instance !== undefined ? { instance } : {}),
    ...(url !== undefined ? { url } : {}),
    partial,
    partialReasons: partial
      ? partialReasonsOf({
          partial: true,
          partialReasons: report.partialReasons as PartialReason[],
        })
      : [],
    results,
  };
}

/**
 * Read the report at `path` (a regular file of at most 32 MiB) and
 * {@link parseDiffSide} it. Every error names the file.
 */
export function readDiffSide(path: string, name?: string): DiffSide {
  const text = readReportText(path, DiffReportError);
  try {
    return parseDiffSide(text, name);
  } catch (err) {
    if (err instanceof DiffReportError) {
      throw new DiffReportError(`${path}: ${err.message}`);
    }
    throw err;
  }
}

/**
 * Whether the two runs are of one instance: `true` / `false` when both
 * record an instance URL (the origins decide) or neither does and both
 * record an instance name; `undefined` when it cannot be told.
 */
export function sameInstance(
  old: DiffSide,
  next: DiffSide,
): boolean | undefined {
  if (old.url !== undefined && next.url !== undefined) {
    return old.url === next.url;
  }
  if (old.url !== undefined || next.url !== undefined) return undefined;
  if (old.instance !== undefined && next.instance !== undefined) {
    return old.instance === next.instance;
  }
  return undefined;
}

/**
 * Why the two runs must not be compared without
 * `--allow-different-instances`, or `undefined` when they may: the recorded
 * instance origins differ, or only one report records one. Two reports
 * without an instance URL (`drift`, `demo`) compare unless both name an
 * instance and the names differ.
 */
export function instanceMismatch(
  old: DiffSide,
  next: DiffSide,
): string | undefined {
  const allow =
    "Pass --allow-different-instances to compare them all the same.";
  if ((old.url === undefined) !== (next.url === undefined)) {
    return `The ${old.url === undefined ? "old" : "new"} report records no instance URL and the other does, so they cannot be shown to be of one instance. ${allow}`;
  }
  return sameInstance(old, next) === false
    ? `The two reports are of different instances. ${allow}`
    : undefined;
}

/** One report's identity in a {@link DiffDocument}. */
export interface DiffIdentity {
  /** The file the report was read from, as given. */
  path?: string;
  toolVersion?: string;
  generatedAt?: string;
  instance?: string;
  url?: string;
  /** `true` when the report is of a partial run. */
  partial: boolean;
  partialReasons: PartialReason[];
}

/** The document `diff --format json` prints. */
export interface DiffDocument extends ReportDiff {
  schemaVersion: 1;
  tool: { name: "holdshort"; version: string };
  old: DiffIdentity;
  new: DiffIdentity;
  /** Whether both reports are of one instance; `null` when it cannot be told. */
  sameInstance: boolean | null;
}

function identity(side: DiffSide, path: string | undefined): DiffIdentity {
  return {
    ...(path !== undefined ? { path: sanitizeText(path, 4096) } : {}),
    ...(side.toolVersion !== undefined
      ? { toolVersion: side.toolVersion }
      : {}),
    ...(side.generatedAt !== undefined
      ? { generatedAt: side.generatedAt }
      : {}),
    ...(side.instance !== undefined ? { instance: side.instance } : {}),
    ...(side.url !== undefined ? { url: side.url } : {}),
    partial: side.partial,
    partialReasons: side.partialReasons,
  };
}

/** Options for {@link diffDocument}. */
export interface DiffDocumentOptions {
  /** The tool version recorded in `tool.version`. */
  version: string;
  /** The files the reports were read from, as given on the command line. */
  oldPath?: string;
  newPath?: string;
}

/** {@link diffReports} of two read reports, with their identities. */
export function diffDocument(
  old: DiffSide,
  next: DiffSide,
  opts: DiffDocumentOptions,
): DiffDocument {
  const diff = diffReports(old, next);
  return {
    schemaVersion: DIFF_SCHEMA_VERSION,
    tool: { name: "holdshort", version: opts.version },
    old: identity(old, opts.oldPath),
    new: identity(next, opts.newPath),
    sameInstance: sameInstance(old, next) ?? null,
    ...diff,
  };
}
