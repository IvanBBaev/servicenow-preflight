/**
 * The record-class resolver: which table (class) an update record belongs to,
 * and whether that class descends from `sys_metadata`.
 *
 * `sys_update_xml.table` is not the record's class (it holds the table name on
 * Dictionary rows, a `sys_db_object` sys_id on Indexes rows and nothing on most
 * others), so the class is derived from `sys_update_xml.name`: `<table>_<sys_id>`
 * for most records, composite for some (`sys_dictionary_<table>_<element>`).
 * The longest table name that prefixes the update name wins, so
 * `sys_user_has_role_<sys_id>` is `sys_user_has_role`, not `sys_user`. A name
 * that matches no table is **unclassified**, never guessed.
 *
 * The resolver itself is pure: it works on `sys_db_object` rows that were read
 * once ({@link readClassRows}). Used by the gate coverage summary.
 */
import type { SnCallOptions, SnClient } from "./http/client.js";
import { isSafeIdentifier } from "./http/query.js";
import { str, triageZeroRead } from "./checks/cert-common.js";

/** The `sys_db_object` table the resolver reads. */
export const CLASS_TABLE = "sys_db_object";

/** The root class of application files. */
export const METADATA_CLASS = "sys_metadata";

/**
 * How deep a `super_class` chain is followed. Real hierarchies are a handful
 * of levels (`cmdb_ci_linux_server` is ~6); a longer chain is treated as
 * unreadable.
 */
export const MAX_CLASS_DEPTH = 20;

/** One `sys_db_object` row, as the resolver needs it. */
export interface ClassRow {
  /** The table's `sys_db_object` sys_id. */
  sysId: string;
  /** The table name (lower-cased). */
  name: string;
  /** The parent table's `sys_db_object` sys_id, "" for a base table. */
  superClass: string;
}

/** One link of a `super_class` chain: a table name and its parent's sys_id. */
export interface ClassLink {
  name: string;
  parentId: string;
}

/** A table's ancestors, nearest first, and whether the whole chain was read. */
export interface SuperClassChain {
  /** Ancestor table names (lower-cased), nearest parent first. */
  names: string[];
  /**
   * True when a link could not be followed: a parent row that is missing
   * (trimmed or gone), an unsafe name, a cycle, or a chain deeper than the
   * limit.
   */
  broken: boolean;
}

/**
 * Walk a `super_class` chain upwards from `parentId` (the start table's own
 * `super_class`), looking each parent up with `lookup`. Stops at a base table
 * (empty `super_class`). Cycle-protected: a sys_id seen twice, or more than
 * `maxDepth` links, marks the chain broken instead of looping.
 */
export function walkSuperClass(
  parentId: string,
  lookup: (sysId: string) => ClassLink | undefined,
  maxDepth: number = MAX_CLASS_DEPTH,
): SuperClassChain {
  const names: string[] = [];
  const seen = new Set<string>();
  let id = parentId;
  while (id !== "") {
    const parent = lookup(id);
    if (
      !parent ||
      seen.has(id) ||
      seen.size >= maxDepth ||
      !isSafeIdentifier(parent.name)
    ) {
      return { names, broken: true };
    }
    seen.add(id);
    names.push(parent.name.toLowerCase());
    id = parent.parentId;
  }
  return { names, broken: false };
}

/** The class an update record name resolves to. */
export type ClassMatch =
  | {
      kind: "class";
      /** The matched table name (lower-cased). */
      table: string;
      /**
       * Whether the table is `sys_metadata` or extends it. `undefined` when
       * its `super_class` chain is broken (see {@link SuperClassChain}).
       */
      metadata: boolean | undefined;
    }
  | { kind: "unclassified" };

