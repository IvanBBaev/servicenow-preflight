import type { SnAuth, SnClient, SnTls } from "./http/client.js";
import type { StateManifest } from "./state/manifest.js";
import type { ObjectSchema } from "./options/dsl.js";

/**
 * Outcome of a single preflight check. `error` means the check could not
 * verify anything because a read failed (HTTP 4xx/5xx, network, auth): it
 * fails the run exactly like `fail`, is counted in its own summary bucket and
 * is never demoted by a baseline or a severity policy.
 */
export type CheckStatus = "pass" | "warn" | "fail" | "error";

/**
 * How a preflight run authenticates to the target instance. Aliased to the
 * client's {@link SnAuth} union (defined once in the transport layer) so the
 * two never drift: Basic, a static OAuth bearer, an API key, or one of the
 * acquired OAuth grant flows.
 */
export type PreflightAuth = SnAuth;

// Re-export the transport-level client-certificate type so callers configuring
// mutual TLS only need to import from `./types.js`.
export type { SnTls };

/** Check selection: run `only` these, or run all except `skip` (by name). */
export interface CheckSelection {
  only?: string[];
  skip?: string[];
}

/** Where a replayed run's responses came from (see `PreflightContext.replay`). */
export interface ReplayInfo {
  /** The recording directory, as given. */
  dir: string;
  /** ISO 8601 timestamp of when the recording was made. */
  recordedAt: string;
}

/** Context handed to every check when a preflight run executes. */
export interface PreflightContext {
  /**
   * Base URL of the target ServiceNow instance,
   * e.g. `https://dev12345.service-now.com`.
   */
  instanceUrl?: string;
  /** How the run authenticates (resolved from env / config; never logged). */
  auth?: PreflightAuth;
  /**
   * Transport-level client certificate for mutual TLS (resolved from env /
   * config; never logged). Composes with `auth` — or identifies the caller on
   * its own when no header credential is set.
   */
  tls?: SnTls;
  /**
   * Set when `http` answers from a recording (`--replay`, F-X-6) instead of a
   * live instance. Checks that skip themselves when no credentials are
   * configured treat a replay as authenticated, since the recording was made
   * with credentials.
   */
  replay?: ReplayInfo;
  /**
   * The injected ServiceNow REST client. Checks call `ctx.http` — they must
   * NEVER use `fetch` directly. Always present at run time (the CLI and
   * `runPreflight` supply a real client; tests supply a fake).
   */
  http: SnClient;
  /**
   * Cancels the current check. The runner sets it for every check — it aborts
   * when the check's `timeoutMs` budget runs out or the whole run is aborted —
   * and `http` is already bound to it. Checks doing long CPU work can poll
   * `signal.aborted`.
   */
  signal?: AbortSignal;
  /**
   * Target scope, when relevant. Accepts EITHER a scoped-app `sys_scope` sys_id
   * (32 lowercase hex) OR a scope name (e.g. `x_acme_app`) — the two are
   * resolved to one canonical `sys_scope` filter once per run (cached and shared
   * across checks), so a name and its sys_id behave identically everywhere.
   *
   * Because the value is interpolated into a ServiceNow encoded query
   * (`sysparm_query`), it must be a plain identifier drawn only from
   * `[A-Za-z0-9_.-]`. Operator characters (`^`, `^OR`, `^NQ`, or the
   * percent-encoded `%5E`) are rejected — fail-closed — to prevent
   * encoded-query injection (SR-1). Values from config / the registry are
   * validated at load time; the query builder re-validates at the edge.
   */
  scope?: string;
  /**
   * Target update set sys_id, when relevant. Interpolated into an encoded query
   * by the `update-set-state` check, so — like {@link scope} — it must be a
   * plain identifier (`[A-Za-z0-9_.-]`); operator characters are rejected at
   * config-load time and re-validated by the query builder (SR-1).
   */
  updateSetId?: string;
  /** Resolved registry instance name (`dev`, `staging`, …), when multi-instance. */
  instance?: string;
  /**
   * The committed state manifest for the target instance. When present,
   * `atf-run` derives suite `sys_id`s from it, and `test-drift` uses it as the
   * source of truth for what should exist on this instance.
   */
  manifest?: StateManifest;
  /**
   * A second instance's manifest to compare against (the promote **target**).
   * Consumed by the `test-drift` check; absent for a plain single-instance run.
   */
  driftTarget?: StateManifest;
  /** Check selection filter (only / skip by check name). */
  select?: CheckSelection;
  /** Arbitrary options forwarded from the CLI or a programmatic caller. */
  options?: Record<string, unknown>;
  /**
   * Per-check options, keyed by check name. {@link runPreflight} shallow-merges
   * the entry for a check over {@link options} and hands that check the merged
   * `options`; every other check sees `options` unchanged.
   */
  checkOptions?: Record<string, Record<string, unknown>>;
}

