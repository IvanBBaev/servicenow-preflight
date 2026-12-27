import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { appendOutputs, appendSummary } from "./ci/github-env.js";
import { writeAtomic } from "./atomic-write.js";
import { commandConfig } from "./config-command.js";
import {
  HELP_TOPICS,
  SUBCOMMANDS,
  helpText,
  isHelpTopic,
  longFlags,
  type HelpTopic,
  type Subcommand,
} from "./cli-help.js";
import {
  applyInit,
  envHints,
  normaliseAnswers,
  parseInitAuth,
  parseInitCi,
  planInit,
  INIT_CONFIG_FILE,
  MULTI_INSTANCE,
  type InitAnswers,
  type InitAuth,
  type InitCi,
} from "./init.js";
import { promptInit } from "./init-prompt.js";
import { describeIssue, validateConfig } from "./options/config-schema.js";
import { fileURLToPath } from "node:url";
import { runPreflight, selectChecks } from "./index.js";
import { INPUT_HINT, prettyResultLines } from "./checks/needs-input.js";
import { doctorChecks, type InstanceSource } from "./doctor.js";
import {
  assertCredentialTarget,
  ciVariable,
  loadConfig,
  type LoadedConfig,
  normaliseInstanceUrl,
  parseConcurrency,
  parseFailOn,
  parseSwitch,
  type FailOn,
  parseRequestLimit,
  UsageError,
  type RequestLimits,
} from "./config.js";
import {
  createSnClient,
  MAX_TIMER_MS,
  SnAuthError,
  SnError,
  REQUEST_BUDGET,
  SnBudgetError,
  TRANSPORT_WRAP,
  type InternalClientConfig,
  type SnClient,
} from "./http/client.js";
import { anySignal } from "./http/abort.js";
import {
  applyRequestBudget,
  MAX_REQUEST_BUDGET,
  RequestBudget,
} from "./http/budget.js";
import { createRecorder, type Recorder } from "./fixtures/record.js";
import {
  indexPath,
  readRecording,
  RecordingError,
} from "./fixtures/recording.js";
import { PLACEHOLDER_ORIGIN } from "./fixtures/redact.js";
import { isSafeIdentifier } from "./http/query.js";
import { replayTransport } from "./fixtures/replay.js";
import { formatJUnit, formatJUnitSuites } from "./report/junit.js";
import {
  formatGitHubAnnotations,
  formatGitHubAnnotationsAll,
} from "./report/github.js";
import { formatMarkdown, formatMarkdownAll } from "./report/markdown.js";
import {
  formatHtml,
  formatHtmlAll,
  withHtmlNote,
  type HtmlOptions,
} from "./report/html.js";
import { coverageLine, readGateCoverage, withCoverage } from "./coverage.js";
import {
  readReleaseContent,
  unreadRelease,
  type ReleaseContent,
} from "./release-content.js";
import {
  formatRelease,
  formatReleaseAll,
  type ReleaseRun,
} from "./report/release.js";
import { formatReleaseJson, releaseDocument } from "./report/release-json.js";
import {
  readReleaseSeal,
  SEAL_ALGORITHM,
  unsealedRelease,
  verifySeal,
  withSeal,
} from "./seal.js";
import { sealKeyFrom } from "./seal-signature.js";
import {
  printable,
  readSealedRun,
  SealReportError,
  UnsealedReportError,
} from "./seal-report.js";
import { formatOrderPlan, readCommitPlan } from "./order.js";
import { parseDurationMs } from "./duration.js";
import { readControlMapping, type ControlMapping } from "./controls.js";
import { CWE_NAMES } from "./cwe.js";
import { formatPlan, formatPlanJson, planRun, type RunPlan } from "./plan.js";
import { readFailedRun, RerunReportError, type FailedRun } from "./rerun.js";
import {
  diffDocument,
  DiffReportError,
  instanceMismatch,
  readDiffSide,
} from "./diff-report.js";
import {
  formatDiffJson,
  formatDiffMarkdown,
  formatDiffPretty,
} from "./report/diff.js";
import {
  formatAzureLogIssues,
  formatAzureLogIssuesAll,
} from "./report/azure.js";
import {
  formatGitLabCodeQuality,
  formatGitLabCodeQualityAll,
  withCodeQualityNote,
} from "./report/gitlab.js";
import {
  formatSonarIssues,
  formatSonarIssuesAll,
  withSonarNote,
} from "./report/sonar.js";
import {
  reportPathProblem,
  type AnchoredReportOptions,
} from "./report/issues.js";
import { formatSarif } from "./report/sarif.js";
import { isPartial, partialNote, withPartial } from "./report/partial.js";
import {
  formatJson,
  reportUrl,
  toEnvelope,
  type ReportEnvelope,
  type ReportRun,
} from "./report/json.js";
import {
  collectTimings,
  createTracer,
  formatTimings,
  type RunTimings,
  type Tracer,
} from "./trace.js";
import {
  loadRegistry,
  resolveInstance,
  instanceNames,
  validateInstanceName,
  PREFLIGHT_DIR,
  REGISTRY_BASENAME,
  type InstanceRegistry,
} from "./registry.js";
import {
  loadManifest,
  withManifestLock,
  writeManifest,
  type StateManifest,
} from "./state/manifest.js";
import { syncManifest } from "./state/sync.js";
import { errorTail, summarizeResults } from "./summary.js";
import { sanitizeLines, sanitizeText } from "./text.js";
import { runDrift } from "./state/gate.js";
import { defaultChecks, testDrift } from "./checks/index.js";
import { DEMO_BANNER, demoFooter, runDemo } from "./demo.js";
import {
  declaredTables,
  planIncremental,
  type IncrementalPlan,
} from "./incremental.js";
import {
  closestNames,
  describeChecks,
  editDistance,
  findCheck,
  RULE_TITLES,
  type CheckDescriptor,
} from "./catalogue.js";
import {
  parseSeverityFlag,
  policySkips,
  validatePolicy,
  type SeverityPolicy,
} from "./policy.js";
import { evaluate } from "./core/evaluate.js";
import {
  assertBaselineTarget,
  baselineFromReport,
  baselinePath,
  readBaseline,
  writeBaseline,
  type Baseline,
} from "./baseline.js";
import type {
  Check,
  CheckResult,
  CheckStatus,
  PreflightContext,
  PreflightReport,
  ReleaseSeal,
  ReplayInfo,
} from "./types.js";

/** Output format for the report. */
type OutputFormat =
  | "pretty"
  | "json"
  | "junit"
  | "sarif"
  | "markdown"
  | "html"
  | "github"
  | "azure"
  | "gitlab"
  | "sonar"
  | "release"
  | "release-json";

const FORMATS: readonly OutputFormat[] = [
  "pretty",
  "json",
  "junit",
  "sarif",
  "markdown",
  "html",
  "github",
  "azure",
  "gitlab",
  "sonar",
  "release",
  "release-json",
];

/**
 * Flags that take a value and may be given once (CLI-15). `--severity` and
 * `--output` are repeatable by design and so are not listed. `--baseline` and
 * `--write-baseline` take an optional `=path` (CLI-14).
 */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--out",
  "--report",
  "--scope",
  "--update-set",
  "--ci",
  "--auth",
  "--baseline",
  "--write-baseline",
  "--instance",
  "--env",
  "--config",
  "--registry",
  "--only",
  "--skip",
  "--format",
  "--max-age",
  "--changed-since",
  "--timeout",
  "--run-timeout",
  "--trace",
  "--record",
  "--replay",
  "--concurrency",
  "--fail-on",
  "--max-inflight",
  "--rps",
  "--controls",
  "--max-requests",
  "--rerun-failed",
]);
/**
 * Value flags whose parser took an empty value as "unset" or passed it on
 * raw (CLI-15). The other value flags report an empty value themselves.
 */
const NON_EMPTY_FLAGS: ReadonlySet<string> = new Set([
  "--instance",
  "--report",
  "--env",
  "--config",
  "--scope",
  "--update-set",
  "--concurrency",
  "--max-inflight",
  "--rps",
  "--controls",
  "--max-requests",
  "--rerun-failed",
]);
const SHORT_FLAGS: Readonly<Record<string, string>> = {
  "-i": "--instance",
  "-e": "--env",
};

interface ParsedArgs {
  command: Subcommand;
  /** Positional instance names (env selectors), after the subcommand. */
  positionals: string[];
  instanceUrl?: string;
  configPath?: string;
  registryPath?: string;
  /** Selected registry instance (also settable positionally). */
  env?: string;
  /** Run every instance in the registry. */
  all: boolean;
  /** `sync`: also pull each test's most recent result. */
  withLastRun: boolean;
  /** `sync`: permit committing an all-empty snapshot over a non-empty manifest. */
  allowEmpty: boolean;
  /** `run`/`sync`: accept a CI run with no credentials (anonymous instance). */
  allowNoAuth: boolean;
  /** Accept a cleartext `http:` instance URL with credentials (SEC-7). */
  allowInsecureHttp: boolean;
  /** Import a `.js`/`.mjs` config file (RR-28, SEC-4). */
  allowConfigCode: boolean;
  only?: string[];
  skip?: string[];
  format: OutputFormat;
  /** `drift`: max manifest age before the compare hard-fails (milliseconds). */
  maxAgeMs?: number;
  /** Per-check time budget (milliseconds); `SNPF_CHECK_TIMEOUT` otherwise. */
  timeoutMs?: number;
  /** Time budget for each instance's whole run (milliseconds). */
  runTimeoutMs?: number;
  /** Client in-flight request cap; `SNPF_MAX_INFLIGHT` otherwise (default 4). */
  maxInFlight?: number;
  /** Client requests-per-second limit; `SNPF_RPS` otherwise (default none). */
  rps?: number;
  /** `run`: checks run at once; `SNPF_CONCURRENCY` otherwise (default 4). */
  concurrency?: number;
  /**
   * `run`: `--max-requests <n>` — the most requests the run may send to each
   * instance (N-29); when spent, the run stops, is partial and exits 3.
   */
  maxRequests?: number;
  /** `run`: `--plan` — print what the run would do, without any request (N-29). */
  plan: boolean;
  /** `run`: `--rerun-failed <report>` — the JSON report whose failures to re-run (N-31). */
  rerunFailed?: string;
  /** `run`: the checks `--rerun-failed` read from that report (set by `commandRun`). */
  rerun?: FailedRun;
  /** `run`: `--no-cache` — fetch every read, even a repeated one (F-X-2). */
  noCache: boolean;
  /** `run`: `--timings` — per-check request and timing counts (F-X-5). */
  timings: boolean;
  /** `run`: `--trace <path>` — write an NDJSON trace; `SNPF_TRACE` otherwise. */
  tracePath?: string;
  /** `run`: `--record <dir>` — write a redacted recording of the run (F-X-6). */
  recordDir?: string;
  /** `run`: `--record-raw` — keep names and emails in the recording. */
  recordRaw: boolean;
  /** `run`: `--replay <dir>` — answer every request from a recording. */
  replayDir?: string;
  /**
   * `run` / `drift`: `--fail-on fail|warn`; for `run` also `SNPF_FAIL_ON` /
   * config `failOn`.
   */
  failOn?: FailOn;
  /** `run` / `drift`: `--output <format>=<path>` files, written besides stdout (F-X-16). */
  outputs: OutputFile[];
  /** `run`: `--no-summary` — skip the GitHub step summary (`SNPF_SUMMARY=0`). */
  noSummary: boolean;
  /** `run`: `--controls <path>` — a control mapping for the markdown report (N-27). */
  controlsPath?: string;
  /** `drift`: downgrade a skipped pipeline stage from fail to warn. */
  allowStageSkip: boolean;
  /** `drift`: a source test whose last run did not pass fails instead of warning (RR-65). */
  requirePassingRuns: boolean;
  /**
   * `run`: apply a baseline of accepted findings — a path, or `true` for the
   * default `.preflight/baseline[.<env>].json`.
   */
  baseline?: string | true;
  /** `run`: write a baseline from the run's non-pass results (path or default). */
  writeBaseline?: string | true;
  /** `run`: `--changed-since` — run only the checks whose tables changed since then (F-X-14). */
  changedSince?: Date;
  /** `run`: `--severity <check>=<level>` overrides (repeatable). */
  severity?: SeverityPolicy;
  /** Allow `--write-baseline` (or `init`) to overwrite an existing file. */
  force: boolean;
  /** `config schema`: write the schema to this file. */
  out?: string;
  /** `verify`: the JSON report whose seal is checked (N-23). */
  reportPath?: string;
  /** `diff`: exit 1 on a new failing finding or a failing one that cannot be compared. */
  failOnNew: boolean;
  /** `diff`: compare reports of two different instances. */
  allowDifferentInstances: boolean;
  /** `config migrate`: rewrite the config file in place. */
  write: boolean;
  /**
   * `init`: application scope for the config / registry. `run`: the target
   * scope for this run, above the registry and the config file (RR-32).
   */
  scope?: string;
  /** `run`: target update set sys_id, above the config file (RR-32). */
  updateSet?: string;
  /** `init`: CI pipeline to scaffold. */
  ci?: InitCi;
  /** `init`: auth kind (decides only the env names printed). */
  auth?: InitAuth;
  /** `init`: write a registry instead of a single-instance config. */
  multi: boolean;
  /** `init`: never prompt, flags only. */
  yes: boolean;
  /** `init`: run `doctor` against the scaffolded config afterwards. */
  check: boolean;
  help: boolean;
  /**
   * RR-33: what `--help` prints: a subcommand's help, a topic, or (absent)
   * the global overview.
   */
  helpTopic?: HelpTopic;
  /** Print the package version and exit. */
  version: boolean;
}

/** Split a comma-separated list into trimmed, non-empty items. */
function splitCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** One `--output <format>=<path>` file. */
interface OutputFile {
  format: OutputFormat;
  /** The path as given; resolved against the working directory on write. */
  path: string;
}

/**
 * Parse an `--output <format>=<path>` value. An unknown format, a missing
 * path or a path an earlier `--output` already names is a usage error.
 */
function outputArg(value: string, earlier: readonly OutputFile[]): OutputFile {
  const eq = value.indexOf("=");
  const name = eq < 0 ? value : value.slice(0, eq);
  const path = eq < 0 ? "" : value.slice(eq + 1);
  if (!(FORMATS as readonly string[]).includes(name)) {
    throw new UsageError(
      `Unknown --output format "${name}". Use --output <format>=<path>; valid formats: ${FORMATS.join(", ")}.`,
    );
  }
  if (path.trim() === "") {
    throw new UsageError(`--output ${name}= needs a file path.`);
  }
  if (earlier.some((o) => resolve(o.path) === resolve(path))) {
    throw new UsageError(`--output names ${path} more than once.`);
  }
  return { format: name as OutputFormat, path };
}

function parseFormat(value: string | undefined): OutputFormat {
  if (value && (FORMATS as readonly string[]).includes(value)) {
    return value as OutputFormat;
  }
  // Fail closed on an unknown/missing --format value rather than silently
  // falling back to pretty: a caller that asked for `junit` in CI and got
  // pretty (because of a typo) would ship on a report no gate could parse.
  throw new UsageError(
    `Unknown --format "${value ?? ""}". Valid formats: ${FORMATS.join(", ")}.`,
  );
}

/**
 * DX-10: the one command that creates the registry, for every "no registry"
 * error (`run <env>`, `doctor <env>`, `sync`, `drift`).
 */
const NO_REGISTRY_HINT =
  "Create one (.preflight/instances.json) with: holdshort init --multi --instance <url>.";

/**
 * Parse a duration (`--max-age`, `--timeout`, `--run-timeout`): an integer or
 * decimal followed by a single unit — `ms`, `s` (seconds), `m` (minutes), `h`
 * (hours), `d` (days) or `w` (weeks), e.g. `30d`, `24h`, `1.5h`, `500ms`.
 * Returns milliseconds. Throws {@link UsageError} on a malformed value (so it
 * maps to exit 2), naming `flag`.
 */
function parseDuration(
  value: string,
  flag = "--max-age",
  examples = "7d, 24h",
): number {
  const ms = parseDurationMs(value);
  if (ms === undefined) {
    // DX-13: a bare number is the common slip; say which unit is missing
    // rather than guess one.
    const bare = /^\d+(?:\.\d+)?$/.test(value.trim())
      ? ` The unit is required: "${value.trim()}s" is ${value.trim()} seconds.`
      : "";
    throw new UsageError(
      `Invalid ${flag} "${value}". Use <number><unit> with unit ms, s, m, h, d or w (e.g. ${examples}).${bare}`,
    );
  }
  return ms;
}

/**
 * Parse `--changed-since`: a {@link parseDuration} value counted back from
 * `now`, or an ISO date (`2026-10-01`, `2026-10-01T12:00:00Z`) not in the
 * future. Git refs need the offline source tree (ADD-3) and are rejected.
 */
function parseChangedSince(value: string, now = Date.now()): Date {
  const text = value.trim();
  if (/^\d+(?:\.\d+)?(ms|s|m|h|d|w)$/.test(text)) {
    return new Date(now - parseDuration(text, "--changed-since"));
  }
  const at = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(
    text,
  )
    ? Date.parse(text)
    : Number.NaN;
  if (Number.isNaN(at)) {
    throw new UsageError(
      `Invalid --changed-since "${value}". Use a duration (7d, 24h) or an ISO date (2026-10-01, 2026-10-01T12:00:00Z); git refs are not supported.`,
    );
  }
  if (at > now) {
    throw new UsageError(
      `Invalid --changed-since "${value}": the date lies in the future.`,
    );
  }
  return new Date(at);
}

/**
 * Parse a time budget: a {@link parseDuration} value above zero and at most
 * {@link MAX_TIMER_MS} (about 24.8 days). A longer timer fires after 1 ms, and
 * a value with hundreds of digits parses to Infinity (RR-52, CLI-9).
 */
