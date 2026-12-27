[Holdshort](../README.md) › Configuration file

# Configuration file

The CLI auto-discovers the first of `preflight.config.json`, `.js`, or `.mjs` in
the working directory (or point at one with `--config <path>`); JS/MJS forms may
export as `default` or a named `config`. The file declares the target, which
checks to run, and per-check options — but **never credentials**.

A `.js`/`.mjs` (any non-JSON) config is imported as code in the process that
holds your credentials, so it loads only on an explicit opt-in:
`--allow-config-code`, or `SNPF_ALLOW_CONFIG_CODE=1` in the real environment
(a `.env` cannot set it). Without the opt-in the file is never imported and the
run exits `2` naming the file. `config validate` follows the same rule, and
`config migrate` accepts JSON only. Library callers pass
`loadConfig(cwd, { allowConfigCode: true })`. Prefer `preflight.config.json`,
especially in CI on pull requests from forks.

```json
{
  "instanceUrl": "https://dev12345.service-now.com",
  "scope": "x_acme_app",
  "updateSetId": "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
  "select": { "skip": ["atf-run"] },
  "options": {
    "languages": ["de", "fr"],
    "baseLanguage": "en",
    "requiredApps": [{ "id": "x_acme_lib", "minVersion": "2.1.0" }],
    "atfSuites": ["<suite_sys_id>"],
    "atfTestQuality": { "validationStepConfigs": ["<step_config_sys_id>"] },
    "publicPages": { "allow": ["x_acme_app_status.do"] },
    "oobTableArtifacts": { "allow": ["task"] },
    "updateSetDataRecords": { "allow": ["core_company"] },
    "sourceControl": { "branch": "main" },
    "certificateExpiry": { "days": 30 }
  }
}
```