/**
 * Where a finding lives: a record (table + sys_id + field, optionally a line in
 * a script) or, for subjects that are not a single record, a logical id
 * (`"scope/slug"`, `"instance"`, `"app:<scope>"`).
 */
export interface FindingLocation {
  /** Table of the offending record, e.g. `"sys_script_include"`. */
  table?: string;
  /** `sys_id` of the offending record. */
  sysId?: string;
  /** Display label of the record (`name`, falling back to the sys_id). */
  recordName?: string;
  /** Field holding the offending value, e.g. `"script"`. */
  field?: string;
  /** 1-based line within `field`, for script findings. */
  line?: number;
  /** Identity of a subject that is not one record. */
  logicalId?: string;
}

/** One record-level finding behind a check's verdict. */
export interface Finding {
  /** Stable fingerprint, `"f1:"` plus 16 hex digits (see `findingId`). */
  id: string;
  /** Check-local kind, e.g. `"pattern:gs.log"` or `"acl-missing:create"`. */
  kind: string;
  /** One line; never echoes secrets or matched source text. */
  message: string;
  /** Verdict of this finding; defaults to the row's status. */
  status?: CheckStatus;
  location?: FindingLocation;
  /**
   * Set by the baseline on a finding one of its entries accepted, on accepted
   * rows and on rows that no longer match alike. Never set by a check: the
   * runner drops it from what a check returns.
   */
  baselined?: true;
}

/**
 * Who produced a result row: a check (`"check"`, the default when absent), the
 * runner itself (`"runner"`: the duplicate-name, empty-selection and scope
 * guards, and a check's timeout, abort, throw or malformed result) or the
 * baseline (`"baseline"`: accepted findings and expired-entry notices). No
 * baseline or severity policy ever accepts or demotes a `"runner"` row.
 */
export type CheckResultKind = "check" | "runner" | "baseline";

/**
 * The run input a check skipped for lack of (RR-32): the target scope, the
 * target update set, or either of the two.
 */
export type MissingInput = "scope" | "updateSet" | "scopeOrUpdateSet";

/**
 * Why a check examined nothing: a run input is missing (`"missingInput"`), the
 * option that enables it is unset (`"notConfigured"`) or malformed
 * (`"invalidOption"`), the run has no credentials (`"noCredentials"`), the
 * account may not read (`"insufficientRights"`), a table it reads is not
 * installed (`"missingTable"`), or the target holds nothing it applies to
 * (`"notApplicable"`).
 */
export type SkipReason =
  | "missingInput"
  | "notConfigured"
  | "invalidOption"
  | "noCredentials"
  | "insufficientRights"
  | "missingTable"
  | "notApplicable";

/** Result produced by running a single check. */
export interface CheckResult {
  name: string;
  status: CheckStatus;
  message: string;
  /** Set on synthetic and baseline-accepted rows only; absent means `"check"`. */
  kind?: CheckResultKind;
  /**
   * Set when the check skipped because a run input is missing (RR-32); the
   * pretty report groups such rows into one line naming the fix.
   */
  needs?: MissingInput;
  /**
   * `false` when the check examined nothing, so its row is no evidence about
   * the release. Such a row is `pass` only when `skipReason` is
   * `"notApplicable"`. Absent on every other row.
   */
  examined?: false;
  /** Why the check examined nothing; set together with `examined: false`. */
  skipReason?: SkipReason;
  /**
   * The record-level findings behind the verdict, when the check reports them.
   * Omitted when there are none; capped at 500 by the runner.
   */
  findings?: Finding[];
  /** How many findings were dropped by the cap. */
  findingsTruncated?: number;
}