function parseBudget(value: string, flag: string): number {
  // DX-13: a time budget is seconds or minutes, not the days of --max-age.
  const ms = Math.ceil(parseDuration(value, flag, "30s, 2m"));
  if (ms <= 0) {
    throw new UsageError(`Invalid ${flag} "${value}": it must be above zero.`);
  }
  if (!Number.isFinite(ms) || ms > MAX_TIMER_MS) {
    throw new UsageError(
      `Invalid ${flag} "${value}": it must be at most ${MAX_TIMER_MS}ms (about 24 days).`,
    );
  }
  return ms;
}

/**
 * Parse `--max-requests`: a whole number from 1 to {@link MAX_REQUEST_BUDGET}
 * (N-29). Anything else is a usage error.
 */
function parseMaxRequests(value: string): number {
  const text = value.trim();
  const n = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_REQUEST_BUDGET) {
    throw new UsageError(
      `Invalid --max-requests "${value}": it must be a whole number from 1 to ${String(MAX_REQUEST_BUDGET)}.`,
    );
  }
  return n;
}

/** Default check concurrency the CLI applies when neither flag nor env sets one. */
const DEFAULT_CONCURRENCY = 4;

/** Default in-flight cap the CLI applies when neither flag nor env sets one. */
const DEFAULT_MAX_IN_FLIGHT = 4;

/**
 * {@link createSnClient} with a construction-time refusal (a malformed
 * instance URL, cleartext `http:` with credentials, a bad limit or proxy) as a
 * usage error, exit 2 — never a runtime exit 3 (DX-4, SEC-7).
 */
function buildClient(
  cfg: InternalClientConfig,
  args: ParsedArgs,
  loaded: LoadedConfig,
): SnClient {
  try {
    return createSnClient({
      ...cfg,
      allowInsecureHttp:
        args.allowInsecureHttp || loaded.allowInsecureHttp === true,
    });
  } catch (err) {
    if (err instanceof SnError) throw new UsageError(err.message);
    throw err;
  }
}

/**
 * `--allow-config-code` as a {@link loadConfig} option; without the flag the
 * loader falls back to `SNPF_ALLOW_CONFIG_CODE` (RR-28).
 */
function configCodeOpt(args: ParsedArgs): { allowConfigCode?: true } {
  return args.allowConfigCode ? { allowConfigCode: true } : {};
}

/**
 * The client's request limits: the flag, then the (namespaced) env, then the
 * CLI default in-flight cap of {@link DEFAULT_MAX_IN_FLIGHT} (F-X-1).
 */
function requestLimits(
  args: ParsedArgs,
  fromEnv: RequestLimits,
): RequestLimits {
  const rps = args.rps ?? fromEnv.rps;
  return {
    maxInFlight:
      args.maxInFlight ?? fromEnv.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT,
    ...(rps !== undefined ? { rps } : {}),
  };
}

function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    command: "run",
    positionals: [],
    all: false,
    withLastRun: false,
    allowEmpty: false,
    allowNoAuth: false,
    allowInsecureHttp: false,
    allowConfigCode: false,
    noCache: false,
    plan: false,
    timings: false,
    recordRaw: false,
    outputs: [],
    noSummary: false,
    allowStageSkip: false,
    requirePassingRuns: false,
    failOnNew: false,
    allowDifferentInstances: false,
    format: "pretty",
    force: false,
    write: false,
    multi: false,
    yes: false,
    check: false,
    help: false,
    version: false,
  };

  // A leading bare token naming a subcommand selects it; otherwise the default
  // `run` applies and the token (if any) is treated as a positional env name.
  let start = 0;
  const first = argv[0];
  if (first && (SUBCOMMANDS as readonly string[]).includes(first)) {
    args.command = first as Subcommand;
    start = 1;
  }
  // RR-33 (DX-5): help short-circuits the rest of the line, so a half-typed
  // command still gets its help and help never loads config or connects.
  // `help [<command>|<topic>]` names the topic; `<command> --help` (or -h)
  // asks for that command's help; a bare `--help` for the overview.
  if (first === "help") {
    const rest = argv.slice(1).filter((a) => a !== "-h" && a !== "--help");
    const topic = rest[0];
    if (rest.length > 1 || (topic !== undefined && !isHelpTopic(topic))) {
      const near =
        rest.length === 1 && topic !== undefined
          ? closestNames(topic, [...SUBCOMMANDS, ...HELP_TOPICS])
          : [];
      const hint = near.length > 0 ? ` Did you mean: ${near.join(", ")}?` : "";
      throw new UsageError(
        `Unknown help topic "${rest.join(" ")}".${hint} Use: holdshort help <command>, with a command of ${SUBCOMMANDS.join(", ")}, or a topic of ${HELP_TOPICS.join(", ")}.`,
      );
    }
    args.help = true;
    if (topic !== undefined) args.helpTopic = topic;
    return args;
  }
  const end = argv.indexOf("--");
  const options = argv.slice(start, end === -1 ? undefined : end);
  if (options.some((a) => a === "-h" || a === "--help")) {
    args.help = true;
    if (start === 1) args.helpTopic = args.command;
    return args;
  }

  // RR-35: `demo` replays a fixed recording, so only the output format can
  // vary; any other token is refused rather than silently ignored.
  if (args.command === "demo") demoArgs(argv.slice(start));

  let i = start;
  // Read the value for a space-separated value-flag. It must be followed by a
  // real value — not the end of argv (CC-24: `--instance` with nothing after),
  // and not another option (a leading `-`, or the `--` terminator). Without
  // this, `--only --format json` would silently swallow `--format` as the
  // only-list and drop `json` into positionals.
  const takeValue = (flag: string): string => {
    const next = argv[i + 1];
    if (next === undefined || next === "--" || next.startsWith("-")) {
      throw new UsageError(`Option ${flag} requires a value.`);
    }
    i += 1;
    return next;
  };
  // CLI-15: a value flag given twice (`--only a --only b`) used to be silently
  // last-wins, so a wrapper's default and a user's override could both look
  // applied. Only `--severity` and `--output` are repeatable by design.
  const seen = new Set<string>();
  const once = (flag: string): void => {
    if (seen.has(flag)) {
      throw new UsageError(`Option ${flag} was given more than once.`);
    }
    seen.add(flag);
  };
  // An explicit `--flag=` value must name a file; an empty one is a typo.
  const pathValue = (flag: string, value: string): string => {
    if (value.trim().length === 0) {
      throw new UsageError(`Option ${flag} needs a path after "=".`);
    }
    return value;
  };
  // A --only / --skip list must resolve to at least one check name. An empty or
  // whitespace-only value must error (CC-22), never silently widen `--only` to
  // the full suite or make `--skip` a no-op.
  const selection = (flag: string, value: string): string[] => {
    const items = splitCsv(value);
    if (items.length === 0) {
      throw new UsageError(
        `Option ${flag} needs at least one check name (got an empty list).`,
      );
    }
    return items;
  };

  for (; i < argv.length; i++) {
    const arg = argv[i];
    // CLI-15: `--` ends the options; every later token is a positional.
    if (arg === "--") {
      args.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg !== undefined) {
      const eq = /^(--[a-z-]+)=(.*)$/s.exec(arg);
      const flag = eq?.[1] ?? SHORT_FLAGS[arg] ?? arg;
      if (VALUE_FLAGS.has(flag)) once(flag);
      // An empty or whitespace-only value (`--concurrency ""`, `--instance=`)
      // is a typo, never "unset" (CLI-15).
      const value = eq ? eq[2] : argv[i + 1];
      if (NON_EMPTY_FLAGS.has(flag) && value?.trim().length === 0) {
        throw new UsageError(`Option ${flag} requires a non-empty value.`);
      }
    }
    switch (arg) {
      case "-v":
      case "--version":
        args.version = true;
        break;
      case "--json":
        args.format = "json";
        break;
      case "--all":
        args.all = true;
        break;
      case "--with-last-run":
        args.withLastRun = true;
        break;
      case "--allow-empty":
        args.allowEmpty = true;
        break;
      case "--allow-no-auth":
        args.allowNoAuth = true;
        break;
      case "--allow-insecure-http":
        args.allowInsecureHttp = true;
        break;
      case "--allow-config-code":
        args.allowConfigCode = true;
        break;
      case "--allow-stage-skip":
        args.allowStageSkip = true;
        break;
      case "--require-passing-runs":
        args.requirePassingRuns = true;
        break;
      case "--force":
        args.force = true;
        break;
      case "--out":
        args.out = takeValue(arg);
        break;
      case "--report":
        args.reportPath = takeValue(arg);
        break;
      case "--fail-on-new":
        args.failOnNew = true;
        break;
      case "--allow-different-instances":
        args.allowDifferentInstances = true;
        break;
      case "--write":
        args.write = true;
        break;
      case "--scope":
        args.scope = takeValue(arg);
        break;
      case "--update-set":
        args.updateSet = takeValue(arg);
        break;
      case "--ci":
        args.ci = parseInitCi(takeValue(arg));
        break;
      case "--auth":
        args.auth = parseInitAuth(takeValue(arg));
        break;
      case "--multi":
        args.multi = true;
        break;
      case "-y":
      case "--yes":
        args.yes = true;
        break;
      case "--check":
        args.check = true;
        break;
      case "--baseline":
        // CLI-14: the path needs the `=` form; a following token is never
        // taken as the path (it is the positional instance name).
        args.baseline = true;
        break;
      case "--severity": {
        const [name, level] = parseSeverityFlag(takeValue(arg));
        args.severity = { ...args.severity, [name]: level };
        break;
      }
      case "--write-baseline":
        args.writeBaseline = true;
        break;
      case "-i":
      case "--instance":
        args.instanceUrl = takeValue(arg);
        break;
      case "-e":
      case "--env":
        args.env = takeValue(arg);
        break;
      case "--config":
        args.configPath = takeValue(arg);
        break;
      case "--registry":
        args.registryPath = takeValue(arg);
        break;
      case "--only":
        args.only = selection("--only", takeValue(arg));
        break;
      case "--skip":
        args.skip = selection("--skip", takeValue(arg));
        break;
      case "--format":
        args.format = parseFormat(takeValue(arg));
        break;
      case "--max-age":
        args.maxAgeMs = parseDuration(takeValue(arg));
        break;
      case "--changed-since":
        args.changedSince = parseChangedSince(takeValue(arg));
        break;
      case "--timeout":
        args.timeoutMs = parseBudget(takeValue(arg), arg);
        break;
      case "--run-timeout":
        args.runTimeoutMs = parseBudget(takeValue(arg), arg);
        break;
      case "--no-cache":
        args.noCache = true;
        break;
      case "--plan":
        args.plan = true;
        break;
      case "--rerun-failed":
        args.rerunFailed = takeValue(arg);
        break;
      case "--max-requests":
        args.maxRequests = parseMaxRequests(takeValue(arg));
        break;
      case "--no-summary":
        args.noSummary = true;
        break;
      case "--controls":
        args.controlsPath = takeValue(arg);
        break;
      case "--output":
        args.outputs.push(outputArg(takeValue(arg), args.outputs));
        break;
      case "--timings":
        args.timings = true;
        break;
      case "--trace":
        args.tracePath = tracePathArg(takeValue(arg));
        break;
      case "--record":
        args.recordDir = dirArg("--record", takeValue(arg));
        break;
      case "--record-raw":
        args.recordRaw = true;
        break;
      case "--replay":
        args.replayDir = dirArg("--replay", takeValue(arg));
        break;
      case "--concurrency":
        args.concurrency = parseConcurrency(takeValue(arg), arg);
        break;
      case "--fail-on":
        args.failOn = parseFailOn(takeValue(arg), arg) ?? failOnMissing();
        break;
      case "--max-inflight":
        args.maxInFlight = parseRequestLimit(
          "maxInFlight",
          takeValue(arg),
          arg,
        );
        break;
      case "--rps":
        args.rps = parseRequestLimit("rps", takeValue(arg), arg);
        break;
      default:
        if (arg?.startsWith("--instance=")) {
          args.instanceUrl = arg.slice("--instance=".length);
        } else if (arg?.startsWith("--env=")) {
          args.env = arg.slice("--env=".length);
        } else if (arg?.startsWith("--config=")) {
          args.configPath = arg.slice("--config=".length);
        } else if (arg?.startsWith("--report=")) {
          args.reportPath = arg.slice("--report=".length);
        } else if (arg?.startsWith("--controls=")) {
          args.controlsPath = arg.slice("--controls=".length);
        } else if (arg?.startsWith("--registry=")) {
          args.registryPath = arg.slice("--registry=".length);
        } else if (arg?.startsWith("--only=")) {
          args.only = selection("--only", arg.slice("--only=".length));
        } else if (arg?.startsWith("--skip=")) {
          args.skip = selection("--skip", arg.slice("--skip=".length));
        } else if (arg?.startsWith("--format=")) {
          args.format = parseFormat(arg.slice("--format=".length));
        } else if (arg?.startsWith("--max-age=")) {
          args.maxAgeMs = parseDuration(arg.slice("--max-age=".length));
        } else if (arg?.startsWith("--changed-since=")) {
          args.changedSince = parseChangedSince(
            arg.slice("--changed-since=".length),
          );
        } else if (arg?.startsWith("--timeout=")) {
          args.timeoutMs = parseBudget(
            arg.slice("--timeout=".length),
            "--timeout",
          );
        } else if (arg?.startsWith("--run-timeout=")) {
          args.runTimeoutMs = parseBudget(
            arg.slice("--run-timeout=".length),
            "--run-timeout",
          );
        } else if (arg?.startsWith("--trace=")) {
          args.tracePath = tracePathArg(arg.slice("--trace=".length));
        } else if (arg?.startsWith("--record=")) {
          args.recordDir = dirArg("--record", arg.slice("--record=".length));
        } else if (arg?.startsWith("--replay=")) {
          args.replayDir = dirArg("--replay", arg.slice("--replay=".length));
        } else if (arg?.startsWith("--output=")) {
          args.outputs.push(
            outputArg(arg.slice("--output=".length), args.outputs),
          );
        } else if (arg?.startsWith("--fail-on=")) {
          args.failOn =
            parseFailOn(arg.slice("--fail-on=".length), "--fail-on") ??
            failOnMissing();
        } else if (arg?.startsWith("--concurrency=")) {
          args.concurrency = parseConcurrency(
            arg.slice("--concurrency=".length),
            "--concurrency",
          );
        } else if (arg?.startsWith("--max-inflight=")) {
          args.maxInFlight = parseRequestLimit(
            "maxInFlight",
            arg.slice("--max-inflight=".length),
            "--max-inflight",
          );
        } else if (arg?.startsWith("--rerun-failed=")) {
          args.rerunFailed = arg.slice("--rerun-failed=".length);
        } else if (arg?.startsWith("--max-requests=")) {
          args.maxRequests = parseMaxRequests(
            arg.slice("--max-requests=".length),
          );
        } else if (arg?.startsWith("--rps=")) {
          args.rps = parseRequestLimit(
            "rps",
            arg.slice("--rps=".length),
            "--rps",
          );
        } else if (arg?.startsWith("--severity=")) {
          const [name, level] = parseSeverityFlag(
            arg.slice("--severity=".length),
          );
          args.severity = { ...args.severity, [name]: level };
        } else if (arg?.startsWith("--scope=")) {
          args.scope = arg.slice("--scope=".length);
        } else if (arg?.startsWith("--update-set=")) {
          args.updateSet = arg.slice("--update-set=".length);
        } else if (arg?.startsWith("--ci=")) {
          args.ci = parseInitCi(arg.slice("--ci=".length));
        } else if (arg?.startsWith("--auth=")) {
          args.auth = parseInitAuth(arg.slice("--auth=".length));
        } else if (arg?.startsWith("--baseline=")) {
          args.baseline = pathValue(
            "--baseline",
            arg.slice("--baseline=".length),
          );
        } else if (arg?.startsWith("--write-baseline=")) {
          args.writeBaseline = pathValue(
            "--write-baseline",
            arg.slice("--write-baseline=".length),
          );
        } else if (arg !== undefined && arg.startsWith("-")) {
          // CC-23: an unrecognised option is a hard usage error, not a silently
          // dropped token that could narrow or widen the run unexpectedly.
          throw new UsageError(
            `Unknown option "${arg}".${optionHint(arg, args.command)}`,
          );
        } else if (arg !== undefined) {
          args.positionals.push(arg);
        }
        break;
    }
  }
  if (args.baseline !== undefined && args.writeBaseline !== undefined) {
    throw new UsageError(
      "--baseline and --write-baseline cannot be combined; choose one (apply an existing baseline, or record a new one).",
    );
  }
  if (args.changedSince !== undefined && args.writeBaseline !== undefined) {
    throw new UsageError(
      "--changed-since and --write-baseline cannot be combined: an incremental run would record a partial baseline.",
    );
  }
  // DX-4: a bare host gets https://; any other malformed value is exit 2.
  if (args.instanceUrl?.trim()) {
    const { url, note } = normaliseInstanceUrl(args.instanceUrl, "--instance");
    args.instanceUrl = url;
    if (note) process.stderr.write(`holdshort: note: ${note}\n`);
  }
  return args;
}

/** `demo` takes `--format pretty|json` / `--json` and nothing else. */
function demoArgs(rest: readonly string[]): void {
  for (let j = 0; j < rest.length; j++) {
    const token = rest[j] ?? "";
    if (token === "--json" || token.startsWith("--format=")) continue;
    if (token === "--format" && j + 1 < rest.length) {
      j += 1;
      continue;
    }
    if (token === "--format") continue; // takeValue reports the missing value
    throw new UsageError(
      `demo takes only --format pretty|json (or --json), got "${token}". It needs no instance, config or credentials.`,
    );
  }
}

/**
 * `init` (F-X-13): scaffold the config, an optional registry, a CI pipeline
 * and `.gitignore` entries. Prompts only on a TTY without `--yes`; never
 * writes credentials, only prints the env names to set.
 */