| Field         | Type                                     | Used by                                                                                                                                                                                                                                                                     |
| ------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extends`     | `string \| string[]`                     | Base config files this one builds on: local JSON files, relative to this file (see [Sharing a config](#sharing-a-config-extends)).                                                                                                                                          |
| `instanceUrl` | `string`                                 | Target instance (CLI `--instance` overrides).                                                                                                                                                                                                                               |
| `scope`       | `string`                                 | Every check whose **Needs** column in [the checks table](checks.md) names `scope`, and `update-set-collisions` when no update set is given.                                                                                                                                 |
| `updateSetId` | `string` (sys_id)                        | `update-set-state`, `update-set-data-records`; also focuses `remote-set-preview` on that set's retrieved copy.                                                                                                                                                              |
| `select`      | `{ only?: string[]; skip?: string[] }`   | Check selection (CLI flags override).                                                                                                                                                                                                                                       |
| `options`     | `object`                                 | Per-check options (`atfSuites`, `requiredApps`, `languages`, `baseLanguage`, `publicPages`, `updateSetDataRecords`, `sourceControl`, `certificateExpiry`, `atfTestQuality`, `oobTableArtifacts`, …); each one is described with its check in [the checks table](checks.md). |
| `checks`      | `{ [check]: object }`                    | Options for one check only, shallow-merged over `options` for that check (e.g. `{ "i18n-completeness": { "languages": ["fr"] } }`); an unknown check name is a usage error (exit 2).                                                                                        |
| `baseline`    | `string \| boolean`                      | Apply a baseline file: `true` = the default path, a string = that file (CLI `--baseline` overrides).                                                                                                                                                                        |
| `severity`    | `{ [check]: "fail" \| "warn" \| "off" }` | Severity policy (see [below](#severity-policy)); CLI `--severity` overrides per check.                                                                                                                                                                                      |
| `failOn`      | `"fail" \| "warn"`                       | Run-level exit threshold (see [below](#strict-runs---fail-on-warn)); `--fail-on` and `SNPF_FAIL_ON` override it.                                                                                                                                                            |
| `proxy`       | `string`                                 | Forward proxy URL; outranks `SNPF_PROXY` and `HTTPS_PROXY` (see [HTTP(S) proxy](auth.md#https-proxy)). Keep credentials in `SNPF_PROXY`, not in this file.                                                                                                                  |
| `noProxy`     | `string`                                 | Extra proxy-bypass entries, merged with `SNPF_NO_PROXY` and `NO_PROXY`/`no_proxy`.                                                                                                                                                                                          |

### Allow-listing public pages

`public-pages` fails on every active Public Pages (`sys_public`) record in
scope. A page that must stay reachable without login is listed by its exact
`page` value (case-sensitive) in `options.publicPages.allow`, or only for that
check in `checks["public-pages"].publicPages.allow`. An entry that is not a
non-empty string is ignored and named in the result, and a malformed
`publicPages` value allows nothing, so a broken allow-list never widens the
gate.

### Allow-listing out-of-scope tables

`oob-table-artifacts` fails on every active business rule in scope that runs
on a table outside the app namespace, and warns on client scripts, UI actions
and UI policies that do. A table the app's artifacts target on purpose (for
example `task`, which the app's own tables extend) is listed by its table name
(case-insensitive) in `options.oobTableArtifacts.allow`, or only for that check
in `checks["oob-table-artifacts"].oobTableArtifacts.allow`; its artifacts then
pass. An entry that is not a table name is ignored and counted in the result,
and a malformed `oobTableArtifacts` value allows nothing.

### Allow-listing data record classes

`update-set-data-records` warns on every data record (a class that does not
extend `sys_metadata`) in the update set and fails on role grants and group
memberships. A class whose records must travel is listed by its table name
(case-insensitive) in `options.updateSetDataRecords.allow`, or only for that
check in `checks["update-set-data-records"].updateSetDataRecords.allow`; its
records then pass. The list covers the grant classes too, so listing
`sys_user_has_role` lets role grants ship. An entry that is not a table name is
ignored and counted in the result, and a malformed `updateSetDataRecords` value
allows nothing.

### Expected source control branch

`source-control-branch` is off until `options.sourceControl.branch` names the
Git branch the app must be on (or only for that check,
`checks["source-control-branch"].sourceControl.branch`). Without it the check
warns with a "not configured" note and makes no request. With it, the check
compares the branch the app's repository configuration records in Studio with
that name, exactly and case-sensitively, and warns on any other branch. A
`sourceControl` value that is not `{ branch: "<non-empty string>" }` warns and
verifies nothing.

### Certificate expiry window

`certificate-expiry` is off until `options.certificateExpiry` is set (or only
for that check, `checks["certificate-expiry"].certificateExpiry`). Without it
the check warns with a "not configured" note and makes no request. With it,
every active certificate that has expired or expires in fewer than `days`
days warns; `{}` takes the default of 30, and `{ "days": 0 }` warns only on
certificates that have already expired. A value that is not an object, or a
`days` that is not a whole number of at least 0, warns and verifies nothing.

### ATF wait

`atf-run` starts each configured suite and waits for it to settle. The wait
is `options.atfWait` (or only for that check, `checks["atf-run"].atfWait`):
a duration with a unit, such as `"45m"`, `"90s"` or `"1.5h"`. The default
is `15m`; the shortest wait is `2s` (one progress poll, made every 2
seconds) and the longest `6h`.

```json
{
  "checks": { "atf-run": { "atfSuites": ["<suite_sys_id>"], "atfWait": "45m" } }
}
```

- **Per suite.** Suites run one after another and each gets the whole wait,
  so three suites with `"45m"` may take up to 2 h 15 min.
- **Still pending after the wait** fails the check (nothing was verified),
  or warns with `options.atfPending: "warn"`.
- **`--timeout` and `--run-timeout` still win.** A wait longer than either
  is cut by it, with the usual timed-out row: raise them along with the
  wait. No `--timeout` is set by default.
- **`--max-requests` still counts every poll:** a 45-minute wait is up to
  1350 requests per suite.
- **An invalid value** (not a duration, or outside 2s–6h) is a
  `config validate` problem; a run with it fails `atf-run` before any suite
  is started, rather than guess a wait.

### ATF validation steps

`atf-test-quality` judges the suites `atf-run` runs; with none configured it
warns with a "not configured" note and makes no request. Its "no validation
step" rule is off until `options.atfTestQuality.validationStepConfigs` lists
the `sys_atf_step_config` sys_ids that count as validation in your tests (the
platform has no flag that marks a step as an assertion, so the list is yours
to curate). With it, every active test in the configured suites needs at
least one active step of one of those configs, or the check fails. An entry
that is not a 32-character sys_id is ignored and counted (never shown); a
value that is not `{ validationStepConfigs?: string[] }`, or a list with no
valid sys_id, warns and leaves the rule off, while the other rules still run.

## Validating the config

Every check that reads options declares their shape, and the CLI derives a
JSON Schema (draft 2020-12) for the whole config file from them. Point
`$schema` at it for editor completion and inline errors:

```json
{
  "$schema": "https://ivanbbaev.github.io/servicenow-preflight/schemas/preflight.config.v1.json",
  "instanceUrl": "https://dev12345.service-now.com",
  "checks": {
    "scoped-app-deps": {
      "requiredApps": [{ "id": "x_acme_lib", "minVersion": "2.1.0" }]
    },
    "i18n-completeness": { "languages": ["de", "fr"] }
  }
}
```

The schema is shipped in the package (`holdshort/schemas/preflight.config.v1.json`)
and published on the docs site under its `$id`. A check's block under `checks`
accepts only the options that check declares; checks that take no options
accept any keys.

- `holdshort config schema` prints the schema (`--out <file>` writes it instead).
- `holdshort config validate` checks the discovered (or `--config`) file, and
  every file it [extends](#sharing-a-config-extends), and lists
  every problem with its path and a did-you-mean hint, for example
  `options.langauges: unknown key (did you mean languages?)`. Exit `0` when
  valid, `2` otherwise. It also applies the load-time guards (such as safe
  `scope` names) without reading the environment or `.env`.
- `holdshort config migrate` shows, as a unified diff, the config with each shared
  `options` key moved into the `checks` block of every check that declares it
  (an existing per-check value wins). Only checks the config's `select` keeps
  receive options; keys no selected check declares stay in `options` and are
  listed on stderr. An `options` value that is not an object exits `2`.
  `--write` rewrites the file atomically. JSON configs only.

A normal `run` does not fail on these problems in 1.x: it prints each one to
stderr once as `holdshort: config warning: …` and carries on.

## Sharing a config: `extends`

An organisation usually wants one policy (severity overrides, per-check
options, the checks to skip, `failOn`) for many app repositories. A config
file can build on one or more base files:

```json
{
  "extends": "./policy/holdshort-base.json",
  "scope": "x_acme_app"
}
```

`extends` is a path, or a list of paths, to **local JSON files**. A relative
path is taken from the directory of the file that names it (not from the
working directory); an absolute path is used as it is. A base may itself carry
`extends`. The files are applied in order: a file's bases first, in the order
listed, then the file itself, and **the later file wins**.

Local files only, on purpose, so that what a run loads is exactly what a
reviewer can read in the repository (the [built-in presets](#built-in-presets)
are the one exception: they ship with the tool):

- No URL (`https://…`, `file://…`), no package or module name (`acme-preset`,
  `@acme/preset`), no `~`, no environment variable (`$VAR`, `${VAR}`,
  `%VAR%`) and no glob (`*`, `?`). Each is a usage error (exit `2`) saying
  that only local JSON files are supported; nothing is fetched, resolved or
  expanded. Every entry must end in `.json`.
