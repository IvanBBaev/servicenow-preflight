import type { Check, CheckResult, Finding } from "../types.js";
import {
  SnAuthError,
  SnHttpError,
  SnNetworkError,
  type SnClient,
} from "../http/client.js";
import { eq } from "../http/query.js";
import { rowFinding, triageZeroRead, withFindings } from "./cert-common.js";

const NAME = "update-set-state";

/**
 * The only `sys_update_set.state` value that is safe to ship. This is the LOCAL
 * update-set vocabulary — a local set is `in progress`, `complete`, or `ignore`.
 * (`loaded`/`previewed`/`committed` belong to `sys_remote_update_set` on the
 * *retrieved* side; `building`/`saved`/`merged`/`collision` are not real
 * `sys_update_set` states at all.)
 */
export const SHIPPABLE_STATE = "complete";

/** Local states meaning the set is still being worked on. */
export const IN_PROGRESS_STATES: ReadonlySet<string> = new Set([
  "in progress",
  "in_progress",
]);

/**
 * `ignore` is a deliberate "do not migrate this set" marker. It is neither
 * shippable nor merely unfinished — it must be surfaced as its own failure so a
 * pipeline never silently deploys (or nags someone to "finish") a set the author
 * explicitly excluded.
 */
const IGNORE_STATE = "ignore";

/**
 * Read a string-ish value, unwrapping a `{ value }` reference object. Table API
 * reference columns arrive as `{ link, value }` (or `""` when empty), never a
 * bare string — so `sys_id`, `state`, `name`, `base_update_set` all funnel
 * through here.
 */
function str(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value && typeof value === "object" && "value" in value) {
    const inner = (value as { value?: unknown }).value;
    if (typeof inner === "string") return inner.trim();
    if (typeof inner === "number") return String(inner);
  }
  return "";
}

/** The set's state, lower-cased for comparison. */
function readState(row: Record<string, unknown>): string {
  return str(row.state).toLowerCase();
}

/** A human-friendly label for the set (its name, else its sys_id). */
function readLabel(row: Record<string, unknown>, fallbackId: string): string {
  const name = str(row.name);
  return name || fallbackId;
}

/**
 * The set's `base_update_set` sys_id (`""` when empty). This is batch
 * parentage, not a merge marker: the platform stamps every member of an
 * update-set batch with the batch's top-level set, and the base references
 * itself. "Merge Update Sets" creates a new set and leaves the sources at
 * `ignore` — it never fills this column (SN-14, RR-21). The Table API returns
 * the reference as a `{ link, value }` object, so it is unwrapped here.
 */
function readBase(row: Record<string, unknown>): string {
  return str(row.base_update_set);
}

/** One update set in the batch, distilled to what the verdict needs. */
interface BatchSet {
  id: string;
  label: string;
  state: string;
  /** `base_update_set` sys_id, `""` when empty. */
  base: string;
  changeCount: number;
}

/** How completely the batch could be read (RR-66, DEL-6). */
interface ReadQuality {
  /** A child-set or change read was security-trimmed. */
  trimmed: boolean;
  /** A zero-row child-set read arrived without a pre-trim count. */
  ambiguous: boolean;
}

/** The batch rows plus how completely they could be read. */
interface LoadedBatch extends ReadQuality {
  rows: Record<string, unknown>[];
}

/**
 * Load the update-set batch rooted at `rootId`: the root plus every descendant
 * linked through `sys_update_set.parent` (London+ batches child sets under a
 * parent container). Returns the raw rows (root first, breadth-first) or `null`
 * when the root does not exist. Following the parent links is what stops a
 * "complete" parent container from masking an `in progress` child; the reads
 * carry the pre-trim count, so an ACL-hidden child is reported instead of
 * silently dropped (RR-66, DEL-6).
 */
async function loadBatch(
  http: SnClient,
  rootId: string,
): Promise<LoadedBatch | null> {
  const root = await http.table("sys_update_set").get(rootId);
  if (!root) return null;

  const byId = new Map<string, Record<string, unknown>>();
  const rootKey = str(root.sys_id) || rootId;
  byId.set(rootKey, root);
  let trimmed = false;
  let ambiguous = false;

  let frontier = [rootKey];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentId of frontier) {
      const children = await http.table("sys_update_set").queryWithMeta({
        // `parentId` is user input (the root) or an instance sys_id — validated
        // through the query builder so neither can inject an encoded-query
        // operator (SR-1).
        sysparm_query: eq("parent", parentId),
        sysparm_fields: "sys_id,name,state,parent,base_update_set",
      });
      trimmed ||= children.securityTrimmed;
      if (children.rows.length === 0) {
        ambiguous ||= triageZeroRead(children) === "ambiguous";
      }
      for (const child of children.rows) {
        const cid = str(child.sys_id);
        if (cid && !byId.has(cid)) {
          byId.set(cid, child);
          next.push(cid);
        }
      }
    }
    frontier = next;
  }

  return { rows: [...byId.values()], trimmed, ambiguous };
}

/**
 * Count the change rows (`sys_update_xml`) belonging to a single set, and
 * whether the read was security-trimmed.
 */
