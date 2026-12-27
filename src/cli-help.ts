/**
 * RR-33 (DX-5): the CLI's help text, one source for every subcommand.
 *
 * `holdshort --help` prints a short global overview; `<command>
 * --help`, `<command> -h` and `help <command>` print that command's usage,
 * its options, the environment it reads, examples and exit codes. The longer
 * reference blocks (authentication variables, exit codes) are help topics:
 * `help auth`, `help exit-codes`.
 *
 * Every option lives once in {@link FLAG_HELP} with the commands it applies
 * to; a command's help lists exactly its rows. A test keeps the table in step
 * with the parser's options.
 */

/**
 * Subcommand: run checks, try them offline on sample data (`demo`), sync a
 * manifest, compare two instances, check that a gated release is unchanged
 * (`verify`), plan the commit order of several update sets (`order`), compare
 * two JSON reports (`diff`), browse the
 * check catalogue (`list` / `explain`), work on the config file (`config
 * schema | validate | migrate`), scaffold a project (`init`), or check that
 * the account and transport can run the gate (`doctor`). In help order.
 */
export type Subcommand =
  | "run"
  | "demo"
  | "sync"
  | "drift"
  | "verify"
  | "order"
  | "diff"
  | "list"
  | "explain"
  | "config"
  | "init"
  | "doctor";

export const SUBCOMMANDS: readonly Subcommand[] = [
  "run",
  "demo",
  "sync",
  "drift",
  "verify",
  "order",
  "diff",
  "list",
  "explain",
  "config",
  "init",
  "doctor",
];

/** Reference topics `help <topic>` prints besides the subcommands. */
export const HELP_TOPICS = ["auth", "exit-codes"] as const;
export type HelpTopic = Subcommand | (typeof HELP_TOPICS)[number];

/** One option row: its spelling, a one-line description, where it applies. */
export interface FlagHelp {
  readonly flags: string;
  readonly desc: string;
  readonly commands: readonly Subcommand[];
}

const BIN = "holdshort";
const DOCS = "https://ivanbbaev.github.io/servicenow-preflight/";
/** Width the help is wrapped to, and the column descriptions start at. */
const WIDTH = 80;
const DESC_COLUMN = 26;

const NETWORKED: readonly Subcommand[] = [
  "run",
  "sync",
  "doctor",
  "verify",
  "order",
];

/**
 * Every option, once per distinct meaning. A flag whose meaning differs
 * between commands (`--format`, `--force`, `--instance`, `--fail-on`) has a
 * row per meaning; no command lists the same flag twice.
 */
