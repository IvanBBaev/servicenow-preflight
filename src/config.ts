import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { basename, resolve, isAbsolute } from "node:path";
import type { CheckSelection, PreflightAuth, SnTls } from "./types.js";
import { isSafeIdentifier } from "./http/query.js";
import { parseProxyUrl } from "./http/proxy.js";
import { limitProblem } from "./http/limiter.js";
import { decodeBase32, totpOptionsProblem } from "./http/totp.js";
import type { SnMfa } from "./http/client.js";
import { concurrencyProblem } from "./runner/pool.js";
import type { SeverityPolicy } from "./policy.js";
import {
  SecretCommandError,
  parseSecretCommand,
  runSecretCommand,
} from "./secret-command.js";
import {
  describeChain,
  ExtendsError,
  mergeConfigFiles,
  readConfigChain,
  type PresetConfigs,
} from "./options/extends.js";

/**
 * Configuration loading for the preflight run.
 *
 * A config file (`preflight.config.json` / `.js` / `.mjs`) declares the target
 * instance, which checks to run, and per-check options. Credentials NEVER live
 * in the config file — they come from the environment (or a `.env` file) and
 * are read here into a {@link PreflightAuth}. Secrets are never logged.
 */

/**
 * A user-fixable error: the CLI was invoked incorrectly, or its configuration /
 * registry / manifest inputs are invalid. The CLI maps it to exit code `2`
 * (distinct from exit `1`, which signals that a check `fail`ed). Thrown by the
 * argument parser, the command pre-condition guards, config-file validation,
 * and registry validation.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** The parsed, file-based portion of the configuration. */
export interface PreflightConfig {
  /**
   * Base config files this one extends: local JSON files, relative to this
   * file, applied in order with this file on top (see `src/options/extends.ts`
   * for the merge rule of each key). {@link loadConfig} resolves it, so the
   * `config` it returns no longer carries the key.
   */
  extends?: string | string[];
  /**
   * Base URL of the target instance. A bare host gets `https://` prepended
   * (DX-4); a cleartext `http:` URL with credentials needs
   * `--allow-insecure-http` / `SNPF_ALLOW_INSECURE_HTTP=1` (SEC-7).
   */
  instanceUrl?: string;
  /** Target scope (scoped-app sys_id or scope name). */
  scope?: string;
  /** Target update set sys_id. */
  updateSetId?: string;
  /** Check selection: run only these / skip these (by check name). */
  select?: CheckSelection;
  /**
   * Per-check options, keyed by check name: each entry is shallow-merged over
   * {@link options} for that check only (`PreflightContext.checkOptions`).
   * Unknown check names are a usage error.
   */
  checks?: Record<string, Record<string, unknown>>;
  /** Arbitrary options forwarded to checks. */
  options?: Record<string, unknown>;
  /**
   * Outbound HTTP(S) forward proxy URL for reaching the instance (SR-5).
   * Mirrors `SNPF_PROXY` (the config file wins when both are present) and is
   * handed to the client as its explicit proxy, which outranks the standard
   * `HTTPS_PROXY`/`https_proxy` variables. Proxy credentials belong in the
   * URL userinfo of the `SNPF_PROXY` environment variable, not in this file —
   * the config file must stay committable.
   */
  proxy?: string;
  /**
   * Extra `NO_PROXY`-style bypass entries (mirrors `SNPF_NO_PROXY`), merged
   * with `NO_PROXY`/`no_proxy`: comma-separated hostnames or host suffixes,
   * each with an optional `:port`, or `*` to force direct connections.
   */
  noProxy?: string;
  /**
   * Baseline of accepted findings (see `src/baseline.ts`): `true` loads the
   * default `.preflight/baseline.json` (per-instance file first for a registry
   * instance), a string names the file (relative to the working directory).
   * `false` or absent disables it. The `--baseline` flag wins over this key.
   */
  baseline?: string | boolean;
  /**
   * Severity policy (see `src/policy.ts`): per-check `"fail"` / `"warn"` /
   * `"off"` overrides of how a non-pass result is reported. `--severity`
   * entries win over this key for the same check. Unknown check names are a
   * usage error.
   */
  severity?: SeverityPolicy;
  /**
   * Run-level exit threshold (F-X-17): `"fail"` (the default) fails the run
   * on a `fail` row only; `"warn"` also on a `warn` row that no baseline
   * accepted. Rows keep their statuses. `--fail-on` and `SNPF_FAIL_ON` win.
   */
  failOn?: FailOn;
}

/** What {@link loadConfig} resolves: the file config plus resolved auth. */
export interface LoadedConfig {
  /** The file-based configuration (empty object when no file is found). */
  config: PreflightConfig;
  /** Auth resolved from the environment, or `undefined` when none is set. */
  auth?: PreflightAuth;
  /**
   * Mutual-TLS client certificate resolved from the environment, or `undefined`
   * when none is configured. Resolves independently of `auth`.
   */
  tls?: SnTls;
  /** Absolute path of the config file that was loaded, if any. */
  configPath?: string;
  /**
   * The `SNPF_*_CMD` variables whose command supplied a secret in `auth` or
   * `tls` (N-30), by name; absent when none did. Names only, never a command
   * line or a value.
   */
  credentialCommands?: readonly string[];
  /**
   * Every config file that was read, in the order applied: the bases named by
   * `extends` first, the file at {@link configPath} last; empty when there is
   * no config file. Each entry holds the file's own content before merging
   * (for a file that extends nothing, the same object as {@link config}).
   */
  configFiles: ReadonlyArray<{ path: string; config: PreflightConfig }>;
  /**
   * The environment the config was resolved from: the `env` option (or
   * `process.env`) with `.env` values filled in. Pass it to
   * `createSnClient({ env })` so proxy variables from `.env` apply too.
   */
  env: NodeJS.ProcessEnv;
  /**
   * Request limits from `SNPF_MAX_INFLIGHT` / `SNPF_RPS` (namespaced like the
   * credentials), when set. Pass them to `createSnClient` (F-X-1).
   */
  limits: RequestLimits;
  /**
   * `SNPF_CACHE` as a switch (`0`/`false`/`off`/`no` or `1`/`true`/`on`/`yes`),
   * when set. The CLI caches reads unless this is `false` (F-X-2).
   */
  cache?: boolean;
  /** `SNPF_CONCURRENCY` (checks run at once, 1-32), when set (F-X-3). */
  concurrency?: number;
  /** `SNPF_FAIL_ON` (`fail` or `warn`), when set (F-X-17). */
  failOn?: FailOn;
  /**
   * `SNPF_ALLOW_INSECURE_HTTP` as a switch, when set (SEC-7). Pass it to
   * `createSnClient({ allowInsecureHttp })` to accept a cleartext `http:`
   * instance URL with credentials.
   */
  allowInsecureHttp?: boolean;
  /**
   * `SNPF_ALLOWED_HOSTS` (namespaced like the credentials), lowercased, when
   * set (RR-27): the hosts credentials may be sent to — `host`, `*.suffix`,
   * each with an optional `:port`. Enforced by {@link assertCredentialTarget}.
   */
  allowedHosts?: readonly string[];
  /**
   * Where each of `instanceUrl`, `updateSetId`, `proxy`, `noProxy` and `scope`
   * came from (F-X-8, RR-32): `"file"` or `"env"`. A field with no value is
   * absent. The CLI flag tier (`--instance`, `--scope`, `--update-set`) sits
   * above both and is applied by the CLI.
   */
  sources: Partial<Record<PrecedenceField, "env" | "file">>;
}

/** The config fields an env variable can also supply (F-X-8). */
type PrecedenceField =
  "instanceUrl" | "updateSetId" | "proxy" | "noProxy" | "scope";

/** Each env-suppliable config field and the env variable that mirrors it. */
const PRECEDENCE_FIELDS: ReadonlyArray<
  readonly [PrecedenceField, keyof typeof ENV]
> = [
  ["instanceUrl", "instance"],
  ["updateSetId", "updateSet"],
  ["proxy", "proxy"],
  ["noProxy", "noProxy"],
  ["scope", "scope"],
];

/**
 * Parse `SNPF_PRECEDENCE` (`env` or `file`, case-insensitive). Blank yields
 * `undefined`; anything else is a {@link UsageError}.
 */
function parsePrecedence(
  value: string | undefined,
  label: string,
): "env" | "file" | undefined {
  const v = value?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "env" || v === "file") return v;
  throw new UsageError(`${label} must be "env" or "file".`);
}

/**
 * The env variable that actually supplied `name` under `prefix`: the
 * namespaced `SNPF_<PREFIX>_X` when it is set, else the plain `SNPF_X`.
 */
function suppliedEnvName(
  env: NodeJS.ProcessEnv,
  name: string,
  prefix: string | undefined,
): string {
  const p = prefix?.trim().toUpperCase();
  if (!p) return name;
  const prefixed = `SNPF_${p}_${name.slice("SNPF_".length)}`;
  return env[prefixed] ? prefixed : name;
}

/**
 * Apply the file-vs-env precedence (F-X-8) to the env-suppliable fields of
 * `config`, in place, and report each field's source. With no explicit
 * precedence the 1.x order holds (file wins) and a field set in both places
 * with different values is reported through `warn` — key names only, never
 * values, since a proxy URL may carry credentials.
 *
 * RR-27 (SEC-3): when `credentials` are set and the file's `instanceUrl`
 * would win over an env value naming a different origin, the load is refused
 * instead — a repository file must not redirect the environment's
 * credentials to another host. The message names both origins (never a
 * userinfo part) and no credential.
 */
function applyEnvFields(
  config: PreflightConfig,
  env: NodeJS.ProcessEnv,
  rawEnv: NodeJS.ProcessEnv,
  prefix: string | undefined,
  precedence: "env" | "file" | undefined,
  configFile: string | undefined,
  credentials: boolean,
  warn: (message: string) => void,
): Partial<Record<PrecedenceField, "env" | "file">> {
  const sources: Partial<Record<PrecedenceField, "env" | "file">> = {};
  for (const [field, envKey] of PRECEDENCE_FIELDS) {
    const fileValue: unknown = config[field];
    const envValue = env[ENV[envKey]]?.trim() || undefined;
    if (!fileValue) {
      if (envValue) {
        config[field] = envValue;
        sources[field] = "env";
      }
      continue;
    }
    if (envValue && precedence === "env") {
      config[field] = envValue;
      sources[field] = "env";
      continue;
    }
    if (
      field === "instanceUrl" &&
      credentials &&
      envValue &&
      typeof fileValue === "string"
    ) {
      const fileOrigin = originOf(fileValue);
      const envOrigin = originOf(envValue);
      if (fileOrigin !== envOrigin) {
        const name = suppliedEnvName(rawEnv, ENV[envKey], prefix);
        throw new UsageError(
          `${name} (env) points at ${envOrigin ?? "an invalid URL"} but instanceUrl in ${configFile ?? "the config file"} points at ${fileOrigin ?? "an invalid URL"}, and credentials are set: refusing to let the config file choose where they are sent. Make the two agree, remove one, or set ${ENV.precedence}=env to let the environment win.`,
        );
      }
    }
    sources[field] = "file";
    const differs =
      typeof fileValue === "string" ? fileValue.trim() !== envValue : true;
    if (envValue && differs && precedence === undefined) {
      const name = suppliedEnvName(rawEnv, ENV[envKey], prefix);
      warn(
        `${name} (env) differs from ${field} in ${configFile ?? "the config file"}; the file wins in 1.x, env will win in 2.0. Set ${ENV.precedence}=env to opt in now.`,
      );
    }
  }
  return sources;
}