/**
 * Whether a check is designed to block a release. `"blocker"` checks may
 * return `fail`; `"advisory"` checks return `warn` at most on a finding (by
 * design, not by policy).
 */
export type CheckSeverity = "blocker" | "advisory";

/**
 * Optional, static metadata a check declares about itself. Consumed by the
 * catalogue helpers (`describeChecks`), the SARIF reporter's `rules[]`
 * and the `list` / `explain` CLI subcommands. Every field is optional, so a
 * check without metadata keeps working everywhere.
 */
export interface CheckMeta {
  /** Certification rule id from ci/certification/CHECKLIST.md ("1.1"); absent for operational checks. */
  rule?: string;
  /** "blocker" checks may return fail; "advisory" checks return warn at most (by design, not by policy). */
  severity?: CheckSeverity;
  /**
   * CWE weakness ids (numbers, e.g. `862` for CWE-862) the check detects;
   * declared only where the mapping clearly fits. SARIF emits them as rule
   * `relationships` into a CWE `taxonomies` entry. Absent: no mapping.
   */
  cwe?: readonly number[];
  /** Tables the check reads (used for offline eligibility, docs, SARIF). */
  tables?: readonly string[];
  /**
   * Tables a plugin provides that may be absent from an instance. A read that
   * finds one of these missing may end in a skip `warn`; a missing table not
   * listed here makes the check's row `error` (RR-49). Default: none.
   */
  optionalTables?: readonly string[];
  /** One paragraph, plain text: what to change on the instance to make the check pass. */
  remediation?: string;
  /** Catalogue wording for each verdict. */
  verdicts?: { pass: string; warn: string; fail: string };
  /**
   * The docs-site board tag: the configuration the check requires
   * ("scope", "updateSetId", …), or "ALWAYS" when it runs unconditionally.
   */
  requires?: string;
  /** One-sentence catalogue summary for the docs site; falls back to `description`. */
  summary?: string;
  /** Eligible to run against an offline update-set export. Default false. */
  offline?: boolean;
  /** Must run alone after the parallel batch. Default false. */
  serial?: boolean;
}

/** A named, self-describing preflight check. */
export interface Check {
  name: string;
  description: string;
  /** Optional static metadata (rule id, severity, tables, remediation, verdict wording). */
  meta?: CheckMeta;
  /**
   * The options this check reads (F-X-7), declared with the `o.*` DSL. It
   * feeds `snpf config schema` / `config validate` and the run-time
   * unknown-key warnings; the check still parses its own options at run time.
   */
  optionsSchema?: ObjectSchema;
  run(ctx: PreflightContext): CheckResult | Promise<CheckResult>;
}

/** Aggregate outcome of a full preflight run. */
export interface PreflightReport {
  /**
   * From `runPreflight`: `true` when no check returned a `fail` or `error`
   * status (the raw verdict). In a `Verdict.report` (`evaluate`, `runGate`,
   * the CLI's JSON) it is the gate decision instead, after policy, baseline
   * and `failOn`, so it can be `false` with no `fail` row under
   * `failOn: "warn"`.
   */
  ok: boolean;
  results: CheckResult[];
  summary: Record<CheckStatus, number>;
  /**
   * The gate coverage summary (N-22): which of the release's records are of a
   * table some executed check reads. Informational only: it never changes
   * `ok`, `summary` or the exit code. Set by the CLI's `run` when a scope or
   * an update set is configured; `runPreflight` never sets it (see
   * `readGateCoverage`).
   */
  coverage?: GateCoverage;
  /**
   * The release seal (N-23): a digest of the gated update set or scope, for
   * `holdshort verify`. Informational only: it never changes `ok`, `summary`
   * or the exit code. Set by the CLI's `run` when a scope or an update set is
   * configured; `runPreflight` never sets it (see `readReleaseSeal`).
   */
  seal?: ReleaseSeal;
  /**
   * `true` when the run did not cover the whole gate (N-29): its `ok` then
   * says only how the checks that ran ended, never that the gate is green.
   * Absent on a full run; never `false`. `partialReasons` says why.
   */
  partial?: boolean;
  /** Why the run is partial; present exactly when `partial` is set. */
  partialReasons?: PartialReason[];
}