export const FLAG_HELP: readonly FlagHelp[] = [
  // Target selection.
  {
    flags: "-i, --instance <url>",
    desc: "Target instance URL; a bare host gets https://",
    commands: ["run", "doctor", "verify", "order"],
  },
  {
    flags: "-i, --instance <url>",
    desc: "Instance URL written to the scaffolded config",
    commands: ["init"],
  },
  {
    flags: "--scope, --update-set",
    desc: "This run's app scope (name or sys_id) / update set",
    commands: ["run"],
  },
  {
    flags: "-e, --env <name>",
    desc: "Registry instance (same as the [env] positional)",
    commands: NETWORKED,
  },
  {
    flags: "-e, --env <name>",
    desc: "The instance to compare, for reports of several (run --all)",
    commands: ["diff"],
  },
  {
    flags: "--all",
    desc: "Run every instance in the registry",
    commands: ["run"],
  },
  {
    flags: "--registry <path>",
    desc: "Registry file; a given path must exist",
    commands: ["run", "sync", "drift", "doctor", "verify", "order"],
  },
  {
    flags: "--config <path>",
    desc: "Path to a preflight config file",
    commands: [...NETWORKED, "config"],
  },
  {
    flags: "--allow-config-code",
    desc: "Load a .js/.mjs config file (it runs as code)",
    commands: [...NETWORKED, "config"],
  },
  {
    flags: "--allow-insecure-http",
    desc: "Accept an http:// instance URL with credentials",
    commands: NETWORKED,
  },
  {
    flags: "--allow-no-auth",
    desc: "Under CI, accept no credentials (else exit 2)",
    commands: ["run", "sync", "verify", "order"],
  },
  // Check selection.
  {
    flags: "--only / --skip <csv>",
    desc: "Run only, or skip, these checks (comma-separated)",
    commands: ["run", "doctor"],
  },
  {
    flags: "--changed-since <when>",
    desc: "Only checks whose tables changed since 7d or a date",
    commands: ["run"],
  },
  {
    flags: "--severity <check>=<s>",
    desc: "Report a check as fail, warn or off (repeatable)",
    commands: ["run"],
  },
  // Output.
  {
    flags: "--format <fmt>, --json",
    desc: "pretty, json (--json), junit, sarif, markdown, html, github, azure, gitlab, sonar, release, release-json",
    commands: ["run"],
  },
  {
    flags: "--format <fmt>",
    desc: "pretty (default), json, junit, sarif, markdown, html, github, azure, gitlab, sonar",
    commands: ["drift", "doctor"],
  },
  {
    flags: "--format <fmt>",
    desc: "pretty (default) or json",
    commands: ["demo", "list", "explain", "order", "verify"],
  },
  {
    flags: "--format <fmt>",
    desc: "pretty (default), json or markdown",
    commands: ["diff"],
  },
  {
    flags: "--json",
    desc: "Shorthand for --format json",
    commands: [
      "demo",
      "drift",
      "doctor",
      "list",
      "explain",
      "order",
      "verify",
      "diff",
    ],
  },
  {
    flags: "--output <fmt>=<path>",
    desc: "Also write the report as <fmt> to <path> (repeatable)",
    commands: ["run", "drift"],
  },
  {
    flags: "--output <fmt>=<path>",
    desc: "Also write the diff as <fmt> to <path> (repeatable)",
    commands: ["diff"],
  },
  {
    flags: "--fail-on <level>",
    desc: "Exit 1 on fail (default) or warn (env SNPF_FAIL_ON)",
    commands: ["run"],
  },
  {
    flags: "--fail-on <level>",
    desc: "Exit 1 on fail rows (default) or also on warn rows",
    commands: ["drift"],
  },
  {
    flags: "--no-summary",
    desc: "Skip the GitHub step summary (env SNPF_SUMMARY=0)",
    commands: ["run"],
  },
  {
    flags: "--controls <path>",
    desc: "Add a control table to markdown / html (JSON file)",
    commands: ["run"],
  },
  {
    flags: "--timings",
    desc: "Print per-check time, requests, retries and cache hits",
    commands: ["run"],
  },
  // Time and load.
  {
    flags: "--timeout <dur>",
    desc: "Per-check limit, e.g. 30s (env SNPF_CHECK_TIMEOUT)",
    commands: ["run"],
  },
  {
    flags: "--run-timeout <dur>",
    desc: "Budget for each instance's whole run, e.g. 10m",
    commands: ["run"],
  },
  {
    flags: "--concurrency <n>",
    desc: "Checks at once, 1-32 (default 4; env SNPF_CONCURRENCY)",
    commands: ["run"],
  },
  {
    flags: "--max-inflight <n>",
    desc: "Requests in flight, 1-64 (env SNPF_MAX_INFLIGHT)",
    commands: ["run", "sync", "verify", "order"],
  },
  {
    flags: "--rps <n>",
    desc: "Requests started per second, 0.5-100 (env SNPF_RPS)",
    commands: ["run", "sync", "verify", "order"],
  },
  {
    flags: "--no-cache",
    desc: "Do not share reads between checks (env SNPF_CACHE=0)",
    commands: ["run"],
  },
  {
    flags: "--max-requests <n>",
    desc: "Stop after n requests per instance (partial, exit 3)",
    commands: ["run"],
  },
  // Diagnostics and offline runs.
  {
    flags: "--rerun-failed <file>",
    desc: "Re-run a JSON report's failed checks (partial run)",
    commands: ["run"],
  },
  {
    flags: "--plan",
    desc: "Show the checks, tables and roles; make no request",
    commands: ["run"],
  },
  {
    flags: "--trace <path>",
    desc: "Write a local NDJSON trace (env SNPF_TRACE)",
    commands: ["run"],
  },
  {
    flags: "--record <dir>",
    desc: "Also write each response, redacted, for --replay",
    commands: ["run"],
  },
  {
    flags: "--record-raw",
    desc: "With --record, keep names and emails",
    commands: ["run"],
  },
  {
    flags: "--replay <dir>",
    desc: "Answer every request from a recording; no network",
    commands: ["run"],
  },
  // Baselines.
  {
    flags: "--baseline[=path]",
    desc: "Demote findings recorded in a baseline file to warn",
    commands: ["run"],
  },
  {
    // With --force (the init row documents the flag): one line, so `run
    // --help` stays within its 50 lines.
    flags: "--write-baseline[=path]",
    desc: "Write a baseline of non-pass rows (--force overwrites)",
    commands: ["run"],
  },
  // sync.
  {
    flags: "--with-last-run",
    desc: "Also pull each test's most recent result",
    commands: ["sync"],
  },
  {
    flags: "--allow-empty",
    desc: "Commit an empty snapshot over a non-empty manifest",
    commands: ["sync"],
  },
  // drift.
  {
    flags: "--max-age <dur>",
    desc: "Fail on a manifest older than <dur>, e.g. 7d",
    commands: ["drift"],
  },
  {
    flags: "--allow-stage-skip",
    desc: "Warn, not fail, when <dst> skips a promotesTo stage",
    commands: ["drift"],
  },
  {
    flags: "--require-passing-runs",
    desc: "Fail, not warn, when a source test's last run failed",
    commands: ["drift"],
  },
  // verify.
  {
    flags: "--report <file>",
    desc: "The JSON report of the run whose seal to check",
    commands: ["verify"],
  },
  // diff.
  {
    flags: "--fail-on-new",
    desc: "Exit 1 on a new fail or error finding, a warning that now fails, a failing finding the new report cannot vouch for, a check that became an error, or findings cut at the cap",
    commands: ["diff"],
  },
  {
    flags: "--allow-different-instances",
    desc: "Compare reports of two different instances",
    commands: ["diff"],
  },
  // config.
  {
    flags: "--out <file>",
    desc: "schema: write the JSON Schema to <file> instead of stdout",
    commands: ["config"],
  },
  {
    flags: "--write",
    desc: "migrate: rewrite the config file instead of printing a diff",
    commands: ["config"],
  },
  // init.
  {
    flags: "--scope <scope>",
    desc: "Application scope written to the config",
    commands: ["init"],
  },
  {
    flags: "--multi",
    desc: "Scaffold a multi-instance registry",
    commands: ["init"],
  },
  {
    flags: "--ci <provider>",
    desc: "CI pipeline to scaffold: github, gitlab, azure, bitbucket, jenkins or none",
    commands: ["init"],
  },
  {
    flags: "--auth <method>",
    desc: "Auth method: basic, oauth-client, bearer or mtls",
    commands: ["init"],
  },
  {
    flags: "--force",
    desc: "Overwrite existing files",
    commands: ["init"],
  },
  {
    flags: "-y, --yes",
    desc: "Accept the defaults without prompting",
    commands: ["init"],
  },
  {
    flags: "--check",
    desc: "Run doctor against the scaffolded config afterwards",
    commands: ["init"],
  },
];