async function commandInit(args: ParsedArgs, cwd: string): Promise<void> {
  if (args.positionals.length > 0) {
    throw new UsageError(
      `init takes no positional arguments, got: ${args.positionals.join(", ")}.`,
    );
  }
  const defaults: InitAnswers = {
    ...(args.instanceUrl !== undefined
      ? { instanceUrl: args.instanceUrl }
      : {}),
    ...(args.scope !== undefined ? { scope: args.scope } : {}),
    auth: args.auth ?? "basic",
    multi: args.multi,
    ci: args.ci ?? "none",
  };
  const interactive = process.stdin.isTTY === true && !args.yes;
  const answers = normaliseAnswers(
    interactive
      ? await promptInit(defaults, {
          input: process.stdin,
          output: process.stderr,
        })
      : defaults,
  );
  const result = applyInit(cwd, planInit(answers, readVersion()), {
    force: args.force,
  });
  const lines = [
    ...result.created.map((path) => `Created ${path}`),
    ...result.overwritten.map((path) => `Overwrote ${path}`),
    ...result.appended.map((path) => `Updated ${path}`),
    "",
    "Set these in your shell, .env (git-ignored) or CI secrets:",
    ...envHints(answers).map((hint) => `  ${hint}`),
    "",
    "Next:",
    // DX-15: with no scope most checks skip with a warning; say so up front.
    ...(answers.scope
      ? []
      : [
          `  Set your app scope (most checks skip without one): add "scope": "x_your_app" to ${answers.multi ? `${PREFLIGHT_DIR}/${REGISTRY_BASENAME}` : INIT_CONFIG_FILE}, or set SNPF_SCOPE.`,
        ]),
    "  holdshort config validate",
    `  holdshort doctor${answers.multi ? ` ${MULTI_INSTANCE}` : ""}`,
    `  holdshort run${answers.multi ? ` ${MULTI_INSTANCE}` : ""}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  if (!args.check) return;
  // F-X-13 / F-X-15: `--check` runs doctor against what was just written.
  process.stdout.write("\nholdshort doctor\n");
  const run = await doctorRun(
    { ...args, instanceUrl: undefined, configPath: undefined },
    cwd,
    answers.multi ? MULTI_INSTANCE : undefined,
  );
  process.stdout.write(render(run.report, "pretty", run.name));
  if (!run.report.ok) process.exitCode = 1;
}

/** One doctor report and what it ran against. */
interface DoctorRun {
  report: PreflightReport;
  checks: Check[];
  name?: string;
  url?: string;
}

/**
 * Run the doctor rows (F-X-15) against one instance: a registry instance when
 * `name` is given, else the single-instance URL from `--instance`, the config
 * file or `SNPF_INSTANCE`. Read-only; the selection (`--only` / `--skip`, else
 * the config's `select`) decides which tables the access row probes.
 */
async function doctorRun(
  args: ParsedArgs,
  cwd: string,
  name: string | undefined,
): Promise<DoctorRun> {
  let target: RunTarget = {};
  if (name !== undefined) {
    const registry = await loadRegistry(cwd, args.registryPath);
    if (!registry) {
      throw new UsageError(
        `No registry found; cannot resolve instance "${name}". ${NO_REGISTRY_HINT} Or pass --instance <url>.`,
      );
    }
    if (args.instanceUrl) {
      throw new UsageError(
        `--instance conflicts with the registry instance "${name}"; pass one or the other.`,
      );
    }
    const inst = resolveInstance(registry, name);
    target = {
      name,
      instanceUrl: inst.url,
      envPrefix: inst.envPrefix,
      scope: inst.scope,
    };
  }
  const loaded = await loadConfig(cwd, {
    configPath: args.configPath,
    envPrefix: target.envPrefix,
    onWarning: warnConfigOnce,
    ...configCodeOpt(args),
  });
  const instanceUrl =
    args.instanceUrl ?? target.instanceUrl ?? loaded.config.instanceUrl;
  let instanceSource: InstanceSource | undefined;
  if (args.instanceUrl) instanceSource = "flag";
  else if (target.instanceUrl) instanceSource = "registry";
  else if (loaded.config.instanceUrl) {
    // loadConfig reports whether the file or SNPF_INSTANCE supplied it (F-X-8).
    instanceSource = loaded.sources.instanceUrl === "env" ? "env" : "config";
  }
  assertCredentialTarget(loaded, instanceUrl, {
    registry: instanceSource === "registry",
    envPrefix: target.envPrefix,
  });
  const selection = {
    only: args.only ?? loaded.config.select?.only,
    skip: args.skip ?? loaded.config.select?.skip,
  };
  assertKnownSelection(selection, { only: !args.only, skip: !args.skip });
  const selected = selectChecks(defaultChecks, selection);
  const clientConfig: InternalClientConfig = {
    instanceUrl: instanceUrl ?? "https://invalid.invalid",
    ...(loaded.auth ? { auth: loaded.auth } : {}),
    ...(loaded.tls ? { tls: loaded.tls } : {}),
    ...(loaded.config.proxy ? { proxy: loaded.config.proxy } : {}),
    ...(loaded.config.noProxy ? { noProxy: loaded.config.noProxy } : {}),
    env: loaded.env,
    ...requestLimits(args, loaded.limits),
    cache: false,
  };
  const ctx: PreflightContext = {
    instanceUrl,
    auth: loaded.auth,
    tls: loaded.tls,
    http: buildClient(clientConfig, args, loaded),
    scope: target.scope ?? loaded.config.scope,
    instance: target.name,
  };
  const checks = doctorChecks({
    selected,
    version: readVersion(),
    ...(instanceSource ? { instanceSource } : {}),
    ...(loaded.configPath ? { configPath: loaded.configPath } : {}),
    configBases: loaded.configFiles.slice(0, -1).map((file) => file.path),
    ...(target.name ? { instance: target.name } : {}),
    ...(target.envPrefix ? { envPrefix: target.envPrefix } : {}),
    ...(loaded.credentialCommands
      ? { credentialCommands: loaded.credentialCommands }
      : {}),
    ...(loaded.config.proxy ? { proxy: loaded.config.proxy } : {}),
    ...(loaded.config.noProxy ? { noProxy: loaded.config.noProxy } : {}),
    env: loaded.env,
  });
  const report = await runPreflight(ctx, checks, {
    signal: interrupt.signal,
    concurrency: DEFAULT_CONCURRENCY,
  });
  return {
    report,
    checks,
    ...(target.name ? { name: target.name } : {}),
    ...(instanceUrl ? { url: instanceUrl } : {}),
  };
}

/** `doctor [env]` (F-X-15): readiness report; exit 1 when a row fails. */
async function commandDoctor(args: ParsedArgs, cwd: string): Promise<void> {
  if (args.all) {
    throw new UsageError(
      "doctor checks one instance; drop --all and name the instance.",
    );
  }
  const name = singleInstanceName(
    "doctor",
    args,
    "Run doctor once per instance.",
  );
  const run = await doctorRun(args, cwd, name);
  process.stdout.write(
    render(run.report, args.format, run.name, run.checks, run.url),
  );
  if (!run.report.ok) process.exitCode = 1;
}

/**
 * The package version, read from package.json at runtime (relative to the built
 * module) so `--version` never drifts from what npm shipped. Falls back to
 * "unknown" if the file cannot be read/parsed — a version flag must never crash.
 */
function readVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(fileURLToPath(pkgUrl), "utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

const STATUS_ICON: Record<CheckStatus, string> = {
  pass: "✓",
  warn: "!",
  fail: "✗",
  error: "E",
};

/**
 * The checks from `pool` that produced at least one of `reports`' results —
 * what actually ran after `--only` / `--skip` / policy selection.
 */
function ranChecks(
  pool: readonly Check[],
  reports: readonly PreflightReport[],
): Check[] {
  const names = new Set(reports.flatMap((r) => r.results.map((x) => x.name)));
  return pool.filter((c) => names.has(c.name));
}

/** The JSON envelope for the given runs, stamped with this tool's version. */
function renderJson(runs: readonly ReportRun[]): string {
  // SNPF_SEAL_KEY (real environment only): sign each sealed run.
  const sealKey = sealKeyFrom(process.env);
  return formatJson(
    toEnvelope(runs, {
      version: readVersion(),
      ...(sealKey !== undefined ? { sealKey } : {}),
    }),
  );
}

/**
 * Render one report in the requested format to a string. `instance` names the
 * target in formats that show it (markdown, github, azure, gitlab, sonar,
 * json); the others ignore it. `checks` are the checks that ran; markdown
 * uses them for remediation hints. `url` is the instance URL the json
 * envelope records (origin only).
 */
function render(
  report: PreflightReport,
  format: OutputFormat,
  instance?: string,
  checks?: readonly Check[],
  url?: string,
  timings?: RunTimings,
  failOn?: FailOn,
  controls?: ControlMapping,
): string {
  // RR-70: JUnit, SARIF and annotations render a warn that gated the exit
  // (`--fail-on warn`) as a failure.
  const opts = failOn !== undefined ? { failOn } : undefined;
  switch (format) {
    case "markdown":
      return formatMarkdown(report, instance, {
        ...(checks ? { checks } : {}),
        ...(controls ? { controls } : {}),
      });
    case "html":
      return formatHtml(report, {
        ...htmlOptions(checks, controls),
        ...(instance !== undefined ? { instance } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(failOn !== undefined ? { failOn } : {}),
      });
    case "github":
      return formatGitHubAnnotations(report, instance, opts);
    case "azure":
      return formatAzureLogIssues(report, instance, opts);
    case "gitlab":
      return formatGitLabCodeQuality(report, instance, anchored(opts));
    case "sonar":
      return formatSonarIssues(report, instance, anchored(opts));
    case "release":
      // `run` renders the release format with its content (runTargets);
      // every other command refuses the format as a usage error.
      return formatRelease({
        report,
        ...(instance !== undefined ? { name: instance } : {}),
        unread: "this command reads no release",
        ...(failOn !== undefined ? { failOn } : {}),
      });
    case "release-json":
      // As for `release`: only `run` renders it, with the content it read.
      return renderReleaseJson(
        [
          {
            report,
            ...(instance !== undefined ? { name: instance } : {}),
            unread: "this command reads no release",
            ...(failOn !== undefined ? { failOn } : {}),
          },
        ],
        undefined,
      );
    case "json":
      return renderJson([
        {
          ...(instance !== undefined ? { instance } : {}),
          ...(url !== undefined ? { url } : {}),
          report,
          ...(timings !== undefined ? { timings } : {}),
        },
      ]);
    case "junit":
      return formatJUnit(report, opts);
    case "sarif":
      return formatSarif(report, undefined, opts);
    default: {
      // N-29: a partial run says so before and after the rows.
      const note = partialNote(report);
      const lines =
        note === undefined ? [] : [`${STATUS_ICON.warn} ${note}`, ""];
      // RR-32: same-input skips fold into one line naming the fix once.
      lines.push(
        ...prettyResultLines(
          report.results,
          (r) => `${STATUS_ICON[r.status]} ${r.name}: ${r.message}`,
          STATUS_ICON.warn,
        ),
      );
      const { pass, warn, fail } = report.summary;
      lines.push("");
      lines.push(
        `${pass} passed, ${warn} warnings, ${fail} failed${errorTail(report.summary)}${note === undefined ? "" : " (partial run, not the gate's verdict)"}`,
      );
      const covered = coverageLine(report.coverage);
      if (covered) {
        lines.push(
          report.coverage?.complete
            ? covered
            : `${STATUS_ICON.warn} ${covered}`,
        );
      }
      return `${lines.join("\n")}\n`;
    }
  }
}

/**
 * What every html report of one invocation shares: the tool version, the
 * time it was written (as the json envelope's `generatedAt`), the checks
 * that ran and the control mapping.
 */
function htmlOptions(
  checks: readonly Check[] | undefined,
  controls: ControlMapping | undefined,
): HtmlOptions {
  return {
    version: readVersion(),
    generatedAt: new Date().toISOString(),
    ...(checks ? { checks } : {}),
    ...(controls ? { controls } : {}),
  };
}

/**
 * `SNPF_REPORT_PATH` from the real environment: the repository-relative file
 * gitlab and sonar issues are anchored to (N-28), or `undefined` for the
 * default. A bad value is a usage error naming the variable.
 */
function reportPath(): string | undefined {
  const raw = process.env.SNPF_REPORT_PATH;
  if (raw === undefined || raw.trim() === "") return undefined;
  const problem = reportPathProblem(raw);
  if (problem) throw new UsageError(`SNPF_REPORT_PATH ${problem}.`);
  return raw;
}

/** Reporter options plus the gitlab / sonar anchor path. */
function anchored(
  opts: { failOn?: FailOn } | undefined,
): AnchoredReportOptions | undefined {
  const path = reportPath();
  return path === undefined ? opts : { ...opts, path };
}

/** One instance's report, tagged with the instance name (for `--all`). */
interface NamedReport {
  name: string;
  report: PreflightReport;
  /** The instance URL the run targeted, when one was resolved. */
  url?: string;
  /** `--timings` counts for this instance's run. */
  timings?: RunTimings;
  /** This instance's `--fail-on` threshold (RR-70). */
  failOn?: FailOn;
}

/** A parsed SARIF log — enough shape to merge runs across instances. */
interface SarifLog {
  version: string;
  $schema?: string;
  runs: Record<string, unknown>[];
}

/**
 * Merge per-instance SARIF logs into ONE valid SARIF document: one `run` per
 * instance (each tagged via `automationDetails.id` so a consumer can tell them
 * apart), under a single top-level log. Replaces the previous behaviour of
 * concatenating whole documents, which produced unparseable output.
 */
function renderSarifAll(reports: NamedReport[]): string {
  const runs: Record<string, unknown>[] = [];
  let version = "2.1.0";
  let schema: string | undefined;
  for (const r of reports) {
    const log = JSON.parse(
      formatSarif(
        r.report,
        undefined,
        r.failOn !== undefined ? { failOn: r.failOn } : undefined,
      ),
    ) as SarifLog;
    version = log.version;
    schema = log.$schema;
    for (const run of log.runs) {
      runs.push({ ...run, automationDetails: { id: r.name } });
    }
  }
  const merged: SarifLog = {
    version,
    ...(schema ? { $schema: schema } : {}),
    runs,
  };
  return `${JSON.stringify(merged, null, 2)}\n`;
}

/** Render an aggregate `--all` result across instances. */
function renderAll(
  reports: NamedReport[],
  format: OutputFormat,
  checks?: readonly Check[],
  controls?: ControlMapping,
): string {
  const ok = reports.every((r) => r.report.ok);
  if (format === "json") {
    return renderJson(
      reports.map((r) => ({
        instance: r.name,
        ...(r.url !== undefined ? { url: r.url } : {}),
        report: r.report,
        ...(r.timings !== undefined ? { timings: r.timings } : {}),
      })),
    );
  }
  if (format === "pretty") {
    const blocks = reports.map(
      (r) => `== ${r.name} ==\n${render(r.report, "pretty").trimEnd()}`,
    );
    const failed = reports.filter((r) => !r.report.ok).map((r) => r.name);
    const partial = reports
      .filter((r) => isPartial(r.report))
      .map((r) => r.name);
    const partialTail =
      partial.length > 0
        ? ` Partial run on: ${partial.join(", ")} (not the gate's verdict).`
        : "";
    const rollup = ok
      ? `All ${reports.length} instance(s) passed.${partialTail}`
      : `Failed on: ${failed.join(", ")}${partialTail ? `.${partialTail}` : ""}`;
    return `${blocks.join("\n\n")}\n\n${rollup}\n`;
  }
  if (format === "markdown") {
    // One Markdown document: a roll-up line, then a block per instance.
    return formatMarkdownAll(reports, {
      ...(checks ? { checks } : {}),
      ...(controls ? { controls } : {}),
    });
  }
  if (format === "html") {
    // One HTML document: an overall verdict, then a section per instance.
    return formatHtmlAll(reports, htmlOptions(checks, controls));
  }
  if (format === "github") {
    // Every instance's annotations, then a summary line per instance.
    return formatGitHubAnnotationsAll(reports);
  }
  if (format === "azure") {
    // Every instance's logging commands, then a summary line per instance.
    return formatAzureLogIssuesAll(reports);
  }
  if (format === "gitlab") {
    // One Code Quality array across instances.
    return formatGitLabCodeQualityAll(reports, anchored(undefined));
  }
  if (format === "sonar") {
    // One generic issue import document across instances.
    return formatSonarIssuesAll(reports, anchored(undefined));
  }
  if (format === "junit") {
    // One JUnit document: a <testsuite> per instance inside one <testsuites>.
    return formatJUnitSuites(reports);
  }
  // sarif — one SARIF log, one run per instance (see renderSarifAll).
  return renderSarifAll(reports);
}

/** A single instance to run checks against. */
interface RunTarget {
  /** Registry name (`dev`…), or `undefined` for the single-instance path. */
  name?: string;
  instanceUrl?: string;
  envPrefix?: string;
  scope?: string;
}

/**
 * The one instance name a command was given, via `--env` or a lone positional.
 *
 * Both silent-drop shapes are refused here rather than at each call site: a
 * second positional (`sync dev prod` read only `dev`), and a positional that
 * contradicts an explicit `--env` (`--env dev prod` read only `dev`). Either way
 * the command answered a narrower question than the operator typed and exited 0
 * — which reads as every named instance having passed. `hint` completes the
 * sentence "…run one at a time" with whatever the command offers instead.
 */
function singleInstanceName(
  command: string,
  args: ParsedArgs,
  hint: string,
): string | undefined {
  if (args.positionals.length > 1) {
    throw new UsageError(
      `${command} takes at most one instance name, but got ${
        args.positionals.length
      }: ${args.positionals.join(", ")}. ${hint}`,
    );
  }
  const positional = args.positionals[0];
  if (
    args.env !== undefined &&
    positional !== undefined &&
    positional !== args.env
  ) {
    throw new UsageError(
      `${command} got two different instance names: --env "${args.env}" and "${positional}". Pass one or the other.`,
    );
  }
  return args.env ?? positional;
}

/**
 * DX-11: a bare first word that is no registry instance but is close to a
 * subcommand (`docter`) is a typo of the command, not an instance name. An
 * instance the registry does hold always wins, so `snpf dev` still runs dev.
 */
function assertNotCommandTypo(
  args: ParsedArgs,
  env: string,
  registry: InstanceRegistry | undefined,
): void {
  if (args.env !== undefined || args.positionals[0] !== env) return;
  if (registry && instanceNames(registry).includes(env)) return;
  // Short words are common instance names (`dev`, `test`, `int`): for them
  // only a prefix of a command counts, never an edit distance.
  const word = env.toLowerCase();
  const near = closestNames(env, SUBCOMMANDS).filter(
    (c) => word.length >= 5 || c.startsWith(word),
  );
  if (near.length === 0) return;
  throw new UsageError(
    `Unknown command "${env}". Did you mean: ${near.join(", ")}? Commands: ${SUBCOMMANDS.join(", ")}. To name an instance, add it to the registry or use --env ${env}.`,
  );
}

/**
 * RC-3: the `Did you mean` tail for a bare first word that resolves to no
 * instance — no registry, or a registry without that name. Such a word cannot
 * run anything, so even a short one (`dmeo`, `lst`) may be a command typo; the
 * suggestion only adds to the error, it never changes what runs.
 */
function commandHint(
  args: ParsedArgs,
  env: string,
  registry: InstanceRegistry | undefined,
): string {
  if (args.env !== undefined || args.positionals[0] !== env) return "";
  if (registry && instanceNames(registry).includes(env)) return "";
  // A short word stays a likely instance name (`dev` is not `demo`): only one
  // edit or a swap of letters (`lst`, `dmeo`) counts as a command typo.
  const word = env.toLowerCase();
  const sorted = (w: string): string => [...w].sort().join("");
  const near = closestNames(env, SUBCOMMANDS).filter(
    (c) =>
      word.length >= 5 ||
      editDistance(word, c) <= 1 ||
      sorted(word) === sorted(c),
  );
  return near.length > 0 ? ` Did you mean: ${near.join(", ")}?` : "";
}

/** `Did you mean` text for an unknown option, or "" when nothing is close. */
function optionHint(arg: string, command: Subcommand): string {
  const name = arg.split("=", 1)[0] ?? arg;
  const own = closestNames(name, longFlags(command));
  const near = own.length > 0 ? own : closestNames(name, longFlags());
  return near.length > 0 ? ` Did you mean: ${near.join(", ")}?` : "";
}

/** Resolve which instance(s) a `run` targets from args + registry. */
function resolveRunTargets(
  args: ParsedArgs,
  registry: InstanceRegistry | undefined,
): RunTarget[] {
  if (args.all) {
    // `--all` outranks a named instance, so naming one alongside it meant the
    // name was silently dropped — the opposite of what the operator typed.
    const named = args.positionals[0] ?? args.env;
    if (named) {
      throw new UsageError(
        `--all cannot be combined with an instance name ("${named}"); --all already checks every instance in the registry.`,
      );
    }
    if (!registry) {
      throw new UsageError(
        `--all needs a registry and there is none. ${NO_REGISTRY_HINT} Or drop --all.`,
      );
    }
    if (args.instanceUrl) {
      // One URL cannot stand in for every registry instance: the run would
      // check a single target while labelling the results dev/staging/prod.
      throw new UsageError(
        "--instance cannot be combined with --all; --all takes each instance's URL from the registry.",
      );
    }
    const names = instanceNames(registry);
    if (names.length === 0) {
      // An empty registry means `--all` verified nothing; a pre-deployment gate
      // must never report a vacuous "All 0 instance(s) passed."
      throw new UsageError(
        '--all matched no instances: the registry\'s "instances" map is empty. Add an instance or drop --all.',
      );
    }
    return names.map((name) => {
      const inst = resolveInstance(registry, name);
      return {
        name,
        instanceUrl: inst.url,
        envPrefix: inst.envPrefix,
        scope: inst.scope,
      };
    });
  }

  const env = singleInstanceName(
    "run",
    args,
    "Use --all to check every instance, or run one at a time.",
  );
  if (env) {
    assertNotCommandTypo(args, env, registry);
    const hint = commandHint(args, env, registry);
    if (!registry) {
      throw new UsageError(
        `No registry found; cannot resolve instance "${env}". ${NO_REGISTRY_HINT} Or pass --instance <url>.${hint}`,
      );
    }
    if (hint) {
      const known = instanceNames(registry).join(", ") || "(none)";
      throw new UsageError(
        `Unknown instance "${env}". Known instances: ${known}.${hint}`,
      );
    }
    if (args.instanceUrl) {
      throw new UsageError(
        `--instance conflicts with the registry instance "${env}"; pass one or the other.`,
      );
    }
    const inst = resolveInstance(registry, env);
    return [
      {
        name: env,
        instanceUrl: inst.url,
        envPrefix: inst.envPrefix,
        scope: inst.scope,
      },
    ];
  }

  // Single-instance path (backward compatible): URL from --instance / config.
  return [{ instanceUrl: args.instanceUrl }];
}

/** One instance's report plus the URL it ran against. */
interface InstanceRun {
  report: PreflightReport;
  url?: string;
  /** `--timings` counts for the run. */
  timings?: RunTimings;
  /** Set when the run was replayed from a recording. */
  replay?: ReplayInfo;
  /** The `--fail-on` threshold the run's `ok` was decided with. */
  failOn: FailOn;
  /**
   * N-24: the release content, read only when the release format is
   * requested; `undefined` otherwise or when the run named no release.
   */
  release?: ReleaseContent;
  /** N-24: why no release content exists at all (the run stopped). */
  releaseUnread?: string;
}

/** `--fail-on` given a blank value. */
function failOnMissing(): never {
  throw new UsageError('--fail-on needs "fail" or "warn".');
}

/** A `--record` / `--replay` value: a non-empty directory. */
function dirArg(flag: string, value: string): string {
  if (value.trim() === "") {
    throw new UsageError(`${flag} needs a directory.`);
  }
  return value;
}

/** Read a `--replay` recording's index; a bad one is a usage error. */
function openRecording(dir: string, shown: string): ReplayInfo {
  try {
    return { dir: shown, recordedAt: readRecording(dir).recordedAt };
  } catch (err) {
    if (err instanceof RecordingError) throw new UsageError(err.message);
    throw err;
  }
}

/**
 * Start a `--record` recorder. On the first recording into a directory inside
 * a git work tree that git does not ignore, warn and print a `.gitignore`
 * line: a recording is meant to be reviewed before it is committed.
 */
function startRecording(
  dir: string,
  instanceUrl: string | undefined,
  raw: boolean,
): Recorder {
  let origin: string;
  try {
    origin = new URL(instanceUrl ?? "").origin;
  } catch {
    throw new UsageError(
      "--record needs the instance URL (--instance, SNPF_INSTANCE or instanceUrl in the config file).",
    );
  }
  const fresh = !existsSync(indexPath(dir));
  let recorder: Recorder;
  try {
    recorder = createRecorder({ dir, origin, raw });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new UsageError(`Cannot write the recording ${dir}: ${detail}`);
  }
  if (raw) {
    process.stderr.write(
      "Warning: --record-raw keeps user and group names and emails in the recording; secrets are still redacted.\n",
    );
  }
  if (fresh) warnIfCommittable(dir);
  return recorder;
}

/** The `.gitignore` warning of {@link startRecording}; silent without git. */
function warnIfCommittable(dir: string): void {
  const git = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  let top: string;
  try {
    top = git(["rev-parse", "--show-toplevel"]);
  } catch {
    return;
  }
  const rel = relative(realpathSync(top), realpathSync(dir));
  if (rel === "" || rel.startsWith("..")) return;
  const line = `/${rel.split("\\").join("/")}/`;
  try {
    git(["-C", top, "check-ignore", "-q", `${rel}/`]);
    return;
  } catch {
    // Not ignored: warn below.
  }
  process.stderr.write(
    `Warning: the recording ${dir} is inside a git work tree and not ignored. Review it before committing it, or ignore it with this .gitignore line:\n  ${line}\n`,
  );
}

/**
 * Note a replayed run in the rendered report: a first line in the text
 * formats (and azure), a notice in github, an XML comment in junit, a
 * `replay` object on each run in json and sarif, and a leading note issue in
 * gitlab and sonar.
 */
function withReplayNote(
  out: string,
  format: OutputFormat,
  replay: ReplayInfo | undefined,
): string {
  if (!replay) return out;
  const note = `Replayed from ${replay.dir} recorded ${replay.recordedAt}`;
  switch (format) {
    case "json": {
      const envelope = JSON.parse(out) as ReportEnvelope;
      for (const run of envelope.runs) run.replay = replay;
      return formatJson(envelope);
    }
    case "sarif": {
      const log = JSON.parse(out) as SarifLog;
      for (const run of log.runs) {
        const properties = (run.properties ?? {}) as Record<string, unknown>;
        run.properties = { ...properties, replay };
      }
      return `${JSON.stringify(log, null, 2)}\n`;
    }
    case "junit": {
      const comment = `<!-- ${note.replace(/-{2,}/g, "-")} -->\n`;
      const declaration = /^<\?xml[^>]*\?>\n/.exec(out);
      return declaration
        ? `${declaration[0]}${comment}${out.slice(declaration[0].length)}`
        : `${comment}${out}`;
    }
    case "github":
      return `::notice::${note.replace(/%/g, "%25").replace(/\r?\n/g, " ")}\n${out}`;
    case "azure":
      return `${sanitizeText(note)}\n${out}`;
    case "gitlab":
      return withCodeQualityNote(out, note, reportPath());
    case "sonar":
      return withSonarNote(out, note, reportPath());
    case "html":
      return withHtmlNote(out, note);
    case "markdown":
    case "release":
      return `> ${note}\n\n${out}`;
    case "release-json":
      // The document carries a `replay` object on each run itself.
      return out;
    default:
      return `${note}\n\n${out}`;
  }
}

/** A `--trace` value: a non-empty path. */
function tracePathArg(value: string): string {
  if (value.trim() === "") {
    throw new UsageError("--trace needs a file path.");
  }
  return value;
}

/** The `--trace` file a `run` writes to, shared by every instance it runs. */
interface TraceSink {
  path?: string;
  fd?: number;
  tracer?: Tracer;
  /** Events seen before the run starts, written right after `run.start`. */
  held?: string[];
}

/**
 * Where the trace goes (CFG-1): `--trace` wins; otherwise `SNPF_TRACE` from
 * the real environment only. A `.env` file is repository content, so its
 * `SNPF_TRACE` is ignored (with a warning) rather than letting a pull request
 * choose a file the run truncates. An environment path must stay inside
 * `cwd` (symlinked directories resolved); only the explicit flag may point
 * elsewhere. Returns an absolute path, or `undefined` for no trace.
 */
function tracePathFor(
  args: ParsedArgs,
  cwd: string,
  loadedEnv: NodeJS.ProcessEnv,
): string | undefined {
  if (args.tracePath !== undefined) return resolve(cwd, args.tracePath);
  const fromEnv = process.env.SNPF_TRACE?.trim();
  if (!fromEnv) {
    if (loadedEnv.SNPF_TRACE?.trim()) {
      warnConfigOnce(
        "SNPF_TRACE in .env is ignored; set it in the environment or pass --trace.",
      );
    }
    return undefined;
  }
  const path = resolve(cwd, fromEnv);
  let inside: boolean;
  try {
    const rel = relative(
      realpathSync(cwd),
      resolve(realpathSync(dirname(path)), basename(path)),
    );
    inside =
      rel !== "" &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel);
  } catch {
    inside = false;
  }
  if (!inside) {
    throw new UsageError(
      `SNPF_TRACE must name a file inside the working directory (got ${fromEnv}); ` +
        `pass --trace <path> to write a trace elsewhere.`,
    );
  }
  return path;
}

