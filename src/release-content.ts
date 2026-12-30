/**
 * The release content (N-24): what the release contains, for a change
 * advisory board — its records by class and action, the deletes, the schema
 * changes, the data records, the custom table definitions and who authored
 * each record. Rendered by `--format release` (`report/release.ts`).
 *
 * The read is separate from the gate: `runPreflight` never calls it, and the
 * CLI reads it only when the release format is requested. It never adds a
 * result row and never changes a report's `ok` or the exit code. The content
 * is never attached to a {@link PreflightReport}, so the author names it
 * carries appear in the release format only. The record XML (`payload`) is
 * never requested.
 *
 * Fail closed: a read that is ACL-trimmed, hits the row cap, fails or
 * returns no rows without a pre-trim count yields `complete: false` and a
 * `note`; the lists then hold only what was visible and say so.
 */
import { SnReplayMissError } from "./http/client.js";
import {
  assertIdentifier,
  chunk,
  eq,
  inClause,
  isSafeIdentifier,
  resolveScope,
} from "./http/query.js";
import { auditedQuery, batchIds, type ReadAudit } from "./incremental.js";
import { auditNote, failureNote } from "./coverage.js";
import {
  CLASS_TABLE,
  classResolver,
  readClassRows,
  type ClassRow,
} from "./class-resolver.js";
import { str } from "./checks/cert-common.js";
import type { CoverageSource, PreflightContext } from "./types.js";

/** One record of the release. */
export interface ReleaseArtifact {
  /**
   * The record's class (table name, lower-cased), or `undefined` when the
   * class could not be resolved (unclassified).
   */
  table?: string;
  /**
   * Whether the class is `sys_metadata` or extends it; `undefined` for an
   * unclassified record or a class whose `super_class` chain is broken.
   */
  metadata?: boolean;
  /**
   * The record key: `sys_update_xml.name` (update set mode) or the record's
   * `sys_id` (scope mode).
   */
  name: string;
  /**
   * The record's display name as the instance shows it
   * (`sys_update_xml.target_name`, `sys_metadata.sys_name`); `""` when empty.
   * Instance text: escape it before rendering.
   */
  label: string;
  /**
   * `sys_update_xml.action`, upper-cased (`INSERT_OR_UPDATE`, `DELETE`, `""`
   * when empty). Absent in scope mode, which lists the files that exist.
   */
  action?: string;
  /**
   * For a table definition (a `sys_db_object` record): the name of the table
   * it defines, when its sys_id resolves in `sys_db_object`.
   */
  definesTable?: string;
  /** `sys_created_by` of the record (`""` when empty or hidden). */
  createdBy: string;
  /** `sys_updated_by` of the record (`""` when empty or hidden). */
  updatedBy: string;
}

/** The release's content as {@link readReleaseContent} read it. */
export interface ReleaseContent {
  source: CoverageSource;
  /** The update set's sys_id, or the scope as configured (name or sys_id). */
  target: string;
  /**
   * `false` when the read was ACL-trimmed, hit the row cap, failed or was
   * not made: {@link ReleaseContent.artifacts} then holds only what was
   * visible, and `note` says why.
   */
  complete: boolean;
  /** Why the content is incomplete; absent when `complete`. */
  note?: string;
  /** Update set mode: the set plus the sets batched under it. */
  sets?: number;
  /** The records, sorted by class, then key. */
  artifacts: ReleaseArtifact[];
}

/** The `sys_update_xml` fields the read asks for. Never `payload`. */
const XML_FIELDS =
  "sys_id,name,action,target_name,sys_created_by,sys_updated_by";

/** The `sys_metadata` fields the read asks for. */
const METADATA_FIELDS =
  "sys_id,sys_class_name,sys_name,sys_created_by,sys_updated_by";

const SYS_ID = /^[0-9a-f]{32}$/;