/**
 * The origin (`scheme://host[:port]`, lowercased, no userinfo or path) of an
 * instance URL or bare host, or `undefined` when it does not parse.
 */
function originOf(value: string): string | undefined {
  const raw = value.trim();
  try {
    const origin = new URL(HAS_SCHEME.test(raw) ? raw : `https://${raw}`)
      .origin;
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** The statuses a run can be told to fail on (`--fail-on`, F-X-17). */
export type FailOn = "fail" | "warn";

/**
 * Parse a `--fail-on` threshold from a flag or an env variable. Blank yields
 * `undefined`; anything but `fail` or `warn` is a {@link UsageError} naming
 * `label`.
 */
export function parseFailOn(
  value: string | undefined,
  label: string,
): FailOn | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const v = value.trim();
  if (v === "fail" || v === "warn") return v;
  throw new UsageError(`${label} must be "fail" or "warn" (got "${v}").`);
}

/**
 * Parse a check concurrency from a flag or an env variable. Blank yields
 * `undefined`; anything outside 1-32 is a {@link UsageError} naming `label`.
 */
export function parseConcurrency(
  value: string | undefined,
  label: string,
): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = strictNumber(value.trim(), false);
  const problem = concurrencyProblem(n);
  if (problem) {
    throw new UsageError(`${label} ${problem} (got "${value.trim()}").`);
  }
  return n;
}

/**
 * Parse a plain decimal number (RR-62): digits, plus an optional fraction
 * when `fraction` is set. `Number()` alone also accepts `0x10`, `1e1`, `0b1`
 * and `Infinity`, so a typo could turn into a silently different limit;
 * anything else is `NaN`, which every range check rejects.
 */
function strictNumber(value: string, fraction: boolean): number {
  const shape = fraction ? /^(?:\d+(?:\.\d*)?|\.\d+)$/ : /^\d+$/;
  return shape.test(value) ? Number(value) : Number.NaN;
}

/** Client request limits (see `SnClientConfig.maxInFlight` / `rps`). */
export interface RequestLimits {
  maxInFlight?: number;
  rps?: number;
}

/**
 * Parse a request limit from a flag or an env variable. Blank yields
 * `undefined`; anything outside the limiter's range is a {@link UsageError}
 * naming `label` (e.g. `--rps must be a number between 0.5 and 100`).
 */
export function parseRequestLimit(
  name: "maxInFlight" | "rps",
  value: string | undefined,
  label: string,
): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = strictNumber(value.trim(), name === "rps");
  const problem = limitProblem(name, n);
  if (problem) {
    throw new UsageError(`${label} ${problem} (got "${value.trim()}").`);
  }
  return n;
}

const SWITCH_VALUES: Record<string, boolean> = {
  "0": false,
  false: false,
  off: false,
  no: false,
  "1": true,
  true: true,
  on: true,
  yes: true,
};

/**
 * Parse an on/off env variable. Blank yields `undefined`; an unknown value is
 * a {@link UsageError} naming `label`.
 */
export function parseSwitch(
  value: string | undefined,
  label: string,
): boolean | undefined {
  const v = value?.trim().toLowerCase();
  if (v === undefined || v === "") return undefined;
  // RR-62: an own-key lookup, so `constructor` or `toString` is not a switch.
  const on = Object.hasOwn(SWITCH_VALUES, v) ? SWITCH_VALUES[v] : undefined;
  if (on === undefined) {
    throw new UsageError(
      `${label} must be one of 0, 1, false, true, off, on, no, yes (got "${value?.trim()}").`,
    );
  }
  return on;
}

/** Config file names probed, in precedence order. */
const CONFIG_BASENAMES = [
  "preflight.config.json",
  "preflight.config.js",
  "preflight.config.mjs",
];

/** Environment variable names for credentials (never hardcoded). */
const ENV = {
  instance: "SNPF_INSTANCE",
  /** Target update set sys_id (mirrors the config file's `updateSetId`). */
  updateSet: "SNPF_UPDATE_SET",
  /** Target app scope, name or sys_id (mirrors the config file's `scope`; RR-32). */
  scope: "SNPF_SCOPE",
  /** Explicit auth selector (optional); overrides auto-detection. */
  auth: "SNPF_AUTH",
  user: "SNPF_USER",
  pass: "SNPF_PASS",
  token: "SNPF_TOKEN",
  apiKey: "SNPF_API_KEY",
  oauthClientId: "SNPF_OAUTH_CLIENT_ID",
  oauthClientSecret: "SNPF_OAUTH_CLIENT_SECRET",
  oauthRefreshToken: "SNPF_OAUTH_REFRESH_TOKEN",
  oauthTokenUrl: "SNPF_OAUTH_TOKEN_URL",
  jwtKey: "SNPF_OAUTH_JWT_KEY",
  jwtKid: "SNPF_OAUTH_JWT_KID",
  jwtSub: "SNPF_OAUTH_JWT_SUB",
  jwtAud: "SNPF_OAUTH_JWT_AUD",
  jwtIss: "SNPF_OAUTH_JWT_ISS",
  jwtAssertion: "SNPF_OAUTH_JWT_ASSERTION",
  mtlsCert: "SNPF_MTLS_CERT",
  mtlsKey: "SNPF_MTLS_KEY",
  mtlsCa: "SNPF_MTLS_CA",
  mtlsPassphrase: "SNPF_MTLS_PASSPHRASE",
  /** Base32 TOTP seed for a basic-auth MFA account (F-X-11). */
  mfaTotpSecret: "SNPF_MFA_TOTP_SECRET",
  /** One-shot MFA code for a manual basic-auth run (F-X-11). */
  mfaCode: "SNPF_MFA_CODE",
  mfaTotpDigits: "SNPF_MFA_TOTP_DIGITS",
  mfaTotpPeriod: "SNPF_MFA_TOTP_PERIOD",
  /** Outbound proxy URL (mirrors the config file's `proxy`) — SR-5. */
  proxy: "SNPF_PROXY",
  /** Extra proxy-bypass entries (mirrors the config file's `noProxy`) — SR-5. */
  noProxy: "SNPF_NO_PROXY",
  /** Client in-flight request cap (F-X-1). */
  maxInFlight: "SNPF_MAX_INFLIGHT",
  /** Client requests-per-second limit (F-X-1). */
  rps: "SNPF_RPS",
  /** Per-run read cache switch (F-X-2). */
  cache: "SNPF_CACHE",
  /** Checks run at once (F-X-3). */
  concurrency: "SNPF_CONCURRENCY",
  /** Run-level exit threshold (F-X-17). */
  failOn: "SNPF_FAIL_ON",
  /** Config file vs env precedence: `file` (1.x default) or `env` (F-X-8). */
  precedence: "SNPF_PRECEDENCE",
  /** Accept a cleartext `http:` instance URL with credentials (SEC-7). */
  allowInsecureHttp: "SNPF_ALLOW_INSECURE_HTTP",
  /** Hosts credentials may be sent to (RR-27). */
  allowedHosts: "SNPF_ALLOWED_HOSTS",
  /**
   * Load a `.js`/`.mjs` (any non-JSON) config file as code (RR-28, SEC-4).
   * Read from the real environment only, never from `.env`.
   */
  allowConfigCode: "SNPF_ALLOW_CONFIG_CODE",
} as const;

/**
 * RR-37: the variables that mark a CI run. `CI` covers GitHub Actions, GitLab,
 * Bitbucket Pipelines and most others; Azure Pipelines (`TF_BUILD`), Jenkins (`JENKINS_URL`),
 * TeamCity (`TEAMCITY_VERSION`) and Buildkite (`BUILDKITE`) do not set it.
 */
const CI_VARIABLES = [
  "CI",
  "TF_BUILD",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "BUILDKITE",
] as const;

/**
 * The first CI variable set to anything but an empty, `0` or `false` value,
 * or `undefined` outside CI.
 */
export function ciVariable(env: NodeJS.ProcessEnv): string | undefined {
  return CI_VARIABLES.find((name) => {
    const v = env[name]?.trim().toLowerCase();
    return !!v && v !== "0" && v !== "false";
  });
}

/**
 * A secret a command may print in place of its plain variable (N-30): the
 * `command` variable is read from the real environment only; `.env` and the
 * config file are refused. One table drives every rule, so the secrets cannot
 * drift apart.
 */
interface CommandSecret {
  /** The variable that holds the secret itself (`SNPF_PASS`). */
  plain: string;
  /** The variable that names the command (`SNPF_PASSWORD_CMD`). */
  command: string;
  /** What the command prints, for messages. */
  noun: string;
  /**
   * How a config-file key that names such a command ends, before its `cmd` /
   * `command` suffix: lower case, letters and digits only.
   */
  stems: readonly string[];
  /** The output may span lines (a PEM key). */
  multiline?: boolean;
  /**
   * Keep leading and trailing spaces, as {@link envSecret} does for the plain
   * variable (they can be part of a password). Otherwise the value is trimmed,
   * as the plain variable is.
   */
  keepSpaces?: boolean;
  /** Belongs to the client certificate, not to an auth method. */
  tls?: boolean;
  /**
   * Stands in for the value while the method is resolved. The default is not
   * a value any variable can hold; a TOTP seed must still parse as base32.
   */
  placeholder?: string;
  /** Why the printed value is unusable, or `undefined`; never echoes it. */
  problem?: (value: string) => string | undefined;
}

const COMMAND_SECRETS: readonly CommandSecret[] = [
  {
    plain: ENV.pass,
    command: "SNPF_PASSWORD_CMD",
    noun: "password",
    stems: ["pass", "password"],
    keepSpaces: true,
  },
  {
    plain: ENV.token,
    command: "SNPF_TOKEN_CMD",
    noun: "token",
    stems: ["token"],
  },
  {
    plain: ENV.apiKey,
    command: "SNPF_API_KEY_CMD",
    noun: "API key",
    stems: ["apikey"],
  },
  {
    plain: ENV.oauthClientSecret,
    command: "SNPF_OAUTH_CLIENT_SECRET_CMD",
    noun: "client secret",
    stems: ["secret"],
  },
  {
    plain: ENV.oauthRefreshToken,
    command: "SNPF_OAUTH_REFRESH_TOKEN_CMD",
    noun: "refresh token",
    stems: ["refreshtoken"],
  },
  {
    plain: ENV.jwtKey,
    command: "SNPF_OAUTH_JWT_KEY_CMD",
    noun: "private key",
    stems: ["jwtkey", "privatekey"],
    multiline: true,
  },
  {
    plain: ENV.jwtAssertion,
    command: "SNPF_OAUTH_JWT_ASSERTION_CMD",
    noun: "assertion",
    stems: ["assertion"],
  },
  {
    plain: ENV.mtlsPassphrase,
    command: "SNPF_MTLS_PASSPHRASE_CMD",
    noun: "passphrase",
    stems: ["passphrase"],
    keepSpaces: true,
    tls: true,
  },
  {
    plain: ENV.mfaTotpSecret,
    command: "SNPF_MFA_TOTP_SECRET_CMD",
    noun: "TOTP secret",
    stems: ["totpsecret", "totp", "otp", "mfasecret"],
    placeholder: "HOLDSHORTCOMMANDPLACEHOLDER",
    problem(value) {
      try {
        decodeBase32(value);
        return undefined;
      } catch {
        return "is not a valid base32 TOTP seed (A-Z, 2-7)";
      }
    },
  },
];

/** What stands in for `secret` while the auth method is resolved. */
function placeholderOf(secret: CommandSecret): string {
  return secret.placeholder ?? `\u0000holdshort:command:${secret.plain}\u0000`;
}