async function countChanges(
  http: SnClient,
  setId: string,
): Promise<{ count: number; trimmed: boolean }> {
  const read = await http.table("sys_update_xml").queryWithMeta({
    // `setId` is the user-supplied root or an instance sys_id — validated
    // through the query builder to keep operators out of the query (SR-1).
    sysparm_query: eq("update_set", setId),
    sysparm_fields: "sys_id",
  });
  return { count: read.rows.length, trimmed: read.securityTrimmed };
}

/** Build a `CheckResult` for this check with the frozen name. */
function result(
  status: CheckResult["status"],
  message: string,
  findings: readonly Finding[] = [],
): CheckResult {
  return withFindings({ name: NAME, status, message }, findings);
}

/**
 * One finding per offending set in the batch, on `sys_update_set` with the
 * set's sys_id and name (F-R-4).
 */
function setFindings(sets: readonly BatchSet[], kind: string): Finding[] {
  return sets.map((s) =>
    rowFinding(NAME, "sys_update_set", { sys_id: s.id, name: s.label }, kind),
  );
}

/** Render a "label (state)" list for the failing/odd sets in a message. */
function describeStates(sets: BatchSet[]): string {
  return sets
    .map((s) => `"${s.label}" (state "${s.state || "unknown"}")`)
    .join(", ");
}

/**
 * Verifies the target update set — and the batch it heads — is in a deployable
 * state before shipping.
 *
 * Given `ctx.updateSetId`, reads the `sys_update_set` record, follows
 * `parent` links to include every child set in the batch, and counts each set's
 * `sys_update_xml` change rows. Classification uses the LOCAL update-set
 * vocabulary only (`in progress` / `complete` / `ignore`):
 *
 * - **pass** — every set in the batch is `complete` and the batch carries at
 *   least one change (a pure container parent with changed children is not
 *   "empty").
 * - **warn** — no update set was specified, some set is in an unrecognised
 *   state, a zero-row child-set read carried no pre-trim count (a hidden child
 *   cannot be ruled out), or a set's `base_update_set` points outside the
 *   walked batch (the target is a member of a larger batch, or references a
 *   foreign set — review it). An in-batch base (members pointing at the root,
 *   the root pointing at itself) is ordinary batch parentage and passes.
 * - **fail** — the set does not exist; any set is still `in progress`; any set
 *   is `ignore` (explicitly do-not-migrate); a child-set or change read was
 *   security-trimmed; or the batch is `complete` but empty.
 * - **error** — the read failed (auth, HTTP 4xx/5xx or network): nothing was
 *   verified.
 *
 * A check must never throw: transport/API errors are caught and mapped to an
 * `error` result.
 */