/**
 * Open the trace file once: created (or truncated) with mode 0600, and
 * re-chmodded in case it already existed with a wider mode. A symbolic link
 * at the path is refused (`O_NOFOLLOW`, CFG-1), so a link shipped in the
 * repository cannot redirect the write.
 */
function openTrace(sink: TraceSink, path: string): Tracer {
  if (sink.tracer) return sink.tracer;
  // Windows has no `O_NOFOLLOW`, so the open below would follow a link there:
  // check the path first. On POSIX the open itself refuses it, race-free.
  if (constants.O_NOFOLLOW === undefined && isSymbolicLink(path)) {
    throw new UsageError(
      `Cannot write the trace file ${path}: it is a symbolic link`,
    );
  }
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_TRUNC |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fchmodSync(fd, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const detail =
      code === "ELOOP"
        ? "it is a symbolic link"
        : err instanceof Error
          ? err.message
          : String(err);
    throw new UsageError(`Cannot write the trace file ${path}: ${detail}`);
  }
  sink.path = path;
  sink.fd = fd;
  sink.tracer = createTracer((line) => {
    if (!sink.held) {
      writeSync(fd, line);
    } else if (line.startsWith('{"type":"run.start"')) {
      writeSync(fd, line);
      releaseHeld(sink);
    } else {
      sink.held.push(line);
    }
  });
  return sink.tracer;
}

/** Whether `path` is itself a symbolic link (a missing path is not). */
function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Write the held events; also on close, when no run ever started. */
function releaseHeld(sink: TraceSink): void {
  const held = sink.held ?? [];
  sink.held = undefined;
  if (sink.fd === undefined) return;
  for (const line of held) writeSync(sink.fd, line);
}

function closeTrace(sink: TraceSink): void {
  releaseHeld(sink);
  sink.tracer?.close();
  if (sink.fd !== undefined) closeSync(sink.fd);
  sink.tracer = undefined;
  sink.fd = undefined;
}

/** The host name of an instance URL, for the trace (no scheme or path). */
function instanceHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** Run the check suite against one resolved instance. */
/** Config warnings already printed (an `--all` run loads the file per instance). */
const warnedConfigIssues = new Set<string>();

/** Print a config warning once per run (an `--all` run loads per instance). */
function warnConfigOnce(line: string): void {
  if (warnedConfigIssues.has(line)) return;
  warnedConfigIssues.add(line);
  process.stderr.write(`holdshort: config warning: ${line}\n`);
}

/**
 * Print config-schema problems (unknown option keys, wrong types) as warnings.
 * In 1.x they never fail the run: checks keep their own warn rows for bad
 * values. `config validate` reports the same problems as an error.
 */
function warnConfigIssues(loaded: LoadedConfig): void {
  const known = [...defaultChecks, testDrift];
  const bases = loaded.configFiles.slice(0, -1);
  // `extends`: each base's problems are named with its path; the config
  // file's own (or, with no base, the resolved config's) stay as they were.
  for (const base of bases) {
    for (const issue of validateConfig(base.config, known)) {
      warnConfigOnce(`${base.path}: ${describeIssue(issue)}`);
    }
  }
  const own =
    bases.length > 0 ? loaded.configFiles.at(-1)?.config : loaded.config;
  for (const issue of validateConfig(own, known)) {
    warnConfigOnce(describeIssue(issue));
  }
}

/**
 * Every check name the CLI knows: the default suite plus `test-drift` (the
 * promote gate run by `drift`). One set for the severity policy, per-check
 * options and the `--only` / `--skip` / `select` lists (DEV-9).
 */
function knownCheckNames(): string[] {
  return [...defaultChecks, testDrift].map((c) => c.name);
}

/**
 * Refuse `--only` / `--skip` (or the config's `select.only` / `select.skip`)
 * naming a check that does not exist: a typo would otherwise drop a gate with
 * no signal. Exit 2 with the nearest names and a pointer to `list`.
 */
function assertKnownSelection(
  select: { only?: readonly string[]; skip?: readonly string[] },
  fromConfig: { only: boolean; skip: boolean },
): void {
  const known = knownCheckNames();
  for (const key of ["only", "skip"] as const) {
    const unknown = (select[key] ?? []).filter((n) => !known.includes(n));
    if (unknown.length === 0) continue;
    const label = fromConfig[key] ? `Config select.${key}` : `--${key}`;
    const hints = unknown
      .map((n) => ({ n, s: closestNames(n, known) }))
      .filter(({ s }) => s.length > 0)
      .map(({ n, s }) => `"${n}" → ${s.join(", ")}`);
    const hint = hints.length > 0 ? ` Did you mean: ${hints.join("; ")}?` : "";
    throw new UsageError(
      `${label} names unknown check(s): ${unknown.join(", ")}. Run "holdshort list".${hint}`,
    );
  }
}

/**
 * RR-4 (DX-1): under CI (RR-37: any of `CI_VARIABLES` in config.ts), a target instance
 * with no credentials at all is a config error (exit 2), not an all-warn green
 * run — a renamed or expired CI secret must fail the gate. Locally the run proceeds and the checks warn.
 * `--allow-no-auth` opts out for an anonymous instance. Partial credential sets
 * already failed in `loadConfig`.
 */
function assertCredentialsUnderCi(
  loaded: LoadedConfig,
  instanceUrl: string | undefined,
  args: ParsedArgs,
  envPrefix?: string,
): void {
  if (!instanceUrl || loaded.auth || loaded.tls) return;
  if (args.allowNoAuth) return;
  const ci = ciVariable(loaded.env);
  if (!ci) return;
  const p = envPrefix?.trim().toUpperCase();
  const names = p ? ` (or the SNPF_${p}_* forms)` : "";
  throw new UsageError(
    `No credentials resolved for ${instanceUrl} and ${ci} is set. Set SNPF_USER and SNPF_PASS (basic), SNPF_TOKEN (bearer), SNPF_API_KEY, SNPF_OAUTH_CLIENT_ID and SNPF_OAUTH_CLIENT_SECRET (OAuth), or SNPF_MTLS_CERT and SNPF_MTLS_KEY (mTLS)${names}; a missing or renamed CI secret reads as unset. Pass --allow-no-auth for an anonymous instance.`,
  );
}

