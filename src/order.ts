/**
 * The commit-order planner (N-26): for several update sets going to one
 * target, the order to commit them in.
 *
 * On the target the last commit of a record wins. So when two sets capture
 * the same record (the same `sys_update_xml.name`), the set holding the newer
 * version, by `sys_recorded_at`, must commit later. A set batched under
 * another listed set (`sys_update_set.parent`) commits after it. The planner
 * builds a graph from both and prints a topological order.
 *
 * Batches: each listed set stands for itself and every set batched under it
 * that is not listed too, since those commit with it. A listed set that is
 * batched under a set that is not listed cannot be placed on its own, so the
 * plan is blocked: list the batch's base set instead. Versions of a record
 * inside one batch are not compared with each other; across batches they are.
 *
 * Fail closed: two sets that need each other first (a cycle), a shared record
 * with the same `sys_recorded_at` in two sets (a tie) and a set batched under
 * an unlisted one block the plan; a set that is not found, an ACL-trimmed or
 * failed read, a zero-row read without a pre-trim count, and a row without a
 * name, an owning set or a readable `sys_recorded_at` make it unreadable.
 * Neither ever yields an order. Instance text (set and record names) is
 * neutralised; the record XML (`payload`) is never read.
 */
import { auditNote, failureNote } from "./coverage.js";
import { auditedQuery, batchIds, type ReadAudit } from "./incremental.js";
import { assertSysId, chunk, inClause, readChunked } from "./http/query.js";
import type { TableQueryResult } from "./http/client.js";
import { str } from "./checks/cert-common.js";
import { MAX_FIELD_LENGTH, sanitizeText } from "./text.js";
import type { PreflightContext } from "./types.js";

/** One listed update set, as the plan shows it. */
export interface PlannedSet {
  sysId: string;
  /** The set's name, neutralised; its sys_id when the name is blank. */
  name: string;
  /** Distinct records the set (with the sets batched under it) captures. */
  records: number;
  /** The nearest listed set this one is batched under. */
  batchedUnder?: string;
}

/** `after` must commit after `before`. */
export interface OrderEdge {
  before: string;
  after: string;
  /** `after` is batched under `before`. */
  batch: boolean;
  /** Shared records whose newer version is in `after`, sorted, neutralised. */
  records: string[];
}

/** Two sets that carry the same `sys_recorded_at` for shared records. */
export interface OrderTie {
  sets: [string, string];
  records: string[];
}

/** The outcome of {@link planCommitOrder} and {@link readCommitPlan}. */
export type OrderPlan =
  /** Every constraint holds in `order` (first commits first). */
  | { status: "ordered"; order: PlannedSet[]; edges: OrderEdge[] }
  /**
   * No safe order: `cycles` need a merge, `ties` a decision, and `outside`
   * lists sets batched under a set that is not listed. `sets` by sys_id.
   */
  | {
      status: "blocked";
      sets: PlannedSet[];
      edges: OrderEdge[];
      cycles: string[][];
      ties: OrderTie[];
      outside: string[];
    }
  /** The sets could not be read in full; `note` says why (no values). */
  | { status: "unreadable"; note: string };

/** The input of {@link planCommitOrder}: what the reads found. */
export interface OrderInput {
  sets: readonly {
    sysId: string;
    name: string;
    batchedUnder?: string;
    /** Batched under a set that is not listed. */
    outside?: boolean;
  }[];
  /** One row per captured record, attributed to its listed set. */
  records: readonly { set: string; name: string; recordedAt: bigint }[];
}

/** `sys_recorded_at`: a counter, hexadecimal on the instance. */
const RECORDED_AT = /^[0-9a-f]{1,32}$/i;

/** Parse `sys_recorded_at`, or undefined when it is blank or unreadable. */
export function parseRecordedAt(value: string): bigint | undefined {
  const text = value.trim();
  return RECORDED_AT.test(text) ? BigInt(`0x${text}`) : undefined;
}

function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clean(text: string): string {
  return sanitizeText(text, MAX_FIELD_LENGTH);
}

/**
 * The plan (pure): per shared record, every pair of sets is ordered by its
 * newest `sys_recorded_at` in each set; a batch link orders the base before
 * the set under it. Ties, cycles (strongly connected sets) and `outside` sets
 * block; otherwise the order is topological, with sys_id breaking every free
 * choice, so the input order never changes the output.
 */
