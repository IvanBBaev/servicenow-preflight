/**
 * The release seal (N-23): a digest of what the gate looked at, and the
 * check that the release is still the same before it is committed.
 *
 * `run` reads the seal before its checks and writes it into the JSON report;
 * `holdshort verify --report <file>` reads the release again and compares.
 * The digest is a SHA-256 over a canonical, order-independent encoding of
 * the release's rows (see {@link sealDigest}). The digest itself is **not
 * signed**: it detects a release that changed after the gate, not someone
 * who can edit both the report and its seal. A run written with
 * `SNPF_SEAL_KEY` set is signed as a whole (`src/seal-signature.ts`).
 *
 * Fail closed: a read that is ACL-trimmed, hits the row cap, fails, returns
 * no rows without a pre-trim count, or returns rows it cannot digest (no
 * `sys_id`, a duplicate `sys_id`, an empty `sys_updated_on` or
 * `sys_mod_count`) yields a seal with `complete: false`, no digest and a
 * note. `verifySeal` never reports a match for one. Notes carry table names
 * and counts only: never values, payloads or URLs.
 */
import { createHash } from "node:crypto";

import { auditedQuery, batchIds, type ReadAudit } from "./incremental.js";
import { auditNote, failureNote } from "./coverage.js";
import {
  assertIdentifier,
  chunk,
  eq,
  inClause,
  isSysId,
  or,
} from "./http/query.js";
import { str } from "./checks/cert-common.js";
import type {
  CoverageSource,
  PreflightContext,
  PreflightReport,
  ReleaseSeal,
} from "./types.js";

/** The seal's algorithm id: SHA-256 over the v1 canonical encoding. */
export const SEAL_ALGORITHM = "holdshort-seal-v1" as const;

/** The input of {@link sealDigest}: one release, read in full. */
export interface SealInput {
  source: CoverageSource;
  /** The update set's sys_id, or the scope's resolved sys_id. */
  target: string;
  /** Update set mode: the set and the sets batched under it, any order. */
  sets?: readonly string[];
  /** Scope mode: the app's version (`sys_scope.version`, may be empty). */
  version?: string;
  /**
   * One tuple of strings per row, any order. Update set mode: `sys_id`,
   * `update_set`, `sys_updated_on`, `sys_mod_count`, `payload_hash`; scope
   * mode: `sys_id`, `sys_updated_on`, `sys_mod_count`.
   */
  rows: readonly (readonly string[])[];
}

/**
 * The seal digest (pure): lower-case hex SHA-256 over the canonical
 * encoding. Every field is a JSON string inside a JSON array, so no value
 * can run into the next one; each row is one line, and the lines are sorted,
 * so the order the rows were read in does not matter. The first line names
 * the algorithm, the source, the target and the set list (sorted) or the app
 * version, so a seal of one release never matches another.
 */
export function sealDigest(input: SealInput): string {
  const head =
    input.source === "update set"
      ? [
          SEAL_ALGORITHM,
          input.source,
          input.target,
          ...sorted(input.sets ?? []),
        ]
      : [SEAL_ALGORITHM, input.source, input.target, input.version ?? ""];
  const lines = sorted(
    input.rows.map((row) => JSON.stringify(["row", ...row])),
  );
  const hash = createHash("sha256");
  hash.update(JSON.stringify(head));
  for (const line of lines) hash.update(`\n${line}`);
  return hash.digest("hex");
}

