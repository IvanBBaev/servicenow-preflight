/**
 * `extends` in the config file: one shared policy for many app repositories.
 *
 * A config file may name base files (`"extends": "<path>"` or a list of
 * them). Each base is a **local JSON file**, relative to the file that names
 * it; a base may extend further bases. The files are applied in order — a
 * file's bases first, in the order listed, then the file itself — and a later
 * file wins (see {@link mergeConfigFiles} for the rule of each key).
 *
 * Local files only, on purpose: no URL, no package or module resolution, no
 * `~`, environment-variable or glob expansion, so what a run loads is exactly
 * the files a reviewer can read in the repository. The one exception is a
 * built-in preset (`holdshort:<name>`, see `src/options/presets.ts`): it
 * ships with the tool, reads nothing, and is applied like a base file whose
 * path is its name. A base is never code: a
 * `.js`/`.mjs` base would run code that is not in the config file under
 * review, so it is refused even where the main config file may be code.
 *
 * Everything here fails closed with an {@link ExtendsError} that names the
 * chain of files; the config loader turns it into a usage error (exit 2).
 */
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

/** How many `extends` hops a chain may have below the main config file. */
export const MAX_EXTENDS_DEPTH = 5;

/** How many files one config may load in total, the main file included. */
export const MAX_EXTENDS_FILES = 20;

/** A refused `extends`: the message names the file and the chain. */
export class ExtendsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtendsError";
  }
}

/** One file of a config chain. */
export interface ConfigFile {
  /** Absolute path of the file; a built-in preset's full name. */
  path: string;
  /** The file's own content, before any merging. */
  config: Record<string, unknown>;
  /**
   * The files that lead to this one, from the main config file down to the
   * file itself (so the main file's own entry holds just its path).
   */
  chain: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}

/** The chain of files as the closing sentence of an error. */
export function describeChain(chain: readonly string[]): string {
  return `Extends chain: ${chain.join(" -> ")}.`;
}

const LOCAL_ONLY =
  "only local JSON files are supported. Share a preset as a file in the repository: a git submodule, a vendored copy, or an installed package named by its path under node_modules/ (for example ./node_modules/@acme/policy/preflight.json)";

/** The prefix of a built-in preset (`holdshort:store`). */
export const PRESET_PREFIX = "holdshort:";

/** The configs of the built-in presets, keyed by the name after the prefix. */
export type PresetConfigs = Readonly<Record<string, Record<string, unknown>>>;

/** Whether a chain entry is a built-in preset, not a file. */
export function isPresetPath(path: string): boolean {
  return path.startsWith(PRESET_PREFIX);
}

const URL_LIKE = /^([a-z][a-z0-9+.-]*):\/\//i;
/** `$VAR`, `${VAR}`, `%VAR%`, and the glob characters `*` and `?`. */
const EXPANSION = /\$|%[^%/\\]+%|[*?]/;
const CODE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

/**
 * The base paths a config names, as written. `undefined` and an empty list
 * mean none. Anything but a non-empty string or a list of them is refused.
 */
function extendsEntries(file: ConfigFile): string[] {
  const value = file.config.extends;
  if (value === undefined) return [];
  const entries: unknown[] = Array.isArray(value) ? value : [value];
  const at = entries.findIndex((e) => typeof e !== "string" || e.trim() === "");
  if (at !== -1) {
    const bad = entries[at];
    const one = typeof bad === "string" ? "an empty string" : describe(bad);
    throw new ExtendsError(
      `Config file ${file.path}: "extends" must be a path string or an array of path strings, got ${Array.isArray(value) ? `an array holding ${one}` : one}. ${describeChain(file.chain)}`,
    );
  }
  return entries as string[];
}

/**
 * Resolve one `extends` entry to an absolute path (a built-in preset to its
 * own name), or refuse it. Nothing is read here: the value alone decides.
 */