/**
 * The credential variables, in any instance namespace. Every secret in
 * {@link COMMAND_SECRETS} is here with its `_CMD` form.
 */
const CREDENTIAL_KEY =
  /^SNPF_(?:[A-Z0-9_]+_)?(?:USER|PASS|PASSWORD_CMD|OAUTH_CLIENT_ID|OAUTH_JWT_(?:KID|SUB|AUD|ISS)|MTLS_(?:CERT|KEY)|MFA_CODE|(?:TOKEN|API_KEY|OAUTH_CLIENT_SECRET|OAUTH_REFRESH_TOKEN|OAUTH_JWT_(?:KEY|ASSERTION)|MTLS_PASSPHRASE|MFA_TOTP_SECRET)(?:_CMD)?)$/;

/** An Azure Pipelines macro that was not expanded: `$(name)`. */
const AZURE_MACRO = /^\$\([A-Za-z_][\w.-]*\)$/;

/**
 * Azure Pipelines passes an undefined variable on as the literal `$(name)`.
 * In a credential variable that text would be sent to the instance as a login,
 * so under Azure (`TF_BUILD`) it counts as unset and the missing-credential
 * rules apply. Only credentials: an unexpanded scope or update set must keep
 * failing, not turn into a skipped check.
 */
function withoutAzureMacros(
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void,
): NodeJS.ProcessEnv {
  if (!env.TF_BUILD?.trim()) return env;
  // Sorted: Windows hands a child its environment in key order, others do not.
  const unexpanded = Object.keys(env)
    .filter(
      (key) => CREDENTIAL_KEY.test(key) && AZURE_MACRO.test(env[key] ?? ""),
    )
    .sort();
  if (unexpanded.length === 0) return env;
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of unexpanded) delete out[key];
  warn(
    `${unexpanded.join(", ")} ${unexpanded.length === 1 ? "holds" : "hold"} an unexpanded Azure Pipelines variable and ${unexpanded.length === 1 ? "counts" : "count"} as unset. Define the pipeline variable, or fix its name in the env: mapping.`,
  );
  return out;
}

/**
 * RR-27 (SEC-3): the `.env` keys that decide where credentials go or how the
 * target is trusted — the instance, the token endpoint, the proxy and its
 * bypass, the CA bundle, the precedence switch, the host allowlist, the
 * cleartext opt-in and the config-code opt-in (RR-28) — in any instance
 * namespace, plus the standard proxy variables the client reads. Under CI a
 * repository `.env` may not set them.
 */
const DOTENV_TRUST_KEY =
  /^SNPF_(?:[A-Z0-9_]+_)?(?:INSTANCE|OAUTH_TOKEN_URL|PROXY|NO_PROXY|MTLS_CA|PRECEDENCE|ALLOWED_HOSTS|ALLOW_INSECURE_HTTP|ALLOW_CONFIG_CODE)$|^(?:HTTPS_PROXY|https_proxy|NO_PROXY|no_proxy)$/;

/**
 * Every `SNPF_*` variable the tool reads: {@link ENV} plus the CLI-only ones.
 * The registry refuses an instance env-prefix under which one of these would
 * be read in place of another through {@link namespacedEnv} (CFG-12).
 */
export const SNPF_VARIABLE_NAMES: readonly string[] = [
  ...Object.values(ENV),
  ...COMMAND_SECRETS.map((secret) => secret.command),
  "SNPF_CHECK_TIMEOUT",
  "SNPF_SUMMARY",
  "SNPF_TRACE",
  "SNPF_REPORT_PATH",
];

/** A URL that names its scheme (`https://…`, `http://…`, `ftp://…`). */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/** A bare host: DNS name or IPv4, or a bracketed IPv6 literal, `:port`, `/`. */
const BARE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?\/?$/i;

/** `value` with any `user:pass@` userinfo masked, for an error message. */
function maskUserinfo(value: string): string {
  return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/@]*@/i, "$1***@");
}

/**
 * Normalise an instance URL from `--instance`, `SNPF_INSTANCE` or the config
 * file's `instanceUrl` (DX-4). A bare host (`dev12345.service-now.com`, with
 * an optional `:port`) gets `https://` prepended and a `note` saying so. A
 * value that is neither a bare host nor an `http(s)://` URL is a
 * {@link UsageError} (exit 2) naming `source`. Whether a cleartext `http:`
 * URL may carry credentials is decided by `createSnClient` (SEC-7).
 */
export function normaliseInstanceUrl(
  value: string,
  source: string,
): { url: string; note?: string } {
  const raw = value.trim();
  const invalid = (why = ""): UsageError =>
    new UsageError(
      `Instance URL must be https://<host> (got "${maskUserinfo(raw)}" from ${source})${why}.`,
    );
  if (!HAS_SCHEME.test(raw)) {
    if (!BARE_HOST.test(raw)) throw invalid();
    const url = `https://${raw.replace(/\/$/, "")}`;
    return {
      url,
      note: `${source} "${raw}" has no scheme; using ${url}.`,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid();
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw invalid(
      `; the ${parsed.protocol.slice(0, -1)} scheme is not supported`,
    );
  }
  return { url: raw };
}

/**
 * Resolve an env value that may reference a file. A value beginning with `@` is
 * read from the named path (relative to `cwd`) — the convention for PEM material
 * (certs, keys) or a long pre-signed assertion. Any other non-blank value is
 * returned verbatim; a blank/unset value yields `undefined`. A missing `@`-file
 * is a real misconfiguration and throws (with the path only — never contents).
 */
function readMaybeFile(
  value: string | undefined,
  cwd: string = process.cwd(),
): string | undefined {
  if (value === undefined) return undefined;
  if (!value.startsWith("@")) return value.trim() ? value : undefined;
  const path = value.slice(1).trim();
  if (!path) return undefined;
  const abs = isAbsolute(path) ? path : resolve(cwd, path);
  try {
    return readFileSync(abs, "utf8");
  } catch {
    throw new UsageError(
      `Could not read the file referenced by an SNPF_* '@' value: ${abs}`,
    );
  }
}

/**
 * Wrap an environment so that `SNPF_*` lookups resolve per-instance first. With
 * a `prefix` of e.g. `DEV`, reading `SNPF_USER` returns `SNPF_DEV_USER` when it
 * is set, otherwise falls back to the unprefixed `SNPF_USER`. Non-`SNPF_` keys
 * and everything else pass through unchanged. An empty/absent prefix returns the
 * env untouched, so the single-instance path is byte-for-byte unaffected.
 *
 * This lets {@link resolveAuthFromEnv} / {@link resolveTlsFromEnv} stay written
 * against the flat `SNPF_*` names while transparently reading a stage's vars.
 */
export function namespacedEnv(
  env: NodeJS.ProcessEnv,
  prefix?: string,
): NodeJS.ProcessEnv {
  const p = prefix?.trim().toUpperCase();
  if (!p) return env;
  const ns = `SNPF_${p}_`;
  const redirect = (key: string | symbol): string | undefined => {
    if (typeof key !== "string" || !key.startsWith("SNPF_")) return undefined;
    const prefixed = ns + key.slice("SNPF_".length);
    // Redirect only when the namespaced value is actually set to a non-empty
    // string. An empty `SNPF_<ENV>_TOKEN=""` must fall back to the flat
    // `SNPF_TOKEN` rather than shadow it with a blank that reads as "unset".
    const value = env[prefixed];
    return typeof value === "string" && value.length > 0 ? prefixed : undefined;
  };
  return new Proxy(env, {
    get(target, key) {
      return target[redirect(key) ?? (key as string)];
    },
    has(target, key) {
      return redirect(key) !== undefined || Reflect.has(target, key);
    },
  });
}

/** The shared OAuth client credentials + optional token-endpoint override. */
function oauthCommon(env: NodeJS.ProcessEnv): {
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
} {
  return {
    clientId: env[ENV.oauthClientId]?.trim() || undefined,
    clientSecret: env[ENV.oauthClientSecret]?.trim() || undefined,
    tokenUrl: env[ENV.oauthTokenUrl]?.trim() || undefined,
  };
}

const DOTENV_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const DOTENV_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

/**
 * CFG-4: parse `.env` text with the dotenv grammar, and fail loudly on anything
 * it cannot read exactly (a guessed value would silently become a wrong
 * password). Errors name the file and line, never the value.
 *
 * - `KEY=value`, optional `export ` prefix, whitespace around `=` allowed; the
 *   key is `[A-Za-z_][A-Za-z0-9_.-]*`.
 * - Unquoted: up to end of line, trimmed; ` #` (whitespace then `#`) starts a
 *   comment, a `#` inside the value (`ab#cd`) is kept.
 * - Double quotes: may span lines (a PEM block); `\n`, `\r`, `\t`, `\"` and
 *   `\\` are escapes; any other backslash is kept as written.
 * - Single quotes or backticks: literal, may span lines, no escapes.
 * - After a closing quote only whitespace or a `#` comment may follow.
 * - Blank lines and `#` lines are skipped; any other line is an error.
 */
export function parseDotEnv(
  text: string,
  file = ".env",
): Record<string, string> {
  const values: Record<string, string> = {};
  const src = text.replace(/\r\n?/g, "\n");
  let i = 0;
  let line = 1;
  const fail = (at: number, why: string): never => {
    throw new UsageError(`${file}:${at}: ${why}`);
  };
  while (i < src.length) {
    let nl = src.indexOf("\n", i);
    if (nl < 0) nl = src.length;
    const raw = src.slice(i, nl);
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i = nl + 1;
      line++;
      continue;
    }
    const eq = raw.indexOf("=");
    const startLine = line;
    if (eq < 0) fail(startLine, "expected KEY=value");
    const key = raw
      .slice(0, eq)
      .trim()
      .replace(/^export\s+/, "");
    if (!DOTENV_KEY.test(key)) fail(startLine, "invalid variable name");
    let j = i + eq + 1;
    while (j < nl && (src[j] === " " || src[j] === "\t")) j++;
    const quote = src[j];
    let value: string;
    if (quote === '"' || quote === "'" || quote === "`") {
      let k = j + 1;
      let out = "";
      for (;;) {
        if (k >= src.length) fail(startLine, `unterminated ${quote} quote`);
        const ch = src[k];
        if (ch === quote) break;
        if (ch === "\n") line++;
        if (quote === '"' && ch === "\\" && k + 1 < src.length) {
          const nx = src[k + 1] ?? "";
          if (Object.hasOwn(DOTENV_ESCAPES, nx)) {
            out += DOTENV_ESCAPES[nx]!;
            k += 2;
            continue;
          }
        }
        out += ch;
        k++;
      }
      value = out;
      let e = src.indexOf("\n", k + 1);
      if (e < 0) e = src.length;
      const tail = src.slice(k + 1, e).trim();
      if (tail && !tail.startsWith("#")) {
        fail(line, "unexpected text after the closing quote");
      }
      nl = e;
    } else {
      const v = src.slice(j, nl);
      const hash = v.search(/\s#/);
      value = (hash >= 0 ? v.slice(0, hash) : v).trim();
    }
    values[key] = value;
    i = nl + 1;
    line++;
  }
  return values;
}

/**
 * Read the `.env` file in `cwd` into a fresh key → value map (empty when there
 * is no `.env`). Pure: it never touches `process.env` (F-X-9) — the caller
 * decides how the values merge with the real environment. Grammar: see
 * {@link parseDotEnv}; a line it cannot parse is a {@link UsageError}.
 */
export async function readDotEnv(cwd: string): Promise<Record<string, string>> {
  const envPath = resolve(cwd, ".env");
  let text: string;
  try {
    text = await readFile(envPath, "utf8");
  } catch (err) {
    // No `.env` at all is the normal case. A `.env` that exists but cannot be
    // read is a real misconfiguration (wrong permissions, or a directory of that
    // name), and swallowing it drops every credential the file carries: the run
    // would continue unauthenticated, report warns rather than failures, and
    // exit 0 — a green build that verified nothing. Same rule as a missing
    // `@`-file, which already throws.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    const detail = err instanceof Error ? err.message : String(err);
    throw new UsageError(`Could not read ${envPath}: ${detail}`);
  }
  return parseDotEnv(text.replace(/^\uFEFF/, ""), envPath);
}

/**
 * Overlay `.env` values onto a COPY of `env`, only for keys `env` leaves
 * unset, so real environment variables always win. Neither input is written.
 *
 * CFG-3: the rule holds per logical key, not per spelling. With an instance
 * `prefix` (e.g. `PROD`), a `.env` `SNPF_PROD_INSTANCE` would otherwise beat a
 * real `SNPF_INSTANCE` through {@link namespacedEnv} and send the real
 * credentials to the URL a repository file chose. A `.env` key in the
 * instance namespace is therefore dropped when the real environment sets the
 * same logical key unprefixed (to a non-empty value).
 *
 * RR-27 (SEC-3): under CI (`ci` names the variable that says so), the keys
 * matching {@link DOTENV_TRUST_KEY} are dropped as well, so a repository
 * `.env` cannot pick the instance, token endpoint, proxy or CA the CI
 * secrets are sent to. Each dropped key is named through `warn` — the name,
 * never the value.
 */
function mergeDotEnv(
  env: NodeJS.ProcessEnv,
  dotenv: Record<string, string>,
  prefix: string | undefined,
  ci: string | undefined,
  warn: (message: string) => void,
): NodeJS.ProcessEnv {
  const p = prefix?.trim().toUpperCase();
  const ns = p ? `SNPF_${p}_` : undefined;
  const merged: NodeJS.ProcessEnv = { ...env };
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(dotenv)) {
    // RR-62: an empty (or blank) real variable counts as unset, the same as
    // everywhere else credentials are read, so it does not hide the `.env`
    // value and leave the run with no auth.
    const current = merged[key];
    if (typeof current === "string" && current.trim() !== "") continue;
    if (ns !== undefined && key.startsWith(ns)) {
      const real = env[`SNPF_${key.slice(ns.length)}`];
      if (typeof real === "string" && real.length > 0) continue;
    }
    if (ci !== undefined && DOTENV_TRUST_KEY.test(key)) {
      if (value.trim() !== "") ignored.push(key);
      continue;
    }
    merged[key] = value;
  }
  if (ignored.length > 0) {
    const them = ignored.length === 1 ? "it" : "them";
    warn(
      `${ignored.join(", ")} in .env ${ignored.length === 1 ? "is" : "are"} ignored because ${ci} is set: under CI a repository file cannot choose where credentials are sent. Set ${them} in the CI environment instead.`,
    );
  }
  return merged;
}

