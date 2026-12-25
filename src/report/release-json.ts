import { CLASS_TABLE } from "../class-resolver.js";
import { GRANT_CLASSES } from "../checks/update-set-data-records.js";
import type { ReleaseArtifact, ReleaseContent } from "../release-content.js";
import type {
  CoverageSource,
  PartialReason,
  PreflightReport,
  ReplayInfo,
} from "../types.js";
import { partialNote, partialReasonsOf } from "./partial.js";
import { CUSTOM_TABLE, SCHEMA_CLASSES, type ReleaseRun } from "./release.js";

/**
 * `--format release-json`: the release content summary (`--format release`)
 * as a JSON document, for a change-management integration. It carries the
 * facts the Markdown shows and no others: never a payload, a field value or
 * a URL.
 *
 * Fail closed: wherever the Markdown says something cannot be told, the
 * document says so in the data. A list that is not the whole truth has
 * `status: "incomplete"`; one that cannot be known at all has
 * `status: "unknown"` and `null` in place of the list. Both carry a
 * `reason`. An empty array therefore means "none" only next to
 * `status: "complete"`.
 */

/** The document's format version; bumped only on a breaking shape change. */
export const RELEASE_SCHEMA_VERSION = 1;

/**
 * How far a list can be trusted: `complete` — it is the whole truth;
 * `incomplete` — it holds only what could be read or resolved, so more may
 * exist; `unknown` — it cannot be told at all, and the list is `null`.
 */
export type ReleaseListStatus = "complete" | "incomplete" | "unknown";

/** The run's verdict, as the Markdown's verdict line states it. */
export interface ReleaseVerdictJson {
  /**
   * The gate verdict. `unknown` for a partial run, whose `ok` says only how
   * the checks that ran ended.
   */
  gate: "passed" | "failed" | "unknown";
  /** The report's own `ok` (after policy, baseline and `--fail-on`). */
  ok: boolean;
  /** The threshold `ok` was decided with. */
  failOn: "fail" | "warn";
  summary: { pass: number; warn: number; fail: number; error: number };
  partial: boolean;
  /** Why the run is partial; empty for a full run. */
  partialReasons: PartialReason[];
  /** The partial-run note every reporter prints; `null` for a full run. */
  partialNote: string | null;
}

/** The coverage summary's counts (the Markdown's coverage line). */
export interface ReleaseCoverageJson {
  source: CoverageSource;
  /** `false`: the counts cover only the records that could be read. */
  complete: boolean;
  /** Why the coverage is incomplete; `null` when complete. */
  note: string | null;
  records: number;
  examinedRecords: number;
  notExaminedRecords: number;
  notExaminedTypes: number;
  unclassified: number;
}

/** One record of a list. */
export interface ReleaseRecordJson {
  /** The record's class (table); `null` when it could not be classified. */
  class: string | null;
  /** The record key: `sys_update_xml.name`, or the sys_id in scope mode. */
  record: string;
  /** The display name the instance shows; `""` when it has none. */
  name: string;
  /**
   * `sys_update_xml.action`, upper-cased (`""` when the instance gave none);
   * `null` in scope mode, which lists the files that exist.
   */
  action: string | null;
}

/** What every section states about its own lists. */
export interface ReleaseSectionJson {
  status: ReleaseListStatus;
  /** Why the status is not `complete`; `null` when it is. */
  reason: string | null;
}