function resolveEntry(
  entry: string,
  file: ConfigFile,
  presets: PresetConfigs,
): string {
  const refuse = (shown: string, why: string): ExtendsError =>
    new ExtendsError(
      `Config file ${file.path}: "extends" entry "${shown}" ${why}. ${describeChain(file.chain)}`,
    );
  if (isPresetPath(entry)) {
    if (Object.hasOwn(presets, entry.slice(PRESET_PREFIX.length))) return entry;
    const known = Object.keys(presets).map((name) => PRESET_PREFIX + name);
    throw refuse(
      entry,
      `is not a built-in preset (${known.length > 0 ? `the presets are ${known.join(", ")}` : "there are none"})`,
    );
  }
  const url = URL_LIKE.exec(entry);
  if (url) {
    // A URL may carry credentials: only its scheme is echoed.
    throw refuse(`${url[1]!}://…`, `is a URL: ${LOCAL_ONLY}`);
  }
  if (entry.startsWith("~") || EXPANSION.test(entry)) {
    throw refuse(
      entry,
      `is not expanded ("~", environment variables and globs are taken literally and refused): ${LOCAL_ONLY}`,
    );
  }
  if (CODE_EXTENSION.test(entry)) {
    throw refuse(
      entry,
      "is executable code: an extended config must be a JSON file, with --allow-config-code too (a base that runs code would run code that is not in the config file under review)",
    );
  }
  if (!entry.toLowerCase().endsWith(".json")) {
    throw refuse(
      entry,
      `is not the path of a .json file (a package or module name is not resolved): ${LOCAL_ONLY}`,
    );
  }
  return isAbsolute(entry) ? entry : resolve(dirname(file.path), entry);
}

/** Read and parse one base file. */
async function readBase(
  path: string,
  chain: readonly string[],
): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    throw new ExtendsError(
      code === "ENOENT"
        ? `Extended config file ${path} was not found. ${describeChain(chain)}`
        : `Extended config file ${path} could not be read (${code ?? "unknown error"}). ${describeChain(chain)}`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // No parser detail: it quotes the file, and a base may be any local file.
    throw new ExtendsError(
      `Extended config file ${path} is not valid JSON. ${describeChain(chain)}`,
    );
  }
  if (!isPlainObject(value)) {
    throw new ExtendsError(
      `Extended config file ${path} must contain a JSON object, got ${describe(value)}. ${describeChain(chain)}`,
    );
  }
  return value;
}

/**
 * Every file a config loads, in the order they apply: each file's bases
 * first (depth first, in the order listed), then the file itself, so the
 * main config file is last. A base reached by two routes is listed (and
 * applied) once per route. Nothing is validated or merged here.
 *
 * @param mainPath Absolute path of the main config file.
 * @param mainConfig Its parsed content (JSON, or an opted-in code config's
 *   exported object).
 * @param presets The built-in presets an entry may name as
 *   `holdshort:<name>`; a preset is copied, never read from disk, and
 *   extends nothing.
 */
export async function readConfigChain(
  mainPath: string,
  mainConfig: Record<string, unknown>,
  presets: PresetConfigs = {},
): Promise<ConfigFile[]> {
  const files: ConfigFile[] = [];
  let loaded = 0;
  const visit = async (file: ConfigFile): Promise<void> => {
    loaded += 1;
    if (loaded > MAX_EXTENDS_FILES) {
      throw new ExtendsError(
        `Config file ${mainPath} loads more than ${String(MAX_EXTENDS_FILES)} files through "extends". ${describeChain(file.chain)}`,
      );
    }
    for (const entry of extendsEntries(file)) {
      const path = resolveEntry(entry, file, presets);
      const chain = [...file.chain, path];
      if (isPresetPath(path)) {
        loaded += 1;
        if (loaded > MAX_EXTENDS_FILES) {
          throw new ExtendsError(
            `Config file ${mainPath} loads more than ${String(MAX_EXTENDS_FILES)} files through "extends". ${describeChain(chain)}`,
          );
        }
        files.push({
          path,
          config: structuredClone(presets[path.slice(PRESET_PREFIX.length)]!),
          chain,
        });
        continue;
      }
      if (file.chain.includes(path)) {
        throw new ExtendsError(
          `Config "extends" forms a cycle: ${chain.join(" -> ")}.`,
        );
      }
      if (chain.length - 1 > MAX_EXTENDS_DEPTH) {
        throw new ExtendsError(
          `Config "extends" is deeper than ${String(MAX_EXTENDS_DEPTH)} levels. ${describeChain(chain)}`,
        );
      }
      await visit({ path, config: await readBase(path, chain), chain });
    }
    files.push(file);
  };
  await visit({ path: mainPath, config: mainConfig, chain: [mainPath] });
  return files;
}

