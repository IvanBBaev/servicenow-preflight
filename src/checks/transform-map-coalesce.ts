import type {
  Check,
  CheckResult,
  CheckStatus,
  Finding,
  PreflightContext,
} from "../types.js";
import { skipForInput } from "./needs-input.js";
import {
  and,
  chunk,
  eq,
  inClause,
  isSafeIdentifier,
  isSysId,
  resolveScope,
} from "../http/query.js";
import {
  CLASS_TABLE,
  MAX_CLASS_DEPTH,
  walkSuperClass,
  type ClassLink,
  type SuperClassChain,
} from "../class-resolver.js";
import {
  errorResult,
  isTruthy,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";
import { lexLines } from "./script-scan.js";

const NAME = "transform-map-coalesce";
const MAP_TABLE = "sys_transform_map";
const ENTRY_TABLE = "sys_transform_entry";
const DICTIONARY_TABLE = "sys_dictionary";

const MAP_FIELDS = "sys_id,name,target_table,script,run_script";
const ENTRY_FIELDS = "sys_id,map,coalesce,choice_action,target_field";
const CLASS_FIELDS = "sys_id,name,super_class";
const DICTIONARY_FIELDS = "sys_id,name,element,internal_type,choice";

/** At most this many records are named per message part; findings carry all. */
const LISTED = 20;

/**
 * The script hint: a transform map script that mentions `coalesce` in its
 * code (comments and string bodies blanked) may coalesce by hand. Advisory
 * only — it turns "no coalesce" into "confirm manually", never into a pass.
 */
const COALESCE_HINT = /\bcoalesce\b/;

type Row = Record<string, unknown>;

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** The first {@link LISTED} entries, then how many more. */
function listing(entries: readonly string[]): string {
  const shown = entries.slice(0, LISTED).join(", ");
  const rest = entries.length - LISTED;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** A record's name, else its sys_id. */
function labelOf(row: Row): string {
  return str(row, "name") || str(row, "sys_id") || "(unnamed)";
}

/** What a chunked read could not prove. */
interface ReadAudit {
  trimmed: boolean;
  ambiguous: boolean;
}

/** One chunked `IN` read: the rows inside the filter and its audit. */
interface ChunkedRead extends ReadAudit {
  rows: Row[];
  /** Ids whose chunk was trimmed or came back empty without a count. */
  unproven: Set<string>;
}

/**
 * Read `table` where `field` is one of `ids`, in `inClause` chunks, with no
 * `sysparm_limit` (the client auto-paginates). A chunk that is
 * security-trimmed, or that returns no row and no pre-trim count, leaves
 * every id in it unproven: an absence among them is never reported. A row
 * whose `field` is not in its chunk is dropped, so a filter the instance did
 * not apply never widens the result. Values compare case-insensitively.
 */
async function readByIds(
  ctx: PreflightContext,
  table: string,
  field: string,
  ids: readonly string[],
  fields: string,
): Promise<ChunkedRead> {
  const out: ChunkedRead = {
    rows: [],
    trimmed: false,
    ambiguous: false,
    unproven: new Set(),
  };
  for (const batch of chunk(ids)) {
    const meta = await ctx.http.table(table).queryWithMeta({
      sysparm_query: inClause(field, batch),
      sysparm_fields: fields,
    });
    let blind = false;
    if (meta.securityTrimmed) {
      out.trimmed = true;
      blind = true;
    } else if (meta.rows.length === 0 && meta.totalCount !== 0) {
      out.ambiguous = true;
      blind = true;
    }
    if (blind) for (const id of batch) out.unproven.add(id);
    const wanted = new Set(batch.map((id) => id.toLowerCase()));
    for (const row of meta.rows) {
      if (wanted.has(str(row, field).toLowerCase())) out.rows.push(row);
    }
  }
  return out;
}

/** Whether a transform map script mentions coalesce in its code view. */
function scriptMentionsCoalesce(script: string): boolean {
  if (script === "") return false;
  return lexLines(script).code.some((line) => COALESCE_HINT.test(line));
}

/**
 * The `super_class` chains of `tables`: their `sys_db_object` rows, then each
 * level of parents by sys_id, up to {@link MAX_CLASS_DEPTH} levels. A table
 * whose own row did not come back has a broken chain, so a field it inherits
 * is not found and stays unknown.
 */
async function readChains(
  ctx: PreflightContext,
  tables: readonly string[],
  audit: ReadAudit,
): Promise<Map<string, SuperClassChain>> {
  const byId = new Map<string, ClassLink>();
  const parentOf = new Map<string, string>();
  const note = (read: ChunkedRead): void => {
    audit.trimmed ||= read.trimmed;
    audit.ambiguous ||= read.ambiguous;
    for (const row of read.rows) {
      const id = str(row, "sys_id");
      const name = str(row, "name").toLowerCase();
      if (!isSysId(id) || !isSafeIdentifier(name)) continue;
      const link = { name, parentId: str(row, "super_class") };
      byId.set(id, link);
      if (!parentOf.has(name)) parentOf.set(name, link.parentId);
    }
  };
  note(await readByIds(ctx, CLASS_TABLE, "name", tables, CLASS_FIELDS));
  const asked = new Set<string>();
  for (let depth = 0; depth < MAX_CLASS_DEPTH; depth++) {
    const next = [...byId.values()]
      .map((link) => link.parentId)
      .filter((id) => isSysId(id) && !byId.has(id) && !asked.has(id));
    const frontier = [...new Set(next)];
    if (frontier.length === 0) break;
    for (const id of frontier) asked.add(id);
    note(await readByIds(ctx, CLASS_TABLE, "sys_id", frontier, CLASS_FIELDS));
  }
  const chains = new Map<string, SuperClassChain>();
  for (const table of tables) {
    const parentId = parentOf.get(table);
    chains.set(
      table,
      parentId === undefined
        ? { names: [], broken: true }
        : walkSuperClass(parentId, (id) => byId.get(id)),
    );
  }
  return chains;
}

/**
 * The `sys_dictionary` rows of `fields` on `tables`, keyed `table.element`
 * (lower-cased). Chunked on both lists; a row outside its chunk is dropped.
 */
async function readDictionary(
  ctx: PreflightContext,
  tables: readonly string[],
  fields: readonly string[],
  audit: ReadAudit,
): Promise<Map<string, Row>> {
  const out = new Map<string, Row>();
  for (const tableBatch of chunk(tables)) {
    for (const fieldBatch of chunk(fields)) {
      const meta = await ctx.http.table(DICTIONARY_TABLE).queryWithMeta({
        sysparm_query: and(
          inClause("name", tableBatch),
          inClause("element", fieldBatch),
        ),
        sysparm_fields: DICTIONARY_FIELDS,
      });
      if (meta.securityTrimmed) audit.trimmed = true;
      else if (meta.rows.length === 0 && meta.totalCount !== 0) {
        audit.ambiguous = true;
      }
      const wantedTables = new Set(tableBatch);
      const wantedFields = new Set(fieldBatch);
      for (const row of meta.rows) {
        const table = str(row, "name").toLowerCase();
        const element = str(row, "element").toLowerCase();
        if (!wantedTables.has(table) || !wantedFields.has(element)) continue;
        const key = `${table}.${element}`;
        if (!out.has(key)) out.set(key, row);
      }
    }
  }
  return out;
}

/** Which target fields a field map's choice action applies to. */
type FieldKind = "reference" | "choice" | "other" | "unknown";

/**
 * Classify a `sys_dictionary` row. The choice action only acts on a reference
 * or a choice-list target. A choice list is an `internal_type` of `choice`,
 * or a `choice` setting other than empty or `0` (no choice list). A column
 * that came back unreadable leaves the field unknown, never "other".
 */
function fieldKind(row: Row): FieldKind {
  const type = str(row, "internal_type").toLowerCase();
  if (type === "") return "unknown";
  if (type === "reference") return "reference";
  if (type === "choice") return "choice";
  if (!("choice" in row)) return "unknown";
  const choice = str(row, "choice");
  return choice === "" || choice === "0" ? "other" : "choice";
}

/** A field map whose choice action may create records, with its map. */
interface Candidate {
  entry: Row;
  map: Row;
  /** `choice_action=create`; false when the value was empty or unknown. */
  create: boolean;
  table: string;
  field: string;
}

/**
 * Certification rule 5.2 (`ci/certification/CHECKLIST.md`): every Transform
 * Map sets a **Coalesce** on its unique key, and reference / choice field
 * maps do not `create` the records they cannot match. Without a coalesce
 * every import inserts, so a re-run duplicates the target records.
 *
 * The check reads every active `sys_transform_map` in the target scope and
 * the field maps (`sys_transform_entry`) of those maps, chunked by map
 * sys_id. The choice action (`create` / `ignore` / `reject`) only acts on a
 * reference or choice-list target field, and `create` is its default, so a
 * `create` is reported only for a target field that `sys_dictionary` shows is
 * one of those — looked up on the target table and the tables it extends
 * (`sys_db_object.super_class`).
 *
 * - **fail** — a map has no field map with `coalesce=true`, every one of its
 *   field maps was read and showed `coalesce=false`, and its script does not
 *   hint at a coalesce; or the map or field map read was security-trimmed.
 * - **warn** — a map coalesces only in its script (`run_script=true` and the
 *   code mentions `coalesce`: confirm manually); a map whose coalesce could
 *   not be confirmed (its field map read was trimmed or uncounted, or a
 *   `coalesce` value was unreadable); a reference or choice field map with
 *   `choice_action=create`; a field map whose target type or choice action
 *   could not be confirmed; no scope; an ambiguous read.
 * - **pass** — every active map in scope coalesces and no reference or
 *   choice field map creates records, or the instance reports no map.
 *
 * Messages carry map names, target field names, table names and counts —
 * never script text.
 */
export const transformMapCoalesce: Check = {
  name: NAME,
  description:
    "Transform maps coalesce on a key and do not create referenced or choice records.",
  meta: {
    requires: "scope",
    summary:
      "Every active Transform Map in scope has a coalesce field map, and no reference or choice field map uses choice_action=create.",
    rule: "5.2",
    severity: "blocker",
    tables: [MAP_TABLE, ENTRY_TABLE, DICTIONARY_TABLE, CLASS_TABLE],
    remediation:
      "Set Coalesce on the field map of each listed Transform Map's unique key, so a re-import updates instead of inserting duplicates; set the Choice action of reference and choice field maps to ignore or reject unless creating those records is intended.",
    verdicts: {
      pass: "Every active transform map in scope coalesces and no reference or choice field map creates records, or the scope ships none.",
      warn: "A map coalesces only in its script, a coalesce, target type or choice action could not be confirmed, a reference or choice field map uses choice_action=create, no scope set, or an ambiguous read.",
      fail: "A transform map has no coalesce field map, or the map or field map read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the transform map coalesce gate");
    }

    try {
      const resolvedScope = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every map in scope.
      const mapRead = await ctx.http.table(MAP_TABLE).queryWithMeta({
        sysparm_query: and(resolvedScope.clause, eq("active", "true")),
        sysparm_fields: MAP_FIELDS,
      });
      if (mapRead.rows.length === 0) {
        const triage = triageZeroRead(mapRead);
        if (triage === "trimmed") {
          return result(
            "fail",
            `Cannot inspect transform maps in scope "${scope}": ${
              mapRead.totalCount ?? "some"
            } match but 0 are visible — the read was security-trimmed, so the transform maps cannot be verified. Grant the account read access to ${MAP_TABLE}.`,
          );
        }
        if (triage === "empty") {
          return result(
            "pass",
            `No active transform maps in scope "${scope}" — nothing to check.`,
          );
        }
        return result(
          "warn",
          `No active transform maps visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read ${MAP_TABLE}. Cannot confirm the coalesce gate.`,
        );
      }

      const maps = mapRead.rows;
      const mapIds = [
        ...new Set(
          maps.map((row) => str(row, "sys_id")).filter((id) => isSysId(id)),
        ),
      ];
      const entryRead = await readByIds(
        ctx,
        ENTRY_TABLE,
        "map",
        mapIds,
        ENTRY_FIELDS,
      );
      const entriesOf = new Map<string, Row[]>();
      for (const row of entryRead.rows) {
        const map = str(row, "map").toLowerCase();
        const list = entriesOf.get(map) ?? [];
        list.push(row);
        entriesOf.set(map, list);
      }

      // Coalesce, per map.
      const noCoalesce: Row[] = [];
      const scriptOnly: Row[] = [];
      const unconfirmed: Row[] = [];
      let coalescing = 0;
      for (const map of maps) {
        const id = str(map, "sys_id");
        const entries = entriesOf.get(id.toLowerCase()) ?? [];
        if (entries.some((e) => isTruthy(e, "coalesce"))) {
          coalescing += 1;
          continue;
        }
        if (
          isTruthy(map, "run_script") &&
          scriptMentionsCoalesce(str(map, "script"))
        ) {
          scriptOnly.push(map);
          continue;
        }
        // "No coalesce" is an absence: it needs every field map of the map
        // read and each showing an explicit `false`.
        const complete =
          isSysId(id) &&
          !entryRead.unproven.has(id) &&
          entries.every((e) => str(e, "coalesce").toLowerCase() === "false");
        (complete ? noCoalesce : unconfirmed).push(map);
      }

      // Choice actions. `create` is the default on every field map, so only
      // a reference or choice target field is judged.
      const mapById = new Map(
        maps.map((row) => [str(row, "sys_id").toLowerCase(), row] as const),
      );
      const candidates: Candidate[] = [];
      for (const entry of entryRead.rows) {
        const action = str(entry, "choice_action").toLowerCase();
        if (action === "ignore" || action === "reject") continue;
        const map = mapById.get(str(entry, "map").toLowerCase());
        if (!map) continue;
        candidates.push({
          entry,
          map,
          create: action === "create",
          table: str(map, "target_table").toLowerCase(),
          field: str(entry, "target_field").toLowerCase(),
        });
      }
      const typeAudit: ReadAudit = { trimmed: false, ambiguous: false };
      const creates: Candidate[] = [];
      const untyped: Candidate[] = [];
      const typable: Candidate[] = [];
      for (const c of candidates) {
        if (isSafeIdentifier(c.table) && isSafeIdentifier(c.field)) {
          typable.push(c);
        } else untyped.push(c);
      }
      if (typable.length > 0) {
        const targets = [...new Set(typable.map((c) => c.table))];
        const chains = await readChains(ctx, targets, typeAudit);
        const lineage = (table: string): string[] => [
          table,
          ...(chains.get(table)?.names ?? []),
        ];
        const dictionary = await readDictionary(
          ctx,
          [...new Set(targets.flatMap(lineage))],
          [...new Set(typable.map((c) => c.field))],
          typeAudit,
        );
        for (const c of typable) {
          const row = lineage(c.table)
            .map((t) => dictionary.get(`${t}.${c.field}`))
            .find((r): r is Row => r !== undefined);
          const kind = row ? fieldKind(row) : "unknown";
          if (kind === "other") continue;
          if (kind !== "unknown" && c.create) creates.push(c);
          else untyped.push(c);
        }
      }

      const fails: string[] = [];
      const warns: string[] = [];
      const findings: Finding[] = [];
      const warnFinding = (finding: Finding): void => {
        finding.status = "warn";
        findings.push(finding);
      };
      const entryLabel = (c: Candidate): string =>
        `${labelOf(c.map)}.${c.field || "(no target field)"}`;

      if (noCoalesce.length > 0) {
        fails.push(
          `${count(noCoalesce.length, "transform map")} ${
            noCoalesce.length === 1 ? "has" : "have"
          } no coalesce field, so every import inserts new target records: ${listing(
            noCoalesce.map(labelOf),
          )}.`,
        );
        for (const row of noCoalesce) {
          findings.push(rowFinding(NAME, MAP_TABLE, row, "no-coalesce"));
        }
      }
      const trimmedReads = [
        ...(mapRead.securityTrimmed ? [MAP_TABLE] : []),
        ...(entryRead.trimmed ? [ENTRY_TABLE] : []),
      ];
      if (trimmedReads.length > 0) {
        fails.push(
          `The ${trimmedReads.join(" and ")} read${
            trimmedReads.length === 1 ? " was" : "s were"
          } security-trimmed — rows this account cannot see were not checked, so the transform maps cannot be verified. Grant it read access to ${trimmedReads.join(
            " and ",
          )}.`,
        );
      }
      if (scriptOnly.length > 0) {
        warns.push(
          `${count(scriptOnly.length, "transform map")} ${
            scriptOnly.length === 1 ? "has" : "have"
          } no coalesce field map and coalesce${
            scriptOnly.length === 1 ? "s" : ""
          } only in script — confirm manually: ${listing(scriptOnly.map(labelOf))}.`,
        );
        for (const row of scriptOnly) {
          warnFinding(rowFinding(NAME, MAP_TABLE, row, "coalesce-in-script"));
        }
      }
      if (unconfirmed.length > 0) {
        warns.push(
          `The coalesce of ${count(
            unconfirmed.length,
            "transform map",
          )} could not be confirmed — ${
            unconfirmed.length === 1 ? "its" : "their"
          } field maps were not fully readable (a trimmed or uncounted ${ENTRY_TABLE} read, or no readable coalesce value): ${listing(
            unconfirmed.map(labelOf),
          )}.`,
        );
        for (const row of unconfirmed) {
          warnFinding(rowFinding(NAME, MAP_TABLE, row, "coalesce-unverified"));
        }
      }
      if (creates.length > 0) {
        warns.push(
          `${count(creates.length, "field map")} ${
            creates.length === 1 ? "creates" : "create"
          } referenced/choice records (choice_action=create): ${listing(
            creates.map(entryLabel),
          )}. Use ignore or reject unless creating them is intended.`,
        );
        for (const c of creates) {
          warnFinding(
            rowFinding(NAME, ENTRY_TABLE, c.entry, "choice-action-create", () =>
              entryLabel(c),
            ),
          );
        }
      }
      if (untyped.length > 0) {
        const blind = [
          ...(typeAudit.trimmed ? ["a trimmed read"] : []),
          ...(typeAudit.ambiguous ? ["an uncounted read"] : []),
        ];
        warns.push(
          `The choice action of ${count(
            untyped.length,
            "field map",
          )} could not be confirmed — the target field's type was not readable in ${DICTIONARY_TABLE} / ${CLASS_TABLE}${
            blind.length > 0 ? ` (${blind.join(" and ")})` : ""
          }, or the choice_action value was empty or unknown: ${listing(
            untyped.map(entryLabel),
          )}.`,
        );
        for (const c of untyped) {
          warnFinding(
            rowFinding(
              NAME,
              ENTRY_TABLE,
              c.entry,
              "choice-action-unverified",
              () => entryLabel(c),
            ),
          );
        }
      }
      if (fails.length > 0 || warns.length > 0) {
        return withFindings(
          result(
            fails.length > 0 ? "fail" : "warn",
            [...fails, ...warns].join(" "),
          ),
          findings,
        );
      }
      return result(
        "pass",
        `Every in-scope transform map coalesces (${count(
          coalescing,
          "map",
        )}), and no reference or choice field map creates records.`,
      );
    } catch (err) {
      return errorResult(NAME, "transform maps", err);
    }
  },
};
