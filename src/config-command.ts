/**
 * `holdshort config schema | validate | migrate | presets` (F-X-7). Offline:
 * no credentials, no `.env`, no network — and no repository code: a
 * `.js`/`.mjs` config is imported only with `--allow-config-code` or
 * `SNPF_ALLOW_CONFIG_CODE=1` (RR-28, SEC-4).
 */
import { relative, resolve } from "node:path";
import { writeAtomic } from "./atomic-write.js";
import { closestNames } from "./catalogue.js";
import {
  configCodeRefusal,
  findConfigFile,
  isConfigCode,
  loadConfig,
  parseSwitch,
  readConfigFile,
  readConfigFiles,
  UsageError,
} from "./config.js";
import {
  describeIssue,
  renderConfigSchema,
  validateConfig,
} from "./options/config-schema.js";
import { migrateConfig, unifiedDiff } from "./options/migrate.js";
import { renderPresets } from "./options/presets.js";
import type { Check } from "./types.js";

export const CONFIG_ACTIONS = [
  "schema",
  "validate",
  "migrate",
  "presets",
] as const;

export interface ConfigCommandArgs {
  positionals: string[];
  configPath?: string;
  /** `schema`: write to this file instead of stdout. */
  out?: string;
  /** `migrate`: rewrite the file instead of printing the diff. */
  write: boolean;
  /** `validate`: import a `.js`/`.mjs` config (RR-28). */
  allowConfigCode?: boolean;
}

/** Run one `config` action against `checks` (the full registry). */
export async function commandConfig(
  args: ConfigCommandArgs,
  cwd: string,
  checks: readonly Check[],
): Promise<void> {
  const [action, ...rest] = args.positionals;
  if (action === undefined || rest.length > 0) {
    throw new UsageError(
      `config takes one action: ${CONFIG_ACTIONS.join(", ")} (e.g. "holdshort config validate").`,
    );
  }
  if (!(CONFIG_ACTIONS as readonly string[]).includes(action)) {
    const hints = closestNames(action, CONFIG_ACTIONS);
    throw new UsageError(
      `Unknown config action "${action}"; use ${CONFIG_ACTIONS.join(", ")}.${
        hints.length ? ` Did you mean: ${hints.join(", ")}?` : ""
      }`,
    );
  }
  if (args.out !== undefined && action !== "schema") {
    throw new UsageError("--out applies to config schema only.");
  }
  if (args.write && action !== "migrate") {
    throw new UsageError("--write applies to config migrate only.");
  }

  if (action === "schema") {
    const text = `${JSON.stringify(renderConfigSchema(checks), null, 2)}\n`;
    if (args.out === undefined) {
      process.stdout.write(text);
    } else {
      writeAtomic(resolve(cwd, args.out), text);
    }
    return;
  }

  if (action === "presets") {
    // What `"extends": "holdshort:<name>"` contributes in this version.
    process.stdout.write(`${JSON.stringify(renderPresets(checks), null, 2)}\n`);
    return;
  }

  const path = findConfigFile(cwd, args.configPath);
  if (!path) {
    throw new UsageError(
      "No config file found (preflight.config.json, .js or .mjs); pass --config <path>.",
    );
  }
  const shown = relative(cwd, path) || path;
  if (action === "validate") {
    // RR-28: an executable config is not validated offline unless opted in.
    const allowCode =
      args.allowConfigCode === true ||
      parseSwitch(
        process.env.SNPF_ALLOW_CONFIG_CODE,
        "SNPF_ALLOW_CONFIG_CODE",
      ) === true;
    if (isConfigCode(path) && !allowCode) throw configCodeRefusal(shown);
    await validate(path, shown, cwd, checks, allowCode);
  } else await migrate(path, shown, args.write, checks);
}

async function validate(
  path: string,
  shown: string,
  cwd: string,
  checks: readonly Check[],
  allowCode: boolean,
): Promise<void> {
  const raw = await readConfigFile(path, { allowCode });
  // `extends`: every file of the chain is validated, bases first, and each
  // file's problems are listed under its own path.
  const files = await readConfigFiles(path, raw);
  const bases = files
    .slice(0, -1)
    .map((file) => relative(cwd, file.path) || file.path);
  let problems = 0;
  let filesWithProblems = 0;
  for (const [index, file] of files.entries()) {
    const issues = validateConfig(file.config, checks);
    const name = bases[index] ?? shown;
    for (const issue of issues) {
      process.stderr.write(`${name}: ${describeIssue(issue)}\n`);
    }
    problems += issues.length;
    if (issues.length > 0) filesWithProblems += 1;
  }
  if (problems > 0) {
    throw new UsageError(
      `${shown}: ${problems} problem${problems === 1 ? "" : "s"} found${
        bases.length > 0
          ? ` in ${filesWithProblems} file${filesWithProblems === 1 ? "" : "s"}`
          : ""
      }.`,
    );
  }
  // The load-time guards the schema cannot express (query-injection-safe
  // identifiers) still apply; run them without the environment or `.env`.
  await loadConfig(cwd, {
    configPath: path,
    env: {},
    dotenv: false,
    credentials: false,
    allowConfigCode: allowCode,
  });
  process.stdout.write(
    `${shown}: valid${bases.length > 0 ? ` (with ${bases.join(", ")})` : ""}.\n`,
  );
}

async function migrate(
  path: string,
  shown: string,
  write: boolean,
  checks: readonly Check[],
): Promise<void> {
  if (!path.endsWith(".json")) {
    throw new UsageError(
      `config migrate supports JSON configs only; move the options of ${shown} by hand.`,
    );
  }
  const raw = await readConfigFile(path);
  const result = migrateConfig(raw as Record<string, unknown>, checks);
  if (result.problem) throw new UsageError(`${shown}: ${result.problem}.`);
  if (result.kept.length > 0) {
    // RR-62: say what stays behind instead of leaving it silently.
    process.stderr.write(
      `${shown}: left in options (no selected check declares them): ${result.kept.join(", ")}.\n`,
    );
  }
  if (!result.changed) {
    process.stdout.write(`${shown} is already in the checks layout.\n`);
    return;
  }
  const after = `${JSON.stringify(result.config, null, 2)}\n`;
  if (write) {
    writeAtomic(path, after);
    const keys = Object.entries(result.moved)
      .map(([key, names]) => `${key} -> ${names.join(", ")}`)
      .join("; ");
    process.stdout.write(`Migrated ${shown}: ${keys}.\n`);
    return;
  }
  const before = `${JSON.stringify(raw, null, 2)}\n`;
  process.stdout.write(unifiedDiff(shown, before, after));
}