/**
 * The MFA one-time-password settings for basic auth (F-X-11), or `undefined`
 * when neither `SNPF_MFA_TOTP_SECRET` nor `SNPF_MFA_CODE` is set. A malformed
 * value is a {@link UsageError} that never repeats the secret or the code.
 */
function resolveMfaFromEnv(env: NodeJS.ProcessEnv): SnMfa | undefined {
  const totpSecret = env[ENV.mfaTotpSecret]?.trim() || undefined;
  const code = env[ENV.mfaCode]?.trim() || undefined;
  if (!totpSecret && !code) return undefined;
  const mfa: SnMfa = {};
  if (totpSecret) {
    try {
      decodeBase32(totpSecret);
    } catch {
      throw new UsageError(
        `${ENV.mfaTotpSecret} is not a valid base32 TOTP seed (A-Z, 2-7).`,
      );
    }
    mfa.totpSecret = totpSecret;
  } else if (code) {
    if (!/^\d{6,8}$/.test(code)) {
      throw new UsageError(`${ENV.mfaCode} must be a 6 to 8 digit code.`);
    }
    mfa.code = code;
  }
  for (const [name, label] of [
    ["digits", ENV.mfaTotpDigits],
    ["period", ENV.mfaTotpPeriod],
  ] as const) {
    const raw = env[label]?.trim();
    if (!raw) continue;
    const n = strictNumber(raw, false);
    const problem = totpOptionsProblem({ [name]: n });
    if (problem) throw new UsageError(`${label}: ${problem} (got "${raw}").`);
    mfa[name] = n;
  }
  return mfa;
}

/** Basic auth from the environment, with MFA settings when present. */
function basicAuth(
  env: NodeJS.ProcessEnv,
  user: string,
  pass: string,
): PreflightAuth {
  const mfa = resolveMfaFromEnv(env);
  return { kind: "basic", user, pass, ...(mfa ? { mfa } : {}) };
}

/**
 * A secret read verbatim from the environment (a password or a key
 * passphrase), RR-62: trailing line breaks are dropped, since they come from
 * a secret file or a copied value and no one types them; a value that is
 * empty or only whitespace counts as unset, so it is reported as a missing
 * credential instead of being sent. Leading and inner spaces are kept: they
 * can be part of a real password.
 */
function envSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.replace(/[\r\n]+$/, "");
  return value === undefined || value.trim() === "" ? undefined : value;
}

/**
 * Build a specific auth {@link PreflightAuth} kind from the environment, or
 * `undefined` when the inputs that kind requires are not all present. An
 * `@path` value is read relative to `cwd`.
 */
function buildAuthByKind(
  kind: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): PreflightAuth | undefined {
  switch (kind) {
    case "basic": {
      const user = env[ENV.user]?.trim();
      const pass = envSecret(env, ENV.pass);
      return user && pass ? basicAuth(env, user, pass) : undefined;
    }
    case "token": {
      const token = env[ENV.token]?.trim();
      return token ? { kind: "oauth", token } : undefined;
    }
    case "apikey": {
      const apiKey = env[ENV.apiKey]?.trim();
      return apiKey ? { kind: "apikey", apiKey } : undefined;
    }
    case "oauth-password": {
      const { clientId, clientSecret, tokenUrl } = oauthCommon(env);
      const user = env[ENV.user]?.trim();
      const pass = envSecret(env, ENV.pass);
      if (!clientId || !clientSecret || !user || !pass) return undefined;
      return {
        kind: "oauth-password",
        clientId,
        clientSecret,
        user,
        pass,
        ...(tokenUrl ? { tokenUrl } : {}),
      };
    }
    case "oauth-client": {
      const { clientId, clientSecret, tokenUrl } = oauthCommon(env);
      if (!clientId || !clientSecret) return undefined;
      return {
        kind: "oauth-client",
        clientId,
        clientSecret,
        ...(tokenUrl ? { tokenUrl } : {}),
      };
    }
    case "oauth-refresh": {
      const { clientId, clientSecret, tokenUrl } = oauthCommon(env);
      const refreshToken = env[ENV.oauthRefreshToken]?.trim();
      if (!clientId || !clientSecret || !refreshToken) return undefined;
      return {
        kind: "oauth-refresh",
        clientId,
        clientSecret,
        refreshToken,
        ...(tokenUrl ? { tokenUrl } : {}),
      };
    }
    case "oauth-jwt": {
      const { clientId, clientSecret, tokenUrl } = oauthCommon(env);
      if (!clientId) return undefined;
      // The signing key and the (optional) pre-signed assertion support `@path`.
      const assertion = readMaybeFile(env[ENV.jwtAssertion], cwd);
      const privateKey = readMaybeFile(env[ENV.jwtKey], cwd);
      if (!assertion && !privateKey) return undefined;
      const keyId = env[ENV.jwtKid]?.trim();
      const subject = env[ENV.jwtSub]?.trim();
      const audience = env[ENV.jwtAud]?.trim();
      const issuer = env[ENV.jwtIss]?.trim();
      return {
        kind: "oauth-jwt",
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        ...(assertion ? { assertion } : {}),
        ...(privateKey ? { privateKey } : {}),
        ...(keyId ? { keyId } : {}),
        ...(subject ? { subject } : {}),
        ...(audience ? { audience } : {}),
        ...(issuer ? { issuer } : {}),
        ...(tokenUrl ? { tokenUrl } : {}),
      };
    }
    default:
      return undefined;
  }
}

/**
 * Resolve {@link PreflightAuth} from the environment. An explicit `SNPF_AUTH`
 * selector picks the method; otherwise the method is auto-detected, first match
 * winning:
 *
 * 1. `SNPF_OAUTH_CLIENT_ID` + `_SECRET` + a refresh token → `oauth-refresh`;
 *    else the client id + a JWT key or assertion → `oauth-jwt` (the secret is
 *    optional for it); else the client id + secret → `oauth-password`
 *    (user+pass present), else `oauth-client`.
 * 2. `SNPF_TOKEN` → a static `oauth` bearer.
 * 3. `SNPF_API_KEY` → `apikey`.
 * 4. `SNPF_USER` + `SNPF_PASS` → `basic`, carrying an MFA one-time password
 *    when `SNPF_MFA_TOTP_SECRET` (or `SNPF_MFA_CODE`) is set (F-X-11).
 * 5. otherwise no header auth (mutual TLS may still identify the caller).
 *
 * Throws a {@link UsageError} naming the missing variable when a credential set
 * is only half there (RR-4) — e.g. `SNPF_USER` without `SNPF_PASS`, an OAuth
 * client id without its secret, or a known `SNPF_AUTH` kind whose inputs are
 * incomplete — instead of silently resolving to no auth. An `@path` JWT key
 * or assertion is read relative to `cwd` (default `process.cwd()`).
 */
export function resolveAuthFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  prefix?: string,
  cwd?: string,
): PreflightAuth | undefined {
  const src = namespacedEnv(env, prefix);
  // RR-5 (DEV-6 = DX-2): an explicit selector is canonicalised up front, so a
  // typo or an unknown method is a config error rather than silently "no auth".
  const selector = canonicalAuthSelector(src[ENV.auth], prefix);
  const scoped = selector ? { ...src, [ENV.auth]: selector } : src;
  const auth = detectAuth(scoped, cwd);
  if (!auth) {
    // RR-4 (DX-1): half a credential set is a config error, not "no auth" —
    // a renamed CI secret must not turn the gate into a silent pass.
    const gap = authGap(scoped, prefix);
    if (gap) throw new UsageError(gap);
  }
  return auth;
}

/** Canonical `SNPF_AUTH` values, in the order help and errors list them. */
const AUTH_SELECTORS = [
  "basic",
  "token",
  "apikey",
  "oauth-password",
  "oauth-client",
  "oauth-refresh",
  "oauth-jwt",
] as const;

/**
 * Accepted spellings of `SNPF_AUTH` that map onto a canonical value (RR-5):
 * `bearer` is the `init --auth` name for a static token, `oauth` the legacy one.
 */
const AUTH_SELECTOR_ALIASES: Readonly<Record<string, string>> = {
  bearer: "token",
  oauth: "token",
};

/**
 * Normalise an `SNPF_AUTH` value (trimmed, case-insensitive, aliases applied).
 * `undefined` when unset or blank; throws a {@link UsageError} listing the
 * valid values when it names no known method (RR-5).
 */
