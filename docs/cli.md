[Holdshort](../README.md) › CLI reference

# CLI

```bash
holdshort [run] [env] [options]     # run checks (default subcommand)
holdshort demo [--json]             # offline sample run, no instance or credentials
holdshort sync <env> [options]      # pull ATF metadata → state manifest
holdshort drift <src> <dst>         # compare two instances (promote gate)
holdshort verify [env] --report <file>  # is the gated release still unchanged?
holdshort order [env] <sys_id> <sys_id>…  # the order to commit several update sets in
holdshort diff <old.json> <new.json>  # what changed between two JSON reports
holdshort list [--format json]      # the check catalogue: name, severity, rule, description
holdshort explain <check>           # one check: rule, tables, verdicts, remediation
holdshort config schema [--out <file>]  # the config file's JSON Schema
holdshort config validate           # check the config file against it
holdshort config migrate [--write]  # move shared options into per-check blocks
holdshort config presets            # the built-in presets "extends" can name
holdshort init [options]            # scaffold config, registry, CI pipeline, .gitignore
holdshort doctor [env] [options]    # can this account and transport run the gate here?
holdshort help [command | auth | exit-codes]  # help for one command or topic
```

`snpf` and `servicenow-preflight` are the same binary under its short and
pre-1.0 names. `<command> --help` prints that command's options, environment,
examples and exit codes.