function sorted(items: readonly string[]): string[] {
  return [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** What a seal read found: rows to digest, or why it cannot be trusted. */
interface SealRead {
  input: SealInput;
  records: number;
  sets?: number;
  note?: string;
}

/**
 * Why `rows` cannot be digested, or undefined: a row without a `sys_id`, a
 * `sys_id` seen twice, or a row whose `sys_updated_on` or `sys_mod_count`
 * came back empty (both are set on every row, so an empty one means the
 * field was hidden from this account).
 */
function rowProblem(
  table: string,
  rows: readonly (readonly string[])[],
  stamps: readonly number[],
): string | undefined {
  const seen = new Set<string>();
  let noId = 0;
  let duplicates = 0;
  let blank = 0;
  for (const row of rows) {
    const id = row[0] ?? "";
    if (id === "") noId += 1;
    else if (seen.has(id)) duplicates += 1;
    else seen.add(id);
    if (stamps.some((i) => (row[i] ?? "") === "")) blank += 1;
  }
  const notes: string[] = [];
  if (noId > 0) notes.push(`${plural(noId, "row")} of ${table} had no sys_id`);
  if (duplicates > 0) {
    notes.push(`${table} returned ${plural(duplicates, "duplicate row")}`);
  }
  if (blank > 0) {
    notes.push(
      `${plural(blank, "row")} of ${table} had an empty sys_updated_on or sys_mod_count (hidden by a field ACL?)`,
    );
  }
  return notes.length > 0 ? notes.join("; ") : undefined;
}

function plural(n: number, one: string): string {
  return `${String(n)} ${n === 1 ? one : `${one}s`}`;
}

/** The update set's (and its batched children's) `sys_update_xml` rows. */
async function readUpdateSet(
  ctx: PreflightContext,
  updateSetId: string,
): Promise<SealRead> {
  const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
  const root = assertIdentifier(updateSetId, "updateSetId");
  const found = await auditedQuery(ctx, audit, "sys_update_set", {
    sysparm_query: eq("sys_id", root),
    sysparm_fields: "sys_id",
  });
  if (!found.some((row) => str(row, "sys_id") === root)) {
    return {
      input: { source: "update set", target: root, rows: [] },
      records: 0,
      note: "the update set was not found (or cannot be read)",
    };
  }
  const sets = await batchIds(ctx, audit, root);
  const rows: string[][] = [];
  for (const ids of chunk(sets)) {
    const read = await auditedQuery(ctx, audit, "sys_update_xml", {
      sysparm_query: inClause("update_set", ids),
      sysparm_fields:
        "sys_id,update_set,sys_updated_on,sys_mod_count,payload_hash",
    });
    for (const row of read) {
      rows.push([
        str(row, "sys_id"),
        str(row, "update_set"),
        str(row, "sys_updated_on"),
        str(row, "sys_mod_count"),
        str(row, "payload_hash"),
      ]);
    }
  }
  const notes = [auditNote(audit), rowProblem("sys_update_xml", rows, [2, 3])]
    .filter((n) => n !== undefined)
    .join("; ");
  return {
    input: { source: "update set", target: root, sets, rows },
    records: rows.length,
    sets: sets.length,
    ...(notes ? { note: notes } : {}),
  };
}

/**
 * The scope's version and its `sys_metadata` rows. The scope is looked up
 * here, not through `resolveScope`: that lookup is shared with the run's
 * checks, and a seal read made before them must not change what they see.
 */
async function readScope(
  ctx: PreflightContext,
  scope: string,
): Promise<SealRead> {
  const input = assertIdentifier(scope, "scope");
  const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
  const apps = await auditedQuery(ctx, audit, "sys_scope", {
    sysparm_query: or(eq("sys_id", input), eq("scope", input)),
    sysparm_fields: "sys_id,scope,version",
  });
  const own =
    apps.find((row) => str(row, "sys_id") === input) ??
    apps.find((row) => str(row, "scope") === input);
  const sysId = own ? str(own, "sys_id") : "";
  if (!own || !isSysId(sysId)) {
    return {
      input: { source: "scope", target: input, rows: [] },
      records: 0,
      note: ["the scope was not found (or cannot be read)", auditNote(audit)]
        .filter((n) => n !== undefined)
        .join("; "),
    };
  }
  const read = await auditedQuery(ctx, audit, "sys_metadata", {
    sysparm_query: eq("sys_scope", sysId),
    sysparm_fields: "sys_id,sys_updated_on,sys_mod_count",
  });
  const rows = read.map((row) => [
    str(row, "sys_id"),
    str(row, "sys_updated_on"),
    str(row, "sys_mod_count"),
  ]);
  const notes = [auditNote(audit), rowProblem("sys_metadata", rows, [1, 2])]
    .filter((n) => n !== undefined)
    .join("; ");
  return {
    input: {
      source: "scope",
      target: sysId,
      version: str(own, "version"),
      rows,
    },
    records: rows.length,
    ...(notes ? { note: notes } : {}),
  };
}

/** The release `ctx` names: its update set (preferred) or its scope. */
export function sealTarget(
  ctx: Pick<PreflightContext, "updateSetId" | "scope">,
): { source: CoverageSource; target: string } | undefined {
  const updateSetId = ctx.updateSetId?.trim();
  if (updateSetId) return { source: "update set", target: updateSetId };
  const scope = ctx.scope?.trim();
  if (scope) return { source: "scope", target: scope };
  return undefined;
}

/**
 * A seal that says why the release was not sealed (`complete: false`), or
 * `undefined` when `ctx` names no release.
 */
export function unsealedRelease(
  ctx: Pick<PreflightContext, "updateSetId" | "scope">,
  note: string,
): ReleaseSeal | undefined {
  const target = sealTarget(ctx);
  if (!target) return undefined;
  return {
    algorithm: SEAL_ALGORITHM,
    ...target,
    complete: false,
    records: 0,
    note,
  };
}

/**
 * Read the release and seal it. The release is the update set
 * (`ctx.updateSetId`, with its batched children) when one is configured,
 * otherwise the scope (`ctx.scope`). With neither, resolves to `undefined`
 * and reads nothing. Never rejects: a failed, trimmed or undigestible read
 * becomes a seal with `complete: false` and a `note`.
 *
 * Reads: update set mode reads `sys_update_set` (the set, then its batched
 * children) and `sys_update_xml` (`sys_id`, `update_set`, `sys_updated_on`,
 * `sys_mod_count`, `payload_hash`; never `payload`); scope mode reads
 * `sys_scope` (`version`) and `sys_metadata` (`sys_id`, `sys_updated_on`,
 * `sys_mod_count`).
 */
export async function readReleaseSeal(
  ctx: PreflightContext,
): Promise<ReleaseSeal | undefined> {
  const target = sealTarget(ctx);
  if (!target) return undefined;
  let read: SealRead;
  try {
    read =
      target.source === "update set"
        ? await readUpdateSet(ctx, target.target)
        : await readScope(ctx, target.target);
  } catch (err) {
    return {
      algorithm: SEAL_ALGORITHM,
      ...target,
      complete: false,
      records: 0,
      note: failureNote(err).replace("the record read", "the seal read"),
    };
  }
  const base = {
    algorithm: SEAL_ALGORITHM,
    ...target,
    records: read.records,
    ...(read.sets !== undefined ? { sets: read.sets } : {}),
  };
  if (read.note !== undefined) {
    return { ...base, complete: false, note: read.note };
  }
  return { ...base, complete: true, digest: sealDigest(read.input) };
}

/** The outcome of {@link verifySeal}. */
export type SealVerdict =
  /** The release reads the same as when it was sealed. */
  | { status: "match"; sealed: ReleaseSeal; current: ReleaseSeal }
  /** The release changed after it was sealed. */
  | { status: "mismatch"; sealed: ReleaseSeal; current: ReleaseSeal }
  /** The given seal has no digest (or an unknown algorithm): nothing to compare. */
  | { status: "unsealed"; sealed: ReleaseSeal }
  /** The release could not be read in full now, so it cannot be compared. */
  | { status: "unreadable"; sealed: ReleaseSeal; current: ReleaseSeal };

const DIGEST = /^[0-9a-f]{64}$/;

/**
 * Read the release `sealed` names (its `source` and `target`, nothing from
 * `ctx` but the client and the signal) and compare it with the seal. Only a
 * complete seal and a complete read can `match`. Never rejects on a read
 * failure: that is `unreadable`.
 */
export async function verifySeal(
  ctx: PreflightContext,
  sealed: ReleaseSeal,
): Promise<SealVerdict> {
  if (
    sealed.algorithm !== SEAL_ALGORITHM ||
    !sealed.complete ||
    typeof sealed.digest !== "string" ||
    !DIGEST.test(sealed.digest)
  ) {
    return { status: "unsealed", sealed };
  }
  const own: PreflightContext = {
    ...ctx,
    ...(sealed.source === "update set"
      ? { updateSetId: sealed.target, scope: undefined }
      : { updateSetId: undefined, scope: sealed.target }),
  };
  const current = await readReleaseSeal(own);
  if (!current?.complete || current.digest === undefined) {
    return {
      status: "unreadable",
      sealed,
      current: current ?? {
        algorithm: SEAL_ALGORITHM,
        source: sealed.source,
        target: sealed.target,
        complete: false,
        records: 0,
        note: "no release to read",
      },
    };
  }
  return current.digest === sealed.digest
    ? { status: "match", sealed, current }
    : { status: "mismatch", sealed, current };
}

/**
 * `report` with `seal` attached (unchanged when `seal` is undefined).
 * `ok`, `results` and `summary` are left as they are.
 */
export function withSeal<R extends PreflightReport>(
  report: R,
  seal: ReleaseSeal | undefined,
): R {
  return seal === undefined ? report : { ...report, seal };
}