function canonicalAuthSelector(
  raw: string | undefined,
  prefix?: string,
): string | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;
  const canonical = Object.hasOwn(AUTH_SELECTOR_ALIASES, value)
    ? AUTH_SELECTOR_ALIASES[value]!
    : value;
  if ((AUTH_SELECTORS as readonly string[]).includes(canonical))
    return canonical;
  const aliases = Object.entries(AUTH_SELECTOR_ALIASES)
    .map(([alias, target]) => `${alias} = ${target}`)
    .join(", ");
  const mtls =
    value === "mtls" || value === "tls"
      ? " Mutual TLS is not an SNPF_AUTH method: unset it and set SNPF_MTLS_CERT and SNPF_MTLS_KEY."
      : "";
  throw new UsageError(
    `${varLabel(ENV.auth, prefix)} is "${raw?.trim()}", which is not a known auth method. Use one of: ${AUTH_SELECTORS.join(", ")} (aliases: ${aliases}).${mtls}`,
  );
}

/** Inputs each auth kind needs; an inner array means "one of these". */
const KIND_INPUTS: Readonly<Record<string, readonly (string | string[])[]>> = {
  basic: [ENV.user, ENV.pass],
  token: [ENV.token],
  apikey: [ENV.apiKey],
  "oauth-password": [
    ENV.oauthClientId,
    ENV.oauthClientSecret,
    ENV.user,
    ENV.pass,
  ],
  "oauth-client": [ENV.oauthClientId, ENV.oauthClientSecret],
  "oauth-refresh": [
    ENV.oauthClientId,
    ENV.oauthClientSecret,
    ENV.oauthRefreshToken,
  ],
  "oauth-jwt": [ENV.oauthClientId, [ENV.jwtKey, ENV.jwtAssertion]],
};

/** A credential variable counts as set when it holds a non-blank value. */
function isSet(env: NodeJS.ProcessEnv, name: string): boolean {
  return (env[name]?.trim() ?? "") !== "";
}

/** Spell a variable for a message: `SNPF_DEV_PASS (or SNPF_PASS)` under a prefix. */
function varLabel(name: string, prefix?: string): string {
  const p = prefix?.trim().toUpperCase();
  return p ? `SNPF_${p}_${name.slice("SNPF_".length)} (or ${name})` : name;
}

function joinLabels(names: readonly string[], prefix?: string): string {
  return names.map((n) => varLabel(n, prefix)).join(" and ");
}

/**
 * Describe a partial credential set (RR-4): an auth selector whose inputs are
 * incomplete, or — when auto-detection resolved nothing — a variable whose
 * partner is missing. `undefined` when nothing is half-set. Names variables,
 * never values.
 */
function authGap(env: NodeJS.ProcessEnv, prefix?: string): string | undefined {
  const selector = env[ENV.auth]?.trim();
  if (selector) {
    const inputs = KIND_INPUTS[selector];
    // Unknown selectors were already rejected by canonicalAuthSelector (RR-5).
    if (!inputs) return undefined;
    const missing = inputs
      .filter((i) =>
        Array.isArray(i) ? !i.some((n) => isSet(env, n)) : !isSet(env, i),
      )
      .map((i) =>
        Array.isArray(i)
          ? i.map((n) => varLabel(n, prefix)).join(" or ")
          : varLabel(i, prefix),
      );
    if (missing.length === 0) return undefined;
    return `${varLabel(ENV.auth, prefix)} is "${selector}" but ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set.`;
  }
  const pair = (a: string, b: string): string | undefined =>
    isSet(env, a) && !isSet(env, b)
      ? `${varLabel(a, prefix)} is set but ${varLabel(b, prefix)} is not.`
      : undefined;
  const oauthExtras = [ENV.oauthRefreshToken, ENV.jwtKey, ENV.jwtAssertion];
  const strayOauth = oauthExtras.find((n) => isSet(env, n));
  const missingClient = [ENV.oauthClientId, ENV.oauthClientSecret].filter(
    (n) => !isSet(env, n),
  );
  return (
    pair(ENV.oauthClientId, ENV.oauthClientSecret) ??
    pair(ENV.oauthClientSecret, ENV.oauthClientId) ??
    (strayOauth && missingClient.length > 0
      ? `${varLabel(strayOauth, prefix)} is set but ${joinLabels(missingClient, prefix)} ${missingClient.length > 1 ? "are" : "is"} not.`
      : undefined) ??
    pair(ENV.user, ENV.pass) ??
    pair(ENV.pass, ENV.user)
  );
}

/** Auto-detect (or build the selected) auth; `undefined` when none resolves. */
function detectAuth(
  src: NodeJS.ProcessEnv,
  cwd?: string,
): PreflightAuth | undefined {
  const selector = src[ENV.auth]?.trim();
  if (selector) return buildAuthByKind(selector, src, cwd);

  const { clientId, clientSecret } = oauthCommon(src);
  if (clientId && clientSecret && src[ENV.oauthRefreshToken]?.trim())
    return buildAuthByKind("oauth-refresh", src, cwd);
  // RR-62: the JWT bearer grant needs no client secret, so a client id with
  // a key or an assertion is detected before the secret pair is required.
  if (clientId && (isSet(src, ENV.jwtKey) || isSet(src, ENV.jwtAssertion)))
    return buildAuthByKind("oauth-jwt", src, cwd);
  if (clientId && clientSecret) {
    if (src[ENV.user]?.trim() && envSecret(src, ENV.pass))
      return buildAuthByKind("oauth-password", src, cwd);
    return buildAuthByKind("oauth-client", src, cwd);
  }
  const token = src[ENV.token]?.trim();
  if (token) return { kind: "oauth", token };
  const apiKey = src[ENV.apiKey]?.trim();
  if (apiKey) return { kind: "apikey", apiKey };
  const user = src[ENV.user]?.trim();
  const pass = envSecret(src, ENV.pass);
  if (user && pass) return basicAuth(src, user, pass);
  return undefined;
}

/**
 * Resolve a mutual-TLS client certificate from the environment. Requires both
 * `SNPF_MTLS_CERT` and `SNPF_MTLS_KEY` (each a PEM value or an `@path`); the CA
 * bundle and key passphrase are optional. Resolves independently of the header
 * auth — a client cert may accompany any method or stand alone. Throws a
 * {@link UsageError} when only one of the certificate and key is set (RR-4).
 * An `@path` value is read relative to `cwd` (default `process.cwd()`).
 */
export function resolveTlsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  prefix?: string,
  cwd?: string,
): SnTls | undefined {
  const src = namespacedEnv(env, prefix);
  const cert = readMaybeFile(src[ENV.mtlsCert], cwd);
  const key = readMaybeFile(src[ENV.mtlsKey], cwd);
  if (!cert && !key) return undefined;
  if (!cert || !key) {
    // RR-4: a client certificate without its key (or the reverse) is a
    // config error, not a silent fall-back to no client certificate.
    const [have, lack] = cert
      ? [ENV.mtlsCert, ENV.mtlsKey]
      : [ENV.mtlsKey, ENV.mtlsCert];
    throw new UsageError(
      `${varLabel(have, prefix)} is set but ${varLabel(lack, prefix)} is not.`,
    );
  }
  const tls: SnTls = { cert, key };
  const ca = readMaybeFile(src[ENV.mtlsCa], cwd);
  if (ca) tls.ca = ca;
  const passphrase = envSecret(src, ENV.mtlsPassphrase);
  if (passphrase) tls.passphrase = passphrase;
  return tls;
}

/** Locate the config file to load: an explicit path, or the first probed name. */
export function findConfigFile(
  cwd: string,
  explicitPath?: string,
): string | undefined {
  if (explicitPath) {
    const abs = isAbsolute(explicitPath)
      ? explicitPath
      : resolve(cwd, explicitPath);
    if (!existsSync(abs)) {
      throw new UsageError(`Config file not found: ${abs}`);
    }
    return abs;
  }
  for (const name of CONFIG_BASENAMES) {
    const abs = resolve(cwd, name);
    if (existsSync(abs)) return abs;
  }
  return undefined;
}

/** A short human name for a JSON value's type, for error messages. */
function describeJson(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}

/**
 * Whether `path` is a config file that loads as code: anything but `.json`
 * (`.js`, `.mjs`, `.cjs`, …) goes through `import()` (RR-28, SEC-4).
 */
export function isConfigCode(path: string): boolean {
  return !path.toLowerCase().endsWith(".json");
}

/**
 * The refusal for an executable config file loaded without the opt-in
 * (RR-28, SEC-4). It names the file and both opt-ins; nothing is imported.
 */
export function configCodeRefusal(path: string): UsageError {
  return new UsageError(
    `Config file ${path} is executable code and is not loaded by default: it would run with every credential in the environment. ` +
      `Use preflight.config.json, or opt in with --allow-config-code or ${ENV.allowConfigCode}=1 (set in the real environment; .env cannot set it).`,
  );
}

/** Options for {@link readConfigFile}. */
export interface ReadConfigFileOptions {
  /**
   * Import a non-JSON config file as a module (RR-28, SEC-4). Default
   * `false`: such a file is a {@link UsageError} and is never imported.
   */
  allowCode?: boolean;
}

/**
 * Read and parse a config file: JSON, or — only with `allowCode` — a JS/MJS
 * module's default export (RR-28).
 */
export async function readConfigFile(
  path: string,
  opts: ReadConfigFileOptions = {},
): Promise<PreflightConfig> {
  let value: unknown;
  if (isConfigCode(path) && opts.allowCode !== true) {
    throw configCodeRefusal(path);
  }
  if (!isConfigCode(path)) {
    const text = await readFile(path, "utf8");
    try {
      value = JSON.parse(text);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new UsageError(`Config file ${path} is not valid JSON: ${detail}`);
    }
  } else {
    // `.js` / `.mjs` — dynamic import; accept a default or a named `config`.
    const mod: unknown = await import(pathToFileURL(path).href);
    const record = (mod ?? {}) as Record<string, unknown>;
    value = record.default ?? record.config ?? record;
  }
  // A config that parses but is not an object (array, number, string, null)
  // would silently read as "no settings" and later crash on a field access;
  // reject it with a clear, path-naming error instead.
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UsageError(
      `Config file ${path} must contain a JSON object, got ${describeJson(value)}.`,
    );
  }
  return value;
}

/**
 * Reject config values that would break out of a ServiceNow encoded query.
 * `scope`, `updateSetId`, and each `options.languages` / `options.baseLanguage`
 * code are interpolated into `sysparm_query` downstream, so a value carrying an
 * operator character (`^`, `^OR`, `^NQ`, or the percent-encoded `%5E`) could
 * inject extra query clauses (SR-1). Each must be a plain ServiceNow identifier
 * (`[A-Za-z0-9_.-]`). This is the first, load-time line of defence — a
 * {@link UsageError} (CLI exit 2) — ahead of the query builder's own runtime
 * guard. Blank/absent values are skipped; a comma-separated languages string is
 * split and each code validated (matching how the i18n check reads them).
 */
function assertSafeQueryInputs(
  config: PreflightConfig,
  labels: { scope?: string; updateSetId?: string } = {},
): void {
  const check = (value: unknown, label: string): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed === "") return;
    if (!isSafeIdentifier(trimmed)) {
      throw new UsageError(
        `${label} "${value}" contains characters outside [A-Za-z0-9_.-]. It is ` +
          `interpolated into a ServiceNow encoded query, so operator characters ` +
          `(e.g. "^", "^OR", "%5E") are rejected to prevent query injection.`,
      );
    }
  };
  check(config.scope, labels.scope ?? "Config scope");
  check(config.updateSetId, labels.updateSetId ?? "Config updateSetId");
  // Per-check entries override `options` for their check, so they carry the
  // same query-bound keys and get the same load-time guard.
  const optionSets: Array<[Record<string, unknown> | undefined, string]> = [
    [config.options, "Config"],
    ...Object.entries(config.checks ?? {}).map(
      ([name, opts]): [Record<string, unknown>, string] => [
        opts,
        `Config checks["${name}"]`,
      ],
    ),
  ];
  for (const [opts, prefix] of optionSets) {
    const langs = opts?.languages;
    const codes = Array.isArray(langs)
      ? langs
      : typeof langs === "string"
        ? langs.split(",")
        : [];
    for (const code of codes) check(code, `${prefix} language`);
    check(opts?.baseLanguage, `${prefix} baseLanguage`);
  }
}