/**
 * RR-50 (CLI-4): under CI, a run with no instance URL at all is a config
 * error (exit 2). Without it a `--only` selection that leaves out
 * `instance-url-configured` checks nothing and exits 0 — a missing or renamed
 * CI variable must fail the gate. `--allow-no-auth` does not apply: it waives
 * credentials, not the target.
 */
function assertInstanceUnderCi(
  loaded: LoadedConfig,
  instanceUrl: string | undefined,
  envPrefix?: string,
): void {
  if (instanceUrl?.trim()) return;
  const ci = ciVariable(loaded.env);
  if (!ci) return;
  const p = envPrefix?.trim().toUpperCase();
  const names = p ? ` (or SNPF_${p}_INSTANCE)` : "";
  throw new UsageError(
    `No instance URL resolved and ${ci} is set. Pass --instance <url>, set SNPF_INSTANCE${names}, or set instanceUrl in the config file; a missing or renamed CI variable reads as unset.`,
  );
}

/**
 * RR-50 (CLI-4): a local run with no instance URL must not exit 0 when the
 * selection (or the severity policy) leaves no `instance-url-configured`
 * failure in the report — nothing was checked against an instance.
 */
function missingInstanceRow(
  raw: PreflightReport,
  policy: SeverityPolicy,
): CheckResult | undefined {
  // Read on the raw report, so decide as the policy will: a fail the policy
  // demotes to warn no longer flags the gap, a warn it promotes to fail does.
  const level = Object.prototype.hasOwnProperty.call(
    policy,
    "instance-url-configured",
  )
    ? policy["instance-url-configured"]
    : undefined;
  const flagged = raw.results.some(
    (r) =>
      r.name === "instance-url-configured" &&
      ((r.status === "fail" && level !== "warn") ||
        (r.status === "warn" && level === "fail")),
  );
  if (flagged) return undefined;
  return {
    name: "preflight:instance",
    status: "fail",
    kind: "runner",
    message:
      "No instance URL resolved; nothing was checked against an instance. Pass --instance <url>, set SNPF_INSTANCE, or set instanceUrl in the config file.",
  };
}

/** What `run` resolved for one instance before it builds a client. */
interface ResolvedRun {
  loaded: LoadedConfig;
  instanceUrl: string | undefined;
  scope: string | undefined;
  manifest: StateManifest | undefined;
  policy: SeverityPolicy;
  checkOptions: Record<string, Record<string, unknown>> | undefined;
  /** The checks the policy turns off (also in `select.skip`). */
  offByPolicy: string[];
  /** `--only` / `--skip`, else the config's `select`, plus `offByPolicy`. */
  select: { only?: string[]; skip?: string[] };
}

/**
 * The configuration, target and selection of one instance's run, validated
 * as `run` validates them (exit 2 on a config error). Local only: it reads
 * the config file, the environment and the instance's manifest, and makes no
 * request, so `run --plan` (N-29) resolves exactly what the run would.
 */
async function resolveRun(
  target: RunTarget,
  args: ParsedArgs,
  cwd: string,
  replay: ReplayInfo | undefined,
): Promise<ResolvedRun> {
  const loaded = await loadConfig(cwd, {
    configPath: args.configPath,
    envPrefix: target.envPrefix,
    onWarning: warnConfigOnce,
    ...configCodeOpt(args),
    ...(replay ? { credentials: false } : {}),
    // N-30: a plan makes no request, so it runs no credential command.
    ...(args.plan ? { runPasswordCommand: false } : {}),
  });

  const instanceUrl =
    args.instanceUrl ??
    target.instanceUrl ??
    loaded.config.instanceUrl ??
    (replay ? PLACEHOLDER_ORIGIN : undefined);
  if (!replay) {
    assertInstanceUnderCi(loaded, instanceUrl, target.envPrefix);
    assertCredentialsUnderCi(loaded, instanceUrl, args, target.envPrefix);
    assertCredentialTarget(loaded, instanceUrl, {
      registry: args.instanceUrl === undefined && !!target.instanceUrl,
      envPrefix: target.envPrefix,
    });
  }
  // RR-32: flag > registry entry > config file / env.
  const scope = args.scope?.trim() || (target.scope ?? loaded.config.scope);
  const manifest = target.name
    ? await loadManifest(target.name, cwd)
    : undefined;

  // Severity policy: CLI entries win over config entries for the same check.
  // Validated before any client is built, so a typo is exit 2 up front.
  const policy: SeverityPolicy = {
    ...loaded.config.severity,
    ...args.severity,
  };
  validatePolicy(policy, knownCheckNames());
  // Per-check options naming an unknown check are a typo, not a no-op.
  const checkOptions = loaded.config.checks;
  if (checkOptions) {
    const known = knownCheckNames();
    const unknown = Object.keys(checkOptions).filter((n) => !known.includes(n));
    if (unknown.length > 0) {
      throw new UsageError(
        `Config checks names unknown check(s): ${unknown.join(", ")}. Run "holdshort list".`,
      );
    }
  }
  warnConfigIssues(loaded);
  const offByPolicy = policySkips(policy);
  const baseSkip = args.skip ?? loaded.config.select?.skip;
  // N-31: --rerun-failed selects as --only would, from the earlier report.
  const baseOnly =
    args.rerun?.checks ?? args.only ?? loaded.config.select?.only;
  assertKnownSelection(
    { only: baseOnly, skip: baseSkip },
    { only: !args.only && !args.rerun, skip: !args.skip },
  );
  const select = {
    only: baseOnly,
    skip:
      offByPolicy.length > 0 ? [...(baseSkip ?? []), ...offByPolicy] : baseSkip,
  };
  return {
    loaded,
    instanceUrl,
    scope,
    manifest,
    policy,
    checkOptions,
    offByPolicy,
    select,
  };
}

/** `--changed-since` reads the changes of an update set or a scope. */
function assertChangeSource(
  updateSetId: string | undefined,
  scope: string | undefined,
): void {
  if (updateSetId?.trim() || scope?.trim()) return;
  throw new UsageError(
    `--changed-since needs an update set or a scope to read changes from: ${INPUT_HINT.scopeOrUpdateSet}.`,
  );
}

async function runOneInstance(
  target: RunTarget,
  args: ParsedArgs,
  cwd: string,
  trace: TraceSink = {},
): Promise<InstanceRun> {
  // F-X-6: a replay needs no credentials, so none are resolved.
  const replay =
    args.replayDir !== undefined
      ? openRecording(resolve(cwd, args.replayDir), args.replayDir)
      : undefined;
  const { loaded, instanceUrl, scope, manifest, policy, checkOptions, select } =
    await resolveRun(target, args, cwd, replay);
  if (args.rerun && !replay) assertRerunTarget(args.rerun, instanceUrl);

  // Resolve the baseline before any network call, so a missing or malformed
  // file (or a refused overwrite) is a usage error up front, not after a run.
  let writePath: string | undefined;
  let baseline: Baseline | undefined;
  if (args.writeBaseline !== undefined) {
    writePath =
      typeof args.writeBaseline === "string"
        ? resolve(cwd, args.writeBaseline)
        : baselinePath(cwd, target.name);
    if (existsSync(writePath) && !args.force) {
      throw new UsageError(
        `Baseline file ${writePath} already exists; pass --force to overwrite it.`,
      );
    }
  } else {
    const file = resolveBaselineFile(
      args,
      loaded.config.baseline,
      cwd,
      target.name,
    );
    if (file) {
      baseline = readBaseline(file);
      // RR-50 (CLI-6): a baseline recorded for another instance never applies.
      // A replay's URL is a placeholder, so only the name is compared there.
      assertBaselineTarget(
        baseline,
        {
          ...(target.name ? { instance: target.name } : {}),
          ...(!replay && instanceUrl ? { url: instanceUrl } : {}),
        },
        file,
      );
    }
  }

  const recorder =
    args.recordDir !== undefined
      ? startRecording(
          resolve(cwd, args.recordDir),
          instanceUrl,
          args.recordRaw,
        )
      : undefined;
  const replayDir = args.replayDir;
  const clientConfig: InternalClientConfig = {
    instanceUrl: instanceUrl ?? "https://invalid.invalid",
    ...(loaded.auth ? { auth: loaded.auth } : {}),
    ...(loaded.tls ? { tls: loaded.tls } : {}),
    // Config-file / SNPF_PROXY settings ride along as explicit client
    // configuration, outranking HTTPS_PROXY/https_proxy (SR-5).
    ...(loaded.config.proxy ? { proxy: loaded.config.proxy } : {}),
    ...(loaded.config.noProxy ? { noProxy: loaded.config.noProxy } : {}),
    env: loaded.env,
    ...requestLimits(args, loaded.limits),
    // F-X-2: share identical reads between the run's checks.
    cache: !args.noCache && loaded.cache !== false,
  };
  if (recorder) {
    clientConfig[TRANSPORT_WRAP] = (inner) => recorder.wrap(inner);
  } else if (replayDir !== undefined) {
    const transport = replayTransport(resolve(cwd, replayDir));
    clientConfig[TRANSPORT_WRAP] = () => transport;
  }
  // N-29: one budget per instance; its first refused request stops the run,
  // so the checks still waiting do not start.
  const spent = new AbortController();
  const budget =
    args.maxRequests !== undefined
      ? new RequestBudget(args.maxRequests, () => {
          spent.abort(
            new DOMException(
              "The request budget (--max-requests) is spent.",
              "AbortError",
            ),
          );
        })
      : undefined;
  if (budget) clientConfig[REQUEST_BUDGET] = budget;
  const http = buildClient(clientConfig, args, loaded);

  const ctx: PreflightContext = {
    instanceUrl,
    auth: loaded.auth,
    tls: loaded.tls,
    http,
    scope,
    updateSetId: args.updateSet?.trim() || loaded.config.updateSetId,
    instance: target.name,
    manifest,
    select,
    ...(replay ? { replay } : {}),
    options: loaded.config.options,
    ...(checkOptions ? { checkOptions } : {}),
  };

  // F-X-14: narrow the selection to the checks whose tables changed.
  let incremental: IncrementalPlan | undefined;
  if (args.changedSince !== undefined) {
    assertChangeSource(ctx.updateSetId, ctx.scope);
    try {
      incremental = await planIncremental(
        ctx,
        selectChecks(defaultChecks, select),
        args.changedSince,
        {
          known: declaredTables(defaultChecks),
          ...(target.name ? { label: target.name } : {}),
        },
      );
    } catch (err) {
      // N-29: a budget spent on the change read leaves nothing to run; the
      // report is the budget row alone (exit 3).
      if (budget?.spent !== true) throw err;
      incremental = {
        skip: [],
        empty: true,
        preamble: `Incremental${target.name ? ` (${target.name})` : ""}: the request budget (--max-requests) was spent while reading the changes; no check ran.`,
      };
    }
    process.stderr.write(`${incremental.preamble}\n`);
    if (incremental.skip.length > 0) {
      select.skip = [...(select.skip ?? []), ...incremental.skip];
    }
  }

  // Post-processing order: runPreflight → evaluate (policy → baseline →
  // failOn). Policy expresses intent; the baseline accepts the resulting state.
  const envTimeout = loaded.env.SNPF_CHECK_TIMEOUT;
  const timeoutMs =
    args.timeoutMs ??
    (envTimeout !== undefined && envTimeout.trim() !== ""
      ? parseBudget(envTimeout, "SNPF_CHECK_TIMEOUT")
      : undefined);
  // F-X-5: the trace file is opened once per command, on the first instance.
  const tracePath = tracePathFor(args, cwd, loaded.env);
  if (tracePath !== undefined) {
    openTrace(trace, tracePath).setRun({
      version: readVersion(),
      instanceHost: instanceHost(instanceUrl),
    });
  }
  // N-23: the release is sealed before the checks read it, so a change made
  // while they run also fails `verify`. The seal never adds a row or changes
  // the verdict. Its requests stay in the trace, after `run.start`.
  if (trace.tracer) trace.held = [];
  const sealed = replay
    ? unsealedRelease(
        ctx,
        "the run was replayed from a recording, so no instance was sealed",
      )
    : args.rerun
      ? unsealedRelease(
          ctx,
          "the run re-ran only the checks that failed earlier (--rerun-failed), so it did not gate the release",
        )
      : !instanceUrl?.trim()
        ? unsealedRelease(ctx, "no instance URL resolved")
        : await readReleaseSeal(ctx);
  const collector = args.timings ? collectTimings() : undefined;
  let timings: RunTimings | undefined;
  let raw: PreflightReport;
  try {
    raw = incremental?.empty
      ? summarizeResults([])
      : await runPreflight(ctx, defaultChecks, {
          signal: anySignal([interrupt.signal, spent.signal]) ?? spent.signal,
          concurrency:
            args.concurrency ?? loaded.concurrency ?? DEFAULT_CONCURRENCY,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(args.runTimeoutMs !== undefined
            ? { runTimeoutMs: args.runTimeoutMs }
            : {}),
        });
  } finally {
    timings = collector?.stop(defaultChecks.map((c) => c.name));
  }
  // N-22: the coverage summary reads after the checks (and before the
  // recording closes); it never adds a row or changes the verdict.
  const coverage =
    (replay || instanceUrl?.trim()) &&
    !interrupt.signal.aborted &&
    budget?.spent !== true
      ? await readGateCoverage(ctx, defaultChecks, raw.results)
      : undefined;
  // N-24: the release content is read only for the release format, after the
  // checks and before the recording closes. It is kept off the report, so
  // the author names it carries reach no other format; it never changes the
  // verdict.
  const release = !wantsRelease(args)
    ? undefined
    : interrupt.signal.aborted
      ? unreadRelease(
          ctx,
          "the run was interrupted, so the release was not read",
        )
      : budget?.spent === true
        ? unreadRelease(
            ctx,
            "the request budget (--max-requests) was spent, so the release was not read",
          )
        : !replay && !instanceUrl?.trim()
          ? unreadRelease(ctx, "no instance URL resolved")
          : await readReleaseContent(ctx);
  if (incremental?.row)
    raw = summarizeResults([...raw.results, incremental.row]);
  recorder?.finish({
    version: readVersion(),
    checks: raw.results.map((r) => r.name),
  });
  const noInstance = !replay && !instanceUrl?.trim();
  const instanceRow = noInstance ? missingInstanceRow(raw, policy) : undefined;
  if (instanceRow) raw = summarizeResults([...raw.results, instanceRow]);
  // N-29: decided from the budget alone, never from the rows: a check may
  // have caught a refused request and still returned pass or warn.
  const overBudget = budget?.spent === true;
  raw = applyRequestBudget(raw, budget);
  const seal = interrupt.signal.aborted
    ? unsealedRelease(
        ctx,
        "the run was interrupted, so the release was not gated in full",
      )
    : overBudget
      ? unsealedRelease(
          ctx,
          "the request budget (--max-requests) was spent, so the release was not gated in full",
        )
      : sealed;
  raw = withSeal(withCoverage(raw, coverage), seal);
  // N-31: never the gate's verdict, whatever the re-run checks say.
  if (args.rerun) raw = withPartial(raw, ["rerun-failed"]);
  const failOn: FailOn =
    args.failOn ?? loaded.failOn ?? loaded.config.failOn ?? "fail";
  const extra = {
    ...(instanceUrl ? { url: instanceUrl } : {}),
    ...(timings ? { timings } : {}),
    ...(replay ? { replay } : {}),
    failOn,
    ...(release ? { release } : {}),
  };

  // RR-12: the verdict is the library's evaluate(); a runner row is never
  // touched by the policy or the baseline, so the instance row can join first.
  if (writePath) {
    const { report } = evaluate(raw, { policy, failOn });
    const b = baselineFromReport(
      report,
      target.name,
      new Date(),
      replay ? undefined : instanceUrl,
    );
    writeBaseline(writePath, b, { force: args.force });
    process.stderr.write(
      `Wrote baseline with ${b.entries.length} entr${
        b.entries.length === 1 ? "y" : "ies"
      } → ${writePath}\n`,
    );
    // RR-50 (CLI-8): --fail-on still sets the exit when a baseline is written.
    return { report, ...extra };
  }
  // F-X-17: the threshold comes last, so baselined rows no longer count.
  const { report } = evaluate(raw, {
    policy,
    ...(baseline ? { baseline } : {}),
    failOn,
    now: new Date(),
  });
  return { report, ...extra };
}

/**
 * The baseline file a run applies, or `undefined` when none is enabled. The
 * `--baseline` flag wins over the config key; `true` means the default path,
 * where a registry instance's own `baseline.<env>.json` is preferred over the
 * shared `baseline.json`.
 */
function resolveBaselineFile(
  args: ParsedArgs,
  setting: string | boolean | undefined,
  cwd: string,
  instance: string | undefined,
): string | undefined {
  const chosen = args.baseline ?? setting;
  if (chosen === undefined || chosen === false) return undefined;
  if (typeof chosen === "string") return resolve(cwd, chosen);
  if (instance) {
    const own = baselinePath(cwd, instance);
    if (existsSync(own)) return own;
  }
  return baselinePath(cwd);
}