/** The sections of a release that was read (at least in part). */
export interface ReleaseContentJson {
  /** Records listed; with `release.status: "incomplete"`, those read. */
  records: number;
  /** Records by class, most records first. */
  byClass: ReleaseSectionJson & {
    classes: {
      class: string | null;
      records: number;
      /** Records per action; `null` in scope mode. */
      actions: { action: string; records: number }[] | null;
    }[];
  };
  /** `unknown` in scope mode: a deleted file is not in a scope's list. */
  deletes: ReleaseSectionJson & {
    records: (ReleaseRecordJson & { deletedBy: string | null })[] | null;
  };
  /** Table definitions, columns, dictionary overrides and indexes. */
  schemaChanges: ReleaseSectionJson & { records: ReleaseRecordJson[] };
  /**
   * Records of a class outside `sys_metadata`. `unknown` in scope mode;
   * `incomplete` when a record's class could not be traced or resolved, so
   * it may be data too.
   */
  dataRecords: ReleaseSectionJson & {
    records:
      | (ReleaseRecordJson & {
          /** Whether the record grants or revokes access (a grant class). */
          access: "grants" | "revokes" | null;
        })[]
      | null;
    /** Records whose class chain could not be traced to `sys_metadata`. */
    untraced: { records: number; classes: string[] } | null;
    /** Records no table name matches. */
    unclassified: { records: number } | null;
  };
  /**
   * Table definitions in the release. `incomplete` when a definition could
   * not be resolved to a table name, so it may define a custom table.
   */
  customTables: ReleaseSectionJson & {
    /** Table definitions (`sys_db_object` records) in the release. */
    definitions: number;
    /** Definitions of `u_` / `x_` tables. */
    custom: { table: string; name: string; action: string | null }[];
    /** Tables defined that are not `u_` / `x_`. */
    other: string[];
    /** Record keys of definitions that resolve to no table name. */
    unresolved: string[];
    /** Always `unknown`: a definition travels on create and on change. */
    newOnTarget: "unknown";
    newOnTargetReason: string;
  };
  /** Who created and who last updated the records. */
  authors: ReleaseSectionJson & {
    authors: {
      /** `null`: the name is empty or hidden. */
      author: string | null;
      created: number;
      lastUpdated: number;
    }[];
  };
  /** Every record with its authors. */
  artifacts: ReleaseSectionJson & {
    records: (ReleaseRecordJson & {
      createdBy: string | null;
      updatedBy: string | null;
    })[];
  };
}

/** The release of one run. */
export interface ReleaseJson {
  /**
   * `complete` — read in full; `incomplete` — `content` holds only what
   * could be read; `unavailable` — nothing could be read, `content` is
   * `null`, which does not mean the release is empty; `none` — the run
   * named no update set and no scope.
   */
  status: "complete" | "incomplete" | "unavailable" | "none";
  /** Why the status is not `complete`; `null` when it is. */
  reason: string | null;
  source: CoverageSource | null;
  /** The update set's sys_id, or the scope as configured. */
  target: string | null;
  /** Update set mode: the set plus the sets batched under it; else `null`. */
  sets: number | null;
  content: ReleaseContentJson | null;
}

/** One instance's run inside the document. */
export interface ReleaseDocumentRun {
  /** The instance name; `null` for an ad-hoc `--instance` run. */
  instance: string | null;
  verdict: ReleaseVerdictJson;
  /** `null`: the run recorded no coverage summary (not "all examined"). */
  coverage: ReleaseCoverageJson | null;
  release: ReleaseJson;
  /** Where the run's responses came from; present only under `--replay`. */
  replay?: ReplayInfo;
}

/** The top-level `release-json` document. */
export interface ReleaseDocument {
  schemaVersion: 1;
  tool: { name: "holdshort"; version: string };
  /** ISO 8601 timestamp of when the document was built. */
  generatedAt: string;
  runs: ReleaseDocumentRun[];
}

/** Options for {@link releaseDocument}. */
export interface ReleaseDocumentOptions {
  /** The tool version recorded in `tool.version`. */
  version: string;
  /** Clock override (tests); defaults to now. */
  now?: Date;
  /** Set on every run when the responses were replayed from a recording. */
  replay?: ReplayInfo;
}

const INCOMPLETE = "the release read was incomplete";
const NEW_ON_TARGET =
  "a table definition travels both when a table is created and when it is changed, so the release does not tell which tables are new on the target";

function verdict(run: ReleaseRun): ReleaseVerdictJson {
  const report: PreflightReport = run.report;
  const note = partialNote(report);
  const partial = note !== undefined;
  return {
    gate: partial ? "unknown" : report.ok ? "passed" : "failed",
    ok: report.ok,
    failOn: run.failOn ?? "fail",
    summary: {
      pass: report.summary.pass,
      warn: report.summary.warn,
      fail: report.summary.fail,
      error: report.summary.error,
    },
    partial,
    partialReasons: partialReasonsOf(report),
    partialNote: note ?? null,
  };
}