export function planCommitOrder(input: OrderInput): OrderPlan {
  const ids = [...new Set(input.sets.map((s) => s.sysId))].sort(byText);
  const known = new Set(ids);
  const info = new Map(input.sets.map((s) => [s.sysId, s]));

  // Newest version of each record in each set.
  const versions = new Map<string, Map<string, bigint>>();
  for (const row of input.records) {
    if (!known.has(row.set)) continue;
    let perSet = versions.get(row.name);
    if (!perSet) {
      perSet = new Map<string, bigint>();
      versions.set(row.name, perSet);
    }
    const seen = perSet.get(row.set);
    if (seen === undefined || row.recordedAt > seen) {
      perSet.set(row.set, row.recordedAt);
    }
  }

  const edges = new Map<string, { batch: boolean; records: Set<string> }>();
  const edge = (before: string, after: string) => {
    const key = `${before} ${after}`;
    let e = edges.get(key);
    if (!e) edges.set(key, (e = { batch: false, records: new Set() }));
    return e;
  };
  const ties = new Map<string, Set<string>>();
  const counts = new Map(ids.map((id) => [id, 0]));
  for (const name of [...versions.keys()].sort(byText)) {
    const perSet = [...(versions.get(name) ?? new Map<string, bigint>())];
    for (const [set] of perSet) counts.set(set, (counts.get(set) ?? 0) + 1);
    perSet.sort(
      ([a, ta], [b, tb]) => (ta < tb ? -1 : ta > tb ? 1 : 0) || byText(a, b),
    );
    for (let i = 0; i < perSet.length; i++) {
      for (let j = i + 1; j < perSet.length; j++) {
        const [a, ta] = perSet[i] as [string, bigint];
        const [b, tb] = perSet[j] as [string, bigint];
        if (ta === tb) {
          const key = `${a} ${b}`;
          let tie = ties.get(key);
          if (!tie) ties.set(key, (tie = new Set()));
          tie.add(name);
        } else {
          edge(a, b).records.add(name);
        }
      }
    }
  }
  for (const id of ids) {
    const under = info.get(id)?.batchedUnder;
    if (under !== undefined && known.has(under) && under !== id) {
      edge(under, id).batch = true;
    }
  }

  const edgeList: OrderEdge[] = [...edges]
    .map(([key, e]) => {
      const [before, after] = key.split(" ") as [string, string];
      return {
        before,
        after,
        batch: e.batch,
        records: [...e.records].sort(byText).map(clean),
      };
    })
    .sort((x, y) => byText(x.before, y.before) || byText(x.after, y.after));
  const planned = (id: string): PlannedSet => {
    const s = info.get(id);
    const name = s?.name.trim() ? clean(s.name.trim()) : id;
    return {
      sysId: id,
      name,
      records: counts.get(id) ?? 0,
      ...(s?.batchedUnder !== undefined && known.has(s.batchedUnder)
        ? { batchedUnder: s.batchedUnder }
        : {}),
    };
  };

  const next = new Map(ids.map((id) => [id, [] as string[]]));
  for (const e of edgeList) next.get(e.before)?.push(e.after);
  const cycles = stronglyConnected(ids, next).filter((c) => c.length > 1);
  const tieList: OrderTie[] = [...ties]
    .map(([key, records]) => ({
      sets: key.split(" ") as [string, string],
      records: [...records].sort(byText).map(clean),
    }))
    .sort(
      (x, y) => byText(x.sets[0], y.sets[0]) || byText(x.sets[1], y.sets[1]),
    );
  const outside = ids.filter((id) => info.get(id)?.outside === true);
  if (cycles.length > 0 || tieList.length > 0 || outside.length > 0) {
    return {
      status: "blocked",
      sets: ids.map(planned),
      edges: edgeList,
      cycles,
      ties: tieList,
      outside,
    };
  }

  // Kahn's algorithm, the smallest ready sys_id first.
  const indegree = new Map(ids.map((id) => [id, 0]));
  for (const e of edgeList) {
    indegree.set(e.after, (indegree.get(e.after) ?? 0) + 1);
  }
  const ready = ids.filter((id) => indegree.get(id) === 0);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort(byText);
    const id = ready.shift() as string;
    order.push(id);
    for (const after of next.get(id) ?? []) {
      const left = (indegree.get(after) ?? 0) - 1;
      indegree.set(after, left);
      if (left === 0) ready.push(after);
    }
  }
  return { status: "ordered", order: order.map(planned), edges: edgeList };
}

/**
 * Tarjan's strongly connected components over `ids` (sorted), each sorted,
 * the list sorted by its first member.
 */