/** `run` — one instance, or all of them with `--all`. */
async function commandRun(args: ParsedArgs, cwd: string): Promise<void> {
  if (args.all && typeof args.writeBaseline === "string") {
    // One explicit path cannot hold every instance's findings: each instance
    // would overwrite the previous one's file.
    throw new UsageError(
      "--write-baseline=<path> cannot be combined with --all; omit the path to write .preflight/baseline.<env>.json per instance.",
    );
  }
  if (args.recordDir !== undefined && args.replayDir !== undefined) {
    throw new UsageError("--record and --replay cannot be combined.");
  }
  if (args.recordRaw && args.recordDir === undefined) {
    throw new UsageError("--record-raw needs --record <dir>.");
  }
  if (args.all && (args.recordDir ?? args.replayDir) !== undefined) {
    throw new UsageError(
      "--record and --replay hold one instance; run them without --all.",
    );
  }
  if (args.maxRequests !== undefined && args.writeBaseline !== undefined) {
    throw new UsageError(
      "--max-requests and --write-baseline cannot be combined: a run that stops when its budget is spent would record a partial baseline.",
    );
  }
  assertRerunArgs(args);
  if (args.plan) {
    assertPlanArgs(args);
    const registry = await loadRegistry(cwd, args.registryPath);
    const targets = resolveRunTargets(args, registry);
    readRerun(args, cwd, targets);
    await commandPlan(targets, args, cwd);
    return;
  }
  // CLI-7: a sink that cannot be written, or a malformed SNPF_SUMMARY, is a
  // usage error before the run, not a crash after the report.
  assertWritableOutputs(args, cwd);
  summarySwitch();
  const controls = loadControls(args, cwd);
  const registry = await loadRegistry(cwd, args.registryPath);
  const targets = resolveRunTargets(args, registry);
  readRerun(args, cwd, targets);

  const trace: TraceSink = {};
  try {
    await runTargets(targets, args, cwd, trace, controls);
  } finally {
    closeTrace(trace);
  }
}

/**
 * N-31: `--rerun-failed` selects the checks itself and re-runs one
 * instance's failures, so refuse what would select too, sweep several
 * instances or record a partial baseline.
 */
function assertRerunArgs(args: ParsedArgs): void {
  if (args.rerunFailed === undefined) return;
  if (args.rerunFailed.trim() === "") {
    throw new UsageError("--rerun-failed needs the path of a JSON report.");
  }
  const refused: [boolean, string][] = [
    [args.only !== undefined || args.skip !== undefined, "--only / --skip"],
    [args.changedSince !== undefined, "--changed-since"],
    [args.all, "--all"],
    [args.writeBaseline !== undefined, "--write-baseline"],
  ];
  const given = refused.filter(([set]) => set).map(([, flag]) => flag);
  if (given.length > 0) {
    throw new UsageError(
      `${given.join(", ")} cannot be combined with --rerun-failed: it re-runs the checks that failed on one instance in the report, and the run is partial. For an --all report, name the instance.`,
    );
  }
}

/** N-31: read the `--rerun-failed` report (exit 2 when it is unusable). */
function readRerun(
  args: ParsedArgs,
  cwd: string,
  targets: readonly RunTarget[],
): void {
  if (args.rerunFailed === undefined) return;
  try {
    args.rerun = readFailedRun(
      resolve(cwd, args.rerunFailed),
      targets[0]?.name,
      defaultChecks.map((c) => c.name),
    );
  } catch (err) {
    if (err instanceof RerunReportError) throw new UsageError(err.message);
    throw err;
  }
}

/**
 * N-31: the failures of one instance re-run on that instance only. Compared
 * before any request, so the report never sends credentials elsewhere; it
 * only names the instance, it never chooses it.
 */
function assertRerunTarget(
  rerun: FailedRun,
  instanceUrl: string | undefined,
): void {
  if (rerun.url === undefined) {
    throw new UsageError(
      "The --rerun-failed report's run names no instance URL, so it cannot be matched to the instance to run on.",
    );
  }
  if (reportUrl(instanceUrl) !== rerun.url) {
    throw new UsageError(
      "The --rerun-failed report was written for another instance than the configured one. Re-run the failures on the instance the report names.",
    );
  }
}

/**
 * N-27: the `--controls` mapping, read and checked before any request. The
 * control table exists only in markdown and html, so the flag needs one of
 * those reports (`--format` or `--output <format>=<path>`); otherwise it
 * would be silently ignored.
 */
function loadControls(
  args: ParsedArgs,
  cwd: string,
): ControlMapping | undefined {
  if (args.controlsPath === undefined) return undefined;
  const formats = [args.format, ...args.outputs.map((o) => o.format)];
  if (!formats.includes("markdown") && !formats.includes("html")) {
    throw new UsageError(
      "--controls adds a table to the markdown and html reports; use it with --format markdown or html, or --output markdown=<path> or html=<path>.",
    );
  }
  return readControlMapping(
    resolve(cwd, args.controlsPath),
    defaultChecks.map((c) => c.name),
  );
}

/**
 * `run --plan` (N-29) prints a plan, not a report, and makes no request:
 * refuse what would write a file, need the network or render a report.
 */
function assertPlanArgs(args: ParsedArgs): void {
  const refused: [boolean, string][] = [
    [args.recordDir !== undefined || args.recordRaw, "--record"],
    [args.replayDir !== undefined, "--replay"],
    [args.tracePath !== undefined, "--trace"],
    [args.timings, "--timings"],
    [args.outputs.length > 0, "--output"],
    [args.writeBaseline !== undefined, "--write-baseline"],
    // N-27: a plan runs no check, so it cannot say how a control stands.
    [args.controlsPath !== undefined, "--controls"],
  ];
  const given = refused.filter(([set]) => set).map(([, flag]) => flag);
  if (given.length > 0) {
    throw new UsageError(
      `${given.join(", ")} cannot be combined with --plan: the plan makes no request and writes no report.`,
    );
  }
  if (args.format !== "pretty" && args.format !== "json") {
    throw new UsageError(
      `--plan prints a plan, not a report: use --format pretty or json (got ${args.format}).`,
    );
  }
}

/**
 * `run --plan` (N-29): resolve each target as `run` would (config errors are
 * exit 2 here too), then print what the run would do. No client is built and
 * no request is made; the exit code is 0, and no GitHub output or summary is
 * written, because a plan is not a verdict.
 */
async function commandPlan(
  targets: readonly RunTarget[],
  args: ParsedArgs,
  cwd: string,
): Promise<void> {
  const plans: RunPlan[] = [];
  for (const target of targets) {
    const resolved = await resolveRun(target, args, cwd, undefined);
    const { loaded, select } = resolved;
    if (args.rerun) assertRerunTarget(args.rerun, resolved.instanceUrl);
    if (args.changedSince !== undefined) {
      assertChangeSource(
        args.updateSet?.trim() || loaded.config.updateSetId,
        resolved.scope,
      );
    }
    plans.push(
      planRun({
        checks: defaultChecks,
        ctx: {
          instanceUrl: resolved.instanceUrl,
          auth: loaded.auth,
          tls: loaded.tls,
          scope: resolved.scope,
          updateSetId: args.updateSet?.trim() || loaded.config.updateSetId,
          instance: target.name,
          manifest: resolved.manifest,
          options: loaded.config.options,
          ...(resolved.checkOptions
            ? { checkOptions: resolved.checkOptions }
            : {}),
        },
        select,
        configFiles: loaded.configFiles.map((file) => file.path),
        offByPolicy: resolved.offByPolicy,
        source: {
          only: args.rerun
            ? "the failures --rerun-failed read from the report"
            : args.only
              ? "--only"
              : "select.only in the config file",
          skip: args.skip ? "--skip" : "select.skip in the config file",
        },
        ...(args.changedSince !== undefined
          ? { changedSince: args.changedSince }
          : {}),
        ...(args.maxRequests !== undefined
          ? { maxRequests: args.maxRequests }
          : {}),
      }),
    );
  }
  process.exitCode = 0;
  process.stdout.write(
    args.format === "json"
      ? formatPlanJson(plans, readVersion())
      : formatPlan(plans),
  );
}

/** Record a `--fail-on warn` threshold in the json envelope (F-X-17). */
function withFailOn(out: string, format: OutputFormat, failOn: FailOn): string {
  if (format !== "json" || failOn !== "warn") return out;
  const { runs, ...head } = JSON.parse(out) as ReportEnvelope;
  return formatJson({ ...head, failOn, runs });
}

/**
 * Say on stderr why a run with no `fail` row still exits 1: `--fail-on warn`
 * counted its warnings (F-X-17).
 */
function writeFailOnNote(
  runs: readonly { name?: string; report: PreflightReport }[],
): void {
  for (const { name, report } of runs) {
    if (report.ok || report.summary.fail > 0 || report.summary.error > 0)
      continue;
    const where = name ? ` on ${name}` : "";
    process.stderr.write(
      `Failing${where}: ${report.summary.warn} warning(s) with --fail-on warn.\n`,
    );
  }
}

/** `--timings` outside json: one stderr table per instance, after the report. */
function writeTimings(
  format: OutputFormat,
  runs: readonly { name?: string; timings?: RunTimings }[],
): void {
  if (format === "json") return;
  for (const run of runs) {
    if (run.timings) {
      process.stderr.write(formatTimings(run.timings, run.name));
    }
  }
}

/**
 * N-22: the coverage line on stderr for formats whose document has no place
 * for it (pretty, markdown, html, json, release and release-json carry it
 * themselves), so stdout
 * stays parseable.
 */
function writeCoverage(
  format: OutputFormat,
  runs: readonly { name?: string; report: PreflightReport }[],
): void {
  if (
    format === "pretty" ||
    format === "markdown" ||
    format === "html" ||
    format === "json" ||
    format === "release" ||
    format === "release-json"
  ) {
    return;
  }
  for (const { name, report } of runs) {
    const line = coverageLine(report.coverage);
    if (!line) continue;
    const icon = report.coverage?.complete ? "" : `${STATUS_ICON.warn} `;
    process.stderr.write(`${icon}${name ? `${name}: ` : ""}${line}\n`);
  }
}

async function runTargets(
  targets: RunTarget[],
  args: ParsedArgs,
  cwd: string,
  trace: TraceSink,
  controls?: ControlMapping,
): Promise<void> {
  const [firstTarget] = targets;
  let runs: { name?: string; report: PreflightReport; timings?: RunTimings }[];
  let renderAs: (format: OutputFormat) => string;
  if (!args.all && targets.length === 1 && firstTarget && !firstTarget.name) {
    // Single-instance: preserve the original single-report output exactly.
    const run = await runOneInstance(firstTarget, args, cwd, trace);
    const { report, url, timings, replay, failOn } = run;
    const ran = ranChecks(defaultChecks, [report]);
    runs = [{ report, ...(timings ? { timings } : {}) }];
    renderAs = (format) =>
      format === "release-json"
        ? renderReleaseJson([releaseRun(run)], replay)
        : format === "release"
          ? withReplayNote(formatRelease(releaseRun(run)), format, replay)
          : withFailOn(
              withReplayNote(
                render(
                  report,
                  format,
                  undefined,
                  ran,
                  url,
                  timings,
                  failOn,
                  controls,
                ),
                format,
                replay,
              ),
              format,
              failOn,
            );
  } else {
    const reports: NamedReport[] = [];
    // N-24: release content is kept apart from the reports other formats get.
    const releases: (ReleaseRun & { name: string })[] = [];
    let replay: ReplayInfo | undefined;
    let failOn: FailOn = "fail";
    for (const target of targets) {
      const run = await runInstanceRow(target, args, cwd, trace);
      const { report, url, timings } = run;
      releases.push({ ...releaseRun(run), name: target.name ?? "instance" });
      replay ??= run.replay;
      if (run.failOn === "warn") failOn = "warn";
      reports.push({
        name: target.name ?? "instance",
        report,
        ...(url !== undefined ? { url } : {}),
        ...(timings !== undefined ? { timings } : {}),
        failOn: run.failOn,
      });
    }
    const ran = ranChecks(
      defaultChecks,
      reports.map((r) => r.report),
    );
    const [firstReport] = reports;
    runs = reports;
    renderAs = (format) =>
      format === "release-json"
        ? renderReleaseJson(releases, replay)
        : format === "release"
          ? withReplayNote(
              releases.length === 1 && releases[0]
                ? formatRelease(releases[0])
                : formatReleaseAll(releases),
              format,
              replay,
            )
          : withFailOn(
              reports.length === 1 && firstReport
                ? withReplayNote(
                    render(
                      firstReport.report,
                      format,
                      firstReport.name,
                      ran,
                      firstReport.url,
                      firstReport.timings,
                      firstReport.failOn,
                      controls,
                    ),
                    format,
                    replay,
                  )
                : renderAll(reports, format, ran, controls),
              format,
              failOn,
            );
  }

  const reports = runs.map((r) => r.report);
  // N-29: a spent request budget is a run that could not finish: exit 3,
  // above any check verdict, on any instance of an `--all` run.
  const verdict = reports.some((r) =>
    r.partialReasons?.includes("max-requests"),
  )
    ? UNFINISHED
    : reports.every((r) => r.ok)
      ? 0
      : 1;
  deliver(verdict, renderAs(args.format), [
    ...outputSinks(args, cwd, renderAs),
    ...gitHubSinks(args, reports, () => renderAs("markdown")),
  ]);
  writeTimings(args.format, runs);
  writeCoverage(args.format, runs);
  writeFailOnNote(runs);
}

/** The exit code of a run that could not finish (N-29: budget spent). */
const UNFINISHED = 3;

/** What the release reporter renders for one instance's run (N-24). */
function releaseRun(run: InstanceRun): ReleaseRun {
  return {
    report: run.report,
    failOn: run.failOn,
    ...(run.release ? { release: run.release } : {}),
    ...(run.releaseUnread !== undefined ? { unread: run.releaseUnread } : {}),
  };
}

/** The release formats (N-24): the Markdown summary and its JSON variant. */
function isReleaseFormat(format: OutputFormat): boolean {
  return format === "release" || format === "release-json";
}

/** Whether this command renders a release format (N-24). */
function wantsRelease(args: ParsedArgs): boolean {
  return (
    isReleaseFormat(args.format) ||
    args.outputs.some((o) => isReleaseFormat(o.format))
  );
}

/** The `release-json` document of `runs` (the release content as data). */
function renderReleaseJson(
  runs: readonly ReleaseRun[],
  replay: ReplayInfo | undefined,
): string {
  return formatReleaseJson(
    releaseDocument(runs, {
      version: readVersion(),
      ...(replay !== undefined ? { replay } : {}),
    }),
  );
}

/**
 * CLI-18: in a multi-instance run, a throw on one instance used to discard the
 * reports of the instances before it. It now becomes that instance's runner
 * `error` row, so the run still exits non-zero and every report is kept. A
 * usage error still stops the whole run (exit 2).
 */
async function runInstanceRow(
  target: RunTarget,
  args: ParsedArgs,
  cwd: string,
  trace: TraceSink,
): Promise<InstanceRun> {
  try {
    return await runOneInstance(target, args, cwd, trace);
  } catch (err) {
    if (err instanceof UsageError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const stopped = summarizeResults([
      {
        name: "preflight",
        status: "error",
        kind: "runner",
        message: `The run on this instance stopped: ${message}`,
      },
    ]);
    return {
      // N-29: a refusal that escaped the run still makes it partial (exit 3).
      report:
        err instanceof SnBudgetError
          ? withPartial(stopped, ["max-requests"])
          : stopped,
      ...(target.instanceUrl ? { url: target.instanceUrl } : {}),
      failOn: args.failOn ?? "fail",
      ...(wantsRelease(args)
        ? {
            releaseUnread:
              "the run on this instance stopped before the release was read",
          }
        : {}),
    };
  }
}

/** One report destination besides stdout, written after the verdict is set. */
interface Sink {
  label: string;
  write: () => void;
}

/**
 * CLI-7: set the verdict's exit code first, then write stdout and every sink.
 * A sink that cannot be written no longer hides the verdict or the sinks after
 * it: it is reported on stderr and the run exits `max(verdict, 3)`.
 */
function deliver(verdict: number, stdout: string, sinks: Sink[]): void {
  process.exitCode = verdict;
  process.stdout.write(stdout);
  for (const sink of sinks) {
    try {
      sink.write();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `holdshort: could not write ${sink.label}: ${message}\n`,
      );
      process.exitCode = Math.max(verdict, 3);
    }
  }
}

/** The `--output` files, in the order given. */
function outputSinks(
  args: ParsedArgs,
  cwd: string,
  renderAs: (format: OutputFormat) => string,
): Sink[] {
  return args.outputs.map((output) => ({
    label: output.path,
    write: () => {
      writeAtomic(resolve(cwd, output.path), renderAs(output.format));
    },
  }));
}

/**
 * Inside GitHub Actions (F-X-16): the verdict for the step outputs, and the
 * markdown report for the step summary unless `--no-summary` /
 * `SNPF_SUMMARY=0`. The outputs go first: they carry the verdict a later step
 * reads, so a broken summary file never blocks them (CLI-7).
 */
function gitHubSinks(
  args: ParsedArgs,
  reports: readonly PreflightReport[],
  markdown: () => string,
): Sink[] {
  const env = process.env;
  const sinks: Sink[] = [
    {
      label: "GITHUB_OUTPUT",
      write: () => {
        appendOutputs(env, reports);
      },
    },
  ];
  if (!args.noSummary && summarySwitch()) {
    sinks.push({
      label: "GITHUB_STEP_SUMMARY",
      write: () => {
        appendSummary(env, markdown());
      },
    });
  }
  return sinks;
}

/** `SNPF_SUMMARY`, default on; a malformed value is a usage error. */
function summarySwitch(): boolean {
  return parseSwitch(process.env.SNPF_SUMMARY, "SNPF_SUMMARY") ?? true;
}

/**
 * CLI-7: refuse a report destination that cannot be written before the run,
 * not after it (exit 2): the nearest existing ancestor of the path must be a
 * writable directory, and the path itself must not be a directory. Nothing is
 * created here; `writeAtomic` creates missing directories later.
 */
function assertWritableOutputs(args: ParsedArgs, cwd: string): void {
  const formats = [args.format, ...args.outputs.map((o) => o.format)];
  if (formats.includes("gitlab") || formats.includes("sonar")) reportPath();
  for (const output of args.outputs) {
    const target = resolve(cwd, output.path);
    const problem = unwritableReason(target);
    if (problem) {
      throw new UsageError(
        `--output ${output.format}=${output.path} cannot be written: ${problem}.`,
      );
    }
  }
}

