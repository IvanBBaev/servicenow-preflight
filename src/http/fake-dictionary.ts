/**
 * Schema contract for the in-memory client. ServiceNow drops an unknown column
 * from `sysparm_query` and answers with every other matching row, so a wrong
 * name is invisible both on an instance and against fixtures seeded with the
 * same wrong name. With a dictionary, the fake throws instead.
 */

import { parseEncodedQuery } from "./fake-query.js";

/** One table of a {@link FakeDictionary}. */
export interface FakeDictionaryTable {
  /** Parent table whose columns this one inherits. */
  extends?: string;
  /**
   * Column name to its type, e.g. `"boolean"`. A column that can be dot-walked
   * names its target after a colon: `"reference:sys_scope"`.
   */
  columns: Record<string, string>;
}

/** The tables and columns an instance has, as the fake should enforce them. */
export interface FakeDictionary {
  tables: Record<string, FakeDictionaryTable>;
  /**
   * Tables to accept without a definition: exact names, or a prefix followed by
   * `*` (`"u_*"`). A read of any other undefined table throws.
   */
  unchecked?: string[];
}

/** A read named a table or column the {@link FakeDictionary} does not have. */
export class FakeDictionaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FakeDictionaryError";
  }
}

interface DefaultDictionary {
  dictionary: FakeDictionary;
  onError?: (error: FakeDictionaryError) => void;
}

let defaults: DefaultDictionary | undefined;

/**
 * Use `dictionary` for every fake client that does not bring its own.
 * `onError` also sees each error, so a test run can fail even when the code
 * under test catches what the fake throws.
 */
export function setDefaultFakeDictionary(
  dictionary: FakeDictionary | undefined,
  onError?: (error: FakeDictionaryError) => void,
): void {
  defaults = dictionary && { dictionary, ...(onError && { onError }) };
}

/** The type of `column` on `table` or an ancestor, or `undefined`. */
function columnType(
  dictionary: FakeDictionary,
  table: string,
  column: string,
): string | undefined {
  const seen = new Set<string>();
  let name: string | undefined = table;
  while (name !== undefined && !seen.has(name)) {
    seen.add(name);
    const entry: FakeDictionaryTable | undefined = dictionary.tables[name];
    if (entry && Object.hasOwn(entry.columns, column))
      return entry.columns[column];
    name = entry?.extends;
  }
  return undefined;
}

/** Why `path` (a column or a dot-walk) is invalid on `table`, if it is. */
function pathProblem(
  dictionary: FakeDictionary,
  table: string,
  path: string,
): string | undefined {
  let current = table;
  const hops = path.split(".");
  for (const [i, column] of hops.entries()) {
    const type = columnType(dictionary, current, column);
    if (type === undefined) return `"${current}" has no column "${column}"`;
    if (i === hops.length - 1) return undefined;
    const target = type.split(":")[1];
    if (target === undefined)
      return `"${current}.${column}" is ${type}, not a reference`;
    // The target is outside the dictionary: the rest cannot be verified.
    if (!Object.hasOwn(dictionary.tables, target)) return undefined;
    current = target;
  }
  return undefined;
}

function isUnchecked(dictionary: FakeDictionary, table: string): boolean {
  return (dictionary.unchecked ?? []).some((entry) =>
    entry.endsWith("*")
      ? table.startsWith(entry.slice(0, -1))
      : table === entry,
  );
}

/**
 * Throw a {@link FakeDictionaryError} when `params` names a column that `table`
 * does not have in `own`, or in the default dictionary when `own` is absent.
 */
export function assertInDictionary(
  own: FakeDictionary | undefined,
  table: string,
  params: Record<string, string> | undefined,
): void {
  const active: DefaultDictionary | undefined = own
    ? { dictionary: own }
    : defaults;
  if (!active) return;
  const { dictionary } = active;
  const fail = (problem: string): never => {
    const error = new FakeDictionaryError(`Read of "${table}": ${problem}.`);
    active.onError?.(error);
    throw error;
  };
  if (!Object.hasOwn(dictionary.tables, table)) {
    if (isUnchecked(dictionary, table)) return;
    fail("the table is not in the dictionary");
  }
  const paths = (params?.sysparm_fields ?? "").split(",").map((f) => f.trim());
  const query = params?.sysparm_query?.trim();
  if (query) {
    const { branches, order } = parseEncodedQuery(query);
    paths.push(...branches.flat(2).map((term) => term.field));
    paths.push(...order.map((key) => key.field));
  }
  for (const path of paths) {
    if (path === "") continue;
    const problem = pathProblem(dictionary, table, path);
    if (problem) fail(problem);
  }
}