interface CommandHelp {
  readonly usage: readonly string[];
  readonly summary: string;
  readonly env?: string;
  readonly examples: readonly string[];
  readonly exit: string;
  readonly seeAlso: string;
}

const COMMAND_HELP: Readonly<Record<Subcommand, CommandHelp>> = {
  run: {
    usage: ["run [env] [options]   (or: holdshort [env] [options])"],
    summary: "Run the checks against an instance and print a report.",
    env: "SNPF_INSTANCE, SNPF_SCOPE, SNPF_UPDATE_SET, SNPF_PRECEDENCE, SNPF_PROXY, SNPF_NO_PROXY, SNPF_ALLOWED_HOSTS; credentials: see help auth.",
    examples: [
      "holdshort run -i https://dev12345.service-now.com --scope x_acme_app",
      "holdshort run prod --format sarif --output junit=preflight.xml",
    ],
    exit: "0 pass, 1 a check failed, 2 usage error, 3 runtime error, 130 Ctrl-C",
    seeAlso: "doctor, list, explain, help auth",
  },
  demo: {
    usage: ["demo [--format pretty|json]"],
    summary:
      "Run the default checks offline against a bundled recording of a synthetic scoped app (x_demo_app): a sample report with staged failures. No instance, config, credentials or network.",
    examples: ["holdshort demo", "holdshort demo --json"],
    exit: "0 the demo ran (its staged failures do not set the exit; a real run would exit 1), 2 usage error, 3 the bundled recording is missing or incomplete",
    seeAlso: "run, explain, init",
  },
  sync: {
    usage: ["sync <env> [options]"],
    summary:
      "Pull a registry instance's ATF metadata into its state manifest, for drift.",
    env: "SNPF_<ENV>_* (else SNPF_*) credentials, SNPF_PROXY, SNPF_NO_PROXY, SNPF_ALLOWED_HOSTS; see help auth.",
    examples: ["holdshort sync dev", "holdshort sync test --with-last-run"],
    exit: "0 synced, 2 usage or config error (no registry, unknown env), 3 runtime error",
    seeAlso: "drift, help auth",
  },
  drift: {
    usage: ["drift <src> <dst> [options]"],
    summary:
      "Compare two synced manifests: the promote gate from <src> to <dst>. Reads local manifests only; no network.",
    examples: [
      "holdshort drift dev test",
      "holdshort drift test prod --max-age 7d --require-passing-runs",
    ],
    exit: "0 gate passed, 1 gate blocked or a manifest too old, 2 usage error or manifest never synced",
    seeAlso: "sync",
  },
  verify: {
    usage: ["verify [env] --report <file> [options]"],
    summary:
      "Read the update set or scope a run sealed again and compare it with the seal in that run's JSON report: did the release change after the gate? The instance comes from --instance, the registry, the config or SNPF_INSTANCE, never from the report, and must be the one the report names. For an --all report, name the instance. The seal is a digest: it catches a changed release. With SNPF_SEAL_KEY set (real environment only, 32 characters or more) run also signs the report and verify refuses one that is unsigned or was edited.",
    env: "SNPF_INSTANCE, SNPF_SEAL_KEY, SNPF_PROXY, SNPF_NO_PROXY, SNPF_ALLOWED_HOSTS; credentials: see help auth.",
    examples: [
      "holdshort run prod --update-set <sys_id> --output json=gate.json",
      "holdshort verify prod --report gate.json",
      "holdshort verify prod --report gate.json --json",
    ],
    exit: "0 the release matches its seal, 1 it changed, 2 no complete seal, an unusable report, another instance or usage error, 3 the release could not be read in full",
    seeAlso: "run, help auth",
  },
  order: {
    usage: ["order [env] <sys_id> <sys_id>... [options]"],
    summary:
      "Plan the order to commit several update sets in on one target. When two sets capture the same record, the set with the newer version (sys_recorded_at) commits later; a set batched under another listed set commits after it, and one batched under an unlisted set blocks the plan. Two sets that need each other first must be merged. Only record keys are read, never the record XML. The argument order never changes the plan.",
    env: "SNPF_INSTANCE, SNPF_PROXY, SNPF_NO_PROXY, SNPF_ALLOWED_HOSTS; credentials: see help auth.",
    examples: [
      "holdshort order prod <sys_id> <sys_id> <sys_id>",
      "holdshort order -i https://dev12345.service-now.com <sys_id> <sys_id> --json",
    ],
    exit: "0 ordered, 1 no safe order (a cycle that needs a merge, a tie on a shared record, a set batched under an unlisted set), 2 usage error, 3 the sets could not be read in full",
    seeAlso: "verify, help auth",
  },
  diff: {
    usage: ["diff <old.json> <new.json> [options]"],
    summary:
      "Compare two JSON reports (run --format json): per check, the findings that are new, fixed and unchanged, matched by finding id, and the checks whose status changed. A finding is fixed only when the new report can say so: a check that did not run, read nothing, errored or had its findings cut at the cap leaves the old findings not confirmed fixed. Reads the two files only: no instance, config, credentials or network.",
    examples: [
      "holdshort diff main.json pr.json",
      "holdshort diff main.json pr.json --fail-on-new --output markdown=diff.md",
    ],
    exit: "0 compared, whatever changed; with --fail-on-new, 1 on a new fail or error finding, a warning that now fails, a failing finding the new report cannot vouch for, a check that became an error or findings cut at the cap; 2 an unusable report, reports of different instances or usage error; 3 an --output file could not be written",
    seeAlso: "run, verify",
  },
  list: {
    usage: ["list [--format pretty|json]"],
    summary:
      "List every check: name, severity, rule and description. No credentials or network.",
    examples: ["holdshort list", "holdshort list --json"],
    exit: "0 listed, 2 usage error",
    seeAlso: "explain",
  },
  explain: {
    usage: ["explain <check> [--format pretty|json]"],
    summary:
      "Show one check's rule, tables, verdicts and remediation. No credentials or network.",
    examples: [
      "holdshort explain table-crud-acl",
      "holdshort explain secret-in-scripts --json",
    ],
    exit: "0 explained, 2 unknown check or usage error",
    seeAlso: "list",
  },
  config: {
    usage: [
      "config schema [--out <file>]",
      "config validate [--config <path>]",
      "config migrate [--write]",
      "config presets",
    ],
    summary:
      'schema prints the config JSON Schema; validate reports every config problem; migrate moves shared options into per-check entries (a diff, or a rewrite with --write); presets prints the built-in presets a config can name in "extends". No credentials or network.',
    examples: [
      "holdshort config validate --config preflight.config.json",
      "holdshort config schema --out preflight.schema.json",
    ],
    exit: "0 ok, 2 a config problem or usage error, 3 runtime error",
    seeAlso: "init, doctor",
  },
  init: {
    usage: ["init [options]"],
    summary:
      "Scaffold the config, registry, CI pipeline and .gitignore. Prompts on a TTY unless --yes; never writes credentials. Without --check, no network.",
    examples: [
      "holdshort init",
      "holdshort init --yes --ci github --auth oauth-client --check",
    ],
    exit: "0 scaffolded, 1 the --check doctor failed, 2 usage error or a file exists",
    seeAlso: "doctor, config",
  },
  doctor: {
    usage: ["doctor [env] [options]"],
    summary:
      "Read-only readiness report: config sources, DNS/proxy, auth, basic-auth restriction, account role, table read access, CI/CD API and runtime.",
    env: "SNPF_INSTANCE, SNPF_PROXY, SNPF_NO_PROXY, SNPF_ALLOWED_HOSTS; credentials: see help auth.",
    examples: [
      "holdshort doctor -i https://dev12345.service-now.com",
      "holdshort doctor prod --json",
    ],
    exit: "0 ready, 1 a doctor row failed, 2 usage or config error, 3 runtime error",
    seeAlso: "init, run, help auth",
  },
};

