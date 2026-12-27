[Holdshort](../README.md) › Library API

# Library API

The package root ([src/index.ts](../src/index.ts)) is a curated core: `runPreflight`,
`runGate` / `evaluate`, `selectChecks`, `defaultChecks`, `createSnClient` / `withSignal` and the
`SnError` family, `makeFinding` / `findingId`, `loadConfig` / `UsageError`,
`describeChecks` / `findCheck`, and the types a check or a caller needs
(`Check`, `CheckResult`, `PreflightContext`, `PreflightReport`, `SnClient`, …).
Everything else is on a subpath ([src/api/](../src/api/)):

| Import from          | What                                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `holdshort/checks`   | Every bundled check, the registry, findings helpers (`MAX_FINDINGS`, `capFindings`), the catalogue, `doctorChecks`, severity policy, incremental selection (`planIncremental`, …). |
| `holdshort/http`     | The client, its errors and types, encoded-query helpers (`eq`, `inClause`, `resolveScope`, …), `resolveAuthFromEnv` / `resolveTlsFromEnv`.                                         |
| `holdshort/report`   | `toEnvelope` / `formatJson`, every other report format, the coverage summary, the release seal, control mapping, the baseline, tracing and timings.                                |
| `holdshort/state`    | Instance registry, state manifests, `syncManifest`, `runDrift` (the `drift` gate as a report), drift and promotion checks.                                                         |
| `holdshort/testing`  | `createFakeSnClient`, `createReplayClient`, `readRecording`.                                                                                                                       |
| `holdshort/internal` | Helpers shared by the CLI and the checks. **No semver promise.**                                                                                                                   |

The list of every export per entry point is pinned in
[test/fixtures/public-api.txt](../test/fixtures/public-api.txt).

```ts
import { runPreflight, createSnClient } from "holdshort";

const http = createSnClient({
  instanceUrl: "https://dev12345.service-now.com",
  auth: {
    kind: "basic",
    user: process.env.SNPF_USER!,
    pass: process.env.SNPF_PASS!,
  },
});

const report = await runPreflight({
  instanceUrl: "https://dev12345.service-now.com",
  http,
  scope: "x_acme_app",
  updateSetId: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
  options: { languages: ["de", "fr"], baseLanguage: "en" },
});

console.log(report.ok, report.summary); // e.g. false { pass: 2, warn: 4, fail: 1 }
```

- **`runPreflight(ctx, checks?, opts?)`** → `Promise<PreflightReport>`. Defaults
  to `defaultChecks`; `ctx.select` (only / skip by name) filters before they run.
  `opts` (`RunPreflightOptions`) takes `signal` (an `AbortSignal` that cancels
  the run), `timeoutMs` (per check), `runTimeoutMs` (whole run) and
  `concurrency` (checks at once, 1–32, default `1`; checks with
  `meta.serial` run alone after the others, and results keep registry order).
  A budget that is not a positive finite number up to 2147483647 ms, or a
  concurrency out of range, throws `RangeError`. Every check gets
  its own `ctx.signal`, aborted when it times out or the run stops, and a
  `ctx.http` bound to that signal, so a check that only uses `ctx.http` is
  cancelled with no extra code; pass `ctx.signal` on to any other async work.
  A cut-short check and every check not yet started become `fail` rows.
  Its `report.ok` is the raw verdict (no `fail` / `error` row); severity
  policy, baseline and `--fail-on` are not applied.
- **`runGate(ctx, checks?, opts?)`** → `Promise<Verdict>`: the decision the
  CLI makes. `opts` is `RunPreflightOptions` plus `policy`, `baseline` (a
  loaded object, e.g. from `readBaseline`), `baselineTarget`, `failOn`
  (`"fail"` default or `"warn"`) and `now`. Policy `"off"` entries are skipped,
  not run. Inputs are validated before any check runs: an unknown policy name
  or a baseline recorded for another instance throws `UsageError`, an invalid
  `failOn` throws `RangeError`. The `Verdict` carries `ok`, `report` (after
  policy and baseline; its `ok` equals the verdict), `failOn`, `baselined`
  and `expired`.
- **`evaluate(report, opts?)`** → `Verdict`: the same pipeline over a report
  you already have (severity policy, then baseline, then the `failOn`
  threshold). Pure: no file system, network or `process` access.
  `EvaluateOptions` is on `holdshort/report`. A `report.coverage`,
  `report.seal` or partial marker (`report.partial`, `report.partialReasons`)
  it is given is kept as it is.