function coverage(report: PreflightReport): ReleaseCoverageJson | null {
  const c = report.coverage;
  if (!c) return null;
  return {
    source: c.source,
    complete: c.complete,
    note: c.complete ? null : (c.note ?? "the record read was incomplete"),
    records: c.records,
    examinedRecords: c.examinedRecords,
    notExaminedRecords: c.notExaminedRecords,
    notExaminedTypes: c.notExaminedTypes,
    unclassified: c.unclassified,
  };
}

function record(a: ReleaseArtifact, scope: boolean): ReleaseRecordJson {
  return {
    class: a.table ?? null,
    record: a.name,
    name: a.label,
    action: scope ? null : (a.action ?? ""),
  };
}

function person(value: string): string | null {
  return value === "" ? null : value;
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function actionRank(value: string): number {
  if (value === "INSERT_OR_UPDATE") return 0;
  if (value === "DELETE") return 1;
  if (value === "") return 3;
  return 2;
}

function classes(
  release: ReleaseContent,
  scope: boolean,
): ReleaseContentJson["byClass"]["classes"] {
  const groups = new Map<string, ReleaseArtifact[]>();
  for (const a of release.artifacts) {
    const key = a.table ?? "";
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  return [...groups]
    .sort(([a, x], [b, y]) => {
      if ((a === "") !== (b === "")) return a === "" ? 1 : -1;
      return y.length - x.length || byText(a, b);
    })
    .map(([key, items]) => ({
      class: key === "" ? null : key,
      records: items.length,
      actions: scope
        ? null
        : [...new Set(items.map((i) => i.action ?? ""))]
            .sort((a, b) => actionRank(a) - actionRank(b) || byText(a, b))
            .map((action) => ({
              action,
              records: items.filter((i) => (i.action ?? "") === action).length,
            })),
    }));
}

function authors(
  release: ReleaseContent,
): ReleaseContentJson["authors"]["authors"] {
  const tally = new Map<string, { created: number; lastUpdated: number }>();
  const bump = (who: string, field: "created" | "lastUpdated"): void => {
    const entry = tally.get(who) ?? { created: 0, lastUpdated: 0 };
    entry[field] += 1;
    tally.set(who, entry);
  };
  for (const a of release.artifacts) {
    bump(a.createdBy, "created");
    bump(a.updatedBy, "lastUpdated");
  }
  return [...tally]
    .sort(([a, x], [b, y]) => {
      if ((a === "") !== (b === "")) return a === "" ? 1 : -1;
      return (
        y.created + y.lastUpdated - (x.created + x.lastUpdated) || byText(a, b)
      );
    })
    .map(([who, n]) => ({ author: person(who), ...n }));
}

/** The sections of a release with something to list (or a complete read). */
function content(release: ReleaseContent): ReleaseContentJson {
  const scope = release.source === "scope";
  const all = release.artifacts;
  // What an incomplete read does to every list: it holds only what was read.
  const read: ReleaseSectionJson = release.complete
    ? { status: "complete", reason: null }
    : {
        status: "incomplete",
        reason: `${release.note ?? INCOMPLETE}; the list holds only the records that could be read, not the whole release`,
      };
  /** `read`, or incomplete for a section's own `doubts` when it has any. */
  const withDoubts = (doubts: readonly string[]): ReleaseSectionJson =>
    doubts.length === 0
      ? read
      : {
          status: "incomplete",
          reason: [
            ...(read.reason !== null ? [read.reason] : []),
            ...doubts,
          ].join("; "),
        };

  const data = all.filter((a) => a.metadata === false);
  const untraced = all.filter(
    (a) => a.table !== undefined && a.metadata === undefined,
  );
  const unclassified = all.filter((a) => a.table === undefined);
  const defs = all.filter((a) => a.table === CLASS_TABLE);
  const unresolved = defs.filter((a) => a.definesTable === undefined);

  return {
    records: all.length,
    byClass: { ...read, classes: classes(release, scope) },
    deletes: scope
      ? {
          status: "unknown",
          reason:
            "not visible in scope mode: a scope lists the application files that exist, so a deleted file is not in it",
          records: null,
        }
      : {
          ...read,
          records: all
            .filter((a) => a.action === "DELETE")
            .map((a) => ({
              ...record(a, scope),
              deletedBy: person(a.updatedBy),
            })),
        },
    schemaChanges: {
      ...read,
      records: all
        .filter(
          (a) => a.table !== undefined && SCHEMA_CLASSES.includes(a.table),
        )
        .map((a) => record(a, scope)),
    },
    dataRecords: scope
      ? {
          status: "unknown",
          reason:
            "not visible in scope mode: a scope lists application files (sys_metadata records) only",
          records: null,
          untraced: null,
          unclassified: null,
        }
      : {
          ...withDoubts([
            ...(untraced.length > 0
              ? [
                  `${String(untraced.length)} record(s) of a class whose super_class chain could not be traced to sys_metadata may be data`,
                ]
              : []),
            ...(unclassified.length > 0
              ? [
                  `${String(unclassified.length)} record(s) could not be classified (no sys_db_object table matches the name) and may be data`,
                ]
              : []),
          ]),
          records: data.map((a) => ({
            ...record(a, scope),
            access:
              a.table !== undefined && GRANT_CLASSES.includes(a.table)
                ? a.action === "DELETE"
                  ? "revokes"
                  : "grants"
                : null,
          })),
          untraced: {
            records: untraced.length,
            classes: [...new Set(untraced.map((a) => a.table ?? ""))],
          },
          unclassified: { records: unclassified.length },
        },
    customTables: {
      ...withDoubts(
        unresolved.length > 0
          ? [
              `${String(unresolved.length)} table definition(s) could not be resolved to a table name (the sys_db_object row is gone or not readable) and may define a custom table`,
            ]
          : [],
      ),
      definitions: defs.length,
      custom: defs
        .filter(
          (a) =>
            a.definesTable !== undefined && CUSTOM_TABLE.test(a.definesTable),
        )
        .map((a) => ({
          table: a.definesTable ?? "",
          name: a.label,
          action: scope ? null : (a.action ?? ""),
        })),
      other: defs
        .filter(
          (a) =>
            a.definesTable !== undefined && !CUSTOM_TABLE.test(a.definesTable),
        )
        .map((a) => a.definesTable ?? ""),
      unresolved: unresolved.map((a) => a.name),
      newOnTarget: "unknown",
      newOnTargetReason: NEW_ON_TARGET,
    },
    authors: { ...read, authors: authors(release) },
    artifacts: {
      ...read,
      records: all.map((a) => ({
        ...record(a, scope),
        createdBy: person(a.createdBy),
        updatedBy: person(a.updatedBy),
      })),
    },
  };
}

function releaseJson(run: ReleaseRun): ReleaseJson {
  const release = run.release;
  if (!release) {
    return {
      status: run.unread !== undefined ? "unavailable" : "none",
      reason:
        run.unread ??
        "the run named no update set (--update-set) and no scope (--scope)",
      source: null,
      target: null,
      sets: null,
      content: null,
    };
  }
  const head = {
    source: release.source,
    target: release.target,
    sets: release.sets ?? null,
  };
  if (!release.complete && release.artifacts.length === 0) {
    return {
      status: "unavailable",
      reason: `${release.note ?? INCOMPLETE}; no record is listed, which does not mean the release is empty`,
      ...head,
      content: null,
    };
  }
  return {
    status: release.complete ? "complete" : "incomplete",
    reason: release.complete
      ? null
      : `${release.note ?? INCOMPLETE}; the content holds only the records that could be read, not the whole release`,
    ...head,
    content: content(release),
  };
}

/**
 * Build the `release-json` document for one or more runs. The verdict is
 * each report's own `ok`; this format never changes it.
 */
export function releaseDocument(
  runs: readonly ReleaseRun[],
  opts: ReleaseDocumentOptions,
): ReleaseDocument {
  return {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    tool: { name: "holdshort", version: opts.version },
    generatedAt: (opts.now ?? new Date()).toISOString(),
    runs: runs.map((run) => ({
      instance: run.name ?? null,
      verdict: verdict(run),
      coverage: coverage(run.report),
      release: releaseJson(run),
      ...(opts.replay !== undefined ? { replay: opts.replay } : {}),
    })),
  };
}

/** Serialise a release document as pretty JSON plus a trailing newline. */
export function formatReleaseJson(document: ReleaseDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
