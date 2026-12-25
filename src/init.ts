/**
 * `holdshort init` (F-X-13): scaffold a config, an optional
 * registry, a CI pipeline and `.gitignore` entries. {@link planInit} is pure;
 * {@link applyInit} writes the plan. Credentials are never written: `init`
 * only prints the environment variable names to set.
 */
import { lstatSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { writeAtomic } from "./atomic-write.js";
import { UsageError } from "./config.js";
import { isSafeIdentifier } from "./http/query.js";
import { bitbucketPipeline, jenkinsfile } from "./init-pipelines.js";
import { PREFLIGHT_DIR, REGISTRY_BASENAME } from "./registry.js";

export const INIT_CI = [
  "github",
  "gitlab",
  "azure",
  "bitbucket",
  "jenkins",
  "none",
] as const;
export type InitCi = (typeof INIT_CI)[number];

export const INIT_AUTH = ["basic", "oauth-client", "bearer", "mtls"] as const;
export type InitAuth = (typeof INIT_AUTH)[number];

export interface InitAnswers {
  /** Instance origin; required for `multi`. */
  instanceUrl?: string;
  scope?: string;
  /** Decides only which env names are printed and mapped in CI. */
  auth: InitAuth;
  /** Write `.preflight/instances.json` with one `dev` instance. */
  multi: boolean;
  ci: InitCi;
}

/**
 * One planned file: `create` writes a new file (refused over an existing one
 * without `--force`); `append-lines` adds the lines a file does not hold yet.
 */
export type FileOp =
  | { kind: "create"; path: string; content: string }
  | { kind: "append-lines"; path: string; lines: string[] };

/** Config file name `init` writes. */
export const INIT_CONFIG_FILE = "preflight.config.json";

/**
 * `$schema` reference (F-X-7). DX-15: the published URL, not a
 * `./node_modules/…` path, so an editor resolves it under `npx` too.
 */
export const INIT_SCHEMA_REF =
  "https://ivanbbaev.github.io/servicenow-preflight/schemas/preflight.config.v1.json";

/** Paths `init` keeps out of git. */
export const INIT_GITIGNORE = [
  ".env",
  ".preflight/fixtures/",
  ".preflight/trace*.ndjson",
];

/** Registry instance name used by `--multi`. */
export const MULTI_INSTANCE = "dev";

/** Credential env names per auth kind; values are placeholders. */
const AUTH_ENV: Record<InitAuth, string[]> = {
  basic: ["SNPF_USER", "SNPF_PASS"],
  "oauth-client": ["SNPF_OAUTH_CLIENT_ID", "SNPF_OAUTH_CLIENT_SECRET"],
  bearer: ["SNPF_TOKEN"],
  mtls: ["SNPF_MTLS_CERT", "SNPF_MTLS_KEY"],
};

/** Parse a `--ci` value. */
export function parseInitCi(value: string): InitCi {
  if ((INIT_CI as readonly string[]).includes(value)) return value as InitCi;
  throw new UsageError(`Unknown --ci "${value}"; use ${INIT_CI.join(", ")}.`);
}

/** Parse an `--auth` value. */
export function parseInitAuth(value: string): InitAuth {
  if ((INIT_AUTH as readonly string[]).includes(value)) {
    return value as InitAuth;
  }
  throw new UsageError(
    `Unknown --auth "${value}"; use ${INIT_AUTH.join(", ")}.`,
  );
}

/** Normalise an instance URL to its origin; http(s) only. */
export function normaliseInstanceUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new UsageError(`Instance URL is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new UsageError(
      `Instance URL must use https (or http), got ${parsed.protocol.replace(":", "")}.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new UsageError(
      "Instance URL must not carry credentials; set them in the environment.",
    );
  }
  return parsed.origin;
}

/** Validate and normalise raw answers (from flags or prompts). */
export function normaliseAnswers(answers: InitAnswers): InitAnswers {
  const url = answers.instanceUrl?.trim();
  const scope = answers.scope?.trim();
  if (scope && !isSafeIdentifier(scope)) {
    throw new UsageError(
      `Scope "${String(answers.scope)}" contains characters outside [A-Za-z0-9_.-].`,
    );
  }
  if (answers.multi && !url) {
    throw new UsageError(
      "init --multi needs the instance URL (--instance <url>) for the registry.",
    );
  }
  return {
    ...(url ? { instanceUrl: normaliseInstanceUrl(url) } : {}),
    ...(scope ? { scope } : {}),
    auth: answers.auth,
    multi: answers.multi,
    ci: answers.ci,
  };
}

/** The env names to set, with placeholder values (`NAME=<placeholder>`). */
export function envHints(answers: InitAnswers): string[] {
  const names = [
    ...(answers.instanceUrl ? [] : ["SNPF_INSTANCE"]),
    ...AUTH_ENV[answers.auth],
  ];
  return names.map((name) => `${name}=<${placeholder(name)}>`);
}

function placeholder(name: string): string {
  return name
    .slice("SNPF_".length)
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/^instance$/, "instance url")
    .replace(/^pass$/, "password");
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Plan every file for `answers` (already normalised). Pure: the same answers
 * always give the same plan. No op ever targets `.env`.
 */