- **`withPartial(report, reasons)`** (`holdshort/report`) marks a report
  [partial](reports.md#partial-runs); every reporter then says so.
  `isPartial(report)` and `partialNote(report)` (the one-sentence note the
  reporters print) read the marker.
- **`diffReports(oldReport, newReport)`** (`holdshort/report`) →
  `ReportDiff`: what [`holdshort diff`](cli.md#compare-two-reports-diff)
  compares, over two reports you already have. Pure. Per check, the findings
  that are `new`, `fixed`, `unchanged` or `unconfirmed` (in the old report
  only, where the new one cannot say they are gone: the check did not run,
  errored, examined nothing or was cut at the cap), with `totals` and the
  `gate` that `--fail-on-new` decides on. It does not validate or neutralise
  its input; the CLI does that when it reads the files.
- **`readGateCoverage(ctx, checks, results)`** (`holdshort/report`) →
  `Promise<GateCoverage | undefined>`: the [coverage summary](reports.md#coverage-summary)
  the CLI adds to `run`. `runPreflight` and `runGate` never read it, so they
  make no extra requests; call it after a run when you want it, and attach it
  with `withCoverage(report, coverage)`. It reads only when `ctx.updateSetId`
  or `ctx.scope` is set and never rejects: a failed or trimmed read comes back
  with `complete: false` and a `note`. `coverageLine(coverage)` is the one-line
  text; `gateCoverage(records, checks, results)` is the pure grouping step.
- **`readReleaseSeal(ctx)`** (`holdshort/report`) →
  `Promise<ReleaseSeal | undefined>`: the [release seal](reports.md#release-seal)
  the CLI writes into `run`'s JSON report; attach it with
  `withSeal(report, seal)`. Like the coverage summary, `runPreflight` and
  `runGate` never read it; it reads only when `ctx.updateSetId` or
  `ctx.scope` is set and never rejects (a trimmed, capped or failed read
  comes back with `complete: false`, no `digest` and a `note`).
  **`verifySeal(ctx, seal)`** → `Promise<SealVerdict>` reads the release the
  seal names (its `source` and `target`; only `ctx.http` is used) and returns
  `status` `"match"`, `"mismatch"`, `"unsealed"` (the seal has no digest) or
  `"unreadable"` (the release cannot be read in full now). Only a complete
  seal and a complete read can match. `sealDigest(input)` is the pure digest
  step and `SEAL_ALGORITHM` its id.
  `toEnvelope(runs, { sealKey })` signs each sealed run
  ([signed reports](cli.md#signed-reports-snpf_seal_key)); `signRun(run, key)`
  is the signature itself, `signatureState(run, key)` checks a run read back
  from a report (`"verified"`, `"mismatch"`, `"absent"`, or `"unchecked"`
  without a key), and `sealKeyFrom(env)` reads `SNPF_SEAL_KEY`.
- **`readReleaseContent(ctx)`** (`holdshort/report`) →
  `Promise<ReleaseContent | undefined>`: what the release contains (the
  records with their class, `action`, display name and
  `sys_created_by` / `sys_updated_by`), the data behind
  [`--format release`](reports.md#release-content-summary). `runPreflight`
  and `runGate` never read it; it reads only when `ctx.updateSetId` or
  `ctx.scope` is set and never rejects (a trimmed, capped or failed read
  comes back with `complete: false` and a `note`). It is not attached to the
  report. **`formatRelease({ report, release, failOn })`** renders it as
  Markdown with the gate verdict, and `formatReleaseAll(runs)` renders
  several named runs with a roll-up; `SCHEMA_CLASSES` lists the classes the
  schema section covers.

  ```ts
  import { runGate } from "holdshort";
  import { readBaseline } from "holdshort/report";

  const verdict = await runGate(
    { instanceUrl, http, scope: "x_acme_app" },
    undefined,
    {
      policy: { "cors-rules": "warn" },
      baseline: readBaseline(".preflight-baseline.json"),
      failOn: "warn",
    },
  );
  process.exitCode = verdict.ok ? 0 : 1;
  ```

- **`withSignal(client, signal)`** → an `SnClient` that passes `signal` (merged
  with any per-call one) to every call. `table().get/query/queryWithMeta`,
  `cicd.runTestSuite` and `request` all accept `{ signal }` (`SnCallOptions`);
  an abort rejects with `SnNetworkError` ("… was aborted", `cause` set to the
  abort reason), including during a `Retry-After` wait or a CI/CD poll.
  `cicd.runTestSuite(id, { waitMs })` waits that long for this call only
  (`ceil(waitMs / cicdPollIntervalMs)` polls) in place of `cicdMaxPolls`.
- **`selectChecks`**, **`defaultChecks`**, and each individual check
  (`instanceUrlConfigured`, `connectivityAuth`, …) are exported to compose your
  own list.
- **`createSnClient(config)`** → `SnClient` (`{ instanceUrl, auth?, tls?,
timeoutMs?, cicdPollIntervalMs?, cicdMaxPolls?, maxRows?, proxy?, noProxy?,
maxInFlight?, rps?, cache? }`),
  backed by Node's global `fetch` (or `node:https` when `tls` is set).
  `table(name).query()` **auto-paginates** unless you pass a `sysparm_limit`, and
  throws `SnTruncationError` past `maxRows` (default 100000) rather than
  truncating. Pages follow a `sys_id` keyset (`sys_id>last^ORDERBYsys_id`), so
  rows inserted or deleted mid-walk are neither skipped nor repeated; a query
  with its own `ORDERBY` (or `^NQ`) pages by offset with a `sys_id` tiebreak.
  A set that still changes under the walk is re-read once, then the query
  throws `SnError` rather than return rows that may be missing or doubled.
  `proxy` outranks the `SNPF_PROXY` and `HTTPS_PROXY` / `https_proxy`
  environment variables (`HTTP_PROXY` is never used); `noProxy` is merged with
  `SNPF_NO_PROXY` and `NO_PROXY` / `no_proxy`.
  `maxInFlight` (1–64) and `rps` (0.5–100) are unset by default, so a library
  client is unlimited unless you opt in; out-of-range values throw `SnError`.
  So do a `timeoutMs` outside 1–2147483647, a `cicdPollIntervalMs` outside
  0–2147483647, and a `maxRows` or `cicdMaxPolls` that is not a whole number
  of at least 1. An oauth `token` or `apiKey` with a control character or a
  non-Latin-1 character throws `SnAuthError` at construction; the message
  never contains the value.
  `loadConfig` returns them from the environment as `limits`. `cache: true`
  shares identical `query` / `queryWithMeta` reads for the client's lifetime
  (default `false`; the CLI turns it on per run). Cached rows are frozen.
- **`formatJUnit`** / **`formatSarif`**, and **`loadConfig`** /
  **`resolveAuthFromEnv`** / **`resolveTlsFromEnv`** (the CLI's own resolution).
  `loadConfig(cwd, { env, dotenv })` resolves from `env` (default
  `process.env`) plus `.env` (`dotenv`, default `true`) without writing to
  either, so several instances can be loaded in one process. It returns the
  merged `env`; pass it to `createSnClient({ env })` so `HTTPS_PROXY` /
  `NO_PROXY` from `.env` apply. `skipDotEnv` is a deprecated alias of
  `dotenv: false`. `precedence: "env" | "file"` overrides `SNPF_PRECEDENCE`,
  `onWarning(message)` receives the file-vs-env warnings (silent by default),
  and the returned `sources` names where each of those four fields came from
  (`"file"` or `"env"`). A config file's
  [`extends`](configuration.md#sharing-a-config-extends) is resolved exactly
  as the CLI resolves it, with no option to turn it off: `config` is the
  merged result (without the `extends` key), `configPath` stays the file that
  was discovered, and `configFiles` lists every file that was read, bases
  first, each as `{ path, config }` with its own content before merging
  (`[]` with no config file). A refused `extends` throws `UsageError`.
- **`describeChecks(checks, defaults?)`** → `CheckDescriptor[]` (`name`,
  `description`, `meta`, `inDefaultSuite`), in the order given, and
  **`findCheck(name)`** (searches the default suite plus `test-drift`). Every
  bundled check declares an optional `meta` (`CheckMeta`): its certification
  `rule` id, `severity` (`"blocker"` or `"advisory"` — advisory checks never
  fail on a finding), the `tables` it reads, the `optionalTables` among them
  (tables a plugin provides, which may be absent), the `cwe` weakness ids it
  detects (security checks only, where the mapping fits), a `remediation`
  paragraph and the `verdicts` wording for pass / warn / fail. A table read that answers
  HTTP 404 (or 400 "Invalid table") with the ServiceNow JSON error body
  (`error.message`) is a "plugin not installed" skip `warn` only for a table
  in `optionalTables`; any other missing table turns the check's row into
  `error` — a wrong instance path, a proxy or a missing read grant, not a
  missing plugin. A 404 with an HTML, plain-text or empty body (a proxy, a
  gateway, a wrong base path) is never taken for a missing table: it is an
  `error` row. In `createFakeSnClient`, a forced `http` failure carries that
  envelope by default; `fail.body` sets another (`{ raw: "…" }` for a proxy
  page, `null` for an empty body). `formatSarif(report, checks?, opts?)`
  uses it to fill each SARIF rule's `shortDescription`, `fullDescription` and
  `properties`, and `meta.cwe` for the rule's CWE `relationships` and the
  run's `taxonomies`; a check without `meta` keeps working everywhere.

Checks _always_ call `ctx.http`, never `fetch` directly, so `createFakeSnClient`
(an in-memory `SnClient`, from `holdshort/testing`) unit-tests them with no network — seed table rows and
CI/CD responses, or force error surfaces with the `fail` fixture. Its `maxRows`
fixture (default 100000, like the client's) makes an auto-paginated read of a
larger selection throw `SnTruncationError`, so a check's truncation handling
can be tested with a small seed. Its optional `dictionary` fixture lists the
tables and columns the instance has; a read that names any other column in a
field list, a query, an order or a dot-walk then throws. Use it: ServiceNow
ignores a query term on an unknown column and returns every other matching row,
and a fixture seeded with the same wrong name hides that. Client helpers
throw a small typed hierarchy (all extend `SnError`) that checks map to results;
secrets never appear in the messages:

| Error               | Raised when                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `SnAuthError`       | HTTP 401 / 403, or missing credentials (`.status`).                                                       |
| `SnNetworkError`    | DNS / connection failure / timeout — instance unreachable.                                                |
| `SnHttpError`       | Any other non-2xx status (`.status`, `.body`).                                                            |
| `SnResponseError`   | A 2xx carrying a non-JSON body — a hibernating instance's wake-up page or an SSO/proxy interstitial.      |
| `SnTruncationError` | An auto-paginated `query()` hit `maxRows` (default 100000) — fails closed instead of silently truncating. |

To add your own check, implement the `Check` interface (a `run(ctx)` returning a
`CheckResult`, catching every `ctx.http` error) and pass a custom list to
`runPreflight`, or register it in `defaultChecks` under [src/checks/](../src/checks/).

A `CheckResult` may also carry record-level **`findings`** (`Finding[]`): each
has a stable `id` (`"f1:"` + 16 hex, from **`findingId(check, kind, location)`**),
a check-local `kind`, a one-line `message`, an optional `status` and an optional
`location` (`table`, `sysId`, `recordName`, `field`, `line`, `logicalId`). The
id hashes the check, kind, table, sys_id, field and logical id only, so a moved
line, a renamed record or reworded message keeps the same id. Build them with
**`makeFinding`**; `runPreflight` validates what a check returns (malformed
entries are dropped, a bad `id` is recomputed) and caps the list at
`MAX_FINDINGS` (500), counting the overflow in `findingsTruncated`. `findings`
is optional and omitted when empty, and never changes the row's status. A
finding may also carry `baselined: true`: only `applyBaseline` sets it, on a
finding a baseline entry covers, and `runPreflight` drops it from what a check
returns.

A non-pass row without findings (a degraded read, a connectivity failure)
still stands for one finding: **`effectiveFindings(result)`** (from
`holdshort/checks`) returns the row's own findings, or for such a
row one implicit finding with kind `"row"` whose id depends only on the check
name, or none for a passing row. The drift gate emits findings too:
`test-drift` one per missing (`fail`) or extra (`warn`) test with
`logicalId: "<scope>/<slug>"`, `app-version-parity` one per downgraded,
missing or unverified app with `logicalId: "app:<scope>"`, and
`instance-version-parity` / `manifest-freshness` / `manifest-identity` one
`logicalId: "instance"` finding per non-pass row.

Rows the tool synthesises carry a **`kind`**: `"runner"` on the `preflight`
guard rows (duplicate or reserved check names, an empty selection, a scope
with no `sys_scope` row) and on a check's row the runner wrote for it (a
timeout, an abort, a thrown non-read error, or a returned value that is not a
result with a `message` string), and
`"baseline"` on expired-baseline notices. Check rows leave it out (meaning
`"check"`), and a `kind` a check sets itself is stripped. A runner row is not
a finding: `--severity` never demotes it, and a baseline never records or
accepts it (nor any row under a reserved name). A check's row always carries
the check's own `name`, whatever name its result returned. The names
`preflight`, `baseline` and any `preflight:` prefix are reserved: a check set
that uses one fails with a single `preflight` row. SARIF results carry the kind
in `properties.kind`.