const AUTH_HELP = `Authentication (via environment / .env — never the config file, never logged)

Per instance, prefix any SNPF_* var with the instance name, e.g.
SNPF_DEV_USER / SNPF_PROD_TOKEN; the unprefixed SNPF_* is the fallback.

  SNPF_INSTANCE                Instance URL (or use --instance)
  SNPF_ALLOW_INSECURE_HTTP=1   Accept an http:// instance URL with
                               credentials (or --allow-insecure-http)
  SNPF_ALLOW_CONFIG_CODE=1     Load a .js/.mjs config file (or
                               --allow-config-code); .env cannot set it
  SNPF_ALLOWED_HOSTS           Hosts credentials may be sent to, e.g.
                               *.service-now.com,dev.example.com:8443
                               (instance and SNPF_OAUTH_TOKEN_URL; else exit 2)
  SNPF_PRECEDENCE              file (the 1.x default) or env: which wins when
                               the environment and the config file disagree
With credentials set, an SNPF_INSTANCE that differs from the config file's
instanceUrl (or a registry url) is exit 2; under CI, .env cannot set the
instance, token URL, proxy, CA or precedence.

  SNPF_AUTH                    Force a method; otherwise it is auto-detected:
                               basic | token | apikey | oauth-password
                               | oauth-client | oauth-refresh | oauth-jwt
                               (bearer and oauth are aliases of token;
                               any other value is a config error, exit 2)
  Basic:        SNPF_USER, SNPF_PASS
                + SNPF_MFA_TOTP_SECRET (or SNPF_MFA_CODE) → MFA code
                  (SNPF_MFA_TOTP_DIGITS, _PERIOD; experimental)
  Static token: SNPF_TOKEN
  API key:      SNPF_API_KEY                         (x-sn-apikey; Tokyo+)
  OAuth grant:  SNPF_OAUTH_CLIENT_ID, SNPF_OAUTH_CLIENT_SECRET
                + SNPF_OAUTH_REFRESH_TOKEN           → refresh_token grant
                + SNPF_USER/SNPF_PASS                → password grant
                + SNPF_OAUTH_JWT_KEY (or _ASSERTION) → jwt-bearer grant
                (else client_credentials)
                SNPF_OAUTH_TOKEN_URL                 override token endpoint
  JWT extras:   SNPF_OAUTH_JWT_KID, _SUB, _AUD, _ISS
  Mutual TLS:   SNPF_MTLS_CERT, SNPF_MTLS_KEY, SNPF_MTLS_CA,
                SNPF_MTLS_PASSPHRASE
A value beginning with '@' (PEM / key / assertion vars) is read from that file.

A secret may come from a command that prints it, run without a shell and read
from the real environment only (never .env); with the plain variable set as
well the run is refused:
  SNPF_PASSWORD_CMD (for SNPF_PASS), SNPF_TOKEN_CMD, SNPF_API_KEY_CMD,
  SNPF_OAUTH_CLIENT_SECRET_CMD, SNPF_OAUTH_REFRESH_TOKEN_CMD,
  SNPF_OAUTH_JWT_KEY_CMD, SNPF_OAUTH_JWT_ASSERTION_CMD,
  SNPF_MTLS_PASSPHRASE_CMD, SNPF_MFA_TOTP_SECRET_CMD

See also: doctor --help (tries the credentials against an instance).
`;