/**
 * Why a run is partial. `"max-requests"`: the request budget
 * (`--max-requests`) was spent, so the run stopped before every check
 * finished and the run exits `3`. `"rerun-failed"`: the run re-ran only the
 * checks that failed or errored in an earlier report (`--rerun-failed`), so
 * a pass says only that those checks pass now.
 */
export type PartialReason = "max-requests" | "rerun-failed";

/** Where the gate coverage summary read the release's records from. */
export type CoverageSource = "update set" | "scope";

/** One record type (table) of the release in the gate coverage summary. */
export interface CoverageType {
  /** The record's class (table name). */
  table: string;
  /** How many of the release's records are of this type. */
  records: number;
  /**
   * `true` when a check that executed lists this table in `meta.tables` or
   * `meta.optionalTables`. It says the table was read, not that the record
   * passed. Skipped checks, checks deselected by `--only` / `--skip` and
   * checks that ended in `error` examine nothing.
   */
  examined: boolean;
}

/**
 * The gate coverage summary (N-22): what the gate did not look at. The
 * release's records (the update set's `sys_update_xml` rows, or the scope's
 * `sys_metadata` rows) are grouped by class; a class is examined when an
 * executed check reads its table. `records` = `examinedRecords` +
 * `notExaminedRecords` + `unclassified`.
 */
export interface GateCoverage {
  source: CoverageSource;
  /**
   * `false` when the record read was ACL-trimmed, hit the row cap or failed:
   * the counts then cover only what was visible, and `note` says why.
   */
  complete: boolean;
  /** The release's records that were read. */
  records: number;
  /** Records whose type an executed check reads. */
  examinedRecords: number;
  /** Records of a known type that no executed check reads. */
  notExaminedRecords: number;
  /** How many distinct types the not-examined records have. */
  notExaminedTypes: number;
  /** Records whose class could not be resolved; never counted as examined. */
  unclassified: number;
  /** Every type in the release, most records first. */
  types: CoverageType[];
  /** Why the summary is incomplete; present exactly when `complete` is false. */
  note?: string;
}

/**
 * The release seal (N-23): a SHA-256 digest of what the gate looked at, so
 * `holdshort verify` can tell later whether the release changed. Update set
 * mode digests every `sys_update_xml` row of the set and of the sets batched
 * under it (`sys_id`, `update_set`, `sys_updated_on`, `sys_mod_count`,
 * `payload_hash`, which may be empty); scope mode digests the app's version
 * and every `sys_metadata` row of the scope (`sys_id`, `sys_updated_on`,
 * `sys_mod_count`). The digest is not signed: it detects a release changed
 * after the gate, not someone who edits both the report and its seal, unless
 * the run carries a `signature`.
 */
export interface ReleaseSeal {
  /** The digest's algorithm and canonical encoding, `holdshort-seal-v1`. */
  algorithm: "holdshort-seal-v1";
  /** Whether the update set or the scope was sealed. */
  source: CoverageSource;
  /** The sealed update set's sys_id, or the scope as configured (name or sys_id). */
  target: string;
  /**
   * `false` when the read was ACL-trimmed, hit the row cap, failed, or
   * returned rows it cannot digest: there is then no `digest`, and `note`
   * says why. `verify` never accepts such a seal.
   */
  complete: boolean;
  /** Lower-case hex SHA-256; present exactly when `complete` is true. */
  digest?: string;
  /** The rows sealed (`sys_update_xml` or `sys_metadata` rows read). */
  records: number;
  /** Update set mode: the set plus the sets batched under it. */
  sets?: number;
  /** Why there is no digest; present exactly when `complete` is false. */
  note?: string;
  /**
   * The run's signature in a JSON report, present when the run was written
   * with `SNPF_SEAL_KEY` set: lower-case hex HMAC-SHA256 over the run object
   * that holds this seal (see `src/seal-signature.ts`). `verify` checks it
   * when the key is set.
   */
  signature?: { algorithm: "hmac-sha256"; value: string };
}