function compare(a: ReleaseArtifact, b: ReleaseArtifact): number {
  const ta = a.table ?? "\uffff";
  const tb = b.table ?? "\uffff";
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** The table a `sys_db_object` record defines, by its sys_id. */
function definedTable(
  sysId: string,
  byId: ReadonlyMap<string, ClassRow>,
): string | undefined {
  if (!SYS_ID.test(sysId)) return undefined;
  return byId.get(sysId)?.name;
}

function byId(rows: readonly ClassRow[]): Map<string, ClassRow> {
  const out = new Map<string, ClassRow>();
  for (const row of rows) if (!out.has(row.sysId)) out.set(row.sysId, row);
  return out;
}

const TRIMMED_CLASSES =
  "the table list (sys_db_object) was ACL-trimmed, so some records may be unclassified or a table name unresolved";

/** The update set's (and its batched children's) records. */
async function updateSetContent(
  ctx: PreflightContext,
  updateSetId: string,
): Promise<ReleaseContent> {
  const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
  const root = assertIdentifier(updateSetId, "updateSetId");
  const base = { source: "update set" as const, target: root };
  const found = await auditedQuery(ctx, audit, "sys_update_set", {
    sysparm_query: eq("sys_id", root),
    sysparm_fields: "sys_id",
  });
  if (!found.some((row) => str(row, "sys_id") === root)) {
    return {
      ...base,
      complete: false,
      note: "the update set was not found (or cannot be read)",
      artifacts: [],
    };
  }
  const sets = await batchIds(ctx, audit, root);
  const rows: Record<string, unknown>[] = [];
  for (const ids of chunk(sets)) {
    rows.push(
      ...(await auditedQuery(ctx, audit, "sys_update_xml", {
        sysparm_query: inClause("update_set", ids),
        sysparm_fields: XML_FIELDS,
      })),
    );
  }
  const notes: string[] = [];
  const artifacts: ReleaseArtifact[] = [];
  if (rows.length > 0) {
    const classes = await readClassRows(ctx.http);
    if (classes.ambiguous) audit.ambiguous.add(CLASS_TABLE);
    if (classes.trimmed) notes.push(TRIMMED_CLASSES);
    const resolver = classResolver(classes.rows);
    const ids = byId(classes.rows);
    for (const row of rows) {
      const name = str(row, "name");
      const match = name ? resolver.classify(name) : undefined;
      const artifact: ReleaseArtifact = {
        name: name || str(row, "sys_id"),
        label: str(row, "target_name"),
        action: str(row, "action").toUpperCase(),
        createdBy: str(row, "sys_created_by"),
        updatedBy: str(row, "sys_updated_by"),
      };
      if (match?.kind === "class") {
        artifact.table = match.table;
        if (match.metadata !== undefined) artifact.metadata = match.metadata;
        if (match.table === CLASS_TABLE) {
          const defined = definedTable(
            name.slice(CLASS_TABLE.length + 1).toLowerCase(),
            ids,
          );
          if (defined !== undefined) artifact.definesTable = defined;
        }
      }
      artifacts.push(artifact);
    }
  }
  const audited = auditNote(audit);
  if (audited) notes.unshift(audited);
  return {
    ...base,
    complete: notes.length === 0,
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    sets: sets.length,
    artifacts: artifacts.sort(compare),
  };
}

/** The scope's application files (`sys_metadata` rows). */
async function scopeContent(
  ctx: PreflightContext,
  scope: string,
): Promise<ReleaseContent> {
  const base = { source: "scope" as const, target: scope };
  const resolved = await resolveScope(ctx, scope);
  if (!resolved.sysId) {
    return {
      ...base,
      complete: false,
      note: "the scope was not found (or cannot be read)",
      artifacts: [],
    };
  }
  const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
  const rows = await auditedQuery(ctx, audit, "sys_metadata", {
    sysparm_query: resolved.clause,
    sysparm_fields: METADATA_FIELDS,
  });
  const notes: string[] = [];
  const artifacts: ReleaseArtifact[] = rows.map((row) => {
    const table = str(row, "sys_class_name").toLowerCase();
    const known = table !== "" && isSafeIdentifier(table);
    return {
      ...(known ? { table, metadata: true } : {}),
      name: str(row, "sys_id"),
      label: str(row, "sys_name"),
      createdBy: str(row, "sys_created_by"),
      updatedBy: str(row, "sys_updated_by"),
    };
  });
  const tables = artifacts.filter((a) => a.table === CLASS_TABLE);
  if (tables.length > 0) {
    const classes = await readClassRows(ctx.http);
    if (classes.ambiguous) audit.ambiguous.add(CLASS_TABLE);
    if (classes.trimmed) notes.push(TRIMMED_CLASSES);
    const ids = byId(classes.rows);
    for (const artifact of tables) {
      const defined = definedTable(artifact.name.toLowerCase(), ids);
      if (defined !== undefined) artifact.definesTable = defined;
    }
  }
  const audited = auditNote(audit);
  if (audited) notes.unshift(audited);
  return {
    ...base,
    complete: notes.length === 0,
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    artifacts: artifacts.sort(compare),
  };
}

/** The release `ctx` names: its update set (preferred) or its scope. */
function releaseTarget(
  ctx: Pick<PreflightContext, "updateSetId" | "scope">,
): { source: CoverageSource; target: string } | undefined {
  const updateSetId = ctx.updateSetId?.trim();
  if (updateSetId) return { source: "update set", target: updateSetId };
  const scope = ctx.scope?.trim();
  if (scope) return { source: "scope", target: scope };
  return undefined;
}

/**
 * Content that says why the release was not read (`complete: false`, no
 * artifacts), or `undefined` when `ctx` names no release.
 */
export function unreadRelease(
  ctx: Pick<PreflightContext, "updateSetId" | "scope">,
  note: string,
): ReleaseContent | undefined {
  const target = releaseTarget(ctx);
  if (!target) return undefined;
  return { ...target, complete: false, note, artifacts: [] };
}

/**
 * Read what the release contains. The release is the update set
 * (`ctx.updateSetId`, with its batched children) when one is configured,
 * otherwise the scope's `sys_metadata` rows (`ctx.scope`). With neither,
 * resolves to `undefined` and reads nothing. Never rejects: a failed read
 * becomes content with `complete: false`, no artifacts and a `note`.
 *
 * Reads: update set mode reads `sys_update_set` (the set, then its batched
 * children), `sys_update_xml` (`sys_id`, `name`, `action`, `target_name`,
 * `sys_created_by`, `sys_updated_by`; never `payload`) and, when the set has
 * records, every `sys_db_object` row once; scope mode reads `sys_scope`,
 * `sys_metadata` (`sys_id`, `sys_class_name`, `sys_name`, `sys_created_by`,
 * `sys_updated_by`) and, when the scope has table definitions,
 * `sys_db_object`.
 */
export async function readReleaseContent(
  ctx: PreflightContext,
): Promise<ReleaseContent | undefined> {
  const target = releaseTarget(ctx);
  if (!target) return undefined;
  try {
    return target.source === "update set"
      ? await updateSetContent(ctx, target.target)
      : await scopeContent(ctx, target.target);
  } catch (err) {
    const note =
      err instanceof SnReplayMissError
        ? "the recording has no response for the release read (record the run with --format release)"
        : failureNote(err).replace("the record read", "the release read");
    return { ...target, complete: false, note, artifacts: [] };
  }
}