function unwritableReason(target: string): string | undefined {
  try {
    if (statSync(target).isDirectory()) return "it is a directory";
  } catch {
    // Absent: the parent decides.
  }
  let dir = dirname(target);
  for (;;) {
    let isDir: boolean;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return `no existing parent directory`;
      dir = parent;
      continue;
    }
    if (!isDir) return `${dir} is not a directory`;
    try {
      accessSync(dir, constants.W_OK);
    } catch {
      return `${dir} is not writable`;
    }
    return undefined;
  }
}

/** `sync <env>` — pull ATF metadata and write the instance's manifest. */
async function commandSync(args: ParsedArgs, cwd: string): Promise<void> {
  const env = singleInstanceName("sync", args, "Sync one instance at a time.");
  if (!env) {
    throw new UsageError("sync needs an instance name: holdshort sync <env>.");
  }
  const registry = await loadRegistry(cwd, args.registryPath);
  if (!registry) {
    throw new UsageError(
      `sync needs a registry and there is none. ${NO_REGISTRY_HINT}`,
    );
  }
  const inst = resolveInstance(registry, env);
  const loaded = await loadConfig(cwd, {
    configPath: args.configPath,
    envPrefix: inst.envPrefix,
    onWarning: warnConfigOnce,
    ...configCodeOpt(args),
  });
  assertCredentialsUnderCi(loaded, inst.url, args, inst.envPrefix);
  assertCredentialTarget(loaded, inst.url, {
    registry: true,
    envPrefix: inst.envPrefix,
  });

  const http = buildClient(
    {
      instanceUrl: inst.url,
      ...(loaded.auth ? { auth: loaded.auth } : {}),
      ...(loaded.tls ? { tls: loaded.tls } : {}),
      ...(loaded.config.proxy ? { proxy: loaded.config.proxy } : {}),
      ...(loaded.config.noProxy ? { noProxy: loaded.config.noProxy } : {}),
      env: loaded.env,
      ...requestLimits(args, loaded.limits),
    },
    args,
    loaded,
  );

  // RR-65 (ST-28): one sync per manifest at a time, or a concurrent sync's
  // merge is lost to the last writer.
  const { merged, path } = await withManifestLock(
    env,
    async () => {
      const existing = await loadManifest(env, cwd);
      const now = new Date().toISOString();
      const merged = await syncManifest(http, env, inst.url, existing, {
        scope: inst.scope,
        withLastRun: args.withLastRun,
        allowEmpty: args.allowEmpty,
        now,
      });
      return { merged, path: await writeManifest(merged, cwd) };
    },
    { cwd },
  );
  process.stdout.write(
    `Synced ${merged.tests.length} test(s), ${merged.suites.length} suite(s) from "${env}" → ${path}\n`,
  );
}

/** `drift`'s two positionals, validated: exactly two different instance names. */
function driftPair(args: ParsedArgs): [string, string] {
  const [src, dst] = args.positionals;
  if (!src || !dst) {
    throw new UsageError(
      "drift needs two instances: holdshort drift <source> <target>.",
    );
  }
  // A third positional was dropped on the floor, so `drift dev staging prod`
  // compared dev→staging and said nothing about prod — while exiting 0, which
  // reads as a clean promote for all three.
  if (args.positionals.length > 2) {
    throw new UsageError(
      `drift compares exactly two instances, but got ${
        args.positionals.length
      }: ${args.positionals.join(
        ", ",
      )}. Compare one source/target pair at a time.`,
    );
  }
  // CC-14: the positionals become manifest paths — validate them (reject
  // separators/`..`/whitespace) rather than let a crafted name walk the tree.
  validateInstanceName(src, "drift <source>");
  validateInstanceName(dst, "drift <target>");
  // CC-35: comparing an instance to itself is a no-op that always reports a
  // clean promote — almost certainly a typo. Reject it up front.
  if (src === dst) {
    throw new UsageError(
      `drift needs two different instances; got "${src}" for both source and target.`,
    );
  }
  return [src, dst];
}

/**
 * `drift <src> <dst>` — compare two committed manifests (no network). The gate
 * is the library's `runDrift` + `evaluate`, so `--fail-on` and `--output` act
 * as they do for `run` (RR-13, ARC-5).
 */
async function commandDrift(args: ParsedArgs, cwd: string): Promise<void> {
  const [src, dst] = driftPair(args);
  assertWritableOutputs(args, cwd);
  // Delegated decision 2026-09-28 (wave 13): resolve the registry BEFORE the
  // manifests, so a mistyped explicit --registry is a usage error (exit 2)
  // rather than masked by a missing-manifest error.
  const registry = await loadRegistry(cwd, args.registryPath);
  const source = await loadManifest(src, cwd);
  const target = await loadManifest(dst, cwd);
  // DX-10: with no registry, "run sync" only leads to a second error; name the
  // command that creates the registry first.
  if ((!source || !target) && !registry) {
    const missing = [!source ? src : undefined, !target ? dst : undefined]
      .filter((n) => n !== undefined)
      .map((n) => JSON.stringify(n))
      .join(" and ");
    throw new UsageError(
      `No manifest for ${missing}, and no registry to sync one from. ${NO_REGISTRY_HINT} Then: holdshort sync ${!source ? src : dst}.`,
    );
  }
  if (!source) {
    throw new UsageError(
      `No manifest for "${src}"; run: holdshort sync ${src}.`,
    );
  }
  if (!target) {
    throw new UsageError(
      `No manifest for "${dst}"; run: holdshort sync ${dst}.`,
    );
  }
  const raw = await runDrift({
    source: { name: src, manifest: source },
    target: { name: dst, manifest: target },
    ...(registry ? { registry } : {}),
    ...(args.maxAgeMs !== undefined ? { maxAgeMs: args.maxAgeMs } : {}),
    allowStageSkip: args.allowStageSkip,
    requirePassingRuns: args.requirePassingRuns,
    signal: interrupt.signal,
  });
  // Only the flag: SNPF_FAIL_ON and config failOn are `run` settings.
  const failOn: FailOn = args.failOn ?? "fail";
  const { report, ok } = evaluate(raw, { failOn });
  const renderAs = (format: OutputFormat): string =>
    withFailOn(
      render(
        report,
        format,
        undefined,
        [testDrift],
        undefined,
        undefined,
        failOn,
      ),
      format,
      failOn,
    );
  deliver(ok ? 0 : 1, renderAs(args.format), outputSinks(args, cwd, renderAs));
  writeFailOnNote([{ report }]);
}

/** The formats `diff` renders. */
const DIFF_FORMATS: readonly OutputFormat[] = ["pretty", "json", "markdown"];

/**
 * `diff <old.json> <new.json>` — what changed between two JSON reports: the
 * findings that are new, fixed and unchanged, per check. Reads the two files
 * only: no network, no credentials, no config. Exit 0 whatever changed; with
 * `--fail-on-new`, 1 on a new failing finding, a check that became an error
 * or one whose findings were cut at the cap.
 */
function commandDiff(args: ParsedArgs, cwd: string): void {
  if (args.positionals.length !== 2) {
    throw new UsageError(
      `diff compares exactly two JSON reports, but got ${String(args.positionals.length)}: holdshort diff <old.json> <new.json>.`,
    );
  }
  const [oldPath, newPath] = args.positionals as [string, string];
  for (const format of [args.format, ...args.outputs.map((o) => o.format)]) {
    if (!DIFF_FORMATS.includes(format)) {
      throw new UsageError(
        `diff has no ${format} format: use ${DIFF_FORMATS.join(", ")}.`,
      );
    }
  }
  const unused: [boolean, string][] = [
    [args.all, "--all"],
    [args.instanceUrl !== undefined, "--instance"],
    [args.configPath !== undefined, "--config"],
    [args.registryPath !== undefined, "--registry"],
    [args.allowNoAuth, "--allow-no-auth"],
    [args.allowInsecureHttp, "--allow-insecure-http"],
    [args.allowConfigCode, "--allow-config-code"],
    [
      args.maxInFlight !== undefined || args.rps !== undefined,
      "--max-inflight / --rps",
    ],
  ];
  const given = unused.filter(([set]) => set).map(([, flag]) => flag);
  if (given.length > 0) {
    throw new UsageError(
      `${given.join(", ")} ${given.length === 1 ? "does" : "do"} not apply to diff: it reads two report files and nothing else. For a report of several instances, name the one to compare with --env <name>.`,
    );
  }
  refuseRunOptions(args, "it reads two report files and nothing else");
  assertWritableOutputs(args, cwd);
  const read = (path: string): ReturnType<typeof readDiffSide> => {
    try {
      return readDiffSide(resolve(cwd, path), args.env);
    } catch (err) {
      if (err instanceof DiffReportError) throw new UsageError(err.message);
      throw err;
    }
  };
  const before = read(oldPath);
  const after = read(newPath);
  if (!args.allowDifferentInstances) {
    const mismatch = instanceMismatch(before, after);
    if (mismatch !== undefined) throw new UsageError(mismatch);
  }
  const doc = diffDocument(before, after, {
    version: readVersion(),
    oldPath,
    newPath,
  });
  const renderAs = (format: OutputFormat): string =>
    format === "json"
      ? formatDiffJson(doc)
      : format === "markdown"
        ? formatDiffMarkdown(doc)
        : formatDiffPretty(doc);
  deliver(
    args.failOnNew && doc.gate.fail ? 1 : 0,
    renderAs(args.format),
    outputSinks(args, cwd, renderAs),
  );
}

/**
 * `verify` and `order` take the target and the instance only: refuse the
 * run, sync and drift options they would otherwise ignore, so a typed option
 * never looks applied. `why` ends the sentence "… do not apply to <command>".
 */
function refuseRunOptions(args: ParsedArgs, why: string): void {
  const ignored: [boolean, string][] = [
    [args.only !== undefined || args.skip !== undefined, "--only / --skip"],
    [args.replayDir !== undefined, "--replay"],
    [args.recordDir !== undefined || args.recordRaw, "--record"],
    [args.tracePath !== undefined, "--trace"],
    [args.timings, "--timings"],
    [
      args.timeoutMs !== undefined || args.runTimeoutMs !== undefined,
      "--timeout / --run-timeout",
    ],
    [args.concurrency !== undefined, "--concurrency"],
    [args.noCache, "--no-cache"],
    [args.noSummary, "--no-summary"],
    [args.force, "--force"],
    [args.withLastRun || args.allowEmpty, "--with-last-run / --allow-empty"],
    [
      args.maxAgeMs !== undefined ||
        args.allowStageSkip ||
        args.requirePassingRuns,
      "--max-age / --allow-stage-skip / --require-passing-runs",
    ],
  ];
  const given = ignored.filter(([set]) => set).map(([, flag]) => flag);
  if (given.length > 0) {
    throw new UsageError(
      `${given.join(", ")} ${given.length === 1 ? "does" : "do"} not apply to ${args.command}: ${why}.`,
    );
  }
}

function assertVerifyArgs(args: ParsedArgs): void {
  if (args.reportPath === undefined) {
    throw new UsageError(
      "verify needs the gate's JSON report: holdshort verify [env] --report <file>.",
    );
  }
  if (args.all) {
    throw new UsageError(
      "verify checks one instance; drop --all and name the instance: holdshort verify <env> --report <file>, once per instance.",
    );
  }
  refuseRunOptions(args, "it reads the sealed release again and compares");
}

/** One side of a `verify --json` document: a seal's digest and counts. */
interface VerifySealJson {
  algorithm: string;
  /** `null` when this side has no digest (an incomplete seal or read). */
  digest: string | null;
  records: number;
  /** Update set mode: the set and the sets batched under it. */
  sets?: number;
}

/**
 * The `verify --format json` document (schemaVersion 1). `outcome` decides
 * the exit code: match 0, mismatch 1, unsealed 2, unreadable 3. A side that
 * was not read, or that the report does not carry, is `null`, never empty.
 */
interface VerifyDocument {
  schemaVersion: 1;
  tool: { name: "holdshort"; version: string };
  outcome: "match" | "mismatch" | "unsealed" | "unreadable";
  /** The instance the report's run recorded: its origin and registry name. */
  instance: { url: string | null; name: string | null };
  /** The sealed release, or `null` when the report's seal names none. */
  release: { source: ReleaseSeal["source"]; target: string } | null;
  sealed: VerifySealJson | null;
  current: VerifySealJson | null;
  /**
   * The signature of the report's run: `verified` under `SNPF_SEAL_KEY`,
   * `unchecked` (signed, no key set), `absent` (unsigned, no key set), or
   * `null` when the report has no usable seal. With the key set, a run that
   * is unsigned or does not match is a usage error (exit 2), not a document.
   */
  signature: "verified" | "unchecked" | "absent" | null;
  /** Why the outcome is not `match`; `null` for a match. */
  reason: string | null;
}

function sealJson(seal: {
  digest?: string;
  records: number;
  sets?: number;
}): VerifySealJson {
  return {
    algorithm: SEAL_ALGORITHM,
    digest: seal.digest ?? null,
    records: seal.records,
    ...(seal.sets !== undefined ? { sets: seal.sets } : {}),
  };
}

/** What a matching `verify` says about the report's signature. */
const SIGNATURE_NOTE = {
  verified: " Report signature verified.",
  unchecked:
    " The report is signed; its signature was not checked (SNPF_SEAL_KEY is not set).",
  absent: "",
} as const;

/** Print a `verify --json` document and set its outcome's exit code. */
function writeVerifyDocument(
  doc: Omit<VerifyDocument, "schemaVersion" | "tool">,
): void {
  const full: VerifyDocument = {
    schemaVersion: 1,
    tool: { name: "holdshort", version: readVersion() },
    ...doc,
  };
  process.exitCode = { match: 0, mismatch: 1, unsealed: 2, unreadable: 3 }[
    doc.outcome
  ];
  process.stdout.write(`${JSON.stringify(full, null, 2)}\n`);
}

/** "12 records in 2 update sets" for a seal's counts. */
function sealCounts(seal: ReleaseSeal): string {
  const records = `${String(seal.records)} record${seal.records === 1 ? "" : "s"}`;
  if (seal.sets === undefined) return records;
  return `${records} in ${String(seal.sets)} update set${seal.sets === 1 ? "" : "s"}`;
}

/**
 * The read-only context of a one-instance command (`verify`, `order`): the
 * registry instance `name`, else `--instance`, the config file or
 * `SNPF_INSTANCE`, with the same credentials and request limits as `run` and
 * no read cache. `noInstance` is the usage error when no URL resolves;
 * `beforeConnect` may refuse the URL before credentials are checked or any
 * request is made.
 */
async function oneInstanceContext(
  args: ParsedArgs,
  cwd: string,
  name: string | undefined,
  noInstance: string,
  beforeConnect?: (instanceUrl: string) => void,
): Promise<PreflightContext> {
  let target: RunTarget = {};
  if (name !== undefined) {
    const registry = await loadRegistry(cwd, args.registryPath);
    if (!registry) {
      throw new UsageError(
        `No registry found; cannot resolve instance "${name}". ${NO_REGISTRY_HINT} Or pass --instance <url>.`,
      );
    }
    if (args.instanceUrl) {
      throw new UsageError(
        `--instance conflicts with the registry instance "${name}"; pass one or the other.`,
      );
    }
    const inst = resolveInstance(registry, name);
    target = { name, instanceUrl: inst.url, envPrefix: inst.envPrefix };
  }
  const loaded = await loadConfig(cwd, {
    configPath: args.configPath,
    envPrefix: target.envPrefix,
    onWarning: warnConfigOnce,
    ...configCodeOpt(args),
  });
  const instanceUrl =
    args.instanceUrl ?? target.instanceUrl ?? loaded.config.instanceUrl;
  if (!instanceUrl?.trim()) throw new UsageError(noInstance);
  beforeConnect?.(instanceUrl);
  assertCredentialsUnderCi(loaded, instanceUrl, args, target.envPrefix);
  assertCredentialTarget(loaded, instanceUrl, {
    registry: args.instanceUrl === undefined && !!target.instanceUrl,
    envPrefix: target.envPrefix,
  });
  const http = buildClient(
    {
      instanceUrl,
      ...(loaded.auth ? { auth: loaded.auth } : {}),
      ...(loaded.tls ? { tls: loaded.tls } : {}),
      ...(loaded.config.proxy ? { proxy: loaded.config.proxy } : {}),
      ...(loaded.config.noProxy ? { noProxy: loaded.config.noProxy } : {}),
      env: loaded.env,
      ...requestLimits(args, loaded.limits),
      cache: false,
    },
    args,
    loaded,
  );
  return {
    instanceUrl,
    auth: loaded.auth,
    tls: loaded.tls,
    http,
    ...(target.name ? { instance: target.name } : {}),
  };
}

/**
 * `verify [env] --report <file>` (N-23): read the release a run sealed again
 * and compare. Only the run's instance origin, its target and its seal come
 * from the report (untrusted input); the instance and the credentials come
 * from `--instance`, the registry, the config file or the environment, as for
 * `run`, and an instance other than the report's is refused before any
 * request. Exit 0 match, 1 changed, 2 no complete seal / unusable report /
 * usage error, 3 the release cannot be read in full now.
 */