const EXIT_CODES_HELP = `Exit codes

  0  no check failed
  1  a check failed (including a selection that matched zero checks, and a
     drift/promote or manifest-age gate that blocked)
  2  a usage or configuration error (unknown option, missing flag value,
     bad --format / --max-age / --timeout, a required registry absent, a
     --registry path that does not exist, an invalid config, registry or state
     manifest file, a drift manifest that was never synced)
  3  a runtime error: the tool could not run (a network or HTTP failure
     outside the checks, e.g. during sync; an unreadable or unwritable file;
     an unexpected crash). Failures inside a check are fail rows (exit 1).
     Also a run whose --max-requests budget was spent: its partial report
     is printed first and never passes
  130 interrupted (Ctrl-C): the partial report is printed first; checks cut
     short or never started fail as aborted

  demo exits 0 even though its sample report has failures; a real run with
  the same report would exit 1. verify exits 1 when the release changed
  after the gate, 2 when the report has no complete seal, and 3 when the
  release cannot be read in full now. order exits 1 when no commit order is
  safe and 3 when the update sets cannot be read in full. diff exits 0
  whatever changed between the two reports; with --fail-on-new it exits 1 on
  a new fail or error finding, a finding that was a warning and now fails, a
  failing finding the new report cannot say is gone, a check that became an
  error, or a check whose findings were cut at the cap, and 2 on a report it cannot use.
`;