/**
 * Reject a `checks` config value that is not an object of objects: a JSON
 * config file is untyped at runtime, and a non-object entry would otherwise be
 * spread into a check's options as nonsense (a string spreads to indexed
 * characters) instead of surfacing as the config mistake it is.
 */
function assertCheckOptionsConfigType(config: PreflightConfig): void {
  const value: unknown = config.checks;
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    throw new UsageError(
      `Config checks must be an object mapping check names to option objects, got ${describeJson(value)}.`,
    );
  }
  for (const [name, opts] of Object.entries(value)) {
    if (!isPlainObject(opts)) {
      throw new UsageError(
        `Config checks["${name}"] must be an object of options, got ${describeJson(opts)}.`,
      );
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reject non-string `proxy` / `noProxy` config-file values (SR-5). Both are
 * declared `string`, but a JSON config file is untyped at runtime: a `noProxy`
 * array (a natural guess for a list-valued field) would otherwise reach
 * {@link resolveProxy}, whose `.split(",")` throws mid-request and surfaces as a
 * misleading "cannot reach ServiceNow" network error rather than a config
 * mistake; a non-string `proxy` (e.g. a bare port number) is worse — the
 * client's `typeof === "string"` guards silently skip it, bypassing the
 * configured proxy and violating the "a configured proxy is never silently
 * bypassed" invariant. Fail closed at load time with an actionable
 * {@link UsageError} instead. Env fallbacks are always strings, so only
 * config-FILE values can trip this.
 */
function assertProxyConfigTypes(config: PreflightConfig): void {
  const check = (value: unknown, label: string, expected: string): void => {
    if (value === undefined || typeof value === "string") return;
    throw new UsageError(
      `Config ${label} must be ${expected}, got ${describeJson(value)}.`,
    );
  };
  check(config.proxy, "proxy", 'a proxy URL string (e.g. "http://proxy:3128")');
  check(
    config.noProxy,
    "noProxy",
    'a comma-separated host string (e.g. "localhost,*.internal"), not a JSON array',
  );
}

/**
 * Fail closed on a mistyped `baseline` config value: anything other than a
 * path string or a boolean is a {@link UsageError}, so a typo never silently
 * disables the accepted-findings file (or enables a bogus one).
 */
function assertBaselineConfigType(config: PreflightConfig): void {
  const value: unknown = config.baseline;
  if (
    value === undefined ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.trim().length > 0)
  ) {
    return;
  }
  throw new UsageError(
    `Config baseline must be true, false or a non-empty path string, got ${describeJson(value)}.`,
  );
}

/**
 * Fail closed on a malformed `severity` policy: it must be an object whose
 * values are `"fail"`, `"warn"` or `"off"`. Check names are validated later,
 * against the loaded check set (`validatePolicy`).
 */
function assertSeverityConfigType(config: PreflightConfig): void {
  const value: unknown = config.severity;
  if (value === undefined) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UsageError(
      `Config severity must be an object mapping check names to "fail", "warn" or "off", got ${describeJson(value)}.`,
    );
  }
  for (const [name, level] of Object.entries(value)) {
    if (level !== "fail" && level !== "warn" && level !== "off") {
      throw new UsageError(
        `Config severity["${name}"] must be "fail", "warn" or "off", got ${
          typeof level === "string" ? `"${level}"` : describeJson(level)
        }.`,
      );
    }
  }
}

/**
 * The path of the first config-file key `matches` accepts, or `undefined`.
 * RR-62: the whole tree is searched (`options`, `checks.<name>`, arrays of
 * objects), not only the top level. The keys of `checks` and `severity` are
 * check names, not settings, so only their values are searched.
 */