export function planInit(answers: InitAnswers, version: string): FileOp[] {
  const ops: FileOp[] = [];
  const config: Record<string, unknown> = { $schema: INIT_SCHEMA_REF };
  if (!answers.multi && answers.instanceUrl) {
    config.instanceUrl = answers.instanceUrl;
  }
  if (!answers.multi && answers.scope) config.scope = answers.scope;
  ops.push({ kind: "create", path: INIT_CONFIG_FILE, content: json(config) });

  if (answers.multi && answers.instanceUrl) {
    ops.push({
      kind: "create",
      path: `${PREFLIGHT_DIR}/${REGISTRY_BASENAME}`,
      content: json({
        version: 1,
        ...(answers.scope ? { scope: answers.scope } : {}),
        instances: {
          [MULTI_INSTANCE]: {
            url: answers.instanceUrl,
            stage: MULTI_INSTANCE,
            promotesTo: null,
          },
        },
      }),
    });
  }

  const pipeline = ciFile(answers, version);
  if (pipeline) ops.push({ kind: "create", ...pipeline });
  ops.push({ kind: "append-lines", path: ".gitignore", lines: INIT_GITIGNORE });
  return ops;
}

/** The CI env names: the instance (unless in the config) and the credentials. */
function ciEnv(answers: InitAnswers): string[] {
  return [
    ...(answers.instanceUrl ? [] : ["SNPF_INSTANCE"]),
    ...AUTH_ENV[answers.auth],
  ];
}

/** A release version (`x.y.z`, optional prerelease): the only thing CI pins to. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * CFG-8: the CI file pins this build's release version, never a moving ref
 * (`@main`, `latest`). A build without one (a git checkout, `unknown`) refuses
 * to scaffold CI rather than emit an unpinned pipeline.
 */
function ciTag(version: string): string {
  if (RELEASE_VERSION.test(version)) return version;
  throw new UsageError(
    `init cannot pin the CI pipeline: this build's version ${JSON.stringify(version)} is not a release (x.y.z). Install a released holdshort, or pass --ci none.`,
  );
}

function ciFile(
  answers: InitAnswers,
  version: string,
): { path: string; content: string } | undefined {
  if (answers.ci === "none") return undefined;
  const names = ciEnv(answers);
  const tag = ciTag(version);
  const args = answers.multi ? `run ${MULTI_INSTANCE}` : "run";
  switch (answers.ci) {
    case "github":
      return {
        path: ".github/workflows/preflight.yml",
        content: [
          "name: ServiceNow preflight",
          // CFG-8: the job gets the instance credentials, so it never runs
          // on pull_request by default: a same-repo PR could edit the config
          // or `.env` the run reads and send them elsewhere.
          "on:",
          "  workflow_dispatch:",
          "  push:",
          "    branches: [main]",
          "  # pull_request: runs with the instance secrets in env: below. Enable it",
          "  # only when every PR author is trusted with those credentials.",
          "",
          "jobs:",
          "  preflight:",
          "    runs-on: ubuntu-latest",
          "    permissions:",
          "      contents: read",
          "      security-events: write # to upload SARIF",
          "    steps:",
          "      - uses: actions/checkout@v7",
          `      - uses: IvanBBaev/servicenow-preflight@v${tag}`,
          "        env:",
          ...names.map((n) => `          ${n}: \${{ secrets.${n} }}`),
          ...(answers.multi
            ? ["        with:", `          instance: ${MULTI_INSTANCE}`]
            : []),
          "",
        ].join("\n"),
      };
    case "gitlab":
      return {
        path: ".gitlab-ci.yml",
        content: [
          "# Set " + names.join(", ") + " as masked CI/CD variables.",
          "include:",
          `  - remote: "https://raw.githubusercontent.com/IvanBBaev/servicenow-preflight/v${tag}/ci/gitlab/servicenow-preflight.gitlab-ci.yml"`,
          "",
          "holdshort:",
          "  variables:",
          `    SNPF_VERSION: "${tag}"`,
          `    SNPF_ARGS: "${args}"`,
          "",
        ].join("\n"),
      };
    case "azure":
      return {
        path: "azure-pipelines.yml",
        content: [
          "# Define " + names.join(", ") + " as (secret) pipeline variables.",
          // CFG-8: no PR trigger by default; the job holds the credentials.
          "trigger:",
          "  branches:",
          "    include:",
          "      - main",
          "# pr: runs with the secret variables mapped in env: below. Enable it only",
          "# when every PR author is trusted with those credentials.",
          "pr: none",
          "",
          "pool:",
          "  vmImage: ubuntu-latest",
          "",
          "steps:",
          "  - task: NodeTool@0",
          "    inputs:",
          '      versionSpec: "22"',
          "  - script: >-",
          `      npx --yes holdshort@${tag} ${args}`,
          "      --output junit=$(Agent.TempDirectory)/snpf-junit.xml",
          "    displayName: ServiceNow preflight",
          "    env:",
          ...names.map((n) => `      ${n}: $(${n})`),
          "  - task: PublishTestResults@2",
          "    condition: always()",
          "    inputs:",
          "      testResultsFormat: JUnit",
          "      testResultsFiles: $(Agent.TempDirectory)/snpf-junit.xml",
          "",
        ].join("\n"),
      };
    case "bitbucket":
      return {
        path: "bitbucket-pipelines.yml",
        content: bitbucketPipeline({ auth: answers.auth, names, tag, args }),
      };
    case "jenkins":
      return {
        path: "Jenkinsfile",
        content: jenkinsfile({ auth: answers.auth, names, tag, args }),
      };
  }
}