/** Keys whose value is an object merged key by key. */
const MERGED_ONE_LEVEL = new Set(["severity", "options"]);

/** `{ ...a, ...b }` when both are objects; otherwise the later value. */
function overlay(earlier: unknown, later: unknown): unknown {
  return isPlainObject(earlier) && isPlainObject(later)
    ? { ...earlier, ...later }
    : later;
}

/** What {@link mergeConfigFiles} returns. */
export interface MergedConfig {
  /** The effective config; none of the files is modified. */
  config: Record<string, unknown>;
  /** For each top-level key, the file that supplied (or last added to) it. */
  origins: Record<string, string>;
}

/**
 * Merge a chain (as {@link readConfigChain} returns it) into one config, the
 * later file winning:
 *
 * - `severity`: merged per check name.
 * - `options`: merged per option key; an option's value is replaced whole,
 *   never deep-merged (the rule `checks.<name>` over `options` already has).
 * - `checks`: merged per check name and, within a check, per option key.
 * - every other key (`instanceUrl`, `scope`, `updateSetId`, `failOn`,
 *   `proxy`, `noProxy`, `baseline`, and `select` as a whole): replaced. A
 *   `select` is never concatenated, so a repository can narrow a preset.
 * - `extends` is consumed, and a base's `$schema` is dropped.
 *
 * A relative `baseline` path in a base becomes absolute against that base's
 * directory, so a shared file never points into whatever directory the run
 * happens to start in; the main (last) file's value is left as written.
 *
 * A value of the wrong type is not merged but replaces the earlier one, so
 * the loader's type checks still see it.
 */
export function mergeConfigFiles(files: readonly ConfigFile[]): MergedConfig {
  // A Map, then Object.fromEntries: a `__proto__` key stays an own property.
  const merged = new Map<string, unknown>();
  const origins = new Map<string, string>();
  files.forEach((file, index) => {
    const isBase = index < files.length - 1;
    // A shared option of this file beats the per-check value an earlier file
    // set: at run time `checks.<name>` wins over `options`, so the earlier
    // value has to go, or the later file could not override it.
    const earlierChecks = merged.get("checks");
    if (isPlainObject(file.config.options) && isPlainObject(earlierChecks)) {
      const shared = new Set(Object.keys(file.config.options));
      merged.set(
        "checks",
        Object.fromEntries(
          Object.entries(earlierChecks).map(([name, options]) => [
            name,
            isPlainObject(options)
              ? Object.fromEntries(
                  Object.entries(options).filter(([k]) => !shared.has(k)),
                )
              : options,
          ]),
        ),
      );
    }
    for (const [key, raw] of Object.entries(file.config)) {
      if (key === "extends" || (isBase && key === "$schema")) continue;
      let value: unknown = raw;
      if (
        isBase &&
        key === "baseline" &&
        typeof raw === "string" &&
        raw.trim() !== "" &&
        !isAbsolute(raw)
      ) {
        value = resolve(dirname(file.path), raw);
      }
      const earlier = merged.get(key);
      if (MERGED_ONE_LEVEL.has(key)) {
        value = overlay(earlier, value);
      } else if (key === "checks" && isPlainObject(value)) {
        const checks = new Map<string, unknown>(
          isPlainObject(earlier) ? Object.entries(earlier) : [],
        );
        for (const [name, options] of Object.entries(value)) {
          checks.set(name, overlay(checks.get(name), options));
        }
        value = Object.fromEntries(checks);
      }
      merged.set(key, value);
      origins.set(key, file.path);
    }
  });
  return {
    config: Object.fromEntries(merged),
    origins: Object.fromEntries(origins),
  };
}