async function commandVerify(args: ParsedArgs, cwd: string): Promise<void> {
  assertVerifyArgs(args);
  const json = catalogueFormat(args) === "json";
  const name = singleInstanceName(
    "verify",
    args,
    "Verify one instance at a time.",
  );
  // The key comes from the real environment only; a short one is exit 2.
  const sealKey = sealKeyFrom(process.env);
  let sealed;
  try {
    sealed = readSealedRun(resolve(cwd, args.reportPath ?? ""), name, sealKey);
  } catch (err) {
    // --json: a holdshort report with no usable seal is the `unsealed`
    // outcome, a document on stdout. The exit code is 2 either way.
    if (json && err instanceof UnsealedReportError) {
      writeVerifyDocument({
        outcome: "unsealed",
        instance: { url: err.url ?? null, name: err.instance ?? null },
        release: err.detail
          ? { source: err.detail.source, target: err.detail.target }
          : null,
        sealed: err.detail ? sealJson(err.detail) : null,
        current: null,
        signature: null,
        reason: err.message,
      });
      return;
    }
    if (err instanceof SealReportError) throw new UsageError(err.message);
    throw err;
  }
  const ctx = await oneInstanceContext(
    args,
    cwd,
    name,
    "verify needs the instance to read: pass --instance <url>, name a registry instance, or set SNPF_INSTANCE or instanceUrl in the config file. The URL in the report is never used.",
    (instanceUrl) => {
      // The report only names the instance; it never chooses it. Compared
      // before any request, so no credentials go anywhere the config did
      // not say.
      const configured = reportUrl(instanceUrl);
      if (configured === undefined || configured !== sealed.url) {
        throw new UsageError(
          `The report was written for another instance than the configured one (${configured ?? "an invalid URL"}). Verify against the instance the gate ran on.`,
        );
      }
    },
  );
  const verdict = await verifySeal(ctx, sealed.seal);
  const what = `${sealed.seal.source} ${sealed.seal.target}`;
  if (json) {
    const reasons = {
      match: null,
      mismatch: `${what} changed after the gate: run the gate again before deploying it`,
      unsealed: `the report's seal of ${what} has no digest`,
      unreadable:
        verdict.status === "unreadable"
          ? (verdict.current.note ?? "the release could not be read in full")
          : null,
    };
    writeVerifyDocument({
      outcome: verdict.status,
      instance: { url: sealed.url, name: printable(sealed.instance) ?? null },
      release: { source: sealed.seal.source, target: sealed.seal.target },
      sealed: sealJson(verdict.sealed),
      current: verdict.status === "unsealed" ? null : sealJson(verdict.current),
      signature: sealed.signature,
      reason: reasons[verdict.status],
    });
    return;
  }
  switch (verdict.status) {
    case "match":
      process.exitCode = 0;
      process.stdout.write(
        `Seal verified: ${what} is unchanged since the gate (${sealCounts(verdict.current)}).${SIGNATURE_NOTE[sealed.signature]}\n`,
      );
      return;
    case "mismatch":
      process.exitCode = 1;
      process.stdout.write(
        `Seal mismatch: ${what} changed after the gate (sealed ${sealCounts(verdict.sealed)}, now ${sealCounts(verdict.current)}). Run the gate again before deploying it.\n`,
      );
      return;
    case "unsealed":
      throw new UsageError(`The report's seal of ${what} has no digest.`);
    case "unreadable":
      process.exitCode = 3;
      process.stderr.write(
        `holdshort: cannot verify ${what}: ${verdict.current.note ?? "the release could not be read in full"}.\n`,
      );
      return;
  }
}

/** A sys_id typed on the command line, in any case. */
const TYPED_SYS_ID = /^[0-9a-f]{32}$/i;

/**
 * `order`'s positionals: an optional instance name first, then the update
 * set sys_ids (lower-cased). Fewer than two sets, a token that is no sys_id
 * and a set listed twice are usage errors.
 */
function orderInputs(args: ParsedArgs): {
  name: string | undefined;
  sets: string[];
} {
  const [first, ...rest] = args.positionals;
  const named = first !== undefined && !TYPED_SYS_ID.test(first.trim());
  const tokens = named ? rest : args.positionals;
  const bad = tokens.filter((t) => !TYPED_SYS_ID.test(t.trim()));
  if (bad.length > 0) {
    throw new UsageError(
      `order takes update set sys_ids (32 hex characters) after the optional instance name; not a sys_id: ${bad.join(", ")}.`,
    );
  }
  const positional = named ? first : undefined;
  if (
    args.env !== undefined &&
    positional !== undefined &&
    positional !== args.env
  ) {
    throw new UsageError(
      `order got two different instance names: --env "${args.env}" and "${positional}". Pass one or the other.`,
    );
  }
  const sets = tokens.map((t) => t.trim().toLowerCase());
  const twice = [...new Set(sets.filter((id, i) => sets.indexOf(id) !== i))];
  if (twice.length > 0) {
    throw new UsageError(
      `order got the same update set more than once: ${twice.join(", ")}. List each set once.`,
    );
  }
  if (sets.length < 2) {
    throw new UsageError(
      "order needs at least two update sets: holdshort order [env] <sys_id> <sys_id>…",
    );
  }
  return { name: args.env ?? positional, sets };
}

/**
 * `order [env] <set…>` (N-26): plan the order to commit several update sets
 * in on one target — a set holding the newer version of a shared record
 * commits later, a set batched under another listed set after it. Exit 0
 * ordered, 1 no safe order (a cycle that needs a merge, a tie, a set batched
 * under an unlisted set), 2 usage error, 3 the sets cannot be read in full.
 */
async function commandOrder(args: ParsedArgs, cwd: string): Promise<void> {
  if (args.all) {
    throw new UsageError(
      "order plans for one target instance; drop --all and name the instance: holdshort order <env> <sys_id> <sys_id>…",
    );
  }
  const format = catalogueFormat(args);
  refuseRunOptions(args, "it reads the listed update sets and plans");
  const { name, sets } = orderInputs(args);
  const ctx = await oneInstanceContext(
    args,
    cwd,
    name,
    "order needs the instance to read: pass --instance <url>, name a registry instance, or set SNPF_INSTANCE or instanceUrl in the config file.",
  );
  const plan = await readCommitPlan(ctx, sets);
  process.exitCode =
    plan.status === "ordered" ? 0 : plan.status === "blocked" ? 1 : 3;
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  if (plan.status === "unreadable") {
    process.stderr.write(
      `holdshort: cannot plan the commit order: ${plan.note}.\n`,
    );
    return;
  }
  process.stdout.write(formatOrderPlan(plan));
}

/** `list` / `explain` print only pretty or json; any other format is exit 2. */
function catalogueFormat(args: ParsedArgs): "pretty" | "json" {
  if (args.format === "pretty" || args.format === "json") return args.format;
  throw new UsageError(
    `${args.command} supports --format pretty or json, not ${args.format}.`,
  );
}

/** One-line catalogue row: `name severity rule description`. */
function listLine(d: CheckDescriptor, nameWidth: number): string {
  const drift = d.inDefaultSuite ? "" : " (drift only)";
  return `${d.name.padEnd(nameWidth)}  ${(d.meta.severity ?? "-").padEnd(
    8,
  )}  ${(d.meta.rule ?? "-").padEnd(4)}  ${d.description}${drift}\n`;
}

/** `list`: the check catalogue — the default suite, then `test-drift`. */
function commandList(args: ParsedArgs): void {
  const format = catalogueFormat(args);
  if (args.positionals.length > 0) {
    throw new UsageError(
      `list takes no positional arguments, got: ${args.positionals.join(", ")}.`,
    );
  }
  const descriptors = describeChecks([...defaultChecks, testDrift]);
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(descriptors, null, 2)}\n`);
    return;
  }
  const width = Math.max(...descriptors.map((d) => d.name.length));
  process.stdout.write(descriptors.map((d) => listLine(d, width)).join(""));
}

/**
 * `demo` (RR-35): the default checks replayed against the bundled synthetic
 * recording. It exits 0 whatever the sample reports — the failures are
 * staged — so only a usage error (2) or a broken recording (3) is nonzero.
 * In json the banner goes to stderr, keeping stdout a parseable envelope.
 */
async function commandDemo(args: ParsedArgs): Promise<void> {
  const format = catalogueFormat(args);
  const { report, replay } = await runDemo();
  if (format === "json") {
    process.stderr.write(`${DEMO_BANNER}\n`);
    process.stdout.write(
      withReplayNote(
        render(report, "json", "demo", undefined, PLACEHOLDER_ORIGIN),
        "json",
        replay,
      ),
    );
    return;
  }
  const body = render(
    report,
    "pretty",
    undefined,
    ranChecks(defaultChecks, [report]),
  );
  process.stdout.write(`${DEMO_BANNER}\n\n${body}${demoFooter(report)}`);
}

/** `explain <check>`: everything the catalogue knows about one check. */
function commandExplain(args: ParsedArgs): void {
  const format = catalogueFormat(args);
  const [name, ...rest] = args.positionals;
  if (name === undefined || rest.length > 0) {
    throw new UsageError(
      'explain takes exactly one check name, e.g. "holdshort explain table-crud-acl".',
    );
  }
  const check = findCheck(name);
  if (!check) {
    const suggestions = closestNames(name, knownCheckNames());
    const hint =
      suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    throw new UsageError(
      `Unknown check "${name}". Run "holdshort list".${hint}`,
    );
  }
  const [d] = describeChecks([check]) as [CheckDescriptor];
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(d, null, 2)}\n`);
    return;
  }
  const m = d.meta;
  const lines = [`${d.name}${d.inDefaultSuite ? "" : " (drift only)"}`, ""];
  lines.push(d.description, "");
  if (m.rule !== undefined) {
    const title = RULE_TITLES[m.rule];
    lines.push(`Rule:        ${m.rule}${title ? ` — ${title}` : ""}`);
  }
  lines.push(`Severity:    ${m.severity ?? "-"}`);
  if (m.cwe && m.cwe.length > 0) {
    const cwe = m.cwe.map((n) => `CWE-${String(n)} ${CWE_NAMES[n] ?? ""}`);
    lines.push(`CWE:         ${cwe.map((c) => c.trim()).join("; ")}`);
  }
  lines.push(
    `Tables:      ${m.tables && m.tables.length > 0 ? m.tables.join(", ") : "-"}`,
  );
  const flags = [m.offline ? "offline" : "", m.serial ? "serial" : ""].filter(
    Boolean,
  );
  lines.push(`Flags:       ${flags.length > 0 ? flags.join(", ") : "-"}`);
  if (m.verdicts) {
    lines.push("", "Verdicts:");
    lines.push(`  pass  ${m.verdicts.pass}`);
    lines.push(`  warn  ${m.verdicts.warn}`);
    lines.push(`  fail  ${m.verdicts.fail}`);
  }
  if (m.remediation !== undefined) {
    lines.push("", "Remediation:", `  ${m.remediation}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

/**
 * Aborted on the first SIGINT: the running check is cut short, the remaining
 * ones report as aborted, the partial report is still printed, and the process
 * exits 130. A second SIGINT gets Node's default (immediate exit).
 */
const interrupt = new AbortController();

/**
 * CLI-10: a reader that closes the pipe early (`| head`, `| true`) must not
 * turn the run into an EPIPE crash with exit 1: stop writing and keep the
 * verdict's exit code. Any other stdout failure means the report was lost, so
 * it is a runtime error (exit 3).
 */
function guardStdout(): void {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") return;
    process.stderr.write(`holdshort: could not write stdout: ${err.message}\n`);
    process.exit(3);
  });
}

/**
 * CLI-11: the exit code until a command settles it. If the event loop drains
 * while a check is still pending (a promise that never settles), Node exits
 * with this code instead of 0 with no report.
 */
const UNSETTLED = 3;

/** A command that sets no exit code of its own succeeded: exit 0. */
function settled(): void {
  if (process.exitCode === UNSETTLED) process.exitCode = 0;
}

async function main(): Promise<void> {
  process.exitCode = UNSETTLED;
  guardStdout();
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    process.stdout.write(`${readVersion()}\n`);
    process.exitCode = 0;
    return;
  }
  if (args.help) {
    process.stdout.write(helpText(args.helpTopic));
    process.exitCode = 0;
    return;
  }

  const cwd = process.cwd();
  if (
    args.command !== "run" &&
    (args.baseline !== undefined ||
      args.writeBaseline !== undefined ||
      args.severity !== undefined)
  ) {
    throw new UsageError(
      `--baseline / --write-baseline / --severity apply to run only, not ${args.command}.`,
    );
  }
  // RR-13 (ARC-5): `sync` writes a manifest, not a report, so a threshold or
  // a report file would be silently dropped. Refuse them instead.
  if (
    args.command === "sync" &&
    (args.failOn !== undefined || args.outputs.length > 0)
  ) {
    throw new UsageError(
      "--fail-on / --output apply to run and drift, not sync: sync writes a manifest, not a report.",
    );
  }
  // CLI-16: doctor, list, explain, config and init write no gate report, so
  // these would be silently ignored there.
  if (
    args.command !== "run" &&
    args.command !== "drift" &&
    (args.failOn !== undefined ||
      (args.outputs.length > 0 && args.command !== "diff"))
  ) {
    throw new UsageError(
      args.command === "diff"
        ? "--fail-on applies to run and drift only, not diff: use --fail-on-new."
        : `--fail-on / --output apply to run and drift only, not ${args.command}.`,
    );
  }
  if (
    args.command !== "diff" &&
    (args.failOnNew || args.allowDifferentInstances)
  ) {
    throw new UsageError(
      `--fail-on-new / --allow-different-instances apply to diff only, not ${args.command}.`,
    );
  }
  if (args.command !== "run" && args.controlsPath !== undefined) {
    throw new UsageError(
      `--controls applies to run only, not ${args.command}.`,
    );
  }
  if (args.command !== "run" && args.changedSince !== undefined) {
    throw new UsageError(
      `--changed-since applies to run only, not ${args.command}.`,
    );
  }
  if (
    args.command !== "run" &&
    (args.plan ||
      args.maxRequests !== undefined ||
      args.rerunFailed !== undefined)
  ) {
    throw new UsageError(
      `--plan / --max-requests / --rerun-failed apply to run only, not ${args.command}.`,
    );
  }
  // N-24: the release format describes the release a run gates; no other
  // command reads one.
  if (args.command !== "run" && wantsRelease(args)) {
    const format =
      [args.format, ...args.outputs.map((o) => o.format)].find(
        isReleaseFormat,
      ) ?? "release";
    throw new UsageError(
      `--format ${format} applies to run only, not ${args.command}: it describes the release (update set or scope) a run gates.`,
    );
  }
  if (args.command !== "verify" && args.reportPath !== undefined) {
    throw new UsageError(
      `--report applies to verify only, not ${args.command}.`,
    );
  }
  if (args.command !== "config" && (args.out !== undefined || args.write)) {
    throw new UsageError(
      `--out / --write apply to config only, not ${args.command}.`,
    );
  }
  if (
    args.command !== "init" &&
    (args.ci !== undefined ||
      args.auth !== undefined ||
      args.multi ||
      args.yes ||
      args.check)
  ) {
    throw new UsageError(
      `--ci / --auth / --multi / --yes / --check apply to init only, not ${args.command}.`,
    );
  }
  // RR-32: --scope targets init's config and a run; --update-set a run only.
  if (
    args.scope !== undefined &&
    args.command !== "init" &&
    args.command !== "run"
  ) {
    throw new UsageError(
      `--scope applies to init and run only, not ${args.command}.`,
    );
  }
  if (args.updateSet !== undefined && args.command !== "run") {
    throw new UsageError(
      `--update-set applies to run only, not ${args.command}.`,
    );
  }
  if (args.command === "run") {
    for (const [flag, value, expected] of [
      ["--scope", args.scope, "the scope name (e.g. x_acme_app) or its sys_id"],
      ["--update-set", args.updateSet, "the update set's 32-character sys_id"],
    ] as const) {
      if (value !== undefined && !isSafeIdentifier(value.trim())) {
        throw new UsageError(
          `${flag} "${value}" contains characters outside [A-Za-z0-9_.-]. Pass ${expected}.`,
        );
      }
    }
  }
  switch (args.command) {
    case "init":
      await commandInit(args, cwd);
      settled();
      return;
    case "doctor":
      await commandDoctor(args, cwd);
      settled();
      return;
    case "config":
      await commandConfig(args, cwd, [...defaultChecks, testDrift]);
      settled();
      return;
    case "list":
      commandList(args);
      settled();
      return;
    case "explain":
      commandExplain(args);
      settled();
      return;
    case "demo":
      await commandDemo(args);
      settled();
      return;
    case "sync":
      await commandSync(args, cwd);
      settled();
      return;
    case "drift":
      await commandDrift(args, cwd);
      return;
    case "verify":
      await commandVerify(args, cwd);
      return;
    case "diff":
      commandDiff(args, cwd);
      return;
    case "order":
      await commandOrder(args, cwd);
      return;
    default:
      process.once("SIGINT", () => {
        interrupt.abort(
          new DOMException("Interrupted (SIGINT).", "AbortError"),
        );
      });
      await commandRun(args, cwd);
      if (interrupt.signal.aborted) process.exitCode = 130;
  }
}

void main().catch((err: unknown) => {
  // Print the message, not the stack: the stack is noise for a CLI user and can
  // echo internal paths. A typed SnError's message is already user-facing and
  // secret-free (credentials never appear in it).
  // SEC-5: an error message can carry server text; strip escapes and defang
  // workflow commands line by line.
  console.error(
    sanitizeLines(err instanceof Error ? err.message : String(err)),
  );
  // F-X-10: a refused request carries its likely causes; print them as hints.
  if (err instanceof SnAuthError && err.diagnosis.length > 0) {
    console.error(
      ["  Possible causes:", ...err.diagnosis.map((d) => `  - ${d}`)].join(
        "\n",
      ),
    );
  }
  // Split exit codes (CC-41, A-4): a usage/config error (wrong invocation,
  // invalid config, registry or manifest) exits 2; anything else that escapes
  // the command — a network or HTTP failure outside the checks, an unreadable
  // or unwritable file, a crash — is a runtime error and exits 3, so CI can
  // tell "the tool could not run" apart from "a check failed" (exit 1, set by
  // the command through process.exitCode). Failures inside a check stay `fail`
  // rows (fail-closed), so they still exit 1.
  // CLI-18: a SIGINT that ended in a throw still exits 130, the interrupt's
  // code, not 3.
  if (interrupt.signal.aborted) process.exit(130);
  process.exit(err instanceof UsageError ? 2 : 3);
});