`list` and `explain` read only the built-in catalogue — no config, credentials or
network. `list` prints one line per check (`test-drift` is marked `(drift only)`);
`--format json` prints the full catalogue. `explain` shows the check's
certification rule and its title, the tables it reads, the wording of each
verdict and what to change on the instance to make it pass. Rule numbers refer to
this project's [certification checklist](../ci/certification/CHECKLIST.md), not to
an official ServiceNow numbering. An unknown name is
exit `2` with up to three close matches (`Did you mean: table-crud-acl?`). Both
accept only `--format pretty` or `json`. The `config` actions are described in
[Validating the config](configuration.md#validating-the-config); they need no credentials or
network either.

Both `--flag value` and `--flag=value` forms are accepted.

| Flag                          | Description                                                                                                                                                                                                                             |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-i`, `--instance <url>`      | Target instance URL (single-instance, no registry); a bare host gets `https://`.                                                                                                                                                        |
| `-e`, `--env <name>`          | Select a registry instance (same as positional).                                                                                                                                                                                        |
| `--scope <app>`               | `run`: target app scope (name or sys_id), above the registry entry, the config file and `SNPF_SCOPE`. `init`: the scope written to the config.                                                                                          |
| `--update-set <sys_id>`       | `run`: target update set, above the config file and `SNPF_UPDATE_SET`.                                                                                                                                                                  |
| `--all`                       | `run`: sweep every instance in the registry.                                                                                                                                                                                            |
| `--registry <path>`           | Registry file (default `.preflight/instances.json`); see below.                                                                                                                                                                         |
| `--config <path>`             | Config file (default: auto-discovered).                                                                                                                                                                                                 |
| `--only` / `--skip <csv>`     | Run only / skip these checks (comma-separated names).                                                                                                                                                                                   |
| `--changed-since <dur\|date>` | `run`: only the checks whose tables changed since `<dur>` ago (`24h`, `7d`) or an ISO date; see below.                                                                                                                                  |
| `--with-last-run`             | `sync`: also pull each test's most recent result.                                                                                                                                                                                       |
| `--allow-empty`               | `sync`: commit an empty snapshot over a non-empty manifest (never a proven security-trimmed one).                                                                                                                                       |
| `--allow-no-auth`             | `run`/`sync`: under CI, accept a run with no credentials (anonymous instance); without it that is exit `2`.                                                                                                                             |
| `--allow-insecure-http`       | Accept an `http://` instance URL with credentials set (or `SNPF_ALLOW_INSECURE_HTTP=1`).                                                                                                                                                |
| `--allow-config-code`         | Load a `.js`/`.mjs` config file, which runs as code (or `SNPF_ALLOW_CONFIG_CODE=1` in the real environment, never `.env`); without it that is exit `2`.                                                                                 |
| `--report <file>`             | `verify`: the JSON report (`run --format json` or `--output json=<file>`) whose seal to check; see [Verify a gated release](#verify-a-gated-release-verify).                                                                            |
| `--fail-on-new`               | `diff`: exit `1` on a new `fail` or `error` finding, a warning that now fails, a failing finding not confirmed fixed, a check that became an `error`, or findings cut at the cap; see [Compare two reports](#compare-two-reports-diff). |
| `--allow-different-instances` | `diff`: compare reports of two different instances; without it that is exit `2`.                                                                                                                                                        |
| `--max-age <dur>`             | `drift`: fail if a compared manifest is older than `<dur>` (e.g. `7d`, `24h`).                                                                                                                                                          |
| `--allow-stage-skip`          | `drift`: warn instead of fail when `<dst>` skips a declared pipeline stage.                                                                                                                                                             |
| `--require-passing-runs`      | `drift`: fail instead of warn when a source test's last recorded run (`sync --with-last-run`) did not pass.                                                                                                                             |
| `--format <fmt>`              | `pretty` (default), `json`, `junit`, `sarif`, `markdown`, `html`, `github`, `azure`, `gitlab`, `sonar`, `release`, `release-json` (`run`); `list`/`explain`/`order`/`verify`: `pretty`/`json`                                           |
| `--json` / `-h`               | Shorthand for `--format json` / show help.                                                                                                                                                                                              |
| `--baseline[=path]`           | `run`: demote findings recorded in a baseline file to warnings (see [Baseline](configuration.md#baseline-accepted-findings)).                                                                                                           |
| `--write-baseline[=path]`     | `run`: record every non-pass result as a new baseline file.                                                                                                                                                                             |
| `--force`                     | `--write-baseline`: overwrite an existing baseline file.                                                                                                                                                                                |
| `--severity <check>=<level>`  | `run`: report a check's non-pass result as `fail` or `warn`, or skip it (`off`). Repeatable; wins over the config `severity`.                                                                                                           |
| `--timeout <dur>`             | `run`: fail any check still running after `<dur>` (e.g. `30s`, `500ms`) and move on. Default: none; `SNPF_CHECK_TIMEOUT`.                                                                                                               |
| `--run-timeout <dur>`         | `run`: stop the run (per instance) after `<dur>`; unfinished checks become `fail` rows.                                                                                                                                                 |
| `--fail-on <level>`           | `run`/`drift`: `fail` (default) exits `1` on a `fail` row only; `warn` also on a `warn` row no baseline accepted. `run` also reads `SNPF_FAIL_ON`; `sync` refuses it (exit `2`).                                                        |
| `--output <format>=<path>`    | `run`/`drift`: also write the report as `<format>` to `<path>` (atomic; folders created). Repeatable; `sync` refuses it (exit `2`).                                                                                                     |
| `--no-summary`                | `run`: inside GitHub Actions, skip the step summary. `SNPF_SUMMARY=0`.                                                                                                                                                                  |
| `--controls <path>`           | `run`: add a control → checks → status table to the markdown and html reports from a JSON mapping file; needs one of the two. See [Control mapping](reports.md#control-mapping).                                                        |
| `--concurrency <n>`           | `run`: most checks running at once, 1–32. Default `4`; `SNPF_CONCURRENCY`.                                                                                                                                                              |
| `--max-inflight <n>`          | Most requests in flight at once, 1–64. Default `4`; `SNPF_MAX_INFLIGHT`.                                                                                                                                                                |
| `--rps <n>`                   | Requests started per second, 0.5–100. Default: unlimited; `SNPF_RPS`.                                                                                                                                                                   |
| `--no-cache`                  | `run`: fetch every read, instead of sharing identical reads between checks. Also `SNPF_CACHE=0`.                                                                                                                                        |
| `--max-requests <n>`          | `run`: send at most `<n>` requests to each instance (pages, retries, token requests); once spent the run stops, is partial and exits `3`. See [below](#plan-and-request-budget).                                                        |
| `--plan`                      | `run`: print which checks would run or skip and why, the tables they read and the roles they need; makes no request. See [below](#plan-and-request-budget).                                                                             |
| `--rerun-failed <file>`       | `run`: run again only the checks that failed or errored in that JSON report, on its instance; the report is always partial. See [below](#re-run-failures).                                                                              |
| `--timings`                   | `run`: print per-check time, requests, retries and cache hits to stderr; with `--format json`, a `timings` object per run.                                                                                                              |
| `--trace <path>`              | `run`: write a local NDJSON trace of the run (mode `0600`). Also `SNPF_TRACE`. See [Diagnostics](#diagnostics).                                                                                                                         |
| `--record <dir>`              | `run`: also save every response, redacted, to `<dir>` for a later `--replay`. See [Record and replay](#record-and-replay).                                                                                                              |
| `--record-raw`                | `run`: with `--record`, keep user and group names and emails (secrets are still redacted).                                                                                                                                              |
| `--replay <dir>`              | `run`: answer every request from a recording — no network, no credentials.                                                                                                                                                              |

Durations take a unit: `ms`, `s`, `m`, `h`, `d` or `w`. `--timeout` and
`--run-timeout` accept at most `2147483647ms` (about 24.8 days). A timed-out check is
cancelled — its in-flight requests are aborted — and reported as
`Check timed out after 30000 ms (--timeout).`; the per-request HTTP timeout
still applies inside it.

## Scaffold a project: `init`

```bash
npx holdshort init --instance https://dev12345.service-now.com \
  --scope x_acme_app --ci github
```

`init` writes `preflight.config.json` (with a `$schema` reference), the CI
pipeline for `--ci github|gitlab|azure|bitbucket|jenkins` (`none` by default;
GitHub uses the [action](ci.md#github-action); `bitbucket` writes
`bitbucket-pipelines.yml` and `jenkins` a `Jenkinsfile`, both
[not yet confirmed on those products](ci.md#bitbucket-pipelines-and-jenkins)),
and appends `.env`, `.preflight/fixtures/` and
`.preflight/trace*.ndjson` to `.gitignore` (lines already there are kept).
`--multi` writes `.preflight/instances.json` with one `dev` instance instead
of putting the URL in the config. `--auth basic|oauth-client|bearer|mtls`
picks which credential variables it lists and maps in CI.

It **never writes credentials or `.env`**: it prints the variable names to
set, with placeholders. On a terminal it asks each question (flags are the
defaults); with `--yes` or without a TTY it uses the flags only and never
waits for input. An existing file is never overwritten without `--force` —
`init` exits `2` and names the files, and writes nothing.

Every target is checked before anything is written: a symlink anywhere on a
target's path is refused even with `--force` (`init` never writes through or
replaces one, so a shared `.gitignore` link stays as it is), and so is a file
where a directory must go or a directory where a file must go. If a write
still fails, the files written so far get their old content back and new
ones are removed.

The generated pipeline runs on manual dispatch and on pushes to `main`, **not
on pull requests**: the job holds the instance credentials, and a pull request
from the same repository could change the config or `.env` the run reads. The
`pull_request` (Azure `pr`, Bitbucket `pull-requests`) trigger is there as a
comment to enable when every PR author is trusted with those credentials. A
`Jenkinsfile` sets no trigger: the Jenkins job decides when it runs. The pipeline pins this build's
release (`@vX.Y.Z`); a build without a release version (a git checkout) refuses
`--ci` instead of pinning `main`.

`init --check` runs [`doctor`](auth.md#readiness-check-doctor) against what it just
wrote (the `dev` instance with `--multi`) once the credentials are in the
environment; it exits `1` when a doctor row fails.

## Verify a gated release: `verify`

Nothing in a green gate proves that the update set committed later is the
set that was gated. `run` with an update set or a scope therefore writes a
[release seal](reports.md#release-seal) into its JSON report, and `verify`
reads the release again just before the commit and compares:

```bash
holdshort run prod --update-set <sys_id> --output json=gate.json
# … review, approvals …
holdshort verify prod --report gate.json && commit-the-update-set
```

| Exit | Meaning                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------------- |
| `0`  | The release reads exactly as it did when it was sealed.                                                                 |
| `1`  | It changed after the gate (a row added, removed or updated, or a batched set added or removed): run the gate again.     |
| `2`  | The report has no complete seal, is not a usable holdshort report, is for another instance, or a usage error.           |
| `3`  | The release cannot be read in full now (a refused, failed, trimmed or capped read, or the update set or scope is gone). |

- **The report is untrusted input.** It is read only up to 32 MiB and its
  shape is checked; `verify` takes from it only the run's instance origin,
  the sealed target (the update set sys_id or the scope) and the seal.
- **The instance comes from your config, never from the report:**
  `--instance`, a registry name, the config file or `SNPF_INSTANCE`, with
  the same credentials as `run`. When that instance's origin is not the one
  the report's run names, `verify` exits `2` before any request, so a report
  can never send your credentials elsewhere.
- **A multi-instance report** (`run --all`) holds one seal per instance.
  `verify` checks one instance per call: name it (`holdshort verify prod
--report gate.json`) and the run of that name is used; without a name it
  exits `2` and lists the runs. `--all` is refused.
- **What it proves, and what it does not.** The seal is a SHA-256 digest.
  It detects a release that changed after the gate. On its own it does not
  detect someone who can edit the report file and recompute the seal; a
  [signed report](#signed-reports-snpf_seal_key) does. It does not re-judge
  the gate: check `run`'s exit code (or the report's `ok`) separately. The
  payload itself is never read; a change is seen through `sys_updated_on`,
  `sys_mod_count` and, when the instance fills it, `payload_hash`.
- `verify` prints one line; `--format json` (or `--json`) prints a document
  instead, described below. It refuses the run-only options (`--only`,
  `--replay`, `--update-set`, …) and `--output`.

### Signed reports: `SNPF_SEAL_KEY`

Set `SNPF_SEAL_KEY` in the environment of both steps and the report cannot be
edited between them without `verify` noticing:

```bash
export SNPF_SEAL_KEY="$(openssl rand -hex 32)"   # in practice: a CI secret
holdshort run prod --update-set <sys_id> --output json=gate.json
holdshort verify prod --report gate.json && commit-the-update-set
```

- **`run`** adds `seal.signature` to every run of the JSON report that
  carries a seal: an HMAC-SHA256 over that whole run (its instance name and
  URL, the report with its results, summary, coverage and seal, and the
  timings). A run without an update set or scope has no seal and is not
  signed; the other report formats are not signed.
- **`verify`** with the key set checks the signature before it uses anything
  else from the report. A run that is not signed, or whose signature does not
  match (the run was edited, or signed with another key), is exit `2` before
  any request. On a match the line ends with `Report signature verified.`
- **Without the key**, `verify` behaves as before and compares the seal
  only. For a signed report it says that the signature was not checked.
- **The key** is read from the real environment only: not from `.env`, not
  from the config file. It must be at least 32 characters (a shorter one is
  exit `2`) and is never printed. It is a shared secret: whoever holds it
  can sign a report, so the signature says the report was written by a holder
  of the key and not changed since. Keep it in the CI secret store, available
  to the gate and the verify steps only.
- **What is not covered:** the envelope around the runs (`generatedAt`,
  `tool`, the top-level `ok`). Read a run's verdict from `runs[].report.ok`.

### `verify --json`

```bash
holdshort verify prod --report gate.json --json
```

The exit code is the same as without `--json`; the document on stdout says
why. `outcome` is one of four values, each with one exit code:

| `outcome`    | Exit | Meaning                                                                                                    |
| ------------ | ---- | ---------------------------------------------------------------------------------------------------------- |
| `match`      | `0`  | The release reads exactly as it did when it was sealed.                                                    |
| `mismatch`   | `1`  | It changed after the gate.                                                                                 |
| `unsealed`   | `2`  | The report is a holdshort report, but its run has no seal to compare (see below). No request was made.     |
| `unreadable` | `3`  | The release cannot be read in full now; `current.digest` is `null` and `reason` says what the read lacked. |

```json
{
  "schemaVersion": 1,
  "tool": { "name": "holdshort", "version": "1.0.0" },
  "outcome": "mismatch",
  "instance": { "url": "https://prod.service-now.com", "name": "prod" },
  "release": { "source": "update set", "target": "<sys_id>" },
  "sealed": {
    "algorithm": "holdshort-seal-v1",
    "digest": "<64 hex>",
    "records": 12,
    "sets": 2
  },
  "current": {
    "algorithm": "holdshort-seal-v1",
    "digest": "<64 hex>",
    "records": 13,
    "sets": 2
  },
  "signature": "verified",
  "reason": "update set <sys_id> changed after the gate: run the gate again before deploying it"
}
```

- `instance` is what the report's run recorded: its origin and, for a
  registry run, its name (`null` otherwise, and for a name that is not a
  plain word). It never chooses where `verify` connects.
- `release` is the sealed update set or scope (`source` is `"update set"` or
  `"scope"`). `sealed` is the report's seal and `current` the release as read
  now: the digest, the record count and, for an update set, `sets` (the set
  plus the sets batched under it).
- `signature` says what became of the run's
  [signature](#signed-reports-snpf_seal_key): `"verified"` under
  `SNPF_SEAL_KEY`, `"unchecked"` (the run is signed and the key is not set),
  `"absent"` (the run is not signed and the key is not set), or `null` for
  `unsealed`. With the key set, a run that is unsigned or does not match
  prints no document (exit `2`).
- `reason` is `null` for a `match` and a sentence otherwise.
- A value that is not known is `null`, never a guess: `current` is `null`
  for `unsealed` (nothing was read), `current.digest` is `null` for
  `unreadable`, `sealed.digest` is `null` for an incomplete seal, and
  `release` and `sealed` are `null` when the report carries no seal at all.
- `unsealed` covers a run without an update set or scope, a seal the run
  could not complete (`seal.complete: false`), a seal without a valid digest
  or of an unknown algorithm, and a [partial run](reports.md#partial-runs).
- Every other exit `2` (a file that is not a holdshort report, a malformed
  seal, a report for another instance, a usage error) prints no document:
  stdout is empty and the message is on stderr, as without `--json`.

## Plan the commit order: `order`

When several update sets go to one target, the order they are committed in
matters: the last commit of a record wins. `order` reads the listed sets and
prints an order in which no older version of a record overwrites a newer one:

```bash
holdshort order prod <sys_id> <sys_id> <sys_id>
holdshort order prod <sys_id> <sys_id> --json   # the plan as JSON
```

- **Shared records.** When two sets capture the same record (the same
  `sys_update_xml.name`), the set holding the newer version, by
  `sys_recorded_at`, commits later.
- **Batches.** A listed set stands for itself and every set batched under it
  (`sys_update_set.parent`) that is not listed too, since those commit with
  it; versions inside one batch are not compared with each other. A listed set
  batched under another listed set commits after it. A listed set batched
  under a set that is not listed blocks the plan: list the batch's base set
  instead.
- **Deterministic.** Sets that do not depend on each other are ordered by
  sys_id, so the order of the arguments never changes the plan.
- Only `sys_id`, `name`, `parent`, `update_set` and `sys_recorded_at` are
  read, never the record XML. Set and record names are printed neutralised.

| Exit | Meaning                                                                                                                                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The order is printed: commit the sets top to bottom.                                                                                                                                                                                        |
| `1`  | No order is safe: two or more sets need each other first (a cycle: merge them into one set), two sets carry the same `sys_recorded_at` for a shared record (a tie), or a set is batched under a set that is not listed. Nothing is ordered. |
| `2`  | A usage error: fewer than two sets, an argument that is not a sys_id, a set listed twice, `--all`, a format other than `pretty` or `json`, or a run-only option.                                                                            |
| `3`  | The sets cannot be read in full (a set not found, a refused, failed, ACL-trimmed or capped read, a zero-row read without a pre-trim count, or a row without a name, an owning set or a readable `sys_recorded_at`). Nothing is ordered.     |

The instance and the credentials are resolved as for `run`: a registry name
(the first argument when it is not a sys_id, or `--env`), `--instance`, the
config file or `SNPF_INSTANCE`. With `--json` the plan is printed on stdout
whatever the outcome: `status` is `ordered` (with `order`), `blocked` (with
`cycles`, `ties` and `outside`) or `unreadable` (with `note`); `edges` say
which set waits for which, and why.

## Compare two reports: `diff`

A report says what is wrong now. `diff` says what changed between two of
them — the base branch and the pull request, last week and today:

```bash
holdshort run dev --output json=new.json          # the run to judge
holdshort diff old.json new.json                  # what changed
holdshort diff old.json new.json --fail-on-new    # exit 1 on a new failure
holdshort diff old.json new.json --format markdown > diff.md   # a PR comment
```

It reads the two files and nothing else: no instance, config, credentials or
network. Findings are matched **per check by their finding id** (stable
across a moved line, a renamed record and a reworded message), as a
multiset: an id listed twice is two findings. A non-pass row without
findings counts as one finding of its own; a pass row has none. Rows that
share a name are one check.

| Group               | Meaning                                                                                |
| ------------------- | -------------------------------------------------------------------------------------- |
| new (`+`)           | In the new report only. Shown first, with its status.                                  |
| fixed (`-`)         | In the old report only, and the new report can say it is gone.                         |
| not confirmed (`?`) | In the old report only, but the new report cannot say it is gone. Never counted fixed. |
| unchanged (`=`)     | In both. One the baseline accepted is marked `(baselined)`.                            |

Each finding is printed with its message and where it lives: the record
name, `table/sys_id`, the field and the line. The last line counts them:
`2 new, 1 fixed, 14 unchanged`.

**`diff` fails closed.** An old finding the new report does not list is
_fixed_ only when the check ran there, its row is not an `error`, it
examined something and its findings were not cut. Otherwise:

- **A check that did not run in the new report** (a `--only` run, a
  `--rerun-failed` re-run) is listed as `not run in the new report`; its old
  findings are not confirmed fixed. A check only in the new report has all
  its findings new.
- **A row that is an `error`** (the read failed) **or examined nothing**
  (`examined: false`, a skipped check) in the new report leaves the old
  findings not confirmed fixed.
- **Findings cut at the cap** (`findingsTruncated` above 0 in either
  report): the check is `incomplete: findings were cut at the cap`, since
  more may be new or still present than the lists show.
- **A partial run** ([Partial runs](reports.md#partial-runs)) is named in a
  leading `!` line, for either report.
- **Two instances.** A finding id holds the record's `sys_id`, so reports of
  two instances share few ids. When the instance origins the reports record
  differ, or only one report records one, `diff` exits `2`;
  `--allow-different-instances` compares them all the same and says so.
  Reports without an instance URL (`drift`, `demo`) compare with each other.
- **A report of several instances** (`run --all`): name the run to compare
  with `--env <name>`; without it `diff` exits `2` and lists the runs.

| Exit | Meaning                                                                                                                                                                                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The reports were compared, whatever changed: `diff` is a report, not a gate.                                                                                                                                                                                                                                                                                              |
| `1`  | Only with `--fail-on-new`: a new finding whose status (its own, else its row's) is `fail` or `error`, an unchanged finding that was not failing and now is, a `fail` or `error` finding of the old report that the new one cannot say is gone (not confirmed fixed), a check whose row became an `error`, or a check whose findings were cut at the cap in either report. |
| `2`  | A file that cannot be read, is not JSON, is not a holdshort report of `schemaVersion` 1 or has a malformed row or finding (the message names the file); reports of different instances; a format other than the three; a usage error.                                                                                                                                     |
| `3`  | An `--output` file could not be written.                                                                                                                                                                                                                                                                                                                                  |

With `--fail-on-new`, a new `warn` finding, a fixed finding and a status
change that is not to `error` do not fail. A check that did not run in the new
report (it was skipped, or the run was partial) fails when the old report had
a `fail` or `error` finding for it: switching a check off must not pass as
fixing it. A check only in the new report fails when it has a `fail` or
`error` finding.

**The reports are untrusted input.** Each is read only up to 32 MiB, and a
malformed row or finding is an error, never skipped (a skipped finding would
read as a fixed one). Every string taken from them is neutralised before it
is printed: terminal escapes and control characters are removed, and the
Markdown output escapes links, images, mentions, HTML and bare URLs exactly
as [`--format markdown`](reports.md) does.

`--format` is `pretty` (default), `json` (`--json`) or `markdown`;
`--output <format>=<path>` writes more of the three in the same call.
The pretty output lists at most 20 findings per group of a check and the
Markdown output 50 rows per table (unchanged findings are only counted
there); the JSON output lists all. `--format json` prints:

```json
{
  "schemaVersion": 1,
  "tool": { "name": "holdshort", "version": "1.0.0" },
  "old": {
    "path": "old.json",
    "toolVersion": "1.0.0",
    "generatedAt": "2026-10-24T08:00:00.000Z",
    "instance": "dev",
    "url": "https://dev12345.service-now.com",
    "partial": false,
    "partialReasons": []
  },
  "new": { "path": "new.json", "partial": false, "partialReasons": [] },
  "sameInstance": true,
  "checks": [
    {
      "name": "log-leftovers",
      "oldStatus": "warn",
      "newStatus": "fail",
      "statusChanged": true,
      "incomplete": [],
      "new": [
        {
          "id": "f1:0123456789abcdef",
          "kind": "pattern:gs.log",
          "message": "gs.log in sys_script.script of Audit (line 12)",
          "status": "fail",
          "location": { "table": "sys_script", "sysId": "…", "line": 12 }
        }
      ],
      "fixed": [],
      "unchanged": [],
      "unconfirmed": []
    }
  ],
  "totals": {
    "new": 1,
    "fixed": 0,
    "unchanged": 0,
    "worsened": 0,
    "unconfirmed": 0,
    "checks": 1,
    "statusChanged": 1,
    "notRun": 0,
    "added": 0,
    "incomplete": 0
  },
  "gate": {
    "fail": true,
    "newFailing": 1,
    "worsened": 0,
    "unconfirmed": [],
    "incomplete": [],
    "becameError": []
  }
}
```

- `old` / `new` identify the reports: the path as given, and what the
  report records (`toolVersion`, `generatedAt`, `instance`, `url`; each left
  out when absent or not well-formed). `sameInstance` is `null` when the
  reports do not record enough to tell.
- `checks` holds every check of either report, in the new report's order,
  then those only in the old one. `oldStatus` / `newStatus` are left out
  for a report the check did not run in. `incomplete` lists `old-truncated`
  and `new-truncated`. A finding's `status` is its own, else its row's;
  `baselined: true` is kept. `new` and `unchanged` findings are as the new
  report lists them, `fixed` and `unconfirmed` as the old one does.
  `unconfirmedReason` (`not-run`, `error`, `not-examined` or `truncated`)
  is present when `unconfirmed` is not empty.
- `totals.notRun` counts the checks only in the old report, `totals.added`
  those only in the new one.
- `gate` is what `--fail-on-new` decides on, computed either way:
  `newFailing` new `fail` or `error` findings, the `worsened` ones (in both
  reports, not failing in the old one and failing in the new one; such a
  finding carries `was`, its old status), the checks with an `unconfirmed`
  failing finding, the `incomplete` checks and the checks that `becameError`.

`schemaVersion` changes only on a breaking shape change. There is no JSON
Schema file for this document. The library has the comparison as
`diffReports(oldReport, newReport)` on `holdshort/report`.

## Performance

A run executes up to `--concurrency` checks at once (default `4`, or
`SNPF_CONCURRENCY`); the ATF checks always run alone, one after another,
once the others are done. The report keeps registry order, so it is the same
at any concurrency. Requests from every running check share the client's
in-flight cap below.

`--max-inflight` and `--rps` keep a run from tripping the instance's inbound
REST rate limit or starving its other integrations. A `429` answer also holds
back every queued request for its `Retry-After` window. Both are read from the
instance's env namespace (`SNPF_<ENV>_RPS`) like the credentials; an
out-of-range value exits `2`.

A run shares identical Table API reads between its checks: the first check to
ask fetches, and the others reuse the result. The cache lives in memory for
one run only, failed reads are never cached, and the report is the same with
or without it. `--no-cache` (or `SNPF_CACHE=0`) turns it off.

`--changed-since` makes an incremental run. It reads the tables changed since
then from the target update set's `sys_update_xml` rows (child sets included),
or, without an update set, from the scope's `sys_metadata` rows, and runs only
the checks whose `tables` (see `explain`) include one of them. A check that
always runs, declares no tables or reads instance state (update sets,
retrieved-set previews, ATF results: `update-set-state`, `default-set-leakage`,
`atf-run`) is always kept, so a check is never dropped for lack of metadata.
Skipped checks are not rows (as with `--skip`); a stderr line names the kept
count and the changed tables. With no changes, a
`preflight:incremental` warn row says so; when nothing is left to run at all,
that row is a `fail` (exit `1`), since nothing was verified. An update set or
scope that does not exist (or cannot be read) is not "no changes": every check
runs and the `preflight:incremental` row fails, naming it. A change read over the row cap, an
ACL-trimmed change read, or one that returns no rows without an
`X-Total-Count` header runs every check, and the stderr line names the table.
Scope mode reads `sys_metadata`, so a change that only deletes records is not
seen; target an update set when deletions matter. It composes with `--only` / `--skip` and is refused with
`--write-baseline` (exit 2), since the baseline would be partial. Git refs are
not supported.

`--instance`, `--only` and `--skip` override the matching config-file values.
The `scope` a run targets is `--scope`, else the registry entry's `scope`, else
the config file's `scope` / `SNPF_SCOPE`; the update set is `--update-set`, else
the config file's `updateSetId` / `SNPF_UPDATE_SET`. Both must be plain
identifiers (`[A-Za-z0-9_.-]`); anything else exits `2`. Without a scope, the
checks that read only the app's records skip with a `warn`, and the pretty
report folds three or more such skips into one line naming the fix.

## Plan and request budget

`run --plan` prints what the run would do and stops: no client is built and
no request is sent. It resolves the configuration, the registry entry, the
selection and the severity policy as the run would (a config error is still
exit `2`), names the config file and every file it
[extends](configuration.md#sharing-a-config-extends) (`Config: …`;
`configFiles` in the JSON plan, bases first), then lists every check as **runs**, **skips** (a run input it needs,
such as a scope, an update set or `options.requiredApps`, is not set, so it
reads nothing and returns its skip row instead of a verdict) or **not selected** (`--only`,
`--skip`, the config's `select`, or a severity of `off`), with the reason. For
the checks that run it lists the tables they read, the tables the run reads
itself (the release seal and the coverage summary), and per table the
out-of-box roles seen with a read ACL on it — the same hints as
[Required access](required-access.md), not a contract. It ends with what
cannot be known offline: whether the account can read those tables (run
`doctor`), what the checks will find, how many requests the run will send,
and, with `--changed-since`, which checks stay selected. `--format json` prints
a plan document (`"kind": "holdshort-plan"`, `"requests": 0`), never a report.
`--plan` exits `0` and writes no GitHub output or step summary; with
`--format` other than `pretty` or `json`, `--output`, `--record`, `--replay`,
`--trace`, `--timings`, `--write-baseline` or `--controls` (a plan runs no
check, so no control can be judged) it exits `2`.

`run --max-requests <n>` caps the requests the run sends to each instance
(each instance of an `--all` run has its own budget). Every request counts:
each page of a paginated read, each `429` retry, each OAuth token request,
each CI/CD poll, and the run's own reads for the seal and the coverage
summary; a read served from the read cache sends nothing. The first request
over the budget is refused and stops the run: checks still waiting do not
start, and the running ones are cut short. The report gets a
`preflight:max-requests` `error` row and is marked partial
([Partial runs](reports.md#partial-runs)); its seal is incomplete, so
`verify` refuses it. The exit code is `3`, whatever the rows say: a check that
caught a refused request and returned `pass` or `warn` does not make the run
pass, and neither does a baseline, a severity policy or `--fail-on`. It cannot
be combined with `--write-baseline` (exit `2`), since the baseline would be
partial.

## Re-run failures

`run --rerun-failed <file>` reads an earlier JSON report (`--format json` or
`--output json=<file>`) and runs only the checks whose row failed or errored
there, as `--only` would (the config's `select.skip` and a severity of `off`
still apply). Rows the runner or the baseline wrote (`preflight`,
`preflight:*`, `baseline`) are not checks and are not re-run; a check the
runner cut short (timed out, aborted, never started) is. The report is
untrusted input and is read like `verify` reads one: a regular file of at
most 32 MiB, a holdshort v1 envelope, every result row with a name and a
known status; only the check names and the run's instance origin are taken
from it, and the configured instance must be the one the report names
(under `--replay` the origin is not compared). For an `--all` report, name
the instance (`run <env> --rerun-failed <file>`).

The new report is always [partial](reports.md#partial-runs)
(`partialReasons: ["rerun-failed"]`), in every format. Exit `0` says only
that the re-run checks pass now, never that the gate is green; a release
format shows `Partial run, not the gate verdict`, the seal is incomplete (the
release is not read for it), so `verify` refuses the report, and a
`--controls` table shows every check the re-run left out as `not run`. A
report with no failed or errored check, a check name this release does not
run, a report for another instance, or an unreadable or malformed report is
exit `2`, as are `--only`, `--skip`, `--changed-since`, `--all` and
`--write-baseline` with it. With `--plan` it shows the checks it would re-run.

## Diagnostics

`--timings` answers "which check is slow, and why": after the report it
prints one table per instance to stderr — wall-clock milliseconds, HTTP
requests sent, `429` retries and read-cache hits per check, plus a total row.
With `--format json` the same numbers go into each run's `timings` object
instead, and stderr stays quiet.

`--trace <path>` (or `SNPF_TRACE`) writes one JSON event per line. A symbolic
link at the trace path is refused (exit `2`). `SNPF_TRACE` is read from the real
environment only — a `SNPF_TRACE` in `.env` is ignored with a warning — and must
name a file inside the working directory; pass `--trace` to write elsewhere:

| Event         | Fields                                                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `run.start`   | `ts`, `version`, `instanceHost`, `checks`, `concurrency`                                                                     |
| `check.start` | `ts`, `check`                                                                                                                |
| `http`        | `ts`, `check`, `method`, `table` or `path`, `status`, `ms`, `attempt`, `retryAfterMs`, `cache` (`hit`/`miss`/`off`), `error` |
| `check.end`   | `ts`, `check`, `status`, `ms`                                                                                                |
| `run.end`     | `ts`, `ms`, `summary`                                                                                                        |

The trace is allowlisted field by field: it never holds query values, row
data, headers, credentials or user names. A Table API path keeps only its
table; a few known shapes keep their template (`/api/sn_cicd/progress/:id`,
`/api/now/attachment/:id/file`, `/api/now/stats/:table`, `/oauth_token.do`);
any other path keeps only its namespace when that is `now`, `global` or
`sn_*` (`/api/now/:path`), and becomes `/api/:path` or `:path` otherwise. The
file is created with mode `0600` (an existing file is narrowed to it) and
never leaves the machine. With several instances, one file holds every run.
`http` events without a `check` are the run's own reads: the ones for the
release seal follow `run.start`, though they were sent just before it, and
the ones for the coverage summary follow `run.end`.

Library callers get the same events from `node:diagnostics_channel`
(`TRACE_CHANNELS`), or use `createTracer(write)` and `collectTimings()`
(all from `holdshort/report`)
around `runPreflight`. With no subscriber, nothing is built.

## Record and replay

`--record <dir>` runs against the instance as usual and also writes each
REST response into `<dir>` (one JSON file per distinct request, plus an
`index.json`). `--replay <dir>` later runs the same checks against that
directory alone: no network, no `SNPF_*` credentials and no instance URL.
Use it to reproduce a finding offline, to share a failing run in an issue,
or to run the checks in CI without instance access (see
[Credential-free CI](ci.md#credential-free-ci)).

```sh
npx holdshort run --instance https://dev1.service-now.com --record fixtures/dev
npx holdshort run --replay fixtures/dev --format json
```

A recording is redacted as it is written:

- a Table API row keeps only the fields the request asked for;
- values under secret-looking names (`password`, `userPassword`, `pwd`,
  `glide.smtp.pwd`, `token`, `secret`, `api_key`, `cookie`, `session_id`,
  `u_pin`, `x.basic.auth.pass`, …), and a `value` next to such a `name`,
  become `<redacted>`;
- secrets anywhere in text are cut out: JWTs, `Authorization` values of any
  length, `Bearer`/`Basic` credentials, URL userinfo
  (`https://user:pass@host`), PEM private keys, cloud and GitHub keys, and
  literals assigned or passed to a secret-looking name in a script
  (`var userPassword = "…"`, `{\"password\":\"…\"}`,
  `setBasicAuth("u", "…")`, `gs.setProperty("x.pwd", "…")`,
  `?apikey=…`);
- the instance host becomes `instance.invalid`; `index.json` keeps only a
  hash of it;
- `sys_user` / `sys_user_group` names, user names and emails, and the
  `sys_created_by` / `sys_updated_by` fields of any table, become stable
  pseudonyms (`user-0001`, `user-0001@example.invalid`) — `--record-raw`
  keeps them. The request key stored with each exchange and the `link`
  header get the same treatment: a secret-named query parameter becomes
  `<redacted>`, and emails and the `user_name` / `email` /
  `sys_created_by` / `sys_updated_by` operands of a `sysparm_query` become
  pseudonyms;
- only `content-type`, `x-total-count`, `link` and `retry-after` headers are
  kept; credentials and OAuth token traffic are never recorded.

After redaction every file is scanned once more; one that still looks like
it holds a secret is not written and the run fails. The directory is created
`0700` and each file is written atomically with mode `0600`. Starting a
recording removes the `index.json` and exchange files an earlier recording
left in the directory (other files stay), so a re-record never replays a
stale answer. Replay rejects an exchange file that is not one (no valid HTTP
status, non-string headers, a different method).

Redaction is best effort: review a recording before you commit it. On the
first recording into a git work tree, the CLI warns when the directory is not
ignored and prints a `.gitignore` line for it.

Replay matches requests exactly (method, path, query and body). A request
the recording does not hold fails its check with
`Replay miss: the recording in <dir> has no response for GET /api/now/table/…. Re-record it: holdshort run --record <dir> --instance <url>`,
so a check that changed what it reads fails closed rather than passing. The
report notes where it came from — a first line in `pretty`, `markdown` and
`release`, a
`::notice::` in `github`, a paragraph under the banner in `html`, a first line in `azure`, an XML comment in `junit`,
a `replay` object (`dir`, `recordedAt`) on each run in `json` and `sarif`, and
a leading note issue in `gitlab` (severity `info`) and `sonar` (rule
`holdshort.note`). `--record` and
`--replay` take one instance, so they cannot be combined with each other or
with `--all`. The [release content](reports.md#release-content-summary) is
read only when `--format release` (or `--output release=<file>`) is asked
for, so record with it to replay with it; a recording made without it
replays with a note that the release read is not in the recording.

Library callers use `createReplayClient(dir)` (from
`holdshort/testing`) as `ctx.http`, with
`ctx.replay` from `readRecording(dir)` so the credential-gated checks run.