/** Resolves update record names against a set of `sys_db_object` rows. */
export interface ClassResolver {
  /** Whether `table` is a known table name (case-insensitive). */
  has(table: string): boolean;
  /**
   * Whether `table` is `sys_metadata` or one of its descendants. `undefined`
   * for an unknown table or a broken chain.
   */
  isMetadata(table: string): boolean | undefined;
  /**
   * The class of a `sys_update_xml.name`: the longest known table that equals
   * the name or prefixes it followed by `_`; `unclassified` when none does.
   */
  classify(updateName: string): ClassMatch;
}

/**
 * Normalise raw `sys_db_object` rows (`sys_id`, `name`, `super_class`; a
 * reference may arrive as `{ value }`). Rows without a sys_id or with a name
 * outside the safe identifier charset are dropped.
 */
export function classRows(raw: readonly Record<string, unknown>[]): ClassRow[] {
  const out: ClassRow[] = [];
  for (const row of raw) {
    const sysId = str(row, "sys_id");
    const name = str(row, "name").toLowerCase();
    if (sysId === "" || !isSafeIdentifier(name)) continue;
    out.push({ sysId, name, superClass: str(row, "super_class") });
  }
  return out;
}

/** Build a {@link ClassResolver} over `rows` (see {@link classRows}). */
export function classResolver(rows: readonly ClassRow[]): ClassResolver {
  const byId = new Map<string, ClassLink>();
  const byName = new Map<string, ClassRow>();
  for (const row of rows) {
    const name = row.name.toLowerCase();
    if (!isSafeIdentifier(name)) continue;
    if (!byId.has(row.sysId)) {
      byId.set(row.sysId, { name, parentId: row.superClass });
    }
    if (!byName.has(name)) byName.set(name, row);
  }
  const memo = new Map<string, boolean | undefined>();

  const isMetadata = (table: string): boolean | undefined => {
    const name = table.toLowerCase();
    if (memo.has(name)) return memo.get(name);
    const row = byName.get(name);
    let answer: boolean | undefined;
    if (name === METADATA_CLASS) answer = true;
    else if (!row) answer = undefined;
    else {
      const chain = walkSuperClass(row.superClass, (id) => byId.get(id));
      if (chain.names.includes(METADATA_CLASS)) answer = true;
      else answer = chain.broken ? undefined : false;
    }
    memo.set(name, answer);
    return answer;
  };

  const classify = (updateName: string): ClassMatch => {
    const name = updateName.trim().toLowerCase();
    let table: string | undefined;
    if (byName.has(name)) table = name;
    else {
      // Longest prefix first: try every `_` boundary from the right.
      for (
        let i = name.lastIndexOf("_");
        i > 0;
        i = name.lastIndexOf("_", i - 1)
      ) {
        const prefix = name.slice(0, i);
        if (byName.has(prefix)) {
          table = prefix;
          break;
        }
      }
    }
    if (table === undefined) return { kind: "unclassified" };
    return { kind: "class", table, metadata: isMetadata(table) };
  };

  return {
    has: (table) => byName.has(table.toLowerCase()),
    isMetadata,
    classify,
  };
}

/** The `sys_db_object` rows read by {@link readClassRows}. */
export interface ClassRead {
  rows: ClassRow[];
  /**
   * True when the read was ACL-trimmed (`X-Total-Count` above the visible
   * rows): some tables are missing, so names may resolve to a shorter prefix
   * or to unclassified, and chains may be broken.
   */
  trimmed: boolean;
  /** No rows came back and no count confirmed that the table was empty. */
  ambiguous: boolean;
}

/**
 * Read every `sys_db_object` row once (`sys_id`, `name`, `super_class`; the
 * client auto-paginates). Read errors, including a row-cap truncation,
 * propagate to the caller.
 */
export async function readClassRows(
  http: SnClient,
  opts?: SnCallOptions,
): Promise<ClassRead> {
  const meta = await http
    .table(CLASS_TABLE)
    .queryWithMeta({ sysparm_fields: "sys_id,name,super_class" }, opts);
  return {
    rows: classRows(meta.rows),
    trimmed: meta.securityTrimmed,
    ambiguous: meta.rows.length === 0 && triageZeroRead(meta) === "ambiguous",
  };
}