export interface InitResult {
  created: string[];
  overwritten: string[];
  /** Files that gained lines (`.gitignore`). */
  appended: string[];
}

/** What is on disk at one planned target, found before anything is written. */
interface Target {
  op: FileOp;
  abs: string;
  /** The current content, when the target is an existing regular file. */
  before?: string;
  /** Directories under `cwd` the write will create, outermost first. */
  newDirs: string[];
}

/**
 * CFG-9: look at a target without following links. Every path segment under
 * `cwd` is `lstat`ed: a symlink anywhere is refused (`init` never writes
 * through or replaces one, even with `--force`), a non-directory on the way
 * and a non-file at the end are refused, so the write cannot fail half-way.
 */
function inspect(cwd: string, op: FileOp): Target {
  const abs = resolve(cwd, op.path);
  const segments = op.path.split("/");
  const newDirs: string[] = [];
  let current = cwd;
  for (const [i, segment] of segments.entries()) {
    current = join(current, segment);
    const shown = segments.slice(0, i + 1).join("/");
    const last = i === segments.length - 1;
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (!last) newDirs.push(current);
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new UsageError(
        `init will not write through the symlink ${shown}; replace it with a regular ${last ? "file" : "directory"} or edit the files by hand.`,
      );
    }
    if (!last && !st.isDirectory()) {
      throw new UsageError(
        `init needs ${shown} to be a directory, but it is a file.`,
      );
    }
    if (last && !st.isFile()) {
      throw new UsageError(
        `init would write ${shown}, but it is not a regular file.`,
      );
    }
    if (last) return { op, abs, before: readFileSync(abs, "utf8"), newDirs };
  }
  return { op, abs, newDirs };
}

/**
 * Write the plan under `cwd`. Every target is checked first (CFG-9): an
 * existing `create` target without `force`, a symlink or a wrong file type
 * refuses the whole plan with nothing written. A write that still fails
 * rolls back: files written so far get their old content back (or are
 * removed), and the directories `init` created are removed again.
 */
export function applyInit(
  cwd: string,
  ops: readonly FileOp[],
  { force }: { force: boolean },
): InitResult {
  const targets = ops.map((op) => inspect(cwd, op));
  const conflicts = targets.filter(
    (t) => t.op.kind === "create" && t.before !== undefined,
  );
  if (conflicts.length > 0 && !force) {
    throw new UsageError(
      `init would overwrite ${conflicts.map((t) => t.op.path).join(", ")}; pass --force to replace ${conflicts.length === 1 ? "it" : "them"}.`,
    );
  }
  const result: InitResult = { created: [], overwritten: [], appended: [] };
  const written: Target[] = [];
  const createdDirs = new Set<string>();
  try {
    for (const target of targets) {
      const { op, abs, before } = target;
      const next =
        op.kind === "create" ? op.content : appendLines(before ?? "", op.lines);
      if (next === before) continue;
      for (const dir of target.newDirs) createdDirs.add(dir);
      written.push(target);
      writeAtomic(abs, next);
      if (op.kind === "append-lines") result.appended.push(op.path);
      else
        (before === undefined ? result.created : result.overwritten).push(
          op.path,
        );
    }
  } catch (err) {
    rollBack(written, createdDirs);
    throw err;
  }
  return result;
}

/** Undo the writes of a failed {@link applyInit}, best effort, newest first. */
function rollBack(written: readonly Target[], createdDirs: Set<string>): void {
  for (const { abs, before } of [...written].reverse()) {
    try {
      if (before === undefined) rmSync(abs, { force: true });
      else writeAtomic(abs, before);
    } catch {
      // Keep undoing the rest; the original error is what the user sees.
    }
  }
  // Deepest first, so a parent is empty by the time it is removed.
  const dirs = [...createdDirs].sort(
    (a, b) => b.split(sep).length - a.split(sep).length,
  );
  for (const dir of dirs) {
    try {
      rmdirSync(dir);
    } catch {
      // Not empty (or already gone): leave it.
    }
  }
}

/** Add each line `text` lacks (exact, trimmed match), keeping a final newline. */
export function appendLines(text: string, lines: readonly string[]): string {
  const have = new Set(text.split(/\r?\n/).map((line) => line.trim()));
  const missing = lines.filter((line) => !have.has(line));
  if (missing.length === 0) return text;
  const base = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  return `${base}${missing.join("\n")}\n`;
}