/** Greedy word wrap of `text` to `width`, continuation lines indented. */
function wrap(text: string, first: string, indent: number): string[] {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!empty && line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = " ".repeat(indent) + word;
    } else {
      line += (empty ? "" : " ") + word;
    }
    empty = false;
  }
  lines.push(line);
  return lines;
}

/** One `  <flags>  <desc>` row, the description wrapped at its column. */
function flagRow(f: FlagHelp): string[] {
  const head = `  ${f.flags}`;
  if (head.length + 1 > DESC_COLUMN) {
    return [head, ...wrap(f.desc, " ".repeat(DESC_COLUMN), DESC_COLUMN)];
  }
  return wrap(f.desc, head.padEnd(DESC_COLUMN), DESC_COLUMN);
}

/**
 * The long option names (`--format`) the help documents, for `command` only
 * when given. DX-11 matches an unknown option against them.
 */
export function longFlags(command?: Subcommand): string[] {
  const rows = command ? flagsFor(command) : FLAG_HELP;
  const names = rows.flatMap((f) => f.flags.match(/--[a-z][a-z0-9-]*/g) ?? []);
  return [...new Set(names)];
}

/** The option rows a subcommand's help lists, in table order. */
export function flagsFor(command: Subcommand): FlagHelp[] {
  return FLAG_HELP.filter((f) => f.commands.includes(command));
}

