/**
 * `snpf config migrate` (F-X-7): move each shared `options` key into
 * `checks.<name>` for every check that declares it, so each check's options
 * live in one closed, validated place. A value already set under
 * `checks.<name>` wins (it already overrode the shared one). The run's
 * behaviour is unchanged: a check sees the same merged options before and
 * after.
 *
 * RR-62: a check the config's `select` leaves out (not in `select.only`, or
 * in `select.skip`) is not given options it never had of its own. A key that
 * no selected check declares stays in `options` and is listed in `kept`, so
 * the caller can say what was left behind; an `options` value that is not an
 * object is reported in `problem` instead of being skipped silently.
 */
import type { Check } from "../types.js";

/** What {@link migrateConfig} did. */
export interface Migration {
  /** The migrated config (the input is not modified). */
  config: Record<string, unknown>;
  /** `option -> [check, ...]` for every key that moved. */
  moved: Record<string, string[]>;
  /** Keys left in `options`: no selected check declares them. */
  kept: string[];
  /** Why nothing could be migrated (a malformed `options`), if so. */
  problem?: string;
  changed: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}

/** The check names a config's `select` keeps, as a predicate. */
function selection(select: unknown): (name: string) => boolean {
  if (!isPlainObject(select)) return () => true;
  const names = (list: unknown): Set<string> | undefined =>
    Array.isArray(list)
      ? new Set(list.filter((n): n is string => typeof n === "string"))
      : undefined;
  const only = names(select.only);
  const skip = names(select.skip);
  return (name) =>
    (only === undefined || only.has(name)) && !(skip?.has(name) ?? false);
}

/** Migrate a parsed config file to the per-check `checks` layout. */
export function migrateConfig(
  raw: Record<string, unknown>,
  checks: readonly Check[],
): Migration {
  const config = structuredClone(raw);
  const options = config.options;
  if (options === undefined) {
    return { config, moved: {}, kept: [], changed: false };
  }
  if (!isPlainObject(options)) {
    return {
      config,
      moved: {},
      kept: [],
      problem: `options must be an object of option values, got ${describe(options)}`,
      changed: false,
    };
  }

  const selected = selection(config.select);
  const owners = new Map<string, string[]>();
  for (const check of checks) {
    if (!selected(check.name)) continue;
    for (const key of Object.keys(check.optionsSchema?.shape ?? {})) {
      owners.set(key, [...(owners.get(key) ?? []), check.name]);
    }
  }

  const perCheck = isPlainObject(config.checks) ? config.checks : {};
  const moved: Record<string, string[]> = {};
  const kept: string[] = [];
  for (const [key, value] of Object.entries(options)) {
    const names = owners.get(key);
    if (!names) {
      kept.push(key);
      continue;
    }
    for (const name of names) {
      const own = isPlainObject(perCheck[name]) ? perCheck[name] : {};
      if (!Object.hasOwn(own, key)) own[key] = structuredClone(value);
      perCheck[name] = own;
    }
    delete options[key];
    moved[key] = names;
  }
  if (Object.keys(moved).length === 0) {
    return { config, moved, kept, changed: false };
  }
  config.checks = perCheck;
  if (Object.keys(options).length === 0) delete config.options;
  return { config, moved, kept, changed: true };
}

type Op = { kind: " " | "-" | "+"; line: string };

/** Line-level LCS diff of two texts. */
function diffLines(before: string[], after: string[]): Op[] {
  const n = before.length;
  const m = after.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        before[i] === after[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ kind: " ", line: before[i++]! });
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ kind: "-", line: before[i++]! });
    } else {
      ops.push({ kind: "+", line: after[j++]! });
    }
  }
  while (i < n) ops.push({ kind: "-", line: before[i++]! });
  while (j < m) ops.push({ kind: "+", line: after[j++]! });
  return ops;
}

/**
 * A unified diff (`---`/`+++` headers, one `@@` hunk per change with three
 * lines of context) between two JSON renderings.
 */
export function unifiedDiff(
  label: string,
  before: string,
  after: string,
): string {
  const ops = diffLines(before.split("\n"), after.split("\n"));
  const context = 3;
  const keep = ops.map(() => false);
  ops.forEach((op, k) => {
    if (op.kind === " ") return;
    for (
      let c = Math.max(0, k - context);
      c <= Math.min(ops.length - 1, k + context);
      c++
    ) {
      keep[c] = true;
    }
  });
  const out = [`--- ${label}`, `+++ ${label} (migrated)`];
  let oldLine = 1;
  let newLine = 1;
  let k = 0;
  while (k < ops.length) {
    if (!keep[k]) {
      if (ops[k]!.kind !== "+") oldLine++;
      if (ops[k]!.kind !== "-") newLine++;
      k++;
      continue;
    }
    const start = k;
    while (k < ops.length && keep[k]) k++;
    const hunk = ops.slice(start, k);
    const oldCount = hunk.filter((op) => op.kind !== "+").length;
    const newCount = hunk.filter((op) => op.kind !== "-").length;
    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`);
    for (const op of hunk) out.push(`${op.kind}${op.line}`);
    oldLine += oldCount;
    newLine += newCount;
  }
  return `${out.join("\n")}\n`;
}