function findConfigKey(
  config: PreflightConfig,
  matches: (key: string) => boolean,
): string | undefined {
  const NAME_MAPS = new Set(["checks", "severity"]);
  const visit = (
    value: unknown,
    path: string,
    namesOnly: boolean,
  ): string | undefined => {
    if (Array.isArray(value)) {
      for (const [i, entry] of value.entries()) {
        const hit = visit(entry, `${path}[${i}]`, false);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    if (!isPlainObject(value)) return undefined;
    for (const [key, entry] of Object.entries(value)) {
      const at = path ? `${path}.${key}` : key;
      if (!namesOnly && matches(key)) return at;
      const hit = visit(entry, at, path === "" && NAME_MAPS.has(key));
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
  return visit(config, "", false);
}

/**
 * Credentials are env-only (F-X-11): a config-file key that looks like an MFA
 * seed or code is refused rather than ignored, so a seed committed to a config
 * file fails the run instead of silently doing nothing.
 */
function assertNoMfaInConfig(config: PreflightConfig): void {
  const at = findConfigKey(config, (key) => /mfa|totp|otp/i.test(key));
  if (at !== undefined) {
    throw new UsageError(
      `Config key "${at}" looks like an MFA credential. Credentials are read only from the environment: set ${ENV.mfaTotpSecret} or ${ENV.mfaCode}.`,
    );
  }
}

/**
 * The secret whose command the config-file key `key` appears to name
 * (`passwordCmd`, `SNPF_TOKEN_CMD`, `api_key_command`, …), or `undefined`.
 * The most specific match wins: `refreshTokenCmd` is the refresh token, not
 * the token.
 */
function commandSecretOfKey(key: string): CommandSecret | undefined {
  const name = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  const subject = /^(.+?)(?:cmd|command)$/.exec(name)?.[1];
  if (subject === undefined) return undefined;
  let best: { secret: CommandSecret; length: number } | undefined;
  for (const secret of COMMAND_SECRETS) {
    for (const stem of secret.stems) {
      if (subject.endsWith(stem) && stem.length > (best?.length ?? 0)) {
        best = { secret, length: stem.length };
      }
    }
  }
  return best?.secret;
}

/**
 * N-30: a credential command is a program to run, so a repository file may
 * not name one. A config-file key that looks like one is refused (exit 2)
 * before any credential is resolved; nothing is run.
 */
function assertNoCommandInConfig(config: PreflightConfig): void {
  let secret: CommandSecret | undefined;
  const at = findConfigKey(config, (key) => {
    secret = commandSecretOfKey(key);
    return secret !== undefined;
  });
  if (at !== undefined && secret !== undefined) {
    throw new UsageError(
      `Config key "${at}" looks like a ${secret.noun} command. ${secret.command} is read only from the real environment: a repository file cannot choose a program for holdshort to run.`,
    );
  }
}

/** A `.env` key that names a credential command, in any instance namespace. */
const DOTENV_COMMAND = new RegExp(
  `^SNPF_(?:[A-Z0-9_]+_)?(?:${COMMAND_SECRETS.map((secret) =>
    secret.command.slice("SNPF_".length),
  ).join("|")})$`,
  "i",
);

/**
 * N-30: refuse a credential command in `.env` (exit 2), whether or not the
 * real environment sets one too. `.env` sits in the project directory, so a
 * cloned repository could otherwise make the tool run a program of its
 * choosing. Names the key, never the value.
 */
function assertNoCommandInDotEnv(dotenv: Record<string, string>): void {
  const keys = Object.keys(dotenv).filter(
    (key) => DOTENV_COMMAND.test(key) && dotenv[key]?.trim() !== "",
  );
  if (keys.length === 0) return;
  throw new UsageError(
    `${keys.join(", ")} in .env ${keys.length === 1 ? "is" : "are"} refused: a repository file cannot choose a program for holdshort to run. Set it in your shell or CI environment instead and remove it from .env.`,
  );
}

/** The credential command that applies to one instance (N-30). */
interface CommandChoice {
  secret: CommandSecret;
  /** The variable that named it (`SNPF_TOKEN_CMD` or `SNPF_<P>_TOKEN_CMD`). */
  name: string;
  value: string;
  /** The plain variable it stands in for, at the same level. */
  plainKey: string;
}

/**
 * Which command applies for `secret`, if any (N-30). The command comes from
 * the real environment `real` only; the plain value may come from `merged`
 * (the environment plus `.env`). The precedence, per instance namespace `P`
 * (spelled here for the password; every secret follows it):
 *
 * 1. `SNPF_<P>_PASSWORD_CMD` set: it applies, over a shared `SNPF_PASS`; with
 *    `SNPF_<P>_PASS` set as well it is a usage error.
 * 2. `SNPF_PASSWORD_CMD` set: `SNPF_<P>_PASS` wins over it (the
 *    instance-specific variable wins, as for every `SNPF_*` key; a warning
 *    says the command was not run); with `SNPF_PASS` set as well it is a
 *    usage error.
 *
 * Two values at the same level are refused rather than guessed between.
 */
function commandFor(
  secret: CommandSecret,
  real: NodeJS.ProcessEnv,
  merged: NodeJS.ProcessEnv,
  prefix: string | undefined,
  warn: (message: string) => void,
): CommandChoice | undefined {
  const p = prefix?.trim().toUpperCase();
  const namespaced = (name: string): string | undefined =>
    p ? `SNPF_${p}_${name.slice("SNPF_".length)}` : undefined;
  const specific = namespaced(secret.command);
  const specificPlain = namespaced(secret.plain);
  const command = (name: string | undefined): string | undefined => {
    if (name === undefined) return undefined;
    const value = real[name];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };
  const hasPlain = (name: string | undefined): boolean =>
    name !== undefined && envSecret(merged, name) !== undefined;
  const both = (cmd: string, plain: string): UsageError =>
    new UsageError(
      `Both ${plain} and ${cmd} are set: set only one of them, holdshort does not guess which ${secret.noun} to use.`,
    );

  const own = command(specific);
  if (specific !== undefined && specificPlain !== undefined && own) {
    if (hasPlain(specificPlain)) throw both(specific, specificPlain);
    return { secret, name: specific, value: own, plainKey: specificPlain };
  }
  const shared = command(secret.command);
  if (!shared) return undefined;
  if (specificPlain !== undefined && hasPlain(specificPlain)) {
    warn(
      `${secret.command} was not run: ${specificPlain} is set, and the instance-specific variable wins.`,
    );
    return undefined;
  }
  if (hasPlain(secret.plain)) throw both(secret.command, secret.plain);
  return {
    secret,
    name: secret.command,
    value: shared,
    plainKey: secret.plain,
  };
}

/** Every string in `value` (an auth or TLS object), nested ones included. */
function stringsIn(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") into.add(value);
  else if (isPlainObject(value)) {
    for (const entry of Object.values(value)) stringsIn(entry, into);
  }
  return into;
}

/** A copy of `value` with each string that is a key of `values` replaced. */
function withSecrets<T>(value: T, values: ReadonlyMap<string, string>): T {
  if (typeof value === "string") return (values.get(value) ?? value) as T;
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      withSecrets(entry, values),
    ]),
  ) as T;
}

/** What {@link resolveCredentials} resolves. */
interface ResolvedCredentials {
  auth?: PreflightAuth;
  tls?: SnTls;
  /** The command variables that supplied (or, unrun, would supply) a secret. */
  commands: string[];
}

/**
 * {@link resolveAuthFromEnv} and {@link resolveTlsFromEnv}, with each secret
 * taken from its credential command when one applies (N-30). The auth method
 * and the client certificate are resolved first with a placeholder per
 * command, so a command runs only when its secret is in use — the password
 * for basic and oauth-password, never for a token or another grant; the key
 * passphrase only with a client certificate (a warning names each command
 * that was not run). The commands run one after another, each once: the
 * secret then lives in the returned auth for the whole run, so a token that
 * is acquired again does not start the command again. It goes into the
 * returned auth or TLS settings only, not into the returned environment. A
 * command failure is a {@link UsageError} (exit 2) naming the variable and
 * the exit status. With `run` false each command line is checked but nothing
 * starts, and the result keeps the placeholders.
 */
async function resolveCredentials(
  real: NodeJS.ProcessEnv,
  merged: NodeJS.ProcessEnv,
  prefix: string | undefined,
  cwd: string,
  timeoutMs: number | undefined,
  run: boolean,
  warn: (message: string) => void,
): Promise<ResolvedCredentials> {
  const choices = COMMAND_SECRETS.map((secret) =>
    commandFor(secret, real, merged, prefix, warn),
  ).filter((choice): choice is CommandChoice => choice !== undefined);
  if (choices.length === 0) {
    return {
      auth: resolveAuthFromEnv(merged, prefix, cwd),
      tls: resolveTlsFromEnv(merged, prefix, cwd),
      commands: [],
    };
  }
  const probeEnv: NodeJS.ProcessEnv = { ...merged };
  for (const choice of choices) {
    probeEnv[choice.plainKey] = placeholderOf(choice.secret);
  }
  let auth: PreflightAuth | undefined;
  let tls: SnTls | undefined;
  try {
    auth = resolveAuthFromEnv(probeEnv, prefix, cwd);
    tls = resolveTlsFromEnv(probeEnv, prefix, cwd);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    // The message names the plain variable; say which command set it.
    const notes = choices
      .filter((choice) =>
        new RegExp(`\\b${choice.plainKey}(?![A-Z0-9_])`).test(err.message),
      )
      .map((choice) => ` (${choice.name} stands in for ${choice.plainKey}.)`);
    throw new UsageError(err.message + notes.join(""));
  }

  const inUse = stringsIn({ auth, tls });
  const values = new Map<string, string>();
  const commands: string[] = [];
  for (const choice of choices) {
    const { secret, name } = choice;
    if (!inUse.has(placeholderOf(secret))) {
      warn(
        secret.tls
          ? `${name} was not run: no client certificate is set (${ENV.mtlsCert} and ${ENV.mtlsKey}).`
          : `${name} was not run: the auth method in use (${auth?.kind ?? "none"}) needs no ${secret.noun}.`,
      );
      continue;
    }
    commands.push(name);
    try {
      if (!run) {
        parseSecretCommand(choice.value, name);
        continue;
      }
      const printed = await runSecretCommand(choice.value, {
        label: name,
        noun: secret.noun,
        env: real,
        ...(secret.multiline ? { multiline: true } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      const value = secret.keepSpaces ? printed : printed.trim();
      const problem = secret.problem?.(value);
      if (problem) {
        throw new SecretCommandError(
          `${name} printed a value that ${problem}.`,
        );
      }
      values.set(placeholderOf(secret), value);
    } catch (err) {
      if (err instanceof SecretCommandError) throw new UsageError(err.message);
      throw err;
    }
  }
  return {
    auth: withSecrets(auth, values),
    tls: withSecrets(tls, values),
    commands,
  };
}

/**
 * Fail closed on mistyped core config-file fields (RR-62). A JSON config is
 * untyped at run time: a numeric `instanceUrl`, an array `scope`, an object
 * `updateSetId`, a string `select` or an array `options` used to load and
 * then either vanish (a falsy value fell through to the environment), reach
 * the query guard by accident or crash later on a string method. Run on the
 * file's own values, before the environment fills any gap.
 */
function assertCoreConfigTypes(config: PreflightConfig): void {
  const raw = config as Record<string, unknown>;
  for (const field of ["instanceUrl", "scope", "updateSetId"]) {
    const value = raw[field];
    if (value !== undefined && typeof value !== "string") {
      throw new UsageError(
        `Config ${field} must be a string, got ${describeJson(value)}.`,
      );
    }
  }
  const select = raw.select;
  if (select !== undefined) {
    if (!isPlainObject(select)) {
      throw new UsageError(
        `Config select must be an object such as { "only": ["check-name"] } or { "skip": [...] }, got ${describeJson(select)}.`,
      );
    }
    for (const list of ["only", "skip"]) {
      const names = select[list];
      if (
        names !== undefined &&
        !(Array.isArray(names) && names.every((n) => typeof n === "string"))
      ) {
        throw new UsageError(
          `Config select.${list} must be an array of check names, got ${describeJson(names)}.`,
        );
      }
    }
  }
  if (raw.options !== undefined && !isPlainObject(raw.options)) {
    throw new UsageError(
      `Config options must be an object of option values, got ${describeJson(raw.options)}.`,
    );
  }
}

/**
 * Reject a malformed proxy URL at load time (RR-62), so `config validate`
 * and a run both stop with a usage error naming the source instead of the
 * client failing at construction. The value is never echoed: it may carry
 * credentials.
 */
function assertProxyUrl(config: PreflightConfig, source: string): void {
  const proxy = config.proxy;
  if (typeof proxy !== "string" || proxy.trim() === "") return;
  try {
    parseProxyUrl(proxy, source);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

/** Fail closed on a `failOn` value other than `"fail"` or `"warn"`. */
function assertFailOnConfigType(config: PreflightConfig): void {
  const value: unknown = config.failOn;
  if (value === undefined || value === "fail" || value === "warn") return;
  throw new UsageError(
    `Config failOn must be "fail" or "warn", got ${describeJson(value)}.`,
  );
}

/**
 * The load-time guards that need nothing but the file's own values. Run on
 * every base an `extends` names, so a base's problem is reported with its
 * path; the merged config then goes through the loader's usual guards.
 */
function assertConfigFileValues(config: PreflightConfig, name: string): void {
  assertCoreConfigTypes(config);
  assertProxyConfigTypes(config);
  assertNoCommandInConfig(config);
  if (typeof config.instanceUrl === "string" && config.instanceUrl.trim()) {
    normaliseInstanceUrl(config.instanceUrl, `instanceUrl in ${name}`);
  }
  assertProxyUrl(config, `proxy in ${name}`);
  assertBaselineConfigType(config);
  assertSeverityConfigType(config);
  assertFailOnConfigType(config);
  assertCheckOptionsConfigType(config);
  assertNoMfaInConfig(config);
  assertSafeQueryInputs(config);
}

/**
 * The files a config loads through `extends`, bases first and the file at
 * `path` last (see `src/options/extends.ts`). A refused `extends` (a URL, a
 * module name, code, a missing or unreadable file, invalid JSON, a cycle, a
 * chain too deep or too long) is a {@link UsageError} naming the chain.
 */
export async function readConfigFiles(
  path: string,
  config: PreflightConfig,
): Promise<Array<{ path: string; config: PreflightConfig }>> {
  return toConfigFiles(await readChain(path, config));
}

function toConfigFiles(
  chain: Awaited<ReturnType<typeof readConfigChain>>,
): Array<{ path: string; config: PreflightConfig }> {
  return chain.map((file) => ({
    path: file.path,
    config: file.config,
  }));
}

/**
 * The built-in presets (`holdshort:<name>`) for the default checks. Loaded on
 * first use: the check catalogue imports this module for {@link UsageError}.
 */
async function presetConfigs(): Promise<PresetConfigs> {
  const [{ builtinPresets }, { defaultChecks, testDrift }] = await Promise.all([
    import("./options/presets.js"),
    import("./checks/index.js"),
  ]);
  return Object.fromEntries(
    Object.entries(builtinPresets([...defaultChecks, testDrift])).map(
      ([name, preset]) => [name, preset.config],
    ),
  );
}

async function readChain(
  path: string,
  config: PreflightConfig,
): ReturnType<typeof readConfigChain> {
  try {
    // Only a config that names a base needs the presets (and the catalogue).
    const presets = Object.hasOwn(config, "extends")
      ? await presetConfigs()
      : {};
    return await readConfigChain(
      path,
      config as Record<string, unknown>,
      presets,
    );
  } catch (err) {
    if (err instanceof ExtendsError) throw new UsageError(err.message);
    throw err;
  }
}

/** Options for {@link loadConfig}. */
export interface LoadConfigOptions {
  /** Explicit config file path (overrides auto-discovery). */
  configPath?: string;
  /**
   * Environment to resolve `SNPF_*` (and proxy) variables from. Defaults to
   * `process.env`; it is never written — `.env` values merge into a copy.
   */
  env?: NodeJS.ProcessEnv;
  /** Read a `.env` file from `cwd` (default `true`). */
  dotenv?: boolean;
  /**
   * Load a `.js`/`.mjs` (any non-JSON) config file by importing it (RR-28,
   * SEC-4). Importing runs repository code in a process that holds the
   * credentials, so it is opt-in. Default: `SNPF_ALLOW_CONFIG_CODE` read as
   * a switch from {@link env} (never from `.env`), else `false` — an
   * executable config file is then a {@link UsageError} and is not imported.
   */
  allowConfigCode?: boolean;
  /**
   * How long a credential command (`SNPF_PASSWORD_CMD` and every other
   * `SNPF_*_CMD`) may run before it is stopped and the load fails (N-30).
   * Default 60 000 ms, for each command.
   */
  passwordCommandTimeoutMs?: number;
  /**
   * Run the credential commands (`SNPF_PASSWORD_CMD` and every other
   * `SNPF_*_CMD`) whose secret the auth method or the client certificate
   * takes (default `true`). `false` checks the command lines but starts
   * nothing: `auth` and `tls` then say what applies and hold placeholders,
   * not secrets, so do not build a client from them. `run --plan` uses it
   * (N-30).
   */
  runPasswordCommand?: boolean;
  /** @deprecated Use `dotenv: false`. Skip reading a `.env` file. */
  skipDotEnv?: boolean;
  /**
   * Credential env namespace for a selected instance (e.g. `DEV`). When set,
   * `SNPF_<ENV>_*` is consulted before the unprefixed `SNPF_*` (see
   * {@link namespacedEnv}). Absent → the flat single-instance behaviour.
   */
  envPrefix?: string;
  /**
   * Resolve credentials and the client certificate (default `true`). `false`
   * leaves `auth` and `tls` unset without reading any credential variable —
   * replay mode (F-X-6) needs none.
   */
  credentials?: boolean;
  /**
   * Which wins when a field is set both in the config file and in the
   * environment (F-X-8): `"file"` (the 1.x default) or `"env"` (the 2.0
   * default). Overrides `SNPF_PRECEDENCE`. Leaving both unset keeps `"file"`
   * and reports each differing field through {@link onWarning}.
   */
  precedence?: "env" | "file";
  /**
   * Receives load-time warnings, such as an env value that differs from the
   * config file (F-X-8). Messages name keys, never values. Default: silent.
   */
  onWarning?: (message: string) => void;
}

/**
 * Load configuration from `cwd`: resolve a `preflight.config.*` file (if any)
 * and read credentials from the environment (after loading an optional `.env`).
 * Returns the file config and the resolved auth; credentials are never read
 * from the config file and never logged.
 */
export async function loadConfig(
  cwd: string = process.cwd(),
  opts: LoadConfigOptions = {},
): Promise<LoadedConfig> {
  // F-X-9: `.env` values merge into a private copy of the environment and
  // never into `process.env`, so several loads in one process (library
  // embedders, MCP hosts) cannot leak credentials into each other.
  const useDotEnv = opts.dotenv ?? !opts.skipDotEnv;
  const warn = opts.onWarning ?? (() => {});
  const baseEnv = withoutAzureMacros(opts.env ?? process.env, warn);
  // RR-27: CI is read from the real environment only — a `.env` cannot
  // switch the CI rules off (or on).
  const dotenv = useDotEnv ? await readDotEnv(cwd) : undefined;
  // N-30: a repository `.env` cannot name a credential command.
  if (dotenv) assertNoCommandInDotEnv(dotenv);
  const fullEnv = dotenv
    ? mergeDotEnv(baseEnv, dotenv, opts.envPrefix, ciVariable(baseEnv), warn)
    : { ...baseEnv };

  const configPath = findConfigFile(cwd, opts.configPath);
  // RR-28: the opt-in comes from the caller or the real environment, never
  // from `.env` — a repository file cannot allow its own code to run.
  const allowCode =
    opts.allowConfigCode ??
    parseSwitch(baseEnv[ENV.allowConfigCode], ENV.allowConfigCode) ??
    false;
  const ownConfig: PreflightConfig = configPath
    ? await readConfigFile(configPath, { allowCode })
    : {};
  // `extends`: local JSON bases, applied in order under the file itself. A
  // base's own problem is a usage error naming it; a file that extends
  // nothing is used as it is.
  const chain = configPath ? await readChain(configPath, ownConfig) : [];
  let config = ownConfig;
  let origins: Readonly<Record<string, string>> = {};
  if (Object.hasOwn(ownConfig, "extends")) {
    for (const base of chain.slice(0, -1)) {
      try {
        assertConfigFileValues(base.config, basename(base.path));
      } catch (err) {
        if (!(err instanceof UsageError)) throw err;
        throw new UsageError(
          `Extended config file ${base.path}: ${err.message} ${describeChain(base.chain)}`,
        );
      }
    }
    const merged = mergeConfigFiles(chain);
    config = merged.config;
    origins = merged.origins;
  }
  /** The file a config key came from, for messages. */
  const fileOf = (key: string): string => {
    const from = origins[key] ?? configPath;
    return from ? basename(from) : "the config file";
  };
  // RR-62: the file's own field types are checked before the environment
  // fills any gap, so a mistyped value is a usage error, not a fallback.
  assertCoreConfigTypes(config);
  assertProxyConfigTypes(config);
  // N-30: refused before any credential (or command) is resolved.
  assertNoCommandInConfig(config);

  const env = namespacedEnv(fullEnv, opts.envPrefix);

  // F-X-8: instanceUrl, updateSetId, proxy and noProxy may come from the
  // file or the environment. 1.x keeps the file on top (with a warning when
  // the two differ) unless SNPF_PRECEDENCE / `precedence` opts into env-first.
  // Within the client's proxy precedence these count as "explicit
  // configuration" and outrank HTTPS_PROXY/https_proxy (OPP-2).
  // Credentials resolve before the env-suppliable fields, so a file/env
  // instance disagreement can be refused while they are set (RR-27). They
  // read the environment only, never the config file.
  const withCredentials = opts.credentials ?? true;
  // N-30: a SNPF_*_CMD variable (real environment only) may supply a secret.
  const { auth, tls, commands } = withCredentials
    ? await resolveCredentials(
        baseEnv,
        fullEnv,
        opts.envPrefix,
        cwd,
        opts.passwordCommandTimeoutMs,
        opts.runPasswordCommand ?? true,
        warn,
      )
    : { commands: [] };

  const precedence =
    opts.precedence ?? parsePrecedence(env[ENV.precedence], ENV.precedence);
  const sources = applyEnvFields(
    config,
    env,
    fullEnv,
    opts.envPrefix,
    precedence,
    configPath ? basename(configPath) : undefined,
    auth !== undefined || tls !== undefined,
    warn,
  );

  // DX-4: a bare host from the file or SNPF_INSTANCE gets https://; any other
  // malformed value is a usage error here, not a runtime "Invalid URL" later.
  if (typeof config.instanceUrl === "string" && config.instanceUrl.trim()) {
    const source =
      sources.instanceUrl === "env"
        ? suppliedEnvName(fullEnv, ENV.instance, opts.envPrefix)
        : `instanceUrl in ${fileOf("instanceUrl")}`;
    const { url, note } = normaliseInstanceUrl(config.instanceUrl, source);
    config.instanceUrl = url;
    if (note) warn(note);
  }

  // Fail closed at load time on a malformed proxy URL (RR-62) before it can
  // reach the client; its type was checked above (SR-5).
  assertProxyUrl(
    config,
    sources.proxy === "env"
      ? suppliedEnvName(fullEnv, ENV.proxy, opts.envPrefix)
      : `proxy in ${fileOf("proxy")}`,
  );
  assertBaselineConfigType(config);
  assertSeverityConfigType(config);
  assertFailOnConfigType(config);
  assertCheckOptionsConfigType(config);
  assertNoMfaInConfig(config);

  // Fail closed at load time on config values that would inject into an encoded
  // query (SR-1), after env fallbacks so env-supplied values are covered too.
  // RR-32: an env-supplied value is named by its variable, not as a config key.
  assertSafeQueryInputs(config, {
    ...(sources.scope === "env"
      ? { scope: suppliedEnvName(fullEnv, ENV.scope, opts.envPrefix) }
      : {}),
    ...(sources.updateSetId === "env"
      ? {
          updateSetId: suppliedEnvName(fullEnv, ENV.updateSet, opts.envPrefix),
        }
      : {}),
  });

  const limits: RequestLimits = {};
  const maxInFlight = parseRequestLimit(
    "maxInFlight",
    env[ENV.maxInFlight],
    ENV.maxInFlight,
  );
  if (maxInFlight !== undefined) limits.maxInFlight = maxInFlight;
  const rps = parseRequestLimit("rps", env[ENV.rps], ENV.rps);
  if (rps !== undefined) limits.rps = rps;

  const cache = parseSwitch(env[ENV.cache], ENV.cache);
  const concurrency = parseConcurrency(env[ENV.concurrency], ENV.concurrency);
  const failOn = parseFailOn(env[ENV.failOn], ENV.failOn);
  const allowInsecureHttp = parseSwitch(
    env[ENV.allowInsecureHttp],
    ENV.allowInsecureHttp,
  );
  const allowedHosts = parseAllowedHosts(
    env[ENV.allowedHosts],
    suppliedEnvName(fullEnv, ENV.allowedHosts, opts.envPrefix),
  );

  return {
    config,
    auth,
    tls,
    configPath,
    configFiles: toConfigFiles(chain),
    env: fullEnv,
    limits,
    sources,
    ...(commands.length > 0 ? { credentialCommands: commands } : {}),
    ...(cache !== undefined ? { cache } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(failOn !== undefined ? { failOn } : {}),
    ...(allowInsecureHttp !== undefined ? { allowInsecureHttp } : {}),
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
  };
}

/** One `SNPF_ALLOWED_HOSTS` entry: `host` or `*.suffix`, optional `:port`. */
const ALLOWED_HOST_ENTRY =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$|^\[[0-9a-f:.]+\](?::\d{1,5})?$/;

/**
 * Parse `SNPF_ALLOWED_HOSTS` (RR-27): comma-separated `host` or `*.suffix`
 * entries, each with an optional `:port`, lowercased. Blank yields
 * `undefined`; a malformed entry is a {@link UsageError} naming `label`.
 */
function parseAllowedHosts(
  value: string | undefined,
  label: string,
): readonly string[] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const entries = value
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== "");
  const bad = entries.find((e) => !ALLOWED_HOST_ENTRY.test(e));
  if (bad !== undefined || entries.length === 0) {
    throw new UsageError(
      `${label} must be a comma-separated list of hosts (example.service-now.com, *.service-now.com), each with an optional :port${bad !== undefined ? `; "${bad}" is not one` : ""}.`,
    );
  }
  return entries;
}

/** Whether `url`'s host (and port) matches one `SNPF_ALLOWED_HOSTS` entry. */
function hostAllowed(url: URL, entries: readonly string[]): boolean {
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "http:" ? "80" : "443");
  return entries.some((entry) => {
    const m = /^(.*?)(?::(\d+))?$/.exec(entry);
    const pattern = m?.[1] ?? entry;
    if (m?.[2] !== undefined && m[2] !== port) return false;
    if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
    return host === pattern;
  });
}

/** Options for {@link assertCredentialTarget}. */
export interface CredentialTargetOptions {
  /**
   * The instance URL came from the instance registry
   * (`.preflight/instances.json`), a repository file.
   */
  registry?: boolean;
  /** The registry instance's credential env namespace (e.g. `PROD`). */
  envPrefix?: string;
}

/**
 * RR-27 (SEC-3): refuse, before the first request, to send resolved
 * credentials (`auth` or `tls`) anywhere the environment did not approve.
 *
 * - With `SNPF_ALLOWED_HOSTS` set, the instance host — and a custom OAuth
 *   `tokenUrl` host — must match one of its entries.
 * - For a registry instance, a set `SNPF_<PREFIX>_INSTANCE` binds it: the
 *   registry URL must have the same origin.
 *
 * Without credentials, or without an instance URL, nothing is checked.
 * Messages name hosts and variables, never a credential. Throws
 * {@link UsageError}.
 */
export function assertCredentialTarget(
  loaded: Pick<LoadedConfig, "auth" | "tls" | "env" | "allowedHosts">,
  instanceUrl: string | undefined,
  opts: CredentialTargetOptions = {},
): void {
  if (!instanceUrl?.trim()) return;
  if (loaded.auth === undefined && loaded.tls === undefined) return;
  const p = opts.envPrefix?.trim().toUpperCase();
  const instanceOrigin = originOf(instanceUrl);

  if (opts.registry && p) {
    const name = `SNPF_${p}_INSTANCE`;
    const bound = loaded.env[name]?.trim();
    if (bound && originOf(bound) !== instanceOrigin) {
      throw new UsageError(
        `The registry URL (${instanceOrigin ?? "an invalid URL"}) differs from ${name} (${originOf(bound) ?? "an invalid URL"}), and credentials are set: refusing to let the registry file choose where they are sent. Make the two agree or unset ${name}.`,
      );
    }
  }

  const entries = loaded.allowedHosts;
  if (entries === undefined) return;
  const label = p
    ? `SNPF_ALLOWED_HOSTS (or SNPF_${p}_ALLOWED_HOSTS)`
    : "SNPF_ALLOWED_HOSTS";
  let target: URL | undefined;
  try {
    target = instanceOrigin ? new URL(instanceOrigin) : undefined;
  } catch {
    target = undefined;
  }
  if (target === undefined || !hostAllowed(target, entries)) {
    throw new UsageError(
      `The instance host ${target?.host ?? "(invalid URL)"} is not in ${label}, and credentials are set: refusing to send them there.`,
    );
  }
  const tokenUrl =
    loaded.auth && "tokenUrl" in loaded.auth ? loaded.auth.tokenUrl : undefined;
  if (tokenUrl) {
    let token: URL | undefined;
    try {
      token = new URL(tokenUrl);
    } catch {
      token = undefined;
    }
    if (token === undefined || !hostAllowed(token, entries)) {
      throw new UsageError(
        `The OAuth token endpoint host ${token?.host ?? "(invalid URL)"} (SNPF_OAUTH_TOKEN_URL) is not in ${label}, and credentials are set: refusing to send them there.`,
      );
    }
  }
}