function stronglyConnected(
  ids: readonly string[],
  next: ReadonlyMap<string, readonly string[]>,
): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const out: string[][] = [];
  let counter = 0;
  const visit = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of next.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
      }
    }
    if (low.get(v) === index.get(v)) {
      const component: string[] = [];
      let w: string | undefined;
      do {
        w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      out.push(component.sort(byText));
    }
  };
  for (const id of ids) if (!index.has(id)) visit(id);
  return out.sort((a, b) => byText(a[0] ?? "", b[0] ?? ""));
}

function plural(n: number, one: string): string {
  return `${String(n)} ${n === 1 ? one : `${one}s`}`;
}

/** Why a read cannot be trusted: trimmed, or zero rows without a count. */
function readProblem(
  table: string,
  read: TableQueryResult,
): string | undefined {
  if (read.securityTrimmed) return `the read was ACL-trimmed on ${table}`;
  if (read.rows.length === 0 && read.totalCount !== 0) {
    return `${table} returned no rows and no pre-trim count`;
  }
  return undefined;
}

function unreadable(note: string): OrderPlan {
  return { status: "unreadable", note };
}

/**
 * Read the listed update sets (sys_ids; their order does not matter) and
 * plan their commit order. Never rejects on a read failure: that is
 * `unreadable`, with a note that carries table names and counts only. An id
 * that is not a sys_id throws before any read.
 *
 * Reads `sys_update_set` (`sys_id`, `name`, `parent`; then the sets batched
 * under each listed set) and `sys_update_xml` (`sys_id`, `name`,
 * `update_set`, `sys_recorded_at`; never `payload`).
 */
export async function readCommitPlan(
  ctx: PreflightContext,
  setIds: readonly string[],
): Promise<OrderPlan> {
  const ids = [
    ...new Set(setIds.map((id) => assertSysId(id, "update set"))),
  ].sort(byText);
  try {
    const listed = await readChunked(
      ctx.http,
      "sys_update_set",
      "sys_id",
      ids,
      "sys_id,name,parent",
    );
    const setProblem = readProblem("sys_update_set", listed);
    if (setProblem) return unreadable(setProblem);
    const rows = new Map<string, Record<string, unknown>>();
    for (const row of listed.rows) {
      const id = str(row, "sys_id");
      if (ids.includes(id) && !rows.has(id)) rows.set(id, row);
    }
    const missing = ids.filter((id) => !rows.has(id));
    if (missing.length > 0) {
      return unreadable(
        `${plural(missing.length, "listed update set")} ${
          missing.length === 1 ? "was" : "were"
        } not found (or cannot be read): ${missing.join(", ")}`,
      );
    }

    // Each listed set with every set batched under it.
    const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
    const under = new Map<string, Set<string>>();
    for (const id of ids) {
      under.set(id, new Set(await batchIds(ctx, audit, id)));
    }
    const batchProblem = auditNote(audit);
    if (batchProblem) return unreadable(batchProblem);
    const sizeOf = (id: string): number => under.get(id)?.size ?? 0;
    /** The listed set a set commits with: the nearest listed ancestor-or-self. */
    const ownerOf = (set: string, except?: string): string | undefined =>
      ids
        .filter((id) => id !== except && under.get(id)?.has(set))
        .sort((a, b) => sizeOf(a) - sizeOf(b) || byText(a, b))[0];
    const owner = new Map<string, string>();
    for (const id of ids) {
      for (const set of under.get(id) ?? []) {
        if (!owner.has(set)) owner.set(set, ownerOf(set) as string);
      }
    }
    const sets = ids.map((id) => {
      const row = rows.get(id) ?? {};
      const batchedUnder = ownerOf(id, id);
      return {
        sysId: id,
        name: str(row, "name"),
        ...(batchedUnder !== undefined ? { batchedUnder } : {}),
        ...(batchedUnder === undefined && str(row, "parent") !== ""
          ? { outside: true }
          : {}),
      };
    });

    // Each chunk is audited on its own: rows from one must not hide another
    // that returned none without a pre-trim count.
    const xml: TableQueryResult["rows"] = [];
    for (const batch of chunk([...owner.keys()].sort(byText))) {
      const read = await auditedQuery(ctx, audit, "sys_update_xml", {
        sysparm_query: inClause("update_set", batch),
        sysparm_fields: "sys_id,name,update_set,sys_recorded_at",
      });
      xml.push(...read);
    }
    const xmlProblem = auditNote(audit);
    if (xmlProblem) return unreadable(xmlProblem);
    const records: { set: string; name: string; recordedAt: bigint }[] = [];
    let unnamed = 0;
    let unowned = 0;
    let unstamped = 0;
    for (const row of xml) {
      const set = owner.get(str(row, "update_set"));
      const name = str(row, "name");
      const recordedAt = parseRecordedAt(str(row, "sys_recorded_at"));
      if (set === undefined) unowned += 1;
      else if (name === "") unnamed += 1;
      else if (recordedAt === undefined) unstamped += 1;
      else records.push({ set, name, recordedAt });
    }
    const notes: string[] = [];
    if (unowned > 0) {
      notes.push(
        `${plural(unowned, "row")} of sys_update_xml had no listed update set`,
      );
    }
    if (unnamed > 0) {
      notes.push(`${plural(unnamed, "row")} of sys_update_xml had no name`);
    }
    if (unstamped > 0) {
      notes.push(
        `${plural(unstamped, "row")} of sys_update_xml had a missing or unparsable sys_recorded_at`,
      );
    }
    if (notes.length > 0) return unreadable(notes.join("; "));
    return planCommitOrder({ sets, records });
  } catch (err) {
    return unreadable(failureNote(err).replace("the record read", "a read"));
  }
}