- To share a preset across repositories, put the file into each of them: a
  **git submodule**, a **vendored copy**, or an **installed package named by
  its file path**, for example
  `"extends": "./node_modules/@acme/holdshort-policy/preflight.json"`.
- A base is **never code**. A `.js`/`.mjs`/`.cjs` (or `.ts`) base is refused,
  with `--allow-config-code` too: a base that runs code would run code that is
  not in the config file under review. The config file itself may still be an
  opted-in `.js`/`.mjs`; the object it exports may carry `extends`, with the
  same rules (JSON bases only, relative to that file).

### Built-in presets

Two policies ship with the tool. Name one in `extends` as `holdshort:<name>`,
alone or next to base files; it is applied like a base file, so whatever is
listed after it, and the config file itself, still wins:

```json
{
  "extends": ["holdshort:store", "holdshort:strict"],
  "scope": "x_acme_app",
  "severity": { "inactive-artifacts": "warn" }
}
```

| Preset             | What it sets                                                                                                                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `holdshort:store`  | `severity: "fail"` for every advisory check that maps to a rule of the [certification checklist](../ci/certification/CHECKLIST.md), so a finding a Store review would raise fails the run. Advisory checks without a rule id, and every blocker, are left as they are. |
| `holdshort:strict` | `failOn: "warn"`: a warning that no baseline accepted fails the run (the same as [`--fail-on warn`](#strict-runs---fail-on-warn)).                                                                                                                                     |

A preset holds policy only (`severity`, `failOn`), never a target, a proxy or
a baseline. `holdshort:store` is derived from the check catalogue of the
installed version, so a new advisory check with a rule id joins it on upgrade;
`holdshort config presets` prints exactly what each preset holds. Several of
the checks it promotes are text heuristics: accept a finding you have reviewed
in the [baseline](#baseline-accepted-findings), or set that check back to
`"warn"` in the config file.

A preset reads no file and makes no request. It counts as one file toward the
limit below, appears by its name in the chain (`config validate`, `doctor`,
`run --plan`), and an unknown name is a usage error (exit `2`) that lists the
presets. Presets cover the built-in checks; a library caller with custom
checks sets their severity in its own config.

### What a later file does to an earlier one

| Key                                                                             | Rule                                                                                                                      |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `instanceUrl`, `scope`, `updateSetId`, `failOn`, `proxy`, `noProxy`, `baseline` | Replaced by the later file.                                                                                               |
| `select`                                                                        | Replaced **whole**: the `only` and `skip` lists are never concatenated or merged, so a repository can narrow a preset.    |
| `severity`                                                                      | Merged per check name; the later file wins for a check both name.                                                         |
| `options`                                                                       | Merged per option key. The option's value is replaced, not deep-merged (the rule `checks.<name>` over `options` has too). |
| `checks`                                                                        | Merged per check name and, within a check, per option key (the value is again replaced, not deep-merged).                 |
| `extends`, `$schema`                                                            | Not inherited: `extends` is resolved away, and a base's `$schema` is dropped.                                             |
| any other key                                                                   | Replaced by the later file (and reported as an unknown key, as it is in a single file).                                   |

A worked example, with a base shared by every app:

```json
{
  "failOn": "warn",
  "select": { "skip": ["atf-run", "mobile-menu-hygiene"] },
  "severity": { "table-namespace": "fail", "cors-rules": "warn" },
  "options": {
    "languages": ["de", "fr"],
    "publicPages": { "allow": ["status.do"] }
  },
  "checks": {
    "certificate-expiry": { "certificateExpiry": { "days": 30 } }
  }
}
```

and an app's `preflight.config.json` on top of it:

```json
{
  "extends": "./policy/holdshort-base.json",
  "scope": "x_acme_app",
  "select": { "skip": ["atf-run"] },
  "severity": { "cors-rules": "off" },
  "options": { "publicPages": { "allow": ["x_acme_app_status.do"] } },
  "checks": {
    "certificate-expiry": { "certificateExpiry": { "days": 14 } },
    "i18n-completeness": { "languages": ["de"] }
  }
}
```

The run uses:

```json
{
  "failOn": "warn",
  "scope": "x_acme_app",
  "select": { "skip": ["atf-run"] },
  "severity": { "table-namespace": "fail", "cors-rules": "off" },
  "options": {
    "languages": ["de", "fr"],
    "publicPages": { "allow": ["x_acme_app_status.do"] }
  },
  "checks": {
    "certificate-expiry": { "certificateExpiry": { "days": 14 } },
    "i18n-completeness": { "languages": ["de"] }
  }
}
```

`mobile-menu-hygiene` runs again (the app's `select` replaced the base's), and
`status.do` is no longer allowed (the app's `publicPages` replaced the base's
value). Command-line flags and the environment sit above the merged result
exactly as they sit above a single file; credentials, `.env` and their
precedence are not touched by `extends`.

### What a base may set

A base is a local, reviewed file, so it may set every key, including the ones
that decide where credentials go and what is accepted: `instanceUrl`, `proxy`,
`noProxy` and `baseline`. A relative `baseline` path **in a base** is resolved
from the base file's directory, so a shared file never points into whatever
directory the run starts in. The config file's own `baseline` path keeps the
rule it always had: relative to the working directory.

### Limits and errors

Each of these is a usage error (exit `2`) that names the chain of files
(`Extends chain: <config file> -> <base> -> …`), raised before any credential
is resolved or any request is made:

- a base that does not exist, cannot be read, is not valid JSON or is not a
  JSON object;
- an `extends` value that is not a non-empty path string or a list of them;
- a cycle (a file that extends itself, or `A -> B -> A`);
- a chain deeper than 5 levels below the config file, or more than 20 files
  in total (a base reached by two routes is read and applied once per route).

A base is held to the same rules as the config file, no stricter and no
looser. What is a usage error in the config file (a mistyped value such as a
numeric `scope`, a `scope` with query operators, a key that looks like a
credential) is one in a base, reported as `Extended config file <path>: …`.
What only warns during a `run` in 1.x (an unknown key, a wrong option type)
only warns for a base, as `holdshort: config warning: <path>: …`.

`config validate` validates every file of the chain and lists each file's
problems under its own path. `config migrate` rewrites only the file it is
given: it keeps that file's `extends` and neither reads nor inlines the bases
(run it on a base to migrate the base). `doctor` (the `doctor-config` row) and
`run --plan` (the `Config:` line, `configFiles` in the JSON plan) list every
file of the chain.

## Severity policy

Teams disagree with the defaults: a Store-bound app may want the advisory
`scheduled-job-run-as` to **fail**, an internal app may want `table-namespace`
to only **warn**. The `severity` key overrides how a check's non-pass result is
reported, without skipping the check:

```json
{
  "severity": {
    "scheduled-job-run-as": "fail",
    "table-namespace": "warn",
    "mobile-menu-hygiene": "off"
  }
}
```

- `"fail"` / `"warn"` — a non-pass result of that check is reported with that
  status; a rewritten row's message ends in `[severity: fail by policy]` (or
  `warn`). `pass` results are never changed.
- `"off"` — the check is skipped, exactly like `select.skip` (so a run that
  ends up verifying nothing still fails).
- A name that is not a known check is a usage error (exit 2) listing it, raised
  before any network call. A check excluded by `--only` still counts as known.
- `--severity <check>=<level>` on the command line (repeatable) wins over the
  config entry for the same check, e.g.
  `holdshort run --severity table-namespace=fail`.
- The policy is applied before the [baseline](#baseline-accepted-findings):
  the policy states intent, the baseline accepts the resulting state.

## Strict runs (`--fail-on warn`)

A release branch may want advisory findings to block too, without rewriting
the severity of every check. `--fail-on warn` (or `SNPF_FAIL_ON=warn`, or
`"failOn": "warn"` in the config file) makes the run exit `1` when any row is
`warn` or `fail`:

- The rows keep their statuses; only the report's `ok` and the exit code
  change. A stderr line says why a run without a `fail` row failed, and the
  JSON envelope carries `"failOn": "warn"`.
- Rows a [baseline](#baseline-accepted-findings) accepted (`Baselined …`) and
  expired-entry notices do not count.
- Unlike `severity`, which rewrites individual rows, this is one run-level
  gate. The flag wins over the env variable, which wins over the config key.

## Baseline (accepted findings)

A brownfield app is often red on the first run. Instead of skipping whole
checks, record today's findings once and accept them:

```bash
holdshort run --write-baseline   # writes .preflight/baseline.json (refuses to overwrite without --force)
holdshort run --baseline         # applies it on every later run
```

Commit `.preflight/baseline.json` and fill in `reason` (and optionally
`expires`) for each entry:

```json
{
  "version": 1,
  "generatedAt": "2026-10-22T10:00:00Z",
  "url": "https://acme.service-now.com",
  "entries": [
    {
      "check": "table-crud-acl",
      "status": "fail",
      "message": "2 custom table(s) lack CRUD ACLs: x_acme_app_a, x_acme_app_b",
      "reason": "legacy tables, ticket ACME-123",
      "expires": "2027-01-31"
    }
  ]
}
```

- An entry matches a result by check name **and** status. A matched `fail`
  becomes a `warn` (a matched `warn` stays one), prefixed
  `Baselined (<reason> until <expires>): …`, so the run passes while any new
  failure still fails it.
- **Change detection is by finding id, one finding at a time.** An entry lists
  the ids of the record-level findings it accepted in `findings`, one per
  finding. A row is accepted while every finding it carries is in that list, as
  often as the list has it; the message is not compared. So **fixing an
  accepted finding keeps the baseline valid** (the row stays a `Baselined`
  warning with a shorter list) and nothing needs re-recording. A finding the
  entry does not list, one more occurrence of a listed id, or a finding
  accepted as a warning that now fails (the list then has `<id>:warn`), is new: the row
  is **not** demoted, keeps its status and reads
  `Baseline does not match (changed since <generatedAt>; 2 new finding(s)): …`,
  so the run fails. Re-record with `--write-baseline --force` once the new
  findings are understood. In the JSON report each finding an entry covers
  carries `"baselined": true`, on accepted and on not matching rows, so the
  new ones are those without it.
  - **The limit:** a finding is identified by its check, kind, record and field
    (see [Library](library.md)), not by its content. A change inside a record
    and field that is already accepted (another line of the same script, a
    different value in the same field) keeps the same id and is **not** seen.
  - **Where the message is compared as well** (the row is accepted only when the
    message is identical _and_ no finding is new, and the mismatch text carries
    no count): an entry without `findings` (a check that reports none, or a
    baseline written by an older version: re-record it to get the comparison by
    finding); a row that carries no findings of its own; and a row or an entry
    whose list was cut at the limit of 500 findings (the entry then has
    `findingsTruncated`). There a fixed finding changes the message, so the
    baseline has to be re-recorded.
- An entry past its `expires` date (a date-only value lasts through that day,
  UTC) is ignored — the finding fails again — and a `baseline` warning row
  names it. Entries for checks that did not run are ignored.
- A registry instance (`holdshort run dev`, `--all`) uses
  `.preflight/baseline.<env>.json` when present, else the shared file;
  `--write-baseline` writes the per-instance file. An explicit path applies to
  every instance (`--write-baseline=<path>` is refused with `--all`).
- `--write-baseline` records the instance URL's origin as `url` (and the
  registry name as `instance`). Applying a baseline whose `instance` or `url`
  differs from the run's target is a usage error (exit 2), so one instance's
  accepted findings never pass another. A baseline without the field (written
  by an older version) is not compared.
- `--write-baseline` keeps `--fail-on warn`: the run that records the baseline
  still exits `1` on an unaccepted warning.
- A missing or malformed baseline file is a usage error (exit 2). `--baseline`
  and `--write-baseline` cannot be combined. The optional path needs the `=`
  form (`--baseline=<path>`); a following token is never taken as the path, so
  `holdshort run --baseline dev` applies the default baseline to instance `dev`.