/** `<command> --help`: usage, summary, options, env, examples, exit codes. */
export function commandHelp(command: Subcommand): string {
  const spec = COMMAND_HELP[command];
  const out: string[] = [];
  spec.usage.forEach((u, i) => {
    out.push(`${i === 0 ? "Usage: " : "       "}${BIN} ${u}`);
  });
  out.push("", ...wrap(spec.summary, "", 0), "", "Options:");
  for (const f of flagsFor(command)) out.push(...flagRow(f));
  out.push(
    ...flagRow({ flags: "-h, --help", desc: "Show this help", commands: [] }),
  );
  if (spec.env) {
    out.push("", ...wrap(spec.env, "Environment: ", 2));
  }
  out.push("", "Examples:", ...spec.examples.map((e) => `  ${e}`));
  out.push("", ...wrap(spec.exit, "Exit codes: ", 2));
  out.push(
    ...wrap(
      spec.seeAlso
        .split(", ")
        .map((s) => (s.startsWith("help ") ? s : `${s} --help`))
        .join(", "),
      "See also: ",
      2,
    ),
  );
  return `${out.join("\n")}\n`;
}

/** Bare `--help`: the command list, global options and where to go next. */
export function globalHelp(): string {
  const commands: [string, string][] = [
    ["run [env]", "Run checks against an instance (the default command)"],
    ["demo", "Try the checks offline on bundled sample data"],
    ["sync <env>", "Pull ATF metadata into a state manifest"],
    ["drift <src> <dst>", "Compare two instances' manifests (promote gate)"],
    [
      "verify --report <f>",
      "Check a gated release is unchanged since the gate",
    ],
    ["order <set...>", "Plan the commit order of several update sets"],
    ["diff <old> <new>", "Show what changed between two JSON reports"],
    ["list", "List every check"],
    ["explain <check>", "Show one check's rule, tables and remediation"],
    ["config <action>", "Print the config schema, validate or migrate it"],
    ["init", "Scaffold the config, registry, CI pipeline, .gitignore"],
    ["doctor [env]", "Read-only readiness report for an instance"],
  ];
  const globals: FlagHelp[] = [
    {
      flags: "-i, --instance <url>",
      desc: "Target instance URL",
      commands: [],
    },
    { flags: "-e, --env <name>", desc: "Registry instance name", commands: [] },
    { flags: "--registry <path>", desc: "Registry file", commands: [] },
    { flags: "--config <path>", desc: "Preflight config file", commands: [] },
    {
      flags: "--format <fmt>",
      desc: "Output format (--json for json)",
      commands: [],
    },
    {
      flags: "-h, --help",
      desc: "Show help; <command> --help for one command",
      commands: [],
    },
    {
      flags: "-v, --version",
      desc: "Print the version and exit",
      commands: [],
    },
  ];
  const out: string[] = [
    `${BIN} — pre-deployment checks for ServiceNow`,
    "",
    `Usage: ${BIN} <command> [options]`,
    "Also installed as snpf and servicenow-preflight (the pre-rename name).",
    "",
    "Commands:",
    ...commands.map(([c, d]) => `  ${c.padEnd(DESC_COLUMN - 2)}${d}`),
    "",
    "Common options:",
    ...globals.flatMap(flagRow),
    "",
    "Examples:",
    "  holdshort demo",
    "  holdshort run -i https://dev12345.service-now.com",
    "  holdshort sync test && holdshort drift test prod",
    "  holdshort doctor prod",
    "",
    "More help:",
    `  ${BIN} <command> --help   Options, environment and examples`,
    `  ${BIN} help auth          Authentication environment variables`,
    `  ${BIN} help exit-codes    What each exit code means`,
    `  Docs: ${DOCS}`,
  ];
  return `${out.join("\n")}\n`;
}

/** The help for a topic; `undefined` prints the global help. */
export function helpText(topic: HelpTopic | undefined): string {
  if (topic === undefined) return globalHelp();
  if (topic === "auth") return AUTH_HELP;
  if (topic === "exit-codes") return EXIT_CODES_HELP;
  return commandHelp(topic);
}

/** Whether `name` is a valid `help <topic>` argument. */
export function isHelpTopic(name: string): name is HelpTopic {
  return (
    (SUBCOMMANDS as readonly string[]).includes(name) ||
    (HELP_TOPICS as readonly string[]).includes(name)
  );
}