export const updateSetState: Check = {
  name: NAME,
  description: "The target update set is in a deployable state.",
  meta: {
    requires: "updateSetId",
    summary:
      "The target update set, and any batched child sets, are complete and carry changes.",
    severity: "blocker",
    tables: ["sys_update_set", "sys_update_xml"],
    remediation:
      "Mark the target update set (and every batched child set) Complete once it carries the intended changes; do not ship a set that is In progress, set to Ignore, or empty. Set updateSetId to the sys_id of the set you deploy.",
    verdicts: {
      pass: "Complete and carries at least one change.",
      warn: "No update set id configured, an unrecognised state, an unconfirmed child-set read, or a base_update_set pointing outside the batch.",
      fail: "Missing, still in progress, marked ignore, a security-trimmed read, or complete but with zero changes.",
    },
  },
  async run(ctx) {
    const updateSetId = ctx.updateSetId?.trim();
    if (!updateSetId) {
      return result(
        "warn",
        'No update set specified (set SNPF_UPDATE_SET, add "updateSetId" to the config file, or set PreflightContext.updateSetId); skipping the update-set state check.',
      );
    }

    let sets: BatchSet[];
    const quality: ReadQuality = { trimmed: false, ambiguous: false };
    try {
      const batch = await loadBatch(ctx.http, updateSetId);
      if (!batch) {
        return result(
          "fail",
          `Update set "${updateSetId}" was not found on the instance.`,
          [
            rowFinding(
              NAME,
              "sys_update_set",
              { sys_id: updateSetId },
              "not-found",
            ),
          ],
        );
      }
      quality.trimmed = batch.trimmed;
      quality.ambiguous = batch.ambiguous;
      sets = [];
      for (const raw of batch.rows) {
        const id = str(raw.sys_id) || updateSetId;
        const changes = await countChanges(ctx.http, id);
        quality.trimmed ||= changes.trimmed;
        sets.push({
          id,
          label: readLabel(raw, id),
          state: readState(raw),
          base: readBase(raw),
          changeCount: changes.count,
        });
      }
    } catch (err) {
      if (err instanceof SnAuthError) {
        return result(
          "error",
          `Not authorized to read the update set${
            err.status ? ` (HTTP ${err.status})` : ""
          }: ${err.message}`,
        );
      }
      if (err instanceof SnNetworkError) {
        return result(
          "error",
          `Could not reach the instance to read the update set (transient): ${err.message}`,
        );
      }
      if (err instanceof SnHttpError) {
        return result(
          "error",
          `Failed to read the update set (HTTP ${err.status}): ${err.message}`,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return result(
        "fail",
        `Unexpected error reading the update set: ${message}`,
      );
    }

    const root = sets[0];
    if (!root) {
      return result(
        "fail",
        `Update set "${updateSetId}" could not be read from the instance.`,
      );
    }
    const isBatch = sets.length > 1;
    const rootLabel = root.label;

    // `ignore` — explicitly do-not-migrate. Its own verdict, never "finish it".
    const ignored = sets.filter((s) => s.state === IGNORE_STATE);
    if (ignored.length > 0) {
      if (!isBatch) {
        return result(
          "fail",
          `Update set "${root.label}" is marked "ignore" — explicitly flagged do-not-migrate; it must not be deployed. Remove it from this deployment or change its state.`,
          setFindings(ignored, "ignored"),
        );
      }
      return result(
        "fail",
        `Update set batch "${rootLabel}" includes ${ignored.length} set(s) marked "ignore" (explicitly do-not-migrate): ${ignored
          .map((s) => `"${s.label}"`)
          .join(", ")} — remove them or change their state before deploying.`,
        setFindings(ignored, "ignored"),
      );
    }

    // Any set still in progress fails the batch — naming the offending child so
    // a "complete" parent container cannot mask an unfinished child set.
    const inProgress = sets.filter((s) => IN_PROGRESS_STATES.has(s.state));
    if (inProgress.length > 0) {
      if (!isBatch) {
        return result(
          "fail",
          `Update set "${root.label}" is still in progress (state "${root.state}") — complete it before deploying.`,
          setFindings(inProgress, "in-progress"),
        );
      }
      return result(
        "fail",
        `Update set batch "${rootLabel}" has ${inProgress.length} set(s) still in progress: ${describeStates(
          inProgress,
        )} — complete them before deploying.`,
        setFindings(inProgress, "in-progress"),
      );
    }

    // A trimmed read may hide an in-progress child set or the changes
    // themselves: the batch cannot be cleared (RR-66, DEL-6).
    if (quality.trimmed) {
      return result(
        "fail",
        `Cannot fully read update set ${isBatch ? `batch "${rootLabel}"` : `"${rootLabel}"`}: a sys_update_set or sys_update_xml read was security-trimmed, so a hidden child set may still be in progress. Grant the account read access to both tables.`,
      );
    }

    // Anything that is not `complete` at this point is an unrecognised state.
    const unrecognised = sets.filter((s) => s.state !== SHIPPABLE_STATE);
    if (unrecognised.length > 0) {
      if (!isBatch) {
        return result(
          "warn",
          `Update set "${root.label}" is in an unrecognised state "${root.state || "unknown"}" (${root.changeCount} change(s)); expected "complete".`,
          setFindings(unrecognised, "unrecognised-state"),
        );
      }
      return result(
        "warn",
        `Update set batch "${rootLabel}" has ${unrecognised.length} set(s) in an unrecognised state: ${describeStates(
          unrecognised,
        )}; expected "complete".`,
        setFindings(unrecognised, "unrecognised-state"),
      );
    }

    // Every set is `complete`. Judge the batch as a whole.
    const totalChanges = sets.reduce((n, s) => n + s.changeCount, 0);
    if (totalChanges === 0) {
      return result(
        "fail",
        `Update set ${isBatch ? `batch "${rootLabel}"` : `"${rootLabel}"`} is complete but contains 0 changes${
          isBatch ? " across the batch" : ""
        } — nothing to deploy.`,
        setFindings([root], "empty"),
      );
    }

    if (quality.ambiguous) {
      return result(
        "warn",
        `Update set ${isBatch ? `batch "${rootLabel}"` : `"${rootLabel}"`} looks complete (${totalChanges} change(s)), but a child-set read returned no rows and no pre-trim count — cannot confirm no hidden child set is still in progress.`,
      );
    }

    // `base_update_set` is batch parentage: within the walked tree it is
    // expected. A base outside the tree means the target is a member of a larger
    // batch (deploying it alone ships part of that batch) or references a
    // foreign set (SN-14, RR-21).
    const batchIds = new Set(sets.map((s) => s.id));
    const foreign = sets.filter((s) => s.base !== "" && !batchIds.has(s.base));
    if (foreign.length > 0) {
      return result(
        "warn",
        `Update set ${isBatch ? `batch "${rootLabel}"` : `"${rootLabel}"`} has ${foreign.length} set(s) whose base_update_set points outside this batch: ${foreign
          .map((s) => `"${s.label}" (base ${s.base})`)
          .join(
            ", ",
          )} — the target may be part of a larger batch, or reference a foreign set; review before deploying.`,
        setFindings(foreign, "foreign-base"),
      );
    }

    return result(
      "pass",
      `Update set ${isBatch ? `batch "${rootLabel}"` : `"${rootLabel}"`} is complete and consistent (${totalChanges} change(s)${
        isBatch ? ` across ${sets.length} sets` : ""
      }).`,
    );
  },
};