/** "name (sys_id)" for a planned set. */
function label(set: PlannedSet): string {
  return set.name === set.sysId ? set.sysId : `${set.name} (${set.sysId})`;
}

/** At most three record names, then "+N more". */
function examples(records: readonly string[]): string {
  const shown = records.slice(0, 3).join(", ");
  return records.length > 3
    ? `${shown}, +${String(records.length - 3)} more`
    : shown;
}

/**
 * The plan as text: the order with what each step waits for, or what blocks
 * it. An unreadable plan is one line; the CLI prints it on stderr.
 */
export function formatOrderPlan(plan: OrderPlan): string {
  if (plan.status === "unreadable") {
    return `Cannot plan the commit order: ${plan.note}.\n`;
  }
  const all = plan.status === "ordered" ? plan.order : plan.sets;
  const byId = new Map(all.map((s) => [s.sysId, s]));
  const nameOf = (id: string): string => {
    const set = byId.get(id);
    return set ? label(set) : id;
  };
  if (plan.status === "ordered") {
    const position = new Map(plan.order.map((s, i) => [s.sysId, i + 1]));
    const lines = [
      `Commit order for ${plural(plan.order.length, "update set")}:`,
    ];
    for (const [i, set] of plan.order.entries()) {
      const waits = plan.edges
        .filter((e) => e.after === set.sysId)
        .map((e) => {
          const why = [
            ...(e.batch ? ["batched under it"] : []),
            ...(e.records.length > 0
              ? [
                  `newer versions of ${plural(e.records.length, "shared record")}`,
                ]
              : []),
          ].join(", ");
          return `#${String(position.get(e.before))} (${why})`;
        });
      const tail = waits.length > 0 ? ` — after ${waits.join(", ")}` : "";
      lines.push(
        `  ${String(i + 1)}. ${label(set)}, ${plural(set.records, "record")}${tail}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }
  const lines = [
    `Cannot order ${plural(plan.sets.length, "update set")}: no commit order is safe.`,
  ];
  for (const cycle of plan.cycles) {
    const members = new Set(cycle);
    const inside = plan.edges
      .filter((e) => members.has(e.before) && members.has(e.after))
      .map((e) => {
        const why = [
          ...(e.batch ? ["batched under it"] : []),
          ...(e.records.length > 0
            ? [
                `newer versions of ${plural(e.records.length, "shared record")}: ${examples(e.records)}`,
              ]
            : []),
        ].join("; ");
        return `${nameOf(e.after)} after ${nameOf(e.before)} (${why})`;
      });
    lines.push(
      `  Cycle — merge these sets into one: ${cycle.map(nameOf).join(", ")}.`,
      ...inside.map((line) => `    ${line}`),
    );
  }
  for (const tie of plan.ties) {
    lines.push(
      `  Tie — ${nameOf(tie.sets[0])} and ${nameOf(tie.sets[1])} carry the same sys_recorded_at for ${plural(tie.records.length, "shared record")} (${examples(tie.records)}), so which version is newer cannot be told: merge them or back one change out.`,
    );
  }
  for (const id of plan.outside) {
    lines.push(
      `  Batch — ${nameOf(id)} is batched under an update set that is not listed and commits with that batch: list the batch's base set instead.`,
    );
  }
  return `${lines.join("\n")}\n`;
}
