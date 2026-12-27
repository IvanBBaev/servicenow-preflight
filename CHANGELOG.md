# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Credential commands for every secret** — `SNPF_PASSWORD_CMD` gets
  siblings: `SNPF_TOKEN_CMD`, `SNPF_API_KEY_CMD`,
  `SNPF_OAUTH_CLIENT_SECRET_CMD`, `SNPF_OAUTH_REFRESH_TOKEN_CMD`,
  `SNPF_OAUTH_JWT_KEY_CMD`, `SNPF_OAUTH_JWT_ASSERTION_CMD`,
  `SNPF_MTLS_PASSPHRASE_CMD` and `SNPF_MFA_TOTP_SECRET_CMD` each name a
  command that prints the secret its plain variable would hold, so a bearer
  token, an API key, an OAuth client secret or refresh token, a JWT key or
  assertion, an mTLS key passphrase and a TOTP seed no longer have to sit in
  the environment or a file. One table in `src/config.ts` drives all of them,
  with the rules the password command has: read from the real environment
  only (in `.env`, or as a config-file key, exit `2` and nothing runs),
  `SNPF_<ENV>_…_CMD` per instance, `execFile` without a shell, stopped after
  60 s, exit `2` naming the variable and the status on a failure, and exit
  `2` when the plain variable is set at the same level. A command runs only
  when the auth method in use (or, for the passphrase, a client certificate)
  takes its secret, once per instance: the value stays in memory, so a token
  acquired again does not start it again. `run --plan` checks the command
  lines and starts nothing; `list`, `explain`, `demo`, `init`, help,
  `config validate` and `run --replay` never run one. The printed value is
  read as the plain variable is (a password and a passphrase keep their
  spaces, the rest is trimmed); only the PEM key may span lines, and a TOTP
  seed must be base32. An unexpanded Azure `$(name)` in a command variable
  counts as unset. A credential-gap message that names a plain variable says
  which command stands in for it, and `doctor-config` names the command
  variables in use (`LoadedConfig.credentialCommands` in the library), never
  a command line or a value. See `docs/auth.md`.
- **Signed reports: `SNPF_SEAL_KEY`** — with the variable set, `run` signs
  every run of the JSON report that carries a release seal
  (`seal.signature`, an HMAC-SHA256 over the whole run: instance, URL,
  results, summary, coverage, seal, timings), and `verify` checks the
  signature before it uses anything else from the report. A run that is
  unsigned, was edited or was signed with another key is exit `2` before any
  request; on a match `verify` adds `Report signature verified.` Without the
  key `verify` compares the seal as before and, for a signed report, says the
  signature was not checked. `verify --json` gains a `signature` field
  (`verified`, `unchecked`, `absent` or `null`). The key is read from the
  real environment only (never `.env` or the config file), must be at least
  32 characters and is never printed. The envelope around the runs is not
  covered. Library: `toEnvelope(runs, { sealKey })`, and `ReleaseSeal` gains
  the optional `signature`. See `docs/cli.md`.
- **Built-in presets for `extends`** — `"extends": "holdshort:store"` reports
  every advisory check that maps to a certification checklist rule as `fail`,
  and `"extends": "holdshort:strict"` sets `failOn: "warn"`. A preset is
  applied like a base file (list it first; later bases and the config file
  win), holds policy only, reads no file and counts toward the 20-file limit.
  `holdshort:store` is derived from the check catalogue, so it follows the
  installed version; the new `config presets` action prints what each preset
  holds. An unknown `holdshort:<name>` is a usage error (exit `2`) that lists
  the presets. See `docs/configuration.md`.
- **`extends` in the config file: one shared policy for many apps** — a
  config may name base files, `"extends": "<path>"` or a list of paths. Each
  is a local JSON file, relative to the file that names it (absolute paths
  are accepted), and a base may extend further bases. Bases apply in the
  order listed, then the file itself, and the later file wins: scalars
  (`instanceUrl`, `scope`, `updateSetId`, `failOn`, `proxy`, `noProxy`,
  `baseline`) are replaced; `select` is replaced whole, never concatenated,
  so a repository can narrow a preset; `severity` merges per check name;
  `options` merges per option key and `checks` per check name and option key,
  an option's value always being replaced rather than deep-merged. Local
  files only, on purpose: a URL, a package or module name, `~`, an
  environment variable or a glob is a usage error (exit `2`) and nothing is
  fetched or expanded; share a preset as a git submodule, a vendored file or
  an installed package named by its path under `node_modules/`. A base is
  never code: a `.js`/`.mjs` base is refused, with `--allow-config-code` too
  (an opted-in code config may itself extend JSON bases). A missing or
  unreadable base, invalid JSON, a cycle, a chain deeper than 5 levels or
  more than 20 files in total are usage errors that name the chain of files.
  A base is validated like the config file and its problems carry its path:
  a load-time error stays an error (`Extended config file <path>: …`), and
  what only warns during `run` in 1.x only warns for a base. A relative
  `baseline` path in a base resolves from the base's directory; the config
  file's own keeps resolving from the working directory. `config validate`
  checks every file of the chain and lists each file's problems under its
  path, `config migrate` rewrites only the file it is given and keeps its
  `extends`, the config schema gains the `extends` property, and `doctor`
  (the `doctor-config` row) and `run --plan` (a new `Config:` line, and
  `configFiles` in the JSON plan) list every file of the chain in order. The
  library's `loadConfig` resolves `extends` the same way and returns the
  files it read as `configFiles`. See
  [Sharing a config](docs/configuration.md#sharing-a-config-extends).

- **`verify --json`** — `holdshort verify [env] --report <file>` takes
  `--format pretty|json` and `--json`, like `order`. The JSON document
  (`schemaVersion: 1`, documented in `docs/cli.md`) carries the tool name and
  version, the `outcome` (`match`, `mismatch`, `unsealed` or `unreadable`),
  the instance the report's run recorded, the sealed release (update set or
  scope), the sealed and the current digest and record counts, and the
  `reason` when the outcome is not a match. Exit codes are unchanged: `0`
  match, `1` mismatch, `2` unsealed, `3` unreadable. A value that is not
  known is `null` (`current` for `unsealed`, `current.digest` for
  `unreadable`). A report that is not a holdshort report, a malformed seal,
  another instance and a usage error still exit `2` with the message on
  stderr and no document. Any other `--format`, and `--output`, are refused.
- **`run --format release-json`** — the release content summary
  (`--format release`) as a JSON document for a change-management
  integration, also through `--output release-json=<path>`:
  `schemaVersion: 1`, the tool, and per run the verdict line (`gate`, `ok`,
  counts, `failOn`, the partial-run marker), the coverage counts and the
  release (records by class and action, deletes, schema changes, data
  records, custom tables, authors, every record with its authors). It holds
  the facts the Markdown shows and no others: no payload, no field value, no
  URL. What the Markdown says it cannot tell is explicit in the data: every
  section has a `status` (`complete`, `incomplete` or `unknown`) and a
  `reason`, a list that cannot be known is `null` (deletes and data records
  in scope mode), a release that could not be read has
  `status: "unavailable"` and `content: null`, and a partial run has
  `gate: "unknown"`. An empty list means "none" only next to
  `"status": "complete"`. Instance text is plain JSON strings, not
  Markdown-escaped. The format changes neither `ok` nor the exit code, and
  the `json` report still carries no author name. `holdshort/report`
  exports `releaseDocument` and `formatReleaseJson` with the document's
  types.
- **`options.atfWait`** — how long `atf-run` waits for each ATF suite to
  settle: a duration such as `"45m"` (the units of `--timeout`), from `2s`
  to `6h`, per suite. The default is unchanged (15 minutes), so a suite that
  takes longer can now pass the gate. `--timeout` and `--run-timeout` still
  cut the check short, and every progress poll counts against
  `--max-requests`. The option is in the config schema, `config validate`
  and `explain atf-run`; a value that is not a duration in bounds is a
  config problem, and a run with one fails `atf-run` before any suite is
  started. The pending message now names the wait and the option. For
  library callers, `cicd.runTestSuite(id, { waitMs })` (`SnCicdRunOptions`
  on `holdshort/http`) sets the wait for one call; the client's
  `cicdMaxPolls` is unchanged and nothing on the client is reconfigured.
- **Bitbucket Pipelines and Jenkins templates, and `init --ci bitbucket|jenkins`**
  — `ci/bitbucket/bitbucket-pipelines.yml` runs the pinned CLI in a `node:22`
  step on pushes to `main` and by hand, reads `SNPF_INSTANCE`, `SNPF_USER` and
  `SNPF_PASS` from (secured) repository variables, writes JUnit to
  `test-results/`, where Bitbucket picks it up by itself, and keeps the JSON
  and Markdown reports as artifacts. `ci/jenkins/Jenkinsfile` is a declarative
  pipeline on a `docker { image 'node:22' }` agent (the NodeJS plugin
  alternative is in its comments): `withCredentials` binds a username and
  password credential to `SNPF_USER` / `SNPF_PASS`, the `sh` step is a
  single-quoted Groovy string so no secret is interpolated into the command,
  and `post { always { … } }` publishes the JUnit file and archives the JSON
  and Markdown reports. `holdshort init --ci bitbucket` and `--ci jenkins`
  write the same files as `bitbucket-pipelines.yml` and `Jenkinsfile`, with
  `--multi` and every `--auth` kind; with the default answers the file is the
  shipped template byte for byte. Both pin the exact CLI release and an
  explicit npm registry, `scripts/sync-version.mjs` stamps them on
  `npm version` like the GitLab and Azure ones, and neither runs on pull
  requests by default. The two templates were written from the products'
  documented syntax and are not yet confirmed on a Bitbucket or Jenkins
  server ([docs/ci.md](docs/ci.md#bitbucket-pipelines-and-jenkins)).
- **`holdshort diff <old.json> <new.json>`** — what changed between two JSON
  reports: per check, the findings that are new, fixed and unchanged,
  matched by finding id as a multiset, the checks whose row status changed
  and the checks that ran in only one of the reports. It reads the two files
  and nothing else (no instance, config, credentials or network). It fails
  closed: an old finding is fixed only when the new report can say so, and
  is "not confirmed fixed" when the check did not run there, its row is an
  `error`, it examined nothing or its findings were cut at the cap; a check
  with `findingsTruncated` in either report is marked incomplete; a partial
  run is named. Reports of two different instances are exit `2` unless
  `--allow-different-instances` is given, and so is a file that is not a
  usable `schemaVersion` 1 report (a malformed row or finding is an error,
  never skipped). Exit `0` whatever changed; with `--fail-on-new`, exit `1`
  on a new `fail` or `error` finding, a finding that was a warning and now
  fails, a failing finding the new report cannot say is gone (its check did
  not run, errored or examined nothing), a check that became an `error` or an
  incomplete check. Formats: `pretty`, `json` (`schemaVersion: 1`, documented
  in `docs/cli.md`) and `markdown` for a pull-request comment, also through
  `--output <format>=<path>`; `--env <name>` picks the run of a `run --all`
  report. Report text is neutralised for the terminal and escaped in
  Markdown as in the Markdown report. `holdshort/report` exports the pure
  comparison, `diffReports`, with its types (`ReportDiff`, `CheckDiff`,
  `DiffFinding`, `DiffTotals`, `DiffGate`, `DiffIncomplete`,
  `UnconfirmedReason`).
- **Four advisory markup checks** — the first checks that read the Jelly of a
  UI Page (`sys_ui_page.html`) and the HTML template of a Service Portal
  widget (`sp_widget.template`), through a tokenizer that finds tags and
  attributes and skips comments. Findings name the artifact, field and line,
  never the markup; a security-trimmed read fails, an ambiguous zero-row
  read, a field that was not returned or a tag that never closes warns, and a
  finding never fails. UI Macros are not read. The default suite now has 64
  checks.
  - `jelly-escaping` (rule 2.4) — a phase-two expression (`$[…]`) a UI Page
    prints without `HTML:` or `JS:`. Entity shortcuts and expressions in
    attributes of Jelly and Glide tags are skipped.
  - `jelly-evaluate` (rule 3.5) — a `<g:evaluate>` or `<g2:evaluate>` whose
    script holds `${…}` or `$[…]`.
  - `external-sri` (rule 2.9) — a `<script src>` or
    `<link rel="stylesheet" href>` from another host without an `integrity`
    value, in UI Pages and widget templates.
  - `tabnabbing` (rule 7.4) — an `<a>`, `<area>` or `<form>` with
    `target="_blank"` and neither `noopener` nor `noreferrer` in `rel`, in UI
    Pages and widget templates.

  `holdshort/checks` exports `jellyEscaping`, `jellyEvaluate`, `externalSri`
  and `tabnabbing`.

- **Five advisory script checks** for certification rules that had no check.
  Each reports the artifact, field and line, never the matched text; text in
  comments and strings is ignored; a security-trimmed script read fails, an
  ambiguous zero-row read or a script that could not be fully scanned warns,
  and a finding never fails.
  - `unchecked-get` (rule 4.2) — a `get()` call in a server script that is a
    statement of its own, so nothing tests what it returned. A call in a
    condition, an assignment, a `return` or a larger expression is not
    reported. The scan does not know the type of the object, and a result
    that is stored and never tested is not seen.
  - `getrefrecord-guard` (rule 4.1) — a `getRefRecord()` record kept in a
    plain variable that its script field never calls `isValidRecord()` on, or
    read from in the same expression. The guard is looked for anywhere in the
    field; a record that is returned, passed on or stored in a property is
    not judged.
  - `dotwalk-sys-id` (rule 3.2) — `<record>.<field>.sys_id` in a server
    script, where the record is `current`, `previous` or a variable the same
    field assigns a `new GlideRecord(…)` or `new GlideRecordSecure(…)` to.
  - `sync-outbound-rest` (rule 3.3) — `execute()` on a `RESTMessageV2` or
    `SOAPMessageV2` in a before, after or display business rule or a server
    UI action script: on a variable the same field assigns the `new` message
    to, or directly on the `new` expression. Async business rules are not
    read.
  - `gliderecord-secure` (rule 2.3) — `new GlideRecord(` in a scripted REST
    operation, a Service Portal widget server script or a UI Page processing
    script.

  `holdshort/checks` exports `uncheckedGet`, `getrefrecordGuard`,
  `dotwalkSysId`, `syncOutboundRest` and `gliderecordSecure`.

- **`rowcount-for-count` check** (certification rule 3.1) — reports every
  `getRowCount()` call in the server scripts in scope (business rules, Script
  Includes, UI Action scripts, scheduled jobs, scripted REST operations,
  transform maps and scripts). On a GlideRecord the call loads every matching
  row to count them; count with `GlideAggregate` and `addAggregate('COUNT')`.
  A call is found as `x.getRowCount(`, `x?.getRowCount(` or
  `x["getRowCount"](`, also when it is split over lines, and several calls on
  one line are several findings; text in comments and strings is ignored. The
  scan does not know the type of the object, so a `getRowCount()` on anything
  that is not a GlideRecord is reported too. Findings carry the table,
  `sys_id`, field and line, never the matched text. A security-trimmed script
  read fails as in the other script checks, an ambiguous zero-row read or a
  script that could not be fully scanned warns. Advisory — a call never
  fails.
- **`dynamic-encoded-query` check** (certification rule 2.5, CWE-943) —
  reports every `addEncodedQuery()` call in the server scripts in scope whose
  argument is not one plain string literal: a concatenation, a variable, a
  template literal with `${}`, a function call, a second argument. Input that
  reaches an encoded query can add or remove conditions; build the query
  with `addQuery()` / `addOrCondition()`, or validate the value against an
  allow-list first. A single literal in single quotes, double quotes or a
  template literal without `${}` passes, and so does a call with no argument.
  The argument may span lines, and brackets inside strings and comments do
  not end it; an argument whose closing parenthesis cannot be found is
  reported as `unparsed-argument`, never skipped. The scan does not follow
  values, so a variable that only ever holds a constant is reported, and an
  encoded query passed to another API (the one-argument `addQuery()`) is not
  seen. Findings carry the table, `sys_id`, field and line, never the matched
  text. Trimmed, ambiguous and unreadable script reads behave as in
  `rowcount-for-count`. Advisory — a call never fails. The default suite now
  has 55 checks, and the CWE name table gains CWE-943 (Improper
  Neutralization of Special Elements in Data Query Logic).
- **`baselined` on a finding** — `applyBaseline` sets `baselined: true` on each
  finding a baseline entry covers, on accepted rows and on rows that no longer
  match, in the JSON report and in `schemas/report.v1.json` and
  `schemas/finding.v1.json` (additive). A check cannot set it: the runner drops
  it. The SARIF report gives such a finding
  `suppressions: [{ "kind": "external" }]`, so code scanning shows only the new
  findings as open; levels are unchanged.

- **The script scanners read five more script tables** — `secret-in-scripts`,
  `hardcoded-identifiers`, `log-leftovers`, `deprecated-apis` and
  `client-script-safety` now also scan Service Portal widgets (`sp_widget`:
  `script` as server code, `client_script` and `link` as browser code), fix
  scripts (`sys_script_fix.script`), script actions
  (`sysevent_script_action.script`), inbound email actions
  (`sysevent_in_email_action.script`) and UI Pages (`sys_ui_page`:
  `processing_script` as server code, `client_script` as browser code). In-scope
  code in these places was never scanned before, so a release that passed may
  now report findings. A check with separate server and client patterns applies
  each to its own side. Widgets, fix scripts and UI Pages have no `active`
  column: they are never filtered by it and every in-scope row is scanned.
  `sp_widget` is declared optional (`meta.optionalTables`): on an instance
  without Service Portal the five checks note that they skipped `sp_widget` and
  keep their verdict, while a failed read of it stays an `error` and a
  security-trimmed one a `fail`. The column names of `sp_widget`,
  `sys_script_fix` and `sys_ui_page` match the dictionary export the test suite
  runs against; those of the two `sysevent_*` tables are the documented
  out-of-box names and, like the scan itself, are not yet confirmed on a live
  instance.
- **HTML report** (`--format html`, `--output html=<path>`) — one
  self-contained file a release manager, an auditor or a change advisory
  board can open in a browser or attach to a change request, for `run`,
  `drift` and `doctor`. It shows the verdict banner (a partial run is never
  `Passed`), the summary counts, the run (instance, URL origin, sealed
  release, tool version, time), the checks ordered fail, error, warn, pass
  with their record-level findings in `<details>` (truncated lists and
  baseline-accepted findings are marked, a row that examined nothing reads
  `Not examined`), the control table with `--controls`, the coverage summary
  and the release seal. The document has inline CSS only: no script, no
  external resources and no links, under a
  `default-src 'none'; style-src 'unsafe-inline'` Content-Security-Policy.
  Every string of the report is stripped of control and bidirectional
  characters, escaped and written as text only. Statuses carry a text label,
  the page follows the light or dark scheme and has a print style. With
  `--all` it is one document with a section per instance. `--controls` now
  accepts an html report as well as a markdown one. Library:
  `formatHtml(report, opts)` and `formatHtmlAll(runs, opts)` from
  `holdshort/report`.

### Changed

- **A baseline accepts findings one by one** — an entry written by
  `--write-baseline` lists the id of every record-level finding it accepted
  (`findings`, one per finding, so a repeated id is listed as often as it
  occurred). A row is accepted while each of its findings is in that list, and
  its message is no longer compared: fixing an accepted finding keeps the
  baseline valid, where it used to read `Baseline does not match` and push
  towards `--write-baseline --force`. A finding the entry does not list still
  fails the run, and the row now says how many are new
  (`Baseline does not match (changed since …; 2 new finding(s)): …`). The
  message is still compared as well for an entry without `findings` (a
  baseline written by a released version behaves as before), for a row without
  findings of its own, and when the row or the entry was cut at the limit of
  500 findings (the entry records that as `findingsTruncated`). A finding is
  identified by check, kind, record and field, so a change inside an already
  accepted record and field is not seen.
- **The service account needs read access to five more tables** — `sp_widget`,
  `sys_script_fix`, `sysevent_script_action`, `sysevent_in_email_action` and
  `sys_ui_page`, for each of the five script-scan checks. `doctor` lists them,
  as do `run --plan` and `docs/required-access.md` (`sp_widget` as optional).
  An account that cannot read one gets a `fail` (security-trimmed read) or an
  `error` (HTTP 403) from those checks, not a pass. An incremental run now
  selects the five checks when a record of one of these tables changed.
- **`recordings/demo/` re-recorded** — the bundled demo holds the ten new
  requests for these tables (115 files); its verdicts are unchanged.

### Fixed

- **A read cut at the row cap is an `error`, not a `fail`** — a check whose
  read stopped at the client's 100,000-row cap verified nothing, but its row
  was a `fail` reading `Unexpected error`, which a baseline could accept and a
  severity policy could demote. It is now an `error` row
  (`Could not read all of the records behind …`), like any other failed read.

## [1.0.0-rc.2] - 2026-12-24

The first release candidate meant for npm. `1.0.0-rc.1` was tagged but never
published to npm, so the changes since `0.5.0` are this section and the
`1.0.0-rc.1` section below it.

### Added

- **`dictionary` fixture for `createFakeSnClient`** (GA-4) — an optional list of
  the tables and columns an instance has (types `FakeDictionary` and
  `FakeDictionaryTable` in `holdshort/testing`). A read that names a column
  outside it throws, as a real instance would silently ignore the query term.
  This project's own suite now runs against a dictionary of the 78 platform
  tables it reads. It found one leftover: `sync` asked `sys_plugins` for an
  `id` column that does not exist; the plugin id always came from `source`.

- **README "After the gate"** (GA-16, GA-17) — one line each for `run --plan`,
  `run --rerun-failed`, `run --format release`, `verify` and `order`, mirrored
  on the docs site. Both now also say that the checks have not yet run end to
  end on a live instance.

- **Structured skip marker** (GA-24) — a check that examined nothing now sets
  `examined: false` and a `skipReason` (`missingInput`, `notConfigured`,
  `invalidOption`, `noCredentials`, `insufficientRights`, `missingTable` or
  `notApplicable`) on its row, in the JSON report and in
  `schemas/report.v1.json` (additive). The gate coverage summary and
  `--rerun-failed` read the marker instead of the message text; the wording is
  only a fallback for custom checks. Every such row is a `warn`, except
  `auth-readiness` on a run without basic auth, where there is nothing to check:
  `source-control-branch`, `certificate-expiry` and `atf-test-quality` used to
  `pass` while they were off.

- **CWE taxonomies in SARIF and `--controls`** (N-27) — security checks that
  clearly detect a CWE weakness declare it in the new optional `meta.cwe`
  (`table-crud-acl`, `client-callable-acl`, `ui-page-acl`,
  `script-field-exposure` and `acl-role-sanity` → CWE-862;
  `rest-endpoint-security` → CWE-306 and CWE-862; `public-pages` → CWE-306;
  `secret-in-scripts` and `connection-credentials` → CWE-798;
  `role-containment` → CWE-266; `cors-rules` → CWE-942;
  `client-script-safety` → CWE-95). `sarif` gives those rules
  `relationships` into a `CWE` entry of the run's `taxonomies` (CWE 5.1, only
  the ids the log references) and `external/cwe/cwe-<id>` tags; rule ids,
  results and fingerprints are unchanged, and a log without such a rule has
  no `taxonomies`. `explain` prints a `CWE:` line. `run --controls <file>`
  reads a JSON object that maps each of your controls to check names and adds
  a control → checks → status table to the markdown report (also the
  `--output markdown=` file and the GitHub step summary). A control passes
  only when every mapped check ran and passed; a skipped, warned, errored or
  not-run check (deselected, left out by `--changed-since`, or not reached)
  shows as such, and the summary line names every outcome that is not a
  pass. A missing, oversized (over 1 MiB), empty, malformed or wrongly shaped
  file, an unknown check name, or `--controls` without a markdown report is
  exit `2` before any request. Holdshort ships no framework content. The
  library gets `parseControlMapping` and `controlStates` on
  `holdshort/report` and a `controls` option on `formatMarkdown`.
- **Gate coverage summary** (N-22) — `run` with an update set or a scope now
  says what the gate did not look at: "examined N of M records; K records of
  T types were not examined by any check (top 3 types)". The release's
  records are grouped by type (update set: the longest `sys_db_object` table
  name that prefixes each `sys_update_xml.name`, unmatched names counted as
  unclassified; scope: `sys_metadata.sys_class_name`), and a type is examined
  when a check that executed reads its table. Skipped, deselected and
  `error` checks examine nothing. One line in `pretty` (stderr for the
  formats that have no place for it), a section with every record type in
  `markdown`, and an additive `report.coverage` object in `json`
  (`schemas/report.v1.json`). A trimmed, capped or failed read is a `!` note,
  never full coverage; the summary never changes `ok` or the exit code. The
  library gets `readGateCoverage`, `gateCoverage`, `coverageLine` and
  `withCoverage` on `holdshort/report`; `runPreflight` makes no extra reads.
- **`public-pages` check** (N-14) — fails on every active Public Pages
  (`sys_public`) record in the target scope, since it makes a UI page or
  processor reachable without login. A deliberate public page is allow-listed
  by its exact page name in `options.publicPages.allow`; inactive rows pass.
  Fails closed: a row with no page, an `active` value other than an explicit
  `false`, or a security-trimmed read fails; an ambiguous zero-row read or a
  malformed `options.publicPages` warns. Messages carry page names, sys_ids
  and counts only.
- **`role-containment` check** (N-13) — fails when a role in the target scope
  contains `admin`, `security_admin` or a role with `elevated_privilege`,
  directly or transitively: granting the shipped role grants the privileged
  one. The walk follows `sys_user_role_contains` with a visited set (cycles
  terminate) and batches its reads with `IN` clauses. Fails closed: a
  contained role that cannot be read, a malformed containment row or a
  security-trimmed read fails. A contained role from another scope warns.
  Messages carry role names, sys_ids and counts only.
- **`--format azure`, `--format gitlab` and `--format sonar`** (N-28) — three
  more CI outputs, also as `--output azure|gitlab|sonar=<path>` and in
  `--all` runs. `azure` prints one Azure Pipelines
  `##vso[task.logissue type=error|warning;code=<check>]` line per non-pass
  check and the summary line, the counterpart of `github`, escaped with the
  agent's own table (`%AZP25`, `%3B`, `%0D`, `%0A`, `%5D`). `gitlab` writes a
  Code Quality JSON array (`description`, `check_name`, a stable SHA-256
  `fingerprint`, `severity`, `location.path`, `location.lines.begin`) for
  `artifacts:reports:codequality`. `sonar` writes SonarQube's generic issue
  import document (`rules` + `issues`, the format of SonarQube Server 10.3
  and later) for `sonar.externalIssuesReportPaths`. Like `sarif`, `gitlab`
  and `sonar` report one issue per non-pass finding plus the row where
  needed; an error or a failed check without findings is always an issue,
  and a failed report with no non-pass row gets one issue saying so, so a
  failed run never looks green. Findings name ServiceNow records, not files:
  both are anchored to line 1 of `preflight.config.json`, or of the
  repository-relative path in the new `SNPF_REPORT_PATH` (exit `2` when it is
  empty, absolute or contains `..`); the record goes into the message. Sonar
  drops issues on a file it does not index, so the anchor must be inside
  `sonar.sources` — see "Records are not files" in `docs/reports.md`. The
  library exports `formatAzureLogIssues`, `formatGitLabCodeQuality`,
  `formatSonarIssues` and their `…All` variants from `holdshort/report`.
- **`update-set-data-records` check** (N-12) — fails when the target update
  set (or a child set batched under it) carries a record that grants access:
  `sys_user_has_role`, `sys_user_grmember` or `sys_group_has_role`. Users
  (`sys_user`) and every other class that does not extend `sys_metadata`
  warn, listed by class. The class of each `sys_update_xml` row comes from
  its `name` through the gate coverage resolver (longest `sys_db_object`
  prefix, then the `super_class` chain), never from the `table` column; a
  grant-class prefix wins over a shorter match, so a grant cannot hide as a
  user record. A `DELETE` of a grant row revokes access and warns. A name
  that matches no table is reported as unclassified (warn), and a broken
  `super_class` chain is not taken as proof of metadata (warn).
  `options.updateSetDataRecords.allow` lists classes whose records pass.
  Fails closed on a missing update set or a security-trimmed read; an
  ambiguous zero-row read or a malformed option warns. Only `name` and
  `action` are read, never the record XML.
- **Release seal and `verify`** (N-23) — `run` with an update set or a scope
  now writes `report.seal` into the JSON report: an unsigned SHA-256 over a
  canonical, order-independent encoding of the release, read before the
  checks (update set: every `sys_update_xml` row of the set and its batched
  children, by `sys_id`, `update_set`, `sys_updated_on`, `sys_mod_count` and
  `payload_hash`, plus the set list; scope: the app's version and every
  `sys_metadata` row). The new `holdshort verify [env] --report <file>`
  reads the release again before the commit and exits `0` when it matches,
  `1` when it changed, `2` when the report has no complete seal, is
  unusable or names another instance, and `3` when the release cannot be
  read in full. A trimmed, capped, failed or undigestible read gives a seal
  with `complete: false` and a `note`, never a digest. The report is
  untrusted: it is size-bounded and shape-checked, only its target and seal
  are used, and the instance and credentials come from the usual config;
  an `--all` report is verified one named instance at a time. The seal
  detects a changed release, not an edited report, and never changes `ok`
  or the exit code of `run`. The library gets `readReleaseSeal`,
  `verifySeal`, `sealDigest`, `withSeal` and `SEAL_ALGORITHM` on
  `holdshort/report`.
- **`notification-recipients` check** (N-17) — warns when an active
  Notification (`sysevent_email_action`) in the target scope names a user or
  group by sys_id in `recipient_users` or `recipient_groups` that does not
  exist in `sys_user` or `sys_user_group` on the instance: that mail
  silently goes to nobody. Any hard-coded user warns as an advisory, even
  one that resolves; a resolved group passes. Inactive Notifications send no
  mail and are not inspected. The ids are resolved in batched `IN` reads
  that request only `sys_id`. A list entry that is not a sys_id (an email
  address) is counted and never shown, and never sent to the instance. An
  id that did not come back from a security-trimmed or uncounted user or
  group read is reported as unverifiable, not missing; a trimmed or
  ambiguous Notification read warns and never passes. Messages carry
  Notification names, sys_ids and counts only. Advisory — never fails.
- **`--format release`** (N-24) — a Markdown summary of what the gated
  release contains, for a change advisory board or a Change Request, also as
  `--output release=<file>` and in `--all` runs (a verdict roll-up, then a
  block per instance). It states the gate verdict and the coverage line,
  then lists the artifacts by class and action, the deletes, the schema
  changes (table definitions, Dictionary, dictionary overrides, indexes),
  the data records (role and group grants marked), the custom (`u_` / `x_`)
  table definitions, and the authors per artifact (`sys_created_by` /
  `sys_updated_by`). A table definition travels when a table is created and
  when it is changed, so the summary does not claim a table is new. The
  release (update set and batched children, else the scope's
  `sys_metadata`) is read after the checks, only when the format is
  requested; the payload is never requested. A trimmed, capped, failed or
  ambiguous read is stated before any list and never shown as the whole
  release; a run with no update set or scope says there is nothing to
  describe. Instance text is escaped like the `markdown` cells. The format
  never changes `ok` or the exit code, and the content is never attached to
  the report, so author names appear in no other format or trace.
  Markdown only: the `json` format already carries the verdict, coverage
  and seal. `run` only; `drift`, `doctor` and the other commands refuse it
  (exit `2`). The library gets `readReleaseContent`, `formatRelease`,
  `formatReleaseAll` and `SCHEMA_CLASSES` on `holdshort/report`.
- **Commit-order planner, `order`** (N-26) —
  `holdshort order [env] <sys_id> <sys_id>…` prints the order to commit
  several update sets in on one target: when two sets capture the same record,
  the set with the newer `sys_recorded_at` commits later, and a set batched
  under another listed set (`sys_update_set.parent`) commits after it. A
  listed set stands for itself and the sets batched under it. Sets that need
  each other first are reported as a cycle that needs a merge; a cycle, a tie
  on a shared record or a set batched under an unlisted set exits `1`, and a
  set that is not found, a trimmed, failed, capped or count-less zero-row
  read, or a row without a name or a readable `sys_recorded_at` exits `3`,
  never with an order. The plan does not depend on the argument order;
  `--json` prints it as JSON. Only record keys are read, never the record XML,
  and instance names are neutralised. `update-set-collisions` now shares its
  chunked `IN` read with the planner (no behaviour change).
- **`source-control-branch` check** (N-20) — warns when the Git repository
  the app in scope is linked to in Studio (`sys_repo_config`) is not on the
  branch the release expects, `options.sourceControl.branch` (exact,
  case-sensitive). The check is off until that option is set: with no option
  it passes with a "not configured" note and reads nothing. Only `sys_id`,
  `sys_app` and `current_branch` are read, never the repository URL or its
  credential, and a branch name outside the usual branch characters is never
  shown. An empty branch, a missing repository configuration, a
  security-trimmed or ambiguous read and a malformed option warn and never
  pass. `sys_repo_config` joins `STATE_TABLES`, so an incremental run always
  keeps the check. Advisory — never fails.
- **`certificate-expiry` check** (N-21) — warns when an active certificate
  on the instance (`sys_certificate`) has expired or expires in fewer than
  `options.certificateExpiry.days` days (default 30). The check is off until
  `options.certificateExpiry` is set (`{}` takes the default): with no
  option it passes with a "not configured" note and reads nothing. Every row
  is read and compared in the client, so a row whose flag or counter is not
  in the expected form is never filtered away on the server; only an
  explicit `active=false` skips one. `expires_in_days` is a stored counter
  that can lag, so when `expires` parses the smaller of the two counts
  wins. An empty or unparsable `expires_in_days`, a security-trimmed or
  ambiguous read and a malformed option warn and never pass. Only `sys_id`,
  `name`, `active`, `expires_in_days` and `expires` are read, never the
  certificate itself. `sys_certificate` joins `STATE_TABLES`, so an
  incremental run always keeps the check. Advisory — never fails.
- **`atf-test-quality` check** (N-18) — the ATF suites the gate relies on
  prove something. For the suites `atf-run` runs (`options.atfSuites`,
  `atfSuiteId` or a synced state manifest) it reads the suite, its nested
  child suites (`sys_atf_test_suite.parent`, followed to any depth, as
  `atf-run` follows nested suite results), the member tests
  (`sys_atf_test_suite_test`), the tests (`sys_atf_test`) and their steps
  (`sys_atf_step`). A configured id that is not a sys_id (counted, never
  shown), a suite that is not found, a suite with no test in its whole tree,
  a suite with no active test and an active test with no active step fail;
  an inactive member test, an inactive suite (an inactive nested suite and
  its tests are not counted), a member link to no readable test and an
  active test with `fail_on_server_error=false` or no readable value warn.
  The platform marks no step as an assertion, so the "no validation step"
  rule is opt-in: with `options.atfTestQuality.validationStepConfigs` (a
  curated list of `sys_atf_step_config` sys_ids) every active test needs an
  active step of one of them, or it fails. A security-trimmed read fails; a
  zero-row read without a pre-trim count warns, and a finding about absence
  ("empty", "not found", "no step") is reported only when every read it
  rests on is complete. With no suite configured the check passes with a
  "not configured" note and reads nothing. Only ids, names, flags and
  `step_config` are read, never step inputs or scripts.
- **`oob-table-artifacts` check** (F-C-8, rule 4.9) — the app attaches no
  logic to out-of-box or other apps' tables. It reads the active business
  rules (`sys_script.collection`), client scripts (`sys_script_client.table`),
  UI actions (`sys_ui_action.table`) and UI policies (`sys_ui_policy.table`)
  in scope; a table is the app's own when its name starts with the scope
  name plus an underscore, so `x_acme_app` never owns `x_acme_app2_task`.
  `global` and a UI action with an empty table count as outside the app. A
  business rule on an outside table fails; a client script, UI action or UI
  policy on one warns. Tables listed in `options.oobTableArtifacts.allow`
  (case-insensitive) are accepted; a malformed option allows nothing and
  warns. A table column that is not returned or empty is unreadable: the row
  is not counted as checked and fails for a business rule, warns otherwise.
  Catalog client scripts and catalog UI policies have no table and are skipped.
  A scope that does not resolve to a scope name in `sys_scope`, and the
  `global` scope, warn and read nothing, so an unknown scope never passes. A
  security-trimmed read fails and a zero-row read without a pre-trim count
  warns.
- **`scripted-rest-versioning` check** (F-C-23) — every active scripted REST
  API the app ships (`sys_ws_definition` in scope) is versioned and names a
  default version, so integrators get a stable contract. An API with
  `is_versioned=false` warns, and so does a versioned one whose
  `default_version` is empty or not a version id, such as the platform's "No
  active default version" text (it answers only on its version-specific URI).
  `is_versioned` must read `true` or `false`, as a boolean or a string; a flag
  that is not returned, empty or unrecognised is unreadable — never "not
  versioned" and never a pass — and the API is not counted as checked; the
  same holds for a `default_version` that is not returned. A
  security-trimmed or ambiguous read warns. Advisory — never fails.
- **`before-br-recursion` check** (F-C-12) — no active `before` business
  rule in scope calls `current.update()` or `current.insert()`, which saves
  the record again and recurses (rule 1.5; blocker). It reads `sys_script`
  with `when=before` and re-checks `when` on every row, so a row of another
  kind is never scanned and a row without a readable `when` is never
  cleared. Spaced calls, `current?.update(`, `current["update"](` and the
  `…WithReferences(` forms match;
  `gr.current.update()`, `current.parent.update()` and calls in comments or
  string literals do not. A trimmed read fails; an ambiguous read or a rule
  that could not be fully scanned warns. Script scans gain an optional
  per-source row gate (`ScriptSource.rowGate`), and `BUSINESS_RULES` is
  exported from the scanner.
- **`onchange-isloading` check** (F-C-24) — every active onChange client
  script in scope returns early while the form loads (rule 4.6; advisory). It
  reads `sys_script_client` with `type=onChange` and re-checks `type` on every
  row. On the code view (comments and literal bodies blanked) the
  `function onChange(` handler must take a fourth parameter (`isLoading`, any
  name) and start, after an optional directive and declarations that call
  nothing, with an `if` that returns when it is true, for example
  `if (isLoading || newValue === '')` or `if (isLoading == true)`, or
  that wraps all the work in `if (!isLoading) { … }` with no `else`. An empty
  handler is not flagged; a handler with fewer than four parameters is
  `three-param-onchange`. A row whose `type` or `script` is not returned, a
  script with no readable onChange function and an unterminated literal warn
  and never pass; a trimmed read fails. Script scans gain an optional
  body-level rule (`ScanOptions.inspectBody`), and `CLIENT_SCRIPTS` is
  exported from the scanner.
- **`transform-map-coalesce` check** (F-C-18, rule 5.2) — fails when an
  active Transform Map in scope (`sys_transform_map`) has no field map
  (`sys_transform_entry`) with Coalesce set, so every import inserts and a
  re-run duplicates the target records. A map whose run script mentions
  `coalesce` in its code (comments and strings do not count) only warns:
  confirm it manually. A reference or choice field map whose Choice action
  is `create` warns, since it creates referenced or choice records for
  values it cannot match. `create` is the platform default on every field
  map and only acts on reference and choice targets, so the target field's
  type is looked up in `sys_dictionary` on the target table and the tables
  it extends (`sys_db_object.super_class`); a type, coalesce value or choice
  action that cannot be read is reported as unconfirmed and never passes.
  Field maps are read in chunks of map sys_ids; "no coalesce" is reported
  only when every field map of that map was read. A security-trimmed map or
  field map read fails, and a zero-row read without a pre-trim count warns.
  Messages carry map and field names, never script text. A new blocker:
  it can fail runs that passed before.
- **`flow-hygiene` check** (F-C-17) — reads every Flow Designer flow,
  subflow and template (`sys_hub_flow`) and custom action
  (`sys_hub_action_type_definition`) in scope, active or not. A `draft`
  flow, subflow or action (not published, so what it holds now does not
  run on the target) fails. A published flow or action that is inactive, and a flow
  whose Run As is System (`run_as=system`, which bypasses the triggering
  user's ACLs), warn. A status, state, active flag or `run_as` that is empty
  or not a known value (`draft` / `published`, `system` / `user`) is
  reported as unverified and is never treated as published or as a user.
  Snapshot rows are skipped; whether a published snapshot exists is
  approximated by the status. A security-trimmed read fails and a zero-row
  read without a pre-trim count warns. Messages carry flow and action names,
  never their definitions. Mostly advisory, but a draft fails: it can fail
  runs that passed before.
- **`auth-readiness` check** (F-C-27) — tells CI before ServiceNow's
  basic-auth API restriction is enforced whether the run's basic-auth user
  will keep working. It reads
  `glide.authenticate.basic_auth.restriction.active`, `.enforce` and
  `.enforcement_date`, then the user by `user_name`
  (`sys_user.web_service_access_only`) and its `snc_basic_auth_api_access`
  grant (`sys_user_has_role`). A restriction that is enforcing (or whose
  enforcement date has passed), active in tracking mode (the message names
  the enforcement day) or unreadable warns unless the user is Web Service
  Access Only, holds the role or the run presents a TOTP one-time password.
  Any other auth kind passes and reads nothing, and a restriction whose
  `active` switch reads `false` passes. An unreadable property, an absent,
  duplicate or trimmed user row and an unreadable flag or role read warn,
  never pass. A replay warns too: a recording does not keep how the run
  authenticated. The password is never read and the user name is never shown.
  Advisory — never fails. `doctor` now takes the restriction's names from
  the same module. The default suite now has 51 checks.
- **`store-readiness` check** (F-C-25) — looks for the in-app pieces the
  2026 Store certification requires before submission: an active navigator
  module (`sys_app_module`, by title) or a UI page (`sys_ui_page`, by name)
  in scope that names a privacy policy (rule 7.1, `privacy`), contact
  support (7.2, `support` or `contact`) and an accessibility statement (7.3,
  `accessib`), matched case-insensitively. Each missing piece warns and
  names its rule. A title or name that was not returned never matches, and a
  security-trimmed or ambiguous zero-row read warns while a piece is
  missing. Rule 7.5 (app-specific REST ACLs) is left to
  `rest-endpoint-security`, which already warns on it. Messages carry rule
  ids and counts, never titles. Advisory — never fails. The default suite
  now has 52 checks.
- **`ai-artifacts` check** (F-C-26) — basic AI governance for apps that
  ship AI Agents. It reads the agents in scope (`sn_aia_agent`), their
  configuration (`sn_aia_agent_config`), their tool links
  (`sn_aia_agent_tool_m2m` with the tool's `type`) and the app's invocation
  ACLs (`sys_security_acl` of the AI agent type, `gen_ai_agent`). An agent
  that is not switched off and has no active `execute` ACL in scope named
  after its internal name, an agent that runs as a fixed user
  (`run_as_user` set), an agent with a script tool and an agent generated by
  a build agent (`agent_descriptor` `created_by_build_agent`) warn.
  `agent_descriptor` is not on every release: when no configuration row
  returns it, build-agent origin is not checked and the message says so;
  when only some rows return it, the others are unverified. A
  configuration, internal name or tool type that was not returned is
  reported as unverified, never as a pass, and a security-trimmed or
  ambiguous read warns. When the instance answers that `sn_aia_agent` does
  not exist the check passes as a skip and the coverage summary does not
  count it as examined; an authentication or permission failure, or a 404
  that is not ServiceNow's own answer, stays an `error` row. Messages carry
  agent names and counts only. Advisory — never fails. The default suite
  now has 53 checks.
- **`run --plan` and `run --max-requests <n>`** (N-29) — `--plan` prints
  what the run would do and makes no request: each check runs, skips (a run
  input it needs is not set) or is not selected (`--only`, `--skip`, the
  config's `select`, a severity of `off`), with the reason, the tables the
  running checks and the run itself read, and per table the observed
  out-of-box read roles (the same hints as the least-privilege recipe, now
  kept in `src/access-roles.ts`). It ends with what cannot be known offline
  (access, verdicts, the request count) instead of guessing. It resolves the
  configuration as the run does (a config error is still exit `2`), exits
  `0`, writes no GitHub output, and prints `pretty` or a `json` plan document
  (`"kind": "holdshort-plan"`) only; `--output`, `--record`, `--replay`,
  `--trace`, `--timings`, `--write-baseline` and `--controls` are refused
  with it (exit `2`). `--max-requests` caps the requests sent to each instance — every
  page, retry, OAuth token request, CI/CD poll and the run's own seal and
  coverage reads count. The first refused request stops the run; the report
  gets a `preflight:max-requests` `error` row, an incomplete seal and the new
  partial marker, and the run exits `3`. That is decided from the client's
  budget, not the rows, so a check that caught the refusal and returned
  `pass` or `warn`, a baseline, a severity policy, `--fail-on` or `--output`
  never turns it into a pass, on any instance of an `--all` run; in the
  `--controls` table a passing check of such a run is `not run`, so no
  control passes. It cannot be combined with `--write-baseline` (exit `2`).
- **`run --rerun-failed <report>`** (N-31) — runs again only the checks
  whose row failed or errored in an earlier JSON report, as `--only` would.
  The report is untrusted input, read like `verify` reads one (bounded
  regular file, v1 envelope, every row checked); only check names and the
  run's instance origin are taken from it, and the configured instance must
  be the one it names. Runner and baseline rows are not re-run; a check the
  runner cut short is. The new report is always partial
  (`partialReasons: ["rerun-failed"]`) in every format, its exit `0` says
  only that the re-run checks pass, its seal is incomplete (the release is
  not read for it), and `verify` now refuses any report marked partial.
  Checks the re-run left out are `not run` in the `--controls` table. A
  report with nothing to re-run, an unknown check name, another instance or
  an unusable report exits `2`, as do `--only`, `--skip`, `--changed-since`,
  `--all` and `--write-baseline` with it; with `--all` reports, name the
  instance. `--plan` shows what it would re-run. In `run --help`, `--scope`
  and `--update-set` share a row.
- **Partial-run marker** (N-29) — a report that did not cover the whole gate
  carries `partial: true` and `partialReasons` (JSON schema updated; the
  envelope gets `partial` too), and every format says so: a leading line in
  `pretty`, suite properties and `<system-out>` in `junit`, run properties
  and an invocation notification in `sarif`, the heading and a note in
  `markdown`, `Partial run, not the gate verdict` in `release`, a leading
  warning in `github` and `azure`, a leading issue in `gitlab` and `sonar`.
  Inside GitHub Actions the step outputs get `partial=true`. The library
  gets `withPartial`, `isPartial`, `partialNote` and the `PartialReason` type
  on `holdshort/report`, and `evaluate` keeps the marker.
- **`SNPF_PASSWORD_CMD`: a credential helper for the password** (N-30) — name
  a command that prints the password (Keychain, 1Password, `pass`) instead of
  keeping `SNPF_PASS` in a file; `SNPF_<ENV>_PASSWORD_CMD` works per instance.
  It is read from the real environment only: in `.env`, or as a config-file
  key, it is refused with exit `2` and nothing runs, so a cloned repository
  cannot choose a program to run. It runs through `execFile` (no shell,
  stdin closed, home directory as working directory, real environment only),
  only when the auth method takes a password, never for `list`, `explain`,
  `demo`, help, `config validate`, `run --replay` or `run --plan`, and is
  stopped after 60 s. Its stdout minus trailing line breaks is the password. The program
  must be an absolute path or a bare name on `PATH`; `.cmd` / `.bat` files
  are refused on Windows (they need a shell). A missing program, a non-zero
  exit, a timeout, empty or multi-line output is exit `2`; the message names
  the variable and the status, never the command line or the output, which
  are never logged or traced. With a password at the same level
  (`SNPF_PASS` and `SNPF_PASSWORD_CMD`) the run is refused; across levels the
  instance-specific variable wins. See `docs/auth.md`.

### Changed

- **`deprecated-apis` keys findings to the release family** (F-C-20) — the
  check now reads `glide.buildname` (the same read as `platform-release`)
  and judges APIs the release notes deprecate or remove against the family
  the instance runs. `GlideElementDynamicAttribute` (removed in Australia)
  fails from Australia on and warns on Zurich; `GlideEncrypter` (deprecated
  in Zurich) and `findOrCreateRelationshipType(` (deprecated from
  Zurich Patch 10) warn from that family on. A hit names the pattern with its family
  (`glide-encrypter@Zurich`, also in the finding kind). When the family
  cannot be read, every release-keyed pattern is still scanned and only
  warns; the property read never blocks the scan. The existing patterns and
  verdicts are unchanged, but a script that passed before can now warn or
  fail on a newer instance.
- `package.json` declares `sideEffects` (only the CLI entry has any), so a
  bundler can drop the parts of the library an importer does not use.
- A `--record` recording now pseudonymises the `sys_created_by` and
  `sys_updated_by` fields of every table (N-24), as it already did for
  `sys_user` and `sys_user_group` names; `--record-raw` keeps them.

### Fixed

- **`atf-run` counts the right test results** (GA-1) — the check, and the fake
  client with it, asked `sys_atf_test_result` for a `test_suite_result` column
  that no instance has. ServiceNow drops an unknown column from a query and
  answers with every other matching row, so a suite could be judged on another
  run's tests. It now reads the rows whose `parent` is the run's own suite
  result.
- **`cors-rules` finds the app's own rules** (GA-2) — `rest_api` is a plain
  string, not a reference, so the dot-walk to its scope was dropped and every
  active rule on the instance matched. The check reads the app's
  `sys_ws_definition` records first and then the rules on them, in batches of 100. It no longer reads `http_method`, which does not exist, and it warns
  when REST API records are hidden from the user.
- **`i18n-completeness` reads the app's own texts** (GA-3) — `sys_choice` and
  `sys_translated_text` have no `sys_scope`, so the scope filter was dropped
  and other apps' texts were reported. Choices are now matched by the app's
  tables and choice sets, translated texts by the app's tables. The pass
  message says that record text on tables the app does not own is not
  examined, and hidden tables turn a pass into a warn.
- **No more reads of columns that do not exist** (GA-5, GA-6) — `sync` stops
  asking the ATF tables for coverage columns, `connection-credentials` for
  `use_mid_server`, and `scoped-app-deps` for `id` on `sys_plugins`. None of
  them ever returned a value on a real instance.
- **A baseline no longer accepts a new finding behind an unchanged message** —
  a message shortens a long list to `+N more`, so swapping a record in the
  hidden part left it the same and the new failure was demoted to a warning.
  `--write-baseline` now also records the finding ids, and a finding the entry
  does not list fails the run. A baseline written by an older version still
  applies, compared by message only: re-record it with
  `--write-baseline --force`.
- **`deprecated-apis` finds calls split over several lines**, such as
  `Packages` followed by `.java` on the next line, which used to pass the gate.
  It no longer fails on a property named `Packages` of another object, judges
  `g_form.getReference` on its own arguments only, and reports the findings
  that only warn as warnings when the row fails.
- **`atf-run` accepts "Success with warning(s)"** — ServiceNow counts such a
  test as passed, but the check failed on the status.
- **`cors-rules` and `i18n-completeness` no longer pass on an unproven read** —
  a read that came back empty without a row count, or a translation read that
  hides rows from the account, was covered up by another read that returned
  rows. Both now warn and name the table.
- **`i18n-completeness` keeps dependent choices apart**: a choice value that
  repeats under different parent values counts once per parent, so a missing
  translation of one is reported.
- **Bare addresses in instance text no longer become links** in the
  `markdown` report: `https://…` and `www.…` were linked by GitHub.
- **The GitHub Action clears earlier reports before each run**, so a second use
  in one job cannot publish the first one's JSON or SARIF.
- **A release re-run after npm accepted the version** skips the publish when
  npm serves the same bytes and stops when it serves others. It always failed
  before, so the GitHub Release was never created.
- **`ci/certification/scan.sh`** scans nothing, instead of the whole tree, when
  `--diff` finds no changed XML or JS file, and no longer skips files with
  non-ASCII names.
- **An undefined Azure Pipelines variable counts as a missing credential** —
  Azure passes the literal `$(SNPF_PASS)`, which was sent to the instance as
  the password. Under `TF_BUILD` such a credential is now unset, so the run
  stops with exit `2` before any request.
- **CI examples and templates:** the main GitHub example in `docs/ci.md` no
  longer runs on `pull_request` with instance credentials, `init` writes
  `actions/checkout@v7`, and the Azure template says what a missing variable
  really does.

### Security

- **Azure logging commands are defanged in all output** (N-28) — the output
  neutraliser now also defangs `##vso[` anywhere in a line, as it already did
  for `##[` and a leading `::`: the Azure Pipelines agent acts on a
  `##vso[…]` it finds anywhere in a stdout line, so a record name such as
  `##vso[task.setvariable …]` printed in a `pretty` report inside an Azure job
  could set a pipeline variable.

## [1.0.0-rc.1] - 2026-12-22

### Added

- **`run --scope` / `--update-set`, `SNPF_SCOPE`, and one line for the
  no-scope skips** (RR-32, DX-3 / CUS-16 / CUS-17 / PO-4) — a run can now
  target the app from the command line: `--scope <app>` (name or sys_id) wins
  over the registry entry, the config file and the new `SNPF_SCOPE`;
  `--update-set <sys_id>` wins over `updateSetId` / `SNPF_UPDATE_SET`. A value
  outside `[A-Za-z0-9_.-]` is exit `2` and names its source; `--scope` on any
  command but `init` / `run`, or `--update-set` on any but `run`, is exit `2`.
  The GitHub Action gains `scope` and `update-set` inputs. Every check that
  skips for a missing scope or update set now says what was skipped, why, and
  every way to supply the input (flag, env variable, config key), and its row
  carries a new `needs` field (`scope`, `updateSet` or `scopeOrUpdateSet`;
  added to the report schema; the type is `MissingInput` from
  `servicenow-preflight/checks`). The pretty report folds three or more skips
  for the same input into one line that names the checks and the fix once;
  the rows, the other formats and the summary counts are unchanged. CLI
  output no longer names library fields (`PreflightContext.*`, `ctx.*`): the
  instance-URL, selection, test-drift and `--changed-since` messages were
  reworded too.

- **GitHub Release with notes, SBOM and attestation** (RR-16, OPS-15,
  ADD-20) — after a real publish, a new `github-release` job in `release.yml`
  downloads the tarball npm serves, refuses it unless its sha512 equals the
  registry's `dist.integrity`, writes a CycloneDX 1.5 SBOM of it
  (`scripts/release-sbom.mjs`: the package plus one component per package
  nested in the tarball, with licences and the dependency graph), attests both with `actions/attest-build-provenance` and
  creates the release for the tag with the version's `CHANGELOG.md` section as
  its notes (`scripts/release-notes.mjs`), a prerelease marked as one. The
  publish job now refuses a version with no `CHANGELOG.md` section before
  anything reaches npm; a dry run only warns and creates no release. The
  release flow in `docs/RELEASING.md` gains the step that renames
  `## [Unreleased]` before `npm version`, and a section on verifying a release
  with `gh attestation verify`.
- **`snpf demo`: an offline sample run** (RR-35, DX-6) — the new `demo`
  command runs the default checks against `recordings/demo/`, a bundled replay
  recording (80 files, about 56 KB) of a small synthetic scoped app
  (`x_demo_app`). It needs no instance, config, credentials, environment or
  network, and the output is labelled as a demo. The sample report is a
  realistic mix (28 passed, 6 warnings, 3 failed) whose failures are staged:
  a public write ACL, a client-callable script include without an execute
  ACL, and a table without a delete ACL. The demo exits 0 even so — the
  footer and `help exit-codes` say that a real run with the same report would
  exit 1. `--json` writes the report envelope to stdout and the banner to
  stderr; any other flag is a usage error (exit 2), and a missing or
  incomplete recording exits 3. `npm run record:demo` regenerates the
  recording from the synthetic data in `scripts/record-demo.mjs`, and the pack
  smoke runs the demo from the installed tarball and caps the recording at
  500 KB.

- **Labelled script-scan corpus with precision/recall floors** (RR-26,
  SA-10a / V3-D14) — `test/fixtures/corpus/` holds a synthetic, labelled
  corpus for `secret-in-scripts` (75 cases: 43 positive, 32 negative) and
  `client-script-safety` (51 cases: 25 positive, 26 negative), covering every
  pattern id across server and client tables. The corpus test runs the real
  checks against a fake instance seeded with every case. It scores each finding by
  `pattern@line` against the labels and fails when a check's precision or
  recall Wilson 95% lower bound drops below its floor in `floors.json`, or
  when the corpus shrinks. It also fails when the cases the check gets wrong
  differ from the declared `gap=` cases (two known gaps per check are labelled
  honestly). Measured today: `secret-in-scripts` 0.977 / 0.977 (LB 0.882),
  `client-script-safety` 0.962 / 0.962 (LB 0.811). The floors are provisional
  at those lower bounds until the owner signs them. Provider token shapes are
  assembled at run time, so no secret-shaped literal sits in the repository.
  `npm run corpus` runs the corpus alone; `npm test` (and CI) runs it too.

- **Per-command help** (RR-33, DX-5) — `snpf <command> --help` (or `-h`, or
  `snpf help <command>`) prints help for that command only: its usage lines,
  the options it accepts with one-line descriptions, the environment variables
  that apply, examples, exit codes and related help. The top-level `--help` is
  now a short overview of the eight commands and the common options that
  points to per-command help. The long references are help topics:
  `snpf help auth` (auth methods and their `SNPF_*` variables) and
  `snpf help exit-codes`. Help never loads config or contacts an instance, and
  `--help` wins over any other flag on the line. `snpf help <unknown>` exits
  `2` with the valid commands and topics and a "did you mean" hint. Option
  metadata lives in one table (`src/cli-help.ts`); a test fails when a parsed
  flag is missing from it. Note: `snpf help` used to run checks against an
  instance named `help`; it is the help command now.

- **Least-privilege read recipe** (RR-36, SN-23 / CUS-1) —
  `docs/required-access.md` lists every table each default check reads, per
  check and per table, with the out-of-box roles observed to hold a read ACL
  and a recipe for a read-only CI account (custom read role, `snc_read_only`
  safety net, the extra `sn_cicd.sys_ci_automation` for `atf-run`). It is
  generated from the registry by `npm run gen:access`; `npm run check` fails
  when it is stale, and a test runs every default check against a recording
  client and fails when a check reads a table it does not declare.
  `doctor-table-access` now also probes `sys_scope` when a scope-filtered check
  is selected (scope resolution reads it), names the checks a refused or
  trimmed table would make error or judge a partial view, and links the
  recipe.

- **Release rehearsal path** (RR-14, OPS-14) — `release.yml` has a
  `workflow_dispatch` trigger whose `dry_run` input defaults to on. A dry run
  runs every release guard except the ancestry and tag checks, ends in
  `npm publish --dry-run --provenance` (prepack and the `check` gate still
  run), never receives the npm token, and uploads the output with the tarball
  listing as the `npm-publish-dry-run` artifact. Its `version` input rehearses
  another version (e.g. `1.0.0-rc.1`) in the runner only. A real manual
  publish is accepted only on a version tag ref. A dry run runs in the
  unprotected `release-rehearsal` environment, since the protected `release`
  environment admits only `v*` tags and refused a dry run on `main`. Release runs share the
  `release` concurrency group, so two tag pushes queue instead of overlapping,
  and the tag filter is `v[0-9]*.[0-9]*.[0-9]*`: a floating `v1` tag no longer
  starts a release run.

- **`drift` gates on `--fail-on` and writes `--output`** (RR-13, ARC-5) —
  `snpf drift <src> <dst> --fail-on warn` exits `1` on a warn-only drift (e.g.
  an extra downstream test), and `--output <format>=<path>` writes the drift
  report like `run` does, also when the gate blocks. The threshold comes from
  the flag only (`SNPF_FAIL_ON` / config `failOn` stay run settings). The
  drift gate is a library function now: `runDrift(opts)` (source and target
  manifests, optional registry, `maxAgeMs`, `allowStageSkip`, `now`, `signal`)
  returns the report `drift` prints, and `evaluate(report, { failOn })` gives
  its exit decision. New exports:
  `runDrift`, `DriftSide`, `RunDriftOptions` (`servicenow-preflight/state`).

- **Library gate verdict** (RR-12) — `runGate(ctx, checks?, opts?)` returns
  the `Verdict` the CLI acts on (`ok`, `report`, `failOn`, `baselined`,
  `expired`), applying severity policy, baseline and `failOn` in the CLI's
  order; `evaluate(report, opts?)` is the same pure pipeline over an existing
  report. The CLI now decides every run through `evaluate`, and a parity test
  pins the CLI's JSON envelope and exit code to `runGate` across policy ×
  baseline × `failOn`. `runPreflight`'s `report.ok` stays the raw verdict.
  New exports: `runGate`, `evaluate`, `Verdict` (root); `evaluate`,
  `EvaluateOptions`, `Verdict`, `FailOn`, `BaselineTarget`
  (`servicenow-preflight/report`).

- **Config precedence warning and opt-in** (F-X-8) — when `instanceUrl`,
  `updateSetId`, `proxy` or `noProxy` is set in both the config file and the
  environment (`SNPF_INSTANCE`, `SNPF_UPDATE_SET`, `SNPF_PROXY`,
  `SNPF_NO_PROXY`) with different values, the CLI prints one stderr warning
  per key, naming keys only. The file still wins in 1.x; `SNPF_PRECEDENCE=env`
  (or `loadConfig`'s `precedence: "env"`) makes the environment win now, as it
  will by default in 2.0, and `SNPF_PRECEDENCE=file` keeps the file silently.
  `loadConfig` gains `onWarning` and returns `sources` (`"file"` / `"env"` per
  field); `doctor` uses it to report where the instance URL came from.

- **`cors-rules` check** (rule 2.7, blocker) — reads every active in-scope
  `sys_cors_rule`. An empty domain, `*` or a bare-TLD wildcard (`*.com`)
  fails; a wildcard sub-domain (`*.example.com`) warns; a security-trimmed
  read fails. Messages name rules only, never the domain value. Each
  offending rule is one finding (`wildcard-origin`, or `wildcard-subdomain`
  with a `warn` status).
- **Delivery, ATF and app/i18n findings** — `update-set-state` and
  `default-set-leakage` return one finding per offending `sys_update_set` /
  leaked `sys_update_xml` row; `remote-set-preview` one per unpreviewed set and
  per preview problem (`logicalId: "sys_update_preview_problem:<sys_id>"`,
  warnings and resolved problems as `warn`); `atf-run` one `test-failed`
  finding per red test on `sys_atf_test` with the quoted output capped at 200
  characters; `atf-enablement` one `logicalId: "instance"` finding;
  `scoped-app-deps` one per unsatisfied dependency (`logicalId: "app:<id>"`);
  `i18n-completeness` one `missing-translation` finding per missing key
  (`logicalId: "lang:<code>/<key>"`). Row messages are unchanged.
- **`update-set-collisions` check** — finds records in the target update set
  (`updateSetId`, or every in-progress set of the scope's application) that
  another update set also captures, by record key (`sys_update_xml.name`,
  chunked). A collision with another in-progress set fails; collisions with
  completed sets only warn; Default sets are ignored and counted; record keys
  outside the safe charset are skipped and warned. One finding per colliding
  record (`open-collision`, `closed-collision`). Record XML is never requested.
  Blocker; a security-trimmed read fails. Registry grows to 35 checks.
- **`table-access-settings` check** — reads the Application Access fields of
  every in-scope `sys_db_object` row. A table accessible from all application
  scopes that also grants create, update or delete fails; a public read-only
  table and web-service access without a user role warn. One finding per
  offending table (`public-write:<ops>`, `public-read`, `ws-no-role`). Blocker;
  a security-trimmed read fails. Registry grows to 33 checks.
- **`cross-scope-privileges` check** — cross-scope access the app depends
  on (blocker, no checklist rule): reads `sys_scope_privilege` rows whose
  `source_scope` is the resolved scope's sys_id. A **denied** privilege
  fails; one still only **requested**, or with an unknown status, warns;
  a scope that does not resolve to a `sys_scope` record warns. Messages and
  findings name only the target record and operation. **New blocker in the
  default suite** — a run whose app holds a denied privilege now fails.
- **`connection-credentials` check** (rule 1.7, blocker) — reads in-scope
  `discovery_credentials` (any row fails: a credential record ships in the
  app), `sys_rest_message` / `sys_rest_message_fn` (a literal `http…`
  endpoint without a `${…}` alias placeholder warns) and `sys_alias`
  (informational count). Only `sys_id`, names and classes are requested —
  never credential values — and endpoint URLs are never echoed. Each read is
  independent: a trimmed credential read fails, a trimmed REST or alias read
  warns. **New blocker in the default suite** — an app that ships a credential
  record now fails the run.
- **`secret-in-scripts` check** (rule 1.7, blocker) — scans every standard
  in-scope script source for hard-coded secrets: a secret-named identifier
  (`password`, `api_key`, `token`, …) assigned a non-empty string literal
  (code view), a known token shape inside a literal body (AWS access key id,
  GitHub and Slack tokens, PEM private key, JWT; string view), and
  `setBasicAuth(` with a literal first argument. Empty literals, property
  reads and string concatenations such as `"token=" + x` do not match.
  Messages and findings name the artifact, field, line and pattern id, never
  the matched value. **New blocker in the default suite** — an app with a
  hard-coded secret now fails the run.
- **Drift findings and fallback identity** — `test-drift` returns one finding
  per test missing on (`fail`) or extra on (`warn`) the target, keyed on its
  logical id; `app-version-parity` one per downgraded, missing or unverified
  app (`logicalId: "app:<scope>"`); `instance-version-parity` and
  `manifest-freshness` one `logicalId: "instance"` finding per non-pass row.
  New `effectiveFindings(result)` (`servicenow-preflight/checks`) gives a
  non-pass row without findings one implicit `kind: "row"` finding whose id
  depends only on the check name. Row messages are unchanged.
- **Certification-check findings** — the 17 `cert-common` checks (ACL,
  role, namespace, hygiene and privacy rules) return one `findings[]` entry
  per offending record, with a check-local kind (e.g. `no-role`,
  `acl-missing:<op>`, `foreign-table`, `not-private`) and a location of
  table, sys_id and record name. Table-level gaps use a `table:<name>`
  logical id; advisory sub-findings carry `status: "warn"`. Error results
  and passing runs carry no findings. Row messages are unchanged.
- **`platform-release` check** (ADD-13) — reads `glide.buildname` /
  `glide.war` and reports the release family the run targets. Optional
  `options.platform.minRelease` fails an older instance;
  `options.platform.expect` warns on a different family. An unset or unknown
  family, a malformed option or a trimmed read warns. Messages carry only the
  family and the war's leading token. The release order is exported as
  `FAMILY_ORDER` (with `releaseFamily` / `compareFamilies`) from
  `servicenow-preflight/checks`, and the shared `sys_properties` read as
  `readBuildInfo` from `servicenow-preflight/state`.
- **Script-scan findings** — `hardcoded-identifiers`, `client-script-safety`,
  `log-leftovers` and `deprecated-apis` return one `findings[]` entry per
  hit, with kind `pattern:<patternId>`, a location of table, sys_id, record
  name, field and line, and a message naming the pattern, field, record and
  line — never the matched text. Ids leave the line out; a repeat of the same
  pattern in the same field gets an ordinal-salted id. Hits over the 500 cap
  set `findingsTruncated`. Row messages are unchanged.
- **`--changed-since <dur|date>`** — incremental runs: only the checks whose
  `meta.tables` include a table changed since then (a duration such as `24h`
  or an ISO date). Changes come from the update set's `sys_update_xml` rows
  (batched child sets included; composite names such as
  `sys_dictionary_<table>_<column>` map by the longest known table prefix),
  else from the scope's `sys_metadata`. Checks that always run, declare no
  tables or read instance state (update sets, ATF results) are always kept; a
  change read over the row cap runs everything; no changes adds a
  `preflight:incremental` warn row.
  A stderr preamble lists the kept count and the changed tables. Refused with
  `--write-baseline` (exit 2). Library: `changedTables`, `selectByTables`,
  `planIncremental`, `tableOfUpdateName`, `declaredTables`. Watch mode and
  git-ref input are not included.
- **`doctor`** — `servicenow-preflight doctor [env] [-i <url>]` is a read-only
  readiness report: config sources, DNS / proxy, authentication, the
  basic-auth API restriction properties, the account's
  `snc_basic_auth_api_access` role or Web Service Access Only flag, read access
  to every table the selected checks query (a `403` names the affected
  checks), the CI/CD API when `atf-run` is selected, and the Node / tool
  versions. A table it cannot read warns with "ask an admin", never fails;
  exit `1` only when a row fails. `init --check` runs it after scaffolding.
  Library: `doctorChecks(options)` returns the rows as `Check`s for
  `runPreflight`.
- **MFA one-time password for basic auth** (experimental) —
  `SNPF_MFA_TOTP_SECRET` (base32 seed) makes every basic-auth request carry
  the current RFC 6238 code appended to the password; `SNPF_MFA_TOTP_DIGITS` /
  `_PERIOD` override the 6-digit / 30 s defaults and `SNPF_MFA_CODE` passes a
  one-off code. A 401 is retried once with the next window's code, a
  Retry-After wait takes a fresh code, and an MFA challenge without a seed
  names `SNPF_MFA_TOTP_SECRET` in the diagnosis. Library: `SnAuth` basic gains
  `mfa` (`SnMfa`). MFA keys in the config file are refused. The wire format is
  not documented by ServiceNow and is still to be confirmed on an instance.
- **`init`** — `servicenow-preflight init` scaffolds `preflight.config.json`
  (with `$schema`), an optional one-instance registry (`--multi`), a GitHub /
  GitLab / Azure pipeline (`--ci`) and `.gitignore` entries, and prints the
  credential variable names to set (`--auth`). It prompts on a terminal unless
  `--yes`, never writes `.env`, and refuses to overwrite a file without
  `--force` (exit `2`).
- **GitHub Action, GitLab and Azure templates** — the repo is now a composite
  action (`uses: IvanBBaev/servicenow-preflight@vX.Y.Z`): it runs the CLI
  matching its tag, uploads SARIF, writes the step summary and exposes
  `ok`/`pass`/`warn`/`fail`/`sarif-file`/`report-json` outputs; credentials
  stay in `env:`. `ci/gitlab/` and `ci/azure/` ship ready-made job / step
  templates with JUnit reporting. An `action-selftest` workflow runs the action
  against a committed, credential-free replay sample
  (`npm run record:sample` refreshes it).
- **Typed check options and `config schema` / `validate` / `migrate`** —
  checks declare their options with a small schema DSL, from which the CLI
  derives a JSON Schema for the config file
  (`schemas/preflight.config.v1.json`, exported and on the docs site).
  `config validate` lists every problem with a dotted path and a did-you-mean
  hint (exit `2`); `config migrate` moves shared `options` into per-check
  `checks` blocks (diff by default, `--write` to apply, JSON only). A `run`
  only warns about config problems on stderr. Library: `Check.optionsSchema`.
  See README "Validating the config".
- **Explained 401/403 failures** — a refused request now lists its likely
  causes for the auth method in use (wrong or locked basic credentials, a
  basic-auth restriction, MFA, an expired static bearer, an OAuth registry or
  grant problem, a missing ACL/role on the named table). The hints appear in
  the `connectivity-auth` row message and under a `sync`/`drift` error, and
  are built without any credential. Library: `SnAuthError.diagnosis`. See
  README "Troubleshooting 401 / 403".
- **`--output` files and the GitHub step summary** — `run --output
<format>=<path>` (repeatable) also writes the report in another format to a
  file, atomically. Inside GitHub Actions a run appends the markdown report
  to the step summary (off with `--no-summary` / `SNPF_SUMMARY=0`) and
  `ok`/`pass`/`warn`/`fail` to the step outputs.
- **`--fail-on warn`** — `run --fail-on warn` (or `SNPF_FAIL_ON`, or the
  `failOn` config key) also exits `1` on a `warn` row that no baseline
  accepted. Rows keep their statuses; only `ok` and the exit code change, and
  the JSON envelope gains `failOn: "warn"` (in `report.v1.json`).
- **Record and replay** — `run --record <dir>` also saves every REST
  response, redacted (fields filtered to the request, secrets and tokens
  removed, host replaced, user and group names pseudonymised unless
  `--record-raw`), and `run --replay <dir>` runs the checks from that
  directory with no network or credentials. A request missing from the
  recording fails its check; the report notes the replay (`replay` on each
  run in `report.v1.json`). Library: `createReplayClient`, `readRecording`,
  `RecordingError` and `PreflightContext.replay`.
- **Diagnostics** — `run --timings` prints per-check time, requests, `429`
  retries and read-cache hits to stderr (`--format json`: an optional
  `timings` object per run, in `report.v1.json`). `run --trace <path>` (or
  `SNPF_TRACE`) writes a local, allowlisted NDJSON trace (`run`, `check` and
  `http` events; mode `0600`; no query values, rows, headers or credentials).
  Library: `createTracer`, `collectTimings`, `formatTimings` and the
  `node:diagnostics_channel` names in `TRACE_CHANNELS`.
- **Concurrent checks** — a run executes up to `--concurrency <n>` checks at
  once (default `4`, or `SNPF_CONCURRENCY`, 1–32); `atf-enablement` and
  `atf-run` are marked `meta.serial` and run alone after the others. The
  report keeps registry order and is identical at any concurrency. Library:
  `runPreflight(ctx, checks, { concurrency })` (default `1`) and
  `LoadedConfig.concurrency`.
- **Read cache** — a run fetches each identical Table API read once and
  shares it between checks, which cuts the full registry's GETs by about 40%
  with an unchanged report. Failed reads are not cached; one check's timeout
  never fails another check waiting on the same read. Opt out with
  `--no-cache` or `SNPF_CACHE=0`. Library: `SnClientConfig.cache` (default
  `false`) and `LoadedConfig.cache`.
- **Request limits** — `--max-inflight <n>` (default `4`, or
  `SNPF_MAX_INFLIGHT`) caps concurrent requests and `--rps <n>` (or
  `SNPF_RPS`) caps the request rate; a `429` pauses every queued request for
  its `Retry-After` window. Library: `SnClientConfig.maxInFlight` / `rps`
  (unset = unlimited) and `LoadedConfig.limits`.
- **Timeouts and cancellation** — `--timeout <dur>` (or
  `SNPF_CHECK_TIMEOUT`) fails a check that runs too long and moves on;
  `--run-timeout <dur>` bounds the whole run; durations accept `ms`. Ctrl-C
  aborts in-flight requests, still prints the partial report and exits `130`.
  Library: `runPreflight(ctx, checks, { signal, timeoutMs, runTimeoutMs })`,
  a per-check `PreflightContext.signal`, `{ signal }` on every `SnClient` call
  (`SnCallOptions`) and `withSignal(client, signal)`. An aborted request
  rejects with `SnNetworkError`, its `cause` the abort reason.
- **`loadConfig(cwd, { env, dotenv })`** — resolve config and credentials
  from an injected environment (default `process.env`) and an optional `.env`
  (`dotenv`, default `true`). The result carries the merged `env`, and
  `createSnClient({ env })` reads proxy variables from it. `skipDotEnv` is
  deprecated in favour of `dotenv: false`.
- **State manifest versioning** — `sync` writes `"version": 1` as the first
  key of `.preflight/state/<env>.state.json` (a one-time extra line on the
  next sync). A manifest without `version` still reads as version 1; any other
  value is refused with exit `2` and "upgrade the tool", so an older CLI never
  silently mis-reads a newer format. `MANIFEST_VERSION` is exported.
- **Record-level findings (`Finding`)** — `CheckResult` gains optional
  `findings` (`id`, `kind`, `message`, `status?`, `location?`) and
  `findingsTruncated`. New exports `findingId` (stable `f1:` fingerprint over
  check, kind, table, sys_id, field and logical id — never the line, record
  name or message), `makeFinding`, `capFindings` and `MAX_FINDINGS` (500).
  `runPreflight` sanitises returned findings and caps them; results without
  findings are unchanged.
- **Synthetic-row `kind`** — `CheckResult.kind` (`"check" | "runner" |
"baseline"`, new `CheckResultKind` export) marks the runner's `preflight`
  guard rows (`"runner"`) and expired-baseline rows (`"baseline"`); check rows
  omit it and a check cannot set it. SARIF results carry it as
  `properties.kind`.
- **Per-check options (`checks` config key)** — `PreflightConfig.checks` was
  declared but never read. Each entry is now shallow-merged over `options`
  for its check only (new `PreflightContext.checkOptions`, honoured by
  `runPreflight`); a non-object value or an unknown check name is a usage
  error (exit 2), and per-check `languages` / `baseLanguage` get the same
  SR-1 load-time query-injection guard as `options`.
- **`deprecated-apis` check** — scope-unavailable and synchronous API calls
  (blocker, no checklist rule): a `Packages.` Java call in an active in-scope
  server script → **fail** (not available in scoped apps); in client
  scripts a synchronous `getXMLWait(` (rule 3.3 spirit), a callback-less
  `g_form.getReference(…)` (rule 4.7) or the server-only `gs.hasRole` →
  **warn**. Messages name the artifact, field and line, never the matched
  text; a security-trimmed script read fails closed. Uses the shared script
  scanner.
- **`log-leftovers` check** — certification rule 4.3 (advisory): active
  in-scope client scripts, UI Scripts, UI Policy scripts and UI Action
  client scripts are scanned for `console.log(` / `console.debug(` /
  `console.dir(` and debug `alert(` calls, and server scripts for
  `gs.print(` / `gs.log(` (unavailable in scoped apps) → **warn** naming the
  artifact, field and line, never the matched text; a security-trimmed
  script read fails closed. Uses the shared script scanner.
- **`notification-conditions` check** — install hygiene (advisory): an
  active `sysevent_email_action` in scope that is sent on update, has no
  event, no condition and no advanced condition fires on every update of
  its table → **warn** naming the Notification and the table (a mail-storm
  and outbound-queue risk, not a security rule). Metadata columns only; the
  advanced-condition script is tested for emptiness and never echoed.
- **`inactive-artifacts` check** — install hygiene (advisory): counts the
  `active = false` Business Rules, Client Scripts, Script Includes, UI
  Actions, UI Policies, Scheduled Jobs and Notifications the app ships in
  scope and **warns** with per-table counts and the first names (dead code
  still lands on every install and shows in the Store review). One metadata
  read per table, `sys_id` and the name column only — no script bodies.
- **`property-privacy` check** — adjacent to rule 1.7 (blocker): every
  active, password-typed `sys_properties` row in scope must be private
  (`is_private`), otherwise its value is exported in update sets and copied
  on clone → **fail**; a property whose name looks like a secret but uses a
  non-password type → **warn**. Only names and types are read, never values.
- **Issue forms and a PR template** — `.github/ISSUE_TEMPLATE/` has forms for
  a bug, a false positive / false negative (asks for the check name, the CLI
  version and the redacted finding) and a check request; blank issues are off
  and the chooser links Discussions and private vulnerability reporting. Every
  form warns against pasting credentials or customer data. A
  `pull_request_template.md` carries the gate / test / CHANGELOG / no-secrets
  checklist.
- **`CODE_OF_CONDUCT.md`** — the Contributor Covenant 2.1, verbatim; conduct
  reports go to the maintainer via GitHub (no e-mail address). Linked from the
  README next to `SECURITY.md` and `CONTRIBUTING.md`.
- **Generated site check catalogue** — `npm run gen:site`
  (`scripts/gen-site.mjs`) writes `site/checks.generated.js` from the
  registry, and the docs board reads it (plus the check count) instead of a hand-kept copy;
  `npm run check` fails when the file is stale. `CheckMeta` gains optional
  `requires` (the board tag) and `summary` (the catalogue blurb).
- **`client-script-safety` check** — rule 2.8 (blocker): fails on `eval(`,
  `new Function(` or `new GlideRecord(` in active in-scope client scripts, UI
  Scripts, UI Policy scripts and UI Action client scripts, and on
  `GlideScopedEvaluator` used with `evaluateScript` on one line in server
  scripts. Comment lines are skipped; messages name the artifact, field and
  line, never the matched text. A security-trimmed read fails.
- **`hardcoded-identifiers` check** — rule 4.5 (advisory): scans active in-scope
  server and client scripts for 32-hex sys_ids and `http(s)://` URLs that are
  not `*.service-now.com` or `localhost`, skipping comments. Findings warn with
  artifact, field and line (never the matched text); a security-trimmed script
  table read fails closed.
- **Shared script scanner** — `scanScripts` (`src/checks/script-scan.ts`) reads
  the script fields of active, in-scope artifacts and tests line patterns
  against every non-comment line (a small state machine skips `//` and
  multi-line `/* … */` comments and ignores markers inside string literals).
  Hits name the artifact, field and line — never the matched text — and are
  capped at 500 per scan; security-trimmed sources are reported so callers can
  fail closed.
- **`list` and `explain` subcommands** — `list [--format pretty|json]` prints
  the check catalogue (one line per check: name, severity, rule, description;
  `test-drift` marked `(drift only)`); `explain <check>` prints a check's rule
  and title, tables, verdicts, flags and remediation. Both run offline with no
  config or credentials. An unknown name is exit 2 with up to three
  suggestions. Exported as `closestNames` and `RULE_TITLES`.
- **Severity policy** — the config key `severity` and the repeatable
  `run --severity <check>=<fail|warn|off>` flag override how a check's non-pass
  result is reported (`fail`/`warn`, with a `[severity: … by policy]` suffix)
  or skip it (`off`). Unknown check names are a usage error (exit 2) before any
  network call; the CLI entry wins over the config entry. Applied before the
  baseline. Exported as `applyPolicy`, `parseSeverityFlag`, `validatePolicy`
  and `policySkips`.
- **Baseline of accepted findings** — `run --write-baseline [path]` records
  every non-pass result in `.preflight/baseline.json` (per registry instance
  `baseline.<env>.json`; `--force` to overwrite), and `run --baseline [path]`
  (or the config key `baseline`) demotes matching findings to `warn`. A changed
  message is flagged `Baselined but CHANGED since …`; an expired entry fails
  again and adds a `baseline` warning row. Exported as `readBaseline`,
  `writeBaseline`, `applyBaseline`, `baselineFromReport` and `baselinePath`.
- **Per-check metadata** — `Check` gains an optional `meta` (`CheckMeta`: the
  certification `rule` id, `severity` blocker/advisory, the `tables` read, a
  `remediation` paragraph and the pass/warn/fail `verdicts` wording), filled on
  all 23 default checks and `test-drift`. New `describeChecks` / `findCheck`
  catalogue helpers. SARIF `rules[]` entries for known checks now carry
  `shortDescription`, `fullDescription` (remediation) and `properties`
  (`rule`, `severity`, `tables`); `formatSarif` takes an optional check list.
- **Markdown reporter** — `--format markdown` renders a pull-request-comment
  table (heading with instance and verdict, bold summary, rows ordered
  fail → warn → pass, more than five passes folded into `<details>`); `--all`
  adds a one-line roll-up and one block per instance. Exported as
  `formatMarkdown` / `formatMarkdownAll`.
- **Markdown remediation hints** — `MarkdownOptions.checks`: when given, fail
  and warn rows whose check has `meta.remediation` get a second line,
  `<br><sub>Fix: …</sub>`, escaped like messages; pass rows never do. The CLI
  passes the checks that ran, so `--format markdown` shows the hints.
- **GitHub annotations** — `--format github` prints one `::error` (fail) or
  `::warning` (warn) workflow command per non-pass check, titled with the check
  and, under `--all`, the instance, followed by the plain summary line; inside a
  GitHub job they become run and PR annotations with no upload step. Exported as
  `formatGitHubAnnotations` / `formatGitHubAnnotationsAll`.

- Three new default-suite checks: `default-set-leakage` (captured work stranded
  in a "Default"-flagged update set for the target scope), `remote-set-preview`
  (every pending retrieved update set on the target is previewed with all
  preview problems resolved; `updateSetId` focuses the gate), and
  `atf-enablement` (ATF test execution is enabled instance-wide, optionally
  requiring an online scheduled client test runner) — the default suite grows
  from seven to ten checks.
- Five Store-certification checks, live-instance versions of the recurring
  reviewer findings: `client-callable-acl` (every active client-callable
  Script Include is gated by an active `execute` ACL), `rest-endpoint-security`
  (scripted REST resources require authentication and enforce ACL
  authorization), `script-field-exposure` (every script-typed column ships
  with an active field write ACL) — all three fail closed on security-trimmed
  reads — plus the advisory `scheduled-job-run-as` (no pinned "Run as") and
  `mobile-menu-hygiene` (no leftover mobile menus/modules) — the default suite
  grows from ten to fifteen checks.
- `table-crud-acl` certification check (rule 1.1, raised in 16 of 19
  releases): every custom table in scope carries active table-level
  create/read/write/delete ACLs. A base-table gap fails; a gap on a table
  that extends another only warns (it inherits the parent's ACLs at
  runtime); security-trimmed reads fail closed — the default suite grows from
  fifteen to sixteen checks.
- `ui-page-acl` certification check (rule 2.2, raised in 13 of 19 releases):
  every custom UI Page in scope is protected by an active `ui_page` read ACL
  named for its endpoint (the URI without `.do`); security-trimmed reads fail
  closed — the default suite grows from sixteen to seventeen checks.
- `ui-action-gating` certification check (rule 2.1, raised in 10 of 19
  releases): every active UI Action in scope has a non-trivial condition or a
  "Requires role" entry in `sys_ui_action_role`; an empty, whitespace or bare
  `true` condition counts as none, and a security-trimmed role read fails
  closed — the default suite grows from seventeen to eighteen checks.
- `table-namespace` certification check (rule 6.1, raised in 8 of 19
  releases): every table in scope is prefixed with the app namespace
  (`<scope>_`), resolved from `sys_scope` so a scope given by sys_id works
  too; the global scope and an unresolvable sys_id only warn, and a
  security-trimmed read fails closed — the default suite grows from eighteen
  to nineteen checks.
- `portal-roles` certification check (rule 2.6, raised in 7 of 19 releases):
  every Service Portal widget and page in scope carries at least one role;
  role-less ones marked `public` are listed separately as reachable without
  login. Advisory — the rule allows deliberate exceptions, so it never fails —
  the default suite grows from nineteen to twenty checks.
- `module-roles` certification check (rule 5.5, raised in 6 of 19 releases):
  every active navigator module in scope is gated by its own roles or, unless
  it sets `override_menu_roles`, by its application menu's roles — the way
  the platform decides visibility; separators are skipped. Advisory — it never
  fails — the default suite grows from twenty-one to twenty-two checks.
- `acl-out-of-scope` certification check (rule 1.6, raised in 7 of 19
  releases): no `record` ACL the scope ships targets a table outside the app
  (its own `sys_db_object` tables or the `<scope>_` namespace). A
  table-level or wildcard ACL (`table`, `table.*`, `*`) fails; a field ACL
  for the app's own namespaced field on an out-of-scope table only warns;
  a security-trimmed ACL read fails closed — the default suite grows from
  twenty to twenty-one checks.
- `script-hygiene` certification check (rule 4.10, raised in 5–8 of 19
  releases): flags Fix Scripts that do nothing (empty, comments only, or an
  empty IIFE) and Script Include names used twice in the scope or shared with
  another scope, where an unqualified call can resolve to the wrong one.
  Advisory — it never fails — the default suite grows from twenty-two to
  twenty-three checks.
- The thirteen certification checks (`clientCallableAcl`,
  `restEndpointSecurity`, `scriptFieldExposure`, `scheduledJobRunAs`,
  `mobileMenuHygiene`, `tableCrudAcl`, `uiPageAcl`, `uiActionGating`,
  `tableNamespace`, `portalRoles`, `aclOutOfScope`, `moduleRoles`,
  `scriptHygiene`) are now exported from the package entry point, like the other
  built-in checks.
- CLI `-v` / `--version` flag.
- Promotion-order gate: `drift <src> <dst>` now enforces the registry's
  `promotesTo` pipeline with a `promotion-order` result — the declared next
  stage passes; skipping a stage fails (warns under the new
  `--allow-stage-skip` flag); a reverse or unrelated pair always fails; no
  registry or no declared pipeline is an advisory warn. `promotionChain` and
  `promotionOrderResult` are exported for programmatic gates.
- Version parity in the promote gate: `sync` now captures the instance's
  platform identity (`glide.buildname`/`glide.war`) and installed apps/plugins
  with versions; `drift` adds `instance-version-parity` (release-family
  mismatch fails, patch skew warns) and `app-version-parity` (missing or
  downgraded apps on the target fail). Manifests from older versions degrade
  to an advisory warning. When `glide.buildname` is absent on both sides the
  parity gate falls back to comparing `glide.war`, and `sync` proves _why_ the
  property is missing (genuinely absent vs security-trimmed) so the drift
  advisory names the actual cause instead of guessing.
- HTTP(S) forward-proxy support via `CONNECT` tunneling on both transports —
  still zero runtime dependencies. Configured with the `proxy`/`noProxy` config
  fields or `SNPF_PROXY`/`SNPF_NO_PROXY` (falling back to standard
  `HTTPS_PROXY`/`https_proxy`/`NO_PROXY`); https-only by design, proxy
  credentials always redacted, mutual TLS composes through the tunnel.
- Validated encoded-query builder (`src/http/query.ts`), exported as public
  API, so custom checks can compose `sysparm_query` filters without raw string
  interpolation.
- CLI flags `--max-age <dur>` (drift staleness) and `--allow-empty` (sync);
  documented exit code `2` for usage errors (bad flags or config).
- CI coverage gate on Node 20 and 22; Dependabot for npm and GitHub Actions.
- Release runbook (`docs/RELEASING.md`) and OIDC provenance publishing.

### Changed

- **The release publishes exactly the tarball it tested** (RR-15, OPS-17).
  `release.yml` runs the gate as its own step, packs the tarball once, smokes
  that file (`scripts/pack-smoke.mjs` takes `--tarball <file>`), publishes
  that file with `npm publish <file>` and uploads it as the `npm-tarball`
  artifact. Before, `npm publish` ran the gate as `prepublishOnly` and then
  packed a second time, so the published bytes were not the bytes the pack
  smoke had installed. The `github-release` job also refuses a registry
  tarball whose integrity differs from the tested one. The npm token stays
  until npm Trusted Publishing is configured.
- **BREAKING: the package is now `holdshort`** (RR-N1, OD-1) — "Holdshort —
  preflight checks for ServiceNow". Install `holdshort` instead of
  `servicenow-preflight` and import from `holdshort` (and `holdshort/checks`,
  `/http`, `/report`, `/state`, `/testing`, `/internal`, `/schemas/*`). A new
  `holdshort` bin ships; the `servicenow-preflight` and `snpf` bins stay
  through 1.x, and the `SNPF_*` variables keep their names. The tool name in
  reports changes with it: JSON `tool.name` (the report schema's `const`), the
  SARIF driver, the JUnit suite and class names and the Markdown heading now
  say `holdshort`, so GitHub code scanning treats the first upload under the
  new name as a new tool. The Action's `name` and its default
  `sarif-category` are `holdshort`, it runs `holdshort@<version>` (an explicit
  `version: 0.5.0` input no longer resolves), and the GitLab job, the Azure
  step, test-run and artifact names, `init`'s generated pipelines, CLI
  messages and help text follow. Unchanged: the GitHub repository and Pages
  URLs (so the schema `$id`s), the CI template file names and the
  `bin/servicenow-preflight.cjs` launcher path. Recordings made before the
  rename (tool name `servicenow-preflight`) still replay. The deprecated
  `servicenow-preflight` alias package is an owner step at release time;
  `docs/RELEASING.md` has the plan.
- **CI covers Node 24, Windows and macOS** (RR-41, OPS-23 / CUS-7) — the
  Linux gate adds Node 24 to its matrix (`build (22.12)`, `build (22)`,
  `build (24)`), and a new `smoke` job runs `npm ci`, the test suite
  (which builds first) and the pack smoke on `windows-latest` and
  `macos-latest` with Node 22; lint and format stay on the Linux gate. The
  root `test`, `test:coverage` and `verify` scripts find the suites with
  a quoted `node --test` glob instead of a POSIX `$(find …)`, so they run
  under cmd.exe. Tests that assert POSIX file modes skip only that assertion
  on Windows; the SIGINT exit-130 tests and the tests that run the release
  workflow's bash steps skip there. The README gains a "Requirements"
  section naming the tested platforms. Branch protection can require
  `build (24)`, `smoke (windows-latest)` and `smoke (macos-latest)` once
  they have run green.

- **The release workflow never moves `latest` backwards** (RR-17, OPS-16) —
  before publishing a release (a version with no prerelease part), a new
  `release.yml` step reads the package's `latest` dist-tag from the registry
  and refuses the version unless it is newer; it also stops when the read
  fails. A prerelease still goes to `next` and skips the check.
  `docs/RELEASING.md` documents the dist-tag policy and the
  `1.0.0-rc.N` → `1.0.0` release-candidate train.

- **BREAKING: Node.js >= 22.12 is required** (RR-18, OD-8 / OPS-16) —
  `engines.node` moves from `>=20` to `>=22.12`. The launcher refuses an
  older runtime (Node 20, and 22.0–22.11) with exit `3` and names the floor;
  `doctor`'s runtime row warns below it. CI tests the floor exactly
  (`22.12`) and the current 22 instead of 20 and 22. Branch protection must require `build (22.12)` and
  `build (22)` instead of `build (20)` and `build (22)`.
- **The GitLab and Azure templates pin the CLI version** (RR-18, OPS-27 /
  SEC-8 / CUS-6) — `SNPF_VERSION` (GitLab) and the `version` parameter
  (Azure) default to the exact release the template ships with instead of
  `latest`. `scripts/sync-version.mjs` stamps them; it runs as the npm
  `version` lifecycle script (so `npm version` commits them pinned), in the
  release dry run after its `--ignore-scripts` bump, and as
  `sync:version -- --check` in `npm run check`, which fails on drift.
- **npx resolves the CLI from an explicit registry** (RR-18, SEC-8) — the
  action (new `registry` input) and both templates (`SNPF_NPM_REGISTRY` /
  `registry`) pass `--registry=https://registry.npmjs.org/`, so a `.npmrc` in
  the checked-out repo cannot redirect the package that runs with the
  instance credentials. Set it to your mirror if you proxy npm. The README
  shows a pinned `npx servicenow-preflight@X.Y.Z` CI step and how to add an
  integrity check (dev dependency + lockfile + `npm audit signatures`).

- **Repository files cannot redirect env credentials** (RR-27, SEC-3;
  **breaking** for a config file or registry whose instance URL disagrees with
  `SNPF_INSTANCE`, and for CI runs that took the instance or proxy from
  `.env`) — with any auth method or mTLS configured:
  - an env `SNPF_INSTANCE` / `SNPF_<PREFIX>_INSTANCE` whose origin differs
    from the config file's `instanceUrl` now exits `2` before any request
    (it used to warn and send the credentials to the file's URL), unless
    `SNPF_PRECEDENCE=env` lets the environment win. The error names both
    origins, never a credential. Without credentials the 1.x warning stays;
  - a registry instance whose `url` differs from a set
    `SNPF_<PREFIX>_INSTANCE` exits `2` (`run`, `--all`, `doctor`, `sync`);
  - under CI, `.env` can no longer set `SNPF_[<PREFIX>_]INSTANCE`,
    `_OAUTH_TOKEN_URL`, `_PROXY`, `_NO_PROXY`, `_MTLS_CA`, `_PRECEDENCE`,
    `_ALLOWED_HOSTS`, `_ALLOW_INSECURE_HTTP`, `HTTPS_PROXY` or `NO_PROXY`;
    they are ignored with one warning naming the keys. Credentials may still
    come from `.env`;
  - the new `SNPF_ALLOWED_HOSTS` (or `SNPF_<PREFIX>_ALLOWED_HOSTS`) host
    allowlist (`*.service-now.com,dev.example.com:8443`) refuses an instance
    or `SNPF_OAUTH_TOKEN_URL` host outside it before any request; a malformed
    list exits `2`. `LoadedConfig.allowedHosts` carries the parsed list.

- **`sync` refuses `--fail-on` and `--output`** (RR-13, ARC-5; **breaking**
  for a command line that passed them) — `sync` writes a manifest, not a
  report, and used to drop both flags silently. It now exits `2` with a usage
  error before any request. The GitHub Action and the CI templates always pass
  `--fail-on` / `--output`, so they support `run` and `drift`, not `sync`.

- **Unknown check names in the selection are a usage error** (RR-11b, DEV-9;
  **breaking** for a misspelled name) — `--only` / `--skip` (on `run` and
  `doctor`) and the config file's `select.only` / `select.skip` naming a
  check that does not exist now exit `2` with the nearest names and a pointer
  to `servicenow-preflight list`, instead of silently dropping the intended
  gate. The severity policy, per-check `checks` options and the selection
  share one known-name set, so `--severity test-drift=off` is accepted like
  `checks: { "test-drift": … }`. The library's `selectChecks` still ignores
  unknown names.

- **A pending ATF suite fails the run** (RR-6; **breaking** for runs whose
  suites outlast the poll budget) — `atf-run` reports a configured suite that
  is still pending after the CI/CD poll budget (`cicdMaxPolls` ×
  `cicdPollIntervalMs`, default 450 × 2 s ≈ 15 min) as `fail` instead of
  `warn`, since nothing was verified; the message quotes the client's real
  budget (the new `SnCicd.pollBudget`, typed `CicdPollBudget`; the default when
  a custom client reports none). The new
  `atf-run` option `atfPending: "warn"` restores the old behaviour for teams
  that accept async suites (`"fail"` is the default). A red suite still fails
  regardless of the option.

- **Unknown `SNPF_AUTH` is a config error** (RR-5; **breaking** for a
  misspelled selector) — a value that names no auth method now exits `2` with
  the list of valid values instead of being silently ignored (which, with
  RR-4, meant no credentials). The selector is trimmed and case-insensitive;
  `bearer` (the `init --auth` name) and `oauth` are aliases of `token`.
  `SNPF_AUTH=mtls` gets a hint that mutual TLS is configured through
  `SNPF_MTLS_CERT` / `SNPF_MTLS_KEY` instead.

- **Missing or partial credentials fail closed** (RR-4; **breaking** for CI
  runs without credentials) — a half-set credential pair is a config error
  (exit `2`) naming the missing variable, never values: `SNPF_USER` without
  `SNPF_PASS` (or the reverse), an OAuth client id without its secret (or the
  reverse), a refresh token or JWT key without the OAuth client, a known
  `SNPF_AUTH` kind whose inputs are incomplete, and `SNPF_MTLS_CERT` without
  `SNPF_MTLS_KEY` (or the reverse). `resolveAuthFromEnv` / `resolveTlsFromEnv`
  throw `UsageError` for these instead of returning `undefined`. When `CI` is
  set (anything but empty, `0` or `false`), a `run` or `sync` against an
  instance with no credentials at all is exit `2` instead of an all-warn green
  run, so a renamed or expired CI secret fails the gate; `--allow-no-auth`
  opts out for an anonymous instance. Locally the run still proceeds and the
  checks warn; `--replay` needs no credentials.

- **Read failures are an `error` status** (RR-3, OD-12; **breaking** for
  library consumers of `CheckStatus` and `summary`) — an HTTP 4xx/5xx, network
  or auth failure while a check reads the instance (and such an error thrown
  out of a check into the runner) is now an `error` row instead of a `fail`.
  It fails the run (exit `1`, `ok: false`), is counted in a new
  `summary.error` bucket, and is never demoted: a baseline neither records nor
  matches it and a severity policy leaves it alone, so a baselined finding
  whose read later returns 403 no longer reads as accepted. JUnit renders it
  as `<error>` with an `errors=` count, SARIF at level `error`, markdown with
  🛑 sorted first, text with `E`, the action gains an `error` output and the
  trace carries the status and bucket. Unexpected errors (an unparsable
  response, a bad encoded query, a crash) stay `fail`. A missing table — HTTP
  404, or the Table API's HTTP 400 "Invalid table" — is not a read failure:
  the check is skipped with a `warn` that says the providing plugin is likely
  not installed, so an instance without an optional plugin does not go red.

- **Script scanner lexer** (behaviour narrowing) — the pattern checks now
  lex each script field into a code view (comments blanked, string, template
  and regex bodies replaced by spaces), a string view (only string and
  template bodies) and a raw view (comments blanked only), with line and
  column positions kept. Regex literals and template `${…}` expressions are
  recognised. `client-script-safety`, `log-leftovers` and `deprecated-apis`
  match the code view, so text inside a string or regex literal (for example
  `"console.log("`) is no longer a hit; `hardcoded-identifiers` matches
  sys_ids and URLs only inside string and template literals. Verdicts can
  only move toward fewer false positives. Internal: `ScanPattern.view`,
  `ScanResult.truncated` and `lexLines`; `codeLines` returns the raw view.
- **Tiered library exports** (breaking, pre-1.0) — the package root shrinks
  from ≈210 symbols to a curated core of 37 (`runPreflight`, `selectChecks`,
  `defaultChecks`, `createSnClient`, `withSignal`, the `SnError` family,
  `makeFinding`, `findingId`, `loadConfig`, `UsageError`, `describeChecks`,
  `findCheck` and the core types). Everything else moves to subpaths:
  `servicenow-preflight/checks` (bundled checks, findings helpers, `doctorChecks`,
  policy, incremental selection), `/http` (client, query helpers, env auth/TLS
  resolution), `/report` (envelope, formatters, baseline, tracing), `/state`
  (registry, manifests, sync, drift), `/testing` (fake and replay clients,
  recordings) and `/internal` (`closestNames`, `RULE_TITLES`,
  `parseSeverityFlag`, `slugify`, `tablesOf`, `tableOfUpdateName`,
  `namespacedEnv`; no semver promise). The deprecated `Auth` type alias is
  removed; use `PreflightAuth`. A snapshot test
  (`test/fixtures/public-api.txt`) pins every export per entry point.

- **Gate hardening (contributors).** `npm run build` compiles into a private
  `.build-<pid>-…` directory and swaps it in with renames, so a concurrent test
  or second build never sees a missing `build/`. `npm run check` now ends with
  a pack-and-install smoke (`npm run smoke:pack`): the tarball `npm pack`
  produces is installed offline into a fresh consumer, which imports the
  library and its schema subpaths and runs both bins. Coverage floors rise to
  the measured value minus one point. HTTP client tests assert the waits they
  request on an injected clock instead of elapsed wall-clock time.

- **Exit code `3` for runtime errors** (breaking, pre-1.0) — an error that
  escapes a command without being a usage or config error (a network or HTTP
  failure outside the checks, e.g. during `sync`; an unreadable or unwritable
  file; a crash) now exits `3` instead of `1`, so CI can tell "the tool could
  not run" from "a check failed" (`1`). Failures inside a check are still
  `fail` rows (exit `1`). An unreadable `SNPF_*` `@file` value is now a config
  error (exit `2`). The GitHub Action exposes the code as the `exit-code`
  output; HELP and README document `3`.

- **Certification rule mapping** — `deprecated-apis` now declares rule 4.7
  (callback-less `g_form.getReference()`) and `inactive-artifacts` rule 6.6
  (dead metadata removed before packaging), so `list`, `explain` and SARIF
  rule properties show them; 19 checks now carry a rule id.

- **`.env` no longer mutates `process.env`** — `.env` values merge into a
  private copy, so library embedders that load several configs in one process
  no longer leak credentials between them. Code that read a `.env` value back
  from `process.env` after `loadConfig` should read `loaded.env` instead. The
  CLI behaves as before, including `HTTPS_PROXY` / `NO_PROXY` set in `.env`.
- **State manifest errors exit 2** — a malformed state manifest (invalid
  JSON, not an object, an element without an `id`, or one that declares a
  different instance) and a `drift` side that was never synced are now usage
  errors (exit `2`) instead of exit `1`, so CI can tell a broken checkout apart
  from a blocked release. A check failure still exits `1`.
- **`--format json` prints a versioned envelope** —
  `{ schemaVersion: 1, tool: { name, version }, generatedAt, ok, runs: [{ instance?, url?, report }] }`
  for single-instance, `--all` and `drift` runs alike, replacing the bare
  `PreflightReport` and the `--all` `{ ok, instances }` object. Single-instance
  runs now keep the registry instance name; `url` is the instance origin only.
  Read a single report with `.runs[0].report`. New JSON Schemas
  `schemas/report.v1.json` and `schemas/finding.v1.json` (draft 2020-12),
  generated from the types by `npm run gen:schema`, shipped and exported by the
  package, published on the docs site and drift-checked by `npm run check`. New
  library exports `toEnvelope`, `formatJson` and `REPORT_SCHEMA_VERSION`.
- Check names `preflight`, `baseline` and any `preflight:` prefix are now
  reserved: `runPreflight` rejects a check set that uses one with a single
  failing `preflight` row, like duplicate names.

- The registry now validates `promotesTo` at load time: an undeclared target,
  a self-reference, a non-string value or a cycle is a usage error (exit 2)
  for every command, since `drift` now relies on those edges.
- **Behaviour change:** an explicit `--registry <path>` that names a directory
  (or anything else that is not a regular file) is now a usage error — exit 2,
  `RegistryNotFoundError`, "is not a regular file (named by --registry)" — for
  `run`, `sync` and `drift`. It previously surfaced as a raw `EISDIR` read
  error with exit 1; scripts that keyed on exit 1 for this case must expect 2.
- README restructured quickstart-first; documentation site data refreshed.
- The published package now ships source maps and an `exports`-map default plus
  a `./package.json` subpath.
- All GitHub Actions are pinned to full commit SHAs; the release workflow gained
  a tag-ancestry guard and a `release` environment.

### Removed

- **Tessera is off the release train** (RR-B1, owner decision OD-2: Tessera
  is frozen) — the package no longer declares the `tess` and `tessera-mcp`
  bins, no longer stages the `@tessera/*` runtime into `build/tessera/`
  (`prepack` and `scripts/stage-tessera.mjs` are gone, with the SDIST smoke
  scripts `smoke:sdist` / `smoke:sdist:container`), and the release workflow
  no longer installs, gates or packs `tessera/`. The tarball is the preflight
  CLI and library only, with no vendored third-party code; the pack smoke
  fails a tarball that ships any Tessera file or declares any bin other than
  `snpf` and `servicenow-preflight`. The 0.x refusal stays: `main` is still
  the 1.0.0 train. **Migration:** no published version ever shipped Tessera
  (0.5.0 did not), so installs from npm need no change. If you ran `tess` or
  `tessera-mcp` from a packed `main` build, run them from the frozen
  workspace instead: `cd tessera && npm ci && npm run build`, then
  `node packages/cli/bin/tess.mjs` or `node packages/mcp/bin/tessera-mcp.mjs`.
  The workspace is planned to move to its own repository.
- **The Tessera workspace moved out of this repository** (RR-N2) — `tessera/`
  now lives, with its history, in a separate private repository, so this
  repository holds only the preflight CLI and library. Its CI workflow
  (`tessera.yml`), its Dependabot entry, its build-lock ignore rules and its
  lint / format exclusions are gone, and CONTRIBUTING describes a single gate
  (`npm run check`). The pack smoke still fails a tarball that ships any
  Tessera file. Nothing published changes. **Migration:** a `cd tessera`
  command no longer works in a checkout of `main`.

### Fixed

- **Docs match the CLI after the rename** (RC-2) — the CLI reference lists
  `demo`, `init`, `doctor` and `help`, and quotes the replay-miss message the
  CLI actually prints; examples use `holdshort` rather than the `snpf` alias;
  the action's comment names `SNPF_OAUTH_CLIENT_ID` (there is no
  `SNPF_CLIENT_ID`); the JSON example no longer shows a `0.5.0` holdshort; the
  site counts an `error` row as failing the run. New tests fail when the docs
  name a flag or `SNPF_*` variable the CLI does not have, or show an example
  under an alias.
- A mistyped command that resolves to no instance (`holdshort dmeo`, `holdshort lst`) now ends its error with `Did you mean: demo?`, both with no registry and with a registry that lacks the name. Short words get a suggestion only for one edit or swapped letters, so an instance name such as `dev` gets none.
- The global `--help` names both installed aliases, `snpf` and `servicenow-preflight`.
- The release workflow no longer refuses the first stable release of a package that is not on npm yet: the `latest` dist-tag guard treats the registry's E404 as a first publish. Any other failed registry read still stops the release.
- Per-command `--help` examples and the global help examples use `holdshort` rather than the `snpf` alias (RC-8). The pipelines `init --ci github|azure` writes now say the commented PR trigger runs with the credentials mapped in `env:` below it (they said "above").
- **A trace file that is a symbolic link is refused on Windows too** (CFG-1).
  Windows has no `O_NOFOLLOW`, so `--trace` / `SNPF_TRACE` followed a link
  there; the path is now checked first and a link is exit `2`, as on POSIX.
  The repository checks out with LF line endings on every platform
  (`.gitattributes`), so the generated-file and snapshot checks hold on a
  Windows checkout, and the Windows smoke job is green.
- **The DEL-11 linearity test no longer flakes on a loaded host** (DEL-11).
  It asserted a fixed 1 s CPU budget per scan, which a busy machine could
  exceed. It now scans each adversarial line at two sizes (the least CPU time
  of three runs each) and requires 4x the input to cost under 8x the CPU:
  about 4x when linear, about 16x for the old quadratic alternation. A
  10 s cap still catches a scan that hangs. Against the old regex the test
  fails (15.5x).

- **`--record` no longer refuses scripted REST operations** (RR-71, SEC-9).
  The recorder's post-redaction secret guard read the boolean field
  `requires_acl_authorization` as an authorization value, so every
  `sys_ws_operation` response, and with it every recording of an instance
  with a scripted REST API in scope, was refused. A bare `true` / `false`
  under a secret-looking name (quoted, or an unquoted `name=value`) is no
  longer treated as a secret, in the guard and in free-text redaction alike.
  Every other value under such a name, `Authorization` headers, bearer tokens,
  JWTs and vendor token shapes are still redacted or refused.

- **First-run CLI messages point to a step that works** (RR-42, DX-10…DX-15).
  `drift`, `sync`, `run <env>`, `doctor <env>` and `--all` without a registry
  now name the command that creates one
  (`servicenow-preflight init --multi --instance <url>`) instead of a loop
  (`drift` used to suggest only a `sync`, which also needs a registry). A first word
  close to a subcommand (`docter`, `expain`) is reported as
  `Unknown command "docter". Did you mean: doctor?` instead of an instance
  lookup; a registry instance of that name still wins, and short words
  (`dev`, `test`, `int`) only match a command they are a prefix of. An unknown
  option suggests the closest known one (`--formt` → `--format`). A replay
  run that asks for a request the recording lacks now says
  `Replay miss: the recording in <dir> has no response for GET …` with the
  re-record command, instead of "Could not reach the instance"; the check
  still fails closed. A bare `--timeout 30` (also `--run-timeout`,
  `SNPF_CHECK_TIMEOUT`) shows `30s, 2m` examples and says the unit is
  required, where it used to show `7d, 24h`. `init` writes the published
  `$schema` URL (`https://ivanbbaev.github.io/servicenow-preflight/schemas/preflight.config.v1.json`)
  rather than a `./node_modules/…` path that does not exist under `npx`, and
  without a scope its "Next:" steps say where to set one.

- **`secret-in-scripts` no longer fails on placeholders, labels and test
  values** (RR-25, SA-2). Any non-empty literal assigned to a secret-named key
  failed the blocker rule 1.7, so `{ password: 'Enter your password' }`,
  `{ token: 'Bearer ' + tok }`, `credential = 'basic_auth'` and
  `password = "changeme"` failed like a real secret. Every pattern except
  `known-token-shape` now reads the assigned literal (in memory only; it is
  still never shown) and drops the hit when the value is plainly not a
  secret: shorter than 4 characters; ending in white space (a prefix);
  prose (two or more plain words, such as a UI label); an auth-type or field
  type name (`basic_auth`, `oauth2`, `password2`, `none`, …); the key name
  itself (`"Password"`, `"API key"`); a mask or one repeated character
  (`********`, `xxxxxxxx`); template syntax (`<…>`, `{{…}}`, `${…}`, `$(…)`,
  `%…%`, `[…]`, `$UPPER_CASE`); a placeholder (`changeme`, `your_…`,
  `placeholder`, `redacted`, `dummy`, `example`, `sample`, `xxxx`, `todo`,
  …) or test value (`test`, `test123`, `foo`, `demo_password`,
  `fake-token`); or a dotted property name (`x_acme.api_key`). The gate
  applies to `key-assign`, `quoted-key-assign`, `secret-setter` and
  `basic-auth-header` (password argument), in code and in comments, and to
  the credential part of `auth-header-value`. Well-known token shapes are
  never suppressed, whatever surrounds them. `ScanPattern.accept` now also
  receives the match's line (`index`, `text`, `code`, `raw` views).
  Behaviour change: such scripts now pass rule 1.7; values that look real
  (`hunter2`, `Summer2024!`, base64, hex keys, passphrases with digits or
  symbols) still fail. Not done: the SA-2 confidence tiers (`high` / `medium`
  per pattern, owner decision SA-D2) — every remaining hit still fails.
- **`secret-in-scripts` scans inactive records and comments** (RR-24, SN-17,
  SA-1). The scan read only `active=true` rows and blanked comments, so a
  disabled Business Rule holding a token or a `// var pwd = "…"` left after
  debugging passed rule 1.7 — yet both ship in the application, the update
  set and the Store package. The check now reads every in-scope row (the
  `active` filter is dropped and `active` is read to label the hit) and runs
  `key-assign`, `quoted-key-assign` and `known-token-shape` over comment
  text too. Messages and finding messages say `inactive record` and/or
  `in a comment` where it applies; the matched text is still never shown.
  Other script checks keep the active-only, comment-blind scan
  (`scanScripts` gains an opt-in `includeInactive` option and a `comment`
  view). Recall additions: `setBasicAuth` now flags a literal **second**
  (password) argument instead of a literal first one, so
  `setBasicAuth("svc", gs.getProperty("x"))` passes; a new `secret-setter`
  pattern flags `setValue` / `setDisplayValue` / `setProperty` with a quoted
  secret-named key and a literal value; `known-token-shape` adds GitHub
  fine-grained (`github_pat_`), GitLab (`glpat-`), Slack app (`xapp-`),
  Google API (`AIza…`), Stripe live (`sk_live_`) keys and Azure
  `AccountKey=`. Behaviour changes: scopes with secrets in inactive records,
  comments, `setBasicAuth(user, "…")` or `setValue("password", "…")` now
  fail; `setBasicAuth("literal-user", variable)` no longer does; the read
  returns inactive rows too (more rows on scopes with many disabled
  scripts). Owner decision (conservative default): hits in inactive records
  and comments **fail** like any other hit, as SN-17 accepts — the RR-24
  "lower severity" wording (warn for inactive/comment-only hits) is left
  for the owner to choose. Not done: a secret value on the line after its
  key (`password =\n "…"`) is still missed.
- **`client-script-safety` catches the two-line scoped evaluator and string
  timers** (RR-23, SA-4). The `scoped-evaluator` rule needed
  `GlideScopedEvaluator` and `evaluateScript` on the same line, so the
  canonical form (`var ev = new GlideScopedEvaluator();` then
  `ev.evaluateScript(…)` on the next line) never hit. It now flags the
  `evaluateScript` line of any script whose code names
  `GlideScopedEvaluator` anywhere (comments and strings do not count); the
  finding points at the call line. On the client, a string first argument to
  `setTimeout` / `setInterval` and `window.eval(…)` are now `eval` findings,
  while member calls such as AngularJS `scope.$eval(…)` or `obj.eval(…)` no
  longer are. Behaviour changes: scripts that passed may now fail on these
  forms, and a `$eval` false positive disappears. Script scan patterns gain
  an optional body-level precondition (`bodyRequires`).
- **UI action client code is read from the real columns** (RR-22, SN-16).
  The script scans requested `sys_ui_action.client_script`, which is not a
  column: the Table API dropped it, so browser code in UI actions was never
  scanned and every active UI action could surface as "not returned".
  Now a UI action's `script` is client code when `client=true` and server
  code otherwise (`client!=true^ORclientISEMPTY`), and the workspace
  `client_script_v2` is always client code. Behaviour changes:
  `client-script-safety`, `log-leftovers` and `deprecated-apis` apply the
  client patterns to `client=true` scripts and no longer apply the server
  patterns to them; `secret-in-scripts` and `hardcoded-identifiers` scan
  `script` and `client_script_v2`. Findings name the field as `script` or
  `client_script_v2`. A UI action read that does not return `client` is
  reported as not fully scanned (`warn`) instead of being routed blindly.
- **`scoped-app-deps` sees disabled and string-flagged plugins** (RR-20;
  SN-13). `sys_plugins` is no longer read with `active=true`. A required
  plugin that is installed but disabled now fails as **inactive** instead of
  "not installed". The `active` flag is classified client-side and accepts
  both `true` and the string choice `active` (`false` / `inactive` are
  inactive; empty or absent still means active, CC-44). If the column is a
  string choice, the old filter matched no rows and every required plugin
  failed as missing. That no longer happens. All three dependency reads
  (`sys_plugins`, `sys_store_app`, `sys_app`) now request only the columns
  the lookup uses (`sysparm_fields`).

- **`update-set-state` no longer reads `base_update_set` as "merged"** (RR-21,
  SN-14). The platform fills `base_update_set` on every member of an
  update-set batch with the batch's top-level set (the top set references
  itself); "Merge Update Sets" never sets it. Every healthy batch therefore
  warned "includes a merged/base update set". The check now treats an in-batch
  base as ordinary parentage and passes it. It warns only when a set's base
  points outside the walked batch: the target is a member of a larger batch,
  or it references a foreign set. **Behaviour change:** the finding kind
  `merged` is replaced by `foreign-base`, so baselines that suppressed the
  old finding no longer match.

- **`i18n-completeness` reads `sys_translated` by its real columns** (RR-19;
  SN-12). The check keyed `sys_translated` rows on `tablename`, `documentkey`
  and `fieldname`, which that table does not have, so every row collapsed into
  one empty key and a missing translation there was never reported. Rows are
  now keyed on `name`, `element` and `value` (checked against
  `sys_dictionary` on a live instance). A gap is reported as
  `lang:<code>/sys_translated/<name>/<element>/<value>`. Scopes with
  `sys_translated` rows can now fail where they passed before.

- **Drift/sync accuracy** (RR-65; ST-12…ST-14, ST-18, ST-25…ST-29, CFG-19).
  Manifest changes — the format stays `version: 1`, and older builds read the
  new files (they ignore, and drop on rewrite, the additive `aliases` field):
  - Logical-id slugs keep letters, marks and digits of every script (NFKC,
    lowercased). ASCII names slug as before, but a name with non-ASCII
    letters now gets a new id on its next fresh pull (`Café` → `café`, not
    `caf`; a Cyrillic name no longer collapses to `unnamed`). Committed ids
    are kept by the merge; the new id is recorded as an alias.
  - Tests or suites in one scope whose names slug alike now get their
    `sys_id` prefix appended (`login-1a2b3c4d`) instead of failing the sync.
    A collision that only appears after the merge is still refused.
  - A test the merge matches under a different fresh id (a rename) keeps its
    committed id and records the fresh one in a new, sorted `aliases` list.
    A malformed `aliases` value is exit `2` on load.
  - `lastRun.at` is stored as ISO UTC (`2026-06-30T08:15:00Z`) instead of the
    raw instance datetime.
  - Every sync stamps `syncedAt` (the current time when no `now` is given),
    and `mergeManifest` never inherits the committed `syncedAt`.
  - Arrays and app lists serialise in code-unit order, not host-locale order,
    so a manifest is byte-identical across machines. App scopes are deduped
    case-insensitively on sync.
  - `sync` holds an exclusive `<manifest>.lock` file for the whole
    load → merge → write. A second concurrent sync of the same instance is
    exit `2` and names the lock. A lock left by a killed process must be
    deleted by hand. The library helper is `withManifestLock`.

  Drift changes — some compares that passed or warned before now fail:
  - Instance parity compares the release family case- and
    whitespace-insensitively (`Yokohama` = `yokohama `). When both
    `glide.war` values parse, it orders the build as a (family, patch,
    hotfix) tuple: a target on an older patch or hotfix **fails**
    (`patch-behind`), and a newer one still warns. The `glide.war`-only
    fallback does the same.
  - A `syncedAt` without a time zone (e.g. `2026-11-20 11:59:00`) is
    unreadable, not host-local time: freshness warns, and fails under
    `--max-age`.
  - A rename alias matches: a source test is not missing when the target
    carries it under one of its aliases, and the target test is not extra.
  - A new `source-test-runs` row judges the source's recorded last runs
    (`sync --with-last-run`). A last run that did not pass, or no run while
    others have one, warns. The new `drift --require-passing-runs` flag
    (`requirePassingRuns` on `runDrift`) makes it fail, and also fails when
    no runs are recorded at all. Manifests without runs get no row.
  - App ids compare case-insensitively. A manifest recording one app id twice
    (case-folded) fails app parity instead of comparing an arbitrary one.
  - Versions compare exactly at any size (BigInt segments, no rounding
    above 2^53), accept a leading `v`, and order a semver pre-release below
    its release (`1.2.3-rc.1` < `1.2.3`); a `+build` suffix is ignored.
  - Drift report lists sort in code-unit order.
  - API: `compareFamilies` now returns `number | null`, and `null` when
    either side is not a known family; it also accepts a `glide-` prefix and
    any case. The `platform-release` check fails closed on an unknown
    `minRelease`. New exports: `lastRunResults`, `SOURCE_RUNS_CHECK`,
    `LastRunOptions`, `withManifestLock`, `ManifestLockOptions`.

- **`init` safety: CI trigger and pin, transactional apply, symlinks** (RR-64,
  CFG-8, CFG-9).
  - **Security:** the generated GitHub workflow no longer runs on
    `pull_request` — it runs on `workflow_dispatch` and on pushes to `main`.
    The job holds the instance credentials, and a pull request from the same
    repository could edit the config or `.env` the run reads. The
    `pull_request` trigger is a comment to enable when every PR author is
    trusted. The Azure pipeline likewise moves from `pr: [main]` to
    `trigger: main` with `pr: none`. Pipelines already scaffolded are not
    touched; review their triggers.
  - The CI file always pins this build's release (`@vX.Y.Z`, the GitLab
    include tag, the `npx` version). A build without a release version (for
    example `unknown` in a git checkout) now refuses `--ci github|gitlab|azure`
    with exit `2` instead of pinning `@main` / `latest`.
  - Every target is checked before anything is written, without following
    links: a symlink anywhere on a target's path (a dangling one included) is
    refused even with `--force`, so a symlinked shared `.gitignore` is no
    longer replaced by a regular file and nothing is written through a link.
    A file where a directory must go (`.github` as a file) or a directory
    where a file must go is refused up front with nothing written, where it
    used to fail with `ENOTDIR` and leave half a scaffold.
  - A write that still fails rolls back: overwritten files get their old
    content back, new files and the directories `init` created are removed.

- **Exit codes and output hygiene of the CLI** (RR-63, CLI-7, CLI-10,
  CLI-11, CLI-12, CLI-14, CLI-15, CLI-16, CLI-18) — **exit-code changes:**
  - An `--output` path that cannot be written (a directory, a missing or
    non-directory parent, no write access) is exit `2` **before** the run;
    `run` and `drift` used to run first and then crash with exit `3`. A
    malformed `SNPF_SUMMARY` is also exit `2` before the run, not a crash
    after the report.
  - A report sink that fails after the run (an `--output` file, the GitHub
    step summary) prints `could not write <sink>: …` and the exit code
    becomes `max(verdict, 3)`; the other sinks are still written, and
    `GITHUB_OUTPUT` is written before the step summary, so the `ok` output
    survives a failing summary.
  - A reader that closes stdout early (`| head`) no longer crashes with
    `EPIPE` and exit `1`: the run keeps its verdict's exit code. Any other
    stdout error is exit `3`.
  - A run whose event loop drains before it settles (a request that never
    completes) is exit `3`; it used to exit `0` with no report.
  - The launcher's start-up failures — Node older than 20, a missing or
    broken `build/` — are exit `3` (runtime error), not `1` ("a check
    failed").
  - **Breaking:** the optional path of `--baseline` / `--write-baseline`
    needs the `=` form (`--baseline=<path>`). A following token is never
    taken as the path, so `run --write-baseline dev` now writes the default
    baseline for instance `dev` instead of a file named `dev`.
  - A value flag given twice (`--only a --only b`, `-i x --instance=y`) is
    exit `2` instead of last-wins. An empty value for `--instance`, `--env`,
    `--config`, `--scope`, `--concurrency`, `--max-inflight` or `--rps` is
    exit `2`. `--` ends the options; later tokens are positionals.
  - `--fail-on` and `--output` are exit `2` outside `run` / `drift`, and
    `--changed-since` outside `run` (they were silently ignored by `doctor`,
    `list`, `explain`, `config` and `init`).
  - `run --all`: a runtime error on one instance becomes a `preflight`
    runner `error` row in that instance's report (exit `1`) and the other
    instances' reports are kept; the whole run used to stop with exit `3`
    and no report. A usage error still stops the run with exit `2`.
  - A run interrupted with SIGINT that then throws still exits `130`, not
    `3`.

- **Config type checks, strict number and switch parsing, credential edge
  cases** (RR-62, CFG-13…CFG-16). Behaviour changes — values that loaded
  before can now be rejected with exit `2`:
  - Number variables (`SNPF_CONCURRENCY`, request limits, MFA digits/period)
    accept only plain decimal digits (a decimal fraction for the rate);
    `0x10`, `1e1`, `0b11` and `Infinity` are rejected. Switch variables and
    `SNPF_AUTH` no longer accept inherited object names such as
    `constructor`.
  - A config file whose `instanceUrl`, `scope` or `updateSetId` is not a
    string (including `null`), whose `select` / `options` is not an object,
    or whose `select.only` / `select.skip` is not a list of names is a load
    error. Non-string `proxy` / `noProxy` values are rejected even when the
    environment wins by precedence. A malformed `proxy` URL (file or
    `SNPF_PROXY`) fails at load instead of at the first request.
  - MFA-looking keys are rejected at any depth of the config file, not only
    at the top level.
  - `config validate` and the JSON Schema check the format of `instanceUrl`,
    `proxy`, `scope` and `updateSetId`, and report `constructor` /
    `toString` as unknown keys.
  - An empty or blank real `SNPF_*` variable no longer hides the same key
    from `.env`. `@path` values resolve against the directory the config is
    loaded from, not the process directory. A client id with a JWT key or
    assertion is detected as `oauth-jwt` without a client secret. Passwords
    and the mTLS passphrase lose a trailing newline; a blank one is an
    error.
  - `config migrate` moves options only to checks the config's `select`
    keeps, lists the keys it leaves in `options`, and exits `2` on an
    `options` value that is not an object.

- **`.env` grammar, recording redaction and file modes, trace paths**
  (RR-61, RR-30, CFG-4, CFG-5, CFG-6, CFG-17, CFG-18, SEC-9) — **behaviour
  changes:**
  - The `.env` reader follows the dotenv grammar. A quoted value keeps a `#`
    and an escaped quote (`SNPF_PASS="pa#ss"` was read as `pa`); a double-,
    single- or backtick-quoted value may span lines (a PEM key no longer
    turns into junk keys); `\n` / `\r` / `\t` / `\"` / `\\` are expanded in
    double quotes only; an unquoted value is cut at `#` only after
    whitespace (`pa#ss` stays whole). A line with no `=`, an unterminated
    quote or text after a closing quote now **fails the run** with
    `<file>:<line>: …` (the value is never echoed) where it used to be
    skipped or kept half-read. A UTF-8 BOM is ignored.
  - Recordings redact more: camelCase and dotted secret names
    (`userPassword`, `glide.smtp.pwd`, `u_pwd`, `u_pin`, `cookie`,
    `session_id`, `x.basic.auth.pass`, encryption keys, numbers under such
    names), URL userinfo, `Authorization` values of any length, escaped-JSON
    and backtick literals, `setBasicAuth` / `setPassword`-style arguments,
    `setProperty("x.pwd", "…")` and `?apikey=…`. The stored request key and
    the `link` header now pass through the redactor: secret-named query
    parameters become `<redacted>` and people operands of a `sysparm_query`
    become pseudonyms. A file that still looks like it holds a secret after
    redaction is not written — the run fails instead.
  - A recording directory is created `0700` and its files are written
    atomically with mode `0600` (they were `0755` / `0644`). Starting a
    recording removes the `index.json` and exchange files a previous
    recording left there, so a re-record never replays a stale answer;
    other files in the directory are kept.
  - Replay rejects an exchange file without a valid HTTP status, with
    non-string headers or text, or recorded for another method. A malformed
    `%` escape in a recorded path no longer throws `URIError`, and a
    `__proto__` query parameter is now part of the request key. Existing
    recordings keep their file names.
  - The trace (`SNPF_TRACE`) keeps only allow-listed path shapes: a path it
    does not know keeps its `now` / `global` / `sn_*` namespace
    (`/api/now/:path`) or becomes `/api/:path` / `:path`, so user names and
    custom app paths no longer appear (it was `/api/now/x/:value`).

- **Reporters tell the same verdict as the exit code** (RR-70, REL-2, REL-3,
  REL-4, REL-8, REL-9, REL-11, CLI-13) — under `--fail-on warn` a run that
  exited `1` on a warn wrote JUnit with `failures="0"`, SARIF level `warning`
  and `::warning` lines. A `warn` row no baseline accepted now renders as a
  JUnit `<failure>` (counted in `failures`), a SARIF `error` and an `::error`,
  and the `github` summary line ends with `— failing: --fail-on warn`; a
  baselined warn stays a warning. `run` (single and multi-instance, each
  instance with its own threshold) and `drift` pass the threshold to the
  reporters; library callers pass `{ failOn }` (`ReportFormatOptions`, new
  type export) as the new last argument of `formatJUnit`, `formatSarif`,
  `formatGitHubAnnotations` and the multi-report variants, and a
  `NamedReport` may carry its own `failOn`. A row with an unknown status,
  which the summary already counts as a failure, rendered as a passing JUnit
  testcase and a level-less SARIF result: it is a failure in both now. A row
  without a message no longer makes JUnit throw or print `undefined`.
  **SARIF now emits one result per non-`pass` finding** (it emitted one per
  row), each with `partialFingerprints["findingId/v1"]` and a logical
  location (`table/sys_id.field:line`), so code scanning tracks and closes
  findings one by one; a row whose finding list was truncated keeps a row
  result counting the rest. Existing code-scanning alerts keyed on the old
  per-row result close once and reopen per finding. The Markdown table now
  neutralises `[ ] ( ) ! * _ ~ \`, `&` and `@` as well, so a message from an
  instance cannot render an image, a link, emphasis or a mention in the PR
  comment; check names stay in a code span. `createFakeSnClient` takes
  `maxRows` (default 100000) and throws `SnTruncationError` on an
  auto-paginated read past it, like the real client.

- **HTTP client robustness: progress links, Retry-After, token endpoint,
  NO_PROXY, redirects and aborts** (RR-60, HTTP-3, HTTP-7…HTTP-14,
  HTTP-16…HTTP-18) — the CI/CD progress poll is now always built on the
  configured instance origin: from the link's `id` when present, otherwise
  from the path of its `url` only. A server-supplied link naming another
  host is no longer refused; the foreign host is simply never contacted.
  `Retry-After` accepts decimal and `+`-signed seconds, and every wait has
  a 250 ms floor, so `Retry-After: 0` no longer retries in a tight loop. A
  value is read as an HTTP date only when it contains letters.
  A 429 or 5xx from the OAuth token endpoint is now retried
  (`Retry-After`-aware, 4 attempts, a fresh JWT assertion each time). When
  it keeps failing it surfaces as `SnHttpError` with the status, no longer
  as an `SnAuthError` that blamed the credentials. A token endpoint that
  rotates the refresh token is honoured: the next exchange presents the new
  one. A caller's abort now ends a wait on a pending token request. A
  private key that cannot sign the JWT assertion is an `SnAuthError` naming
  the cause (never the key), not a raw crypto error. A 403 from the token
  endpoint gets OAuth-entry and IP-restriction hints instead of table-ACL
  hints.
  Redirects are no longer followed on any transport (`redirect: "manual"`).
  The refusal names the status and the target origin and path, never its
  query string, so an SSO or maintenance redirect is recognisable. Network
  errors carry the underlying cause (`ECONNREFUSED`, `ENOTFOUND`, …) in
  the message and as `cause`.
  `NO_PROXY` / `SNPF_NO_PROXY` now honour `*.example.com` and CIDR ranges
  (`10.0.0.0/8`, `fd00::/8`, IP-literal targets only). Any other wildcard
  form still never matches, so the proxy stays in use.
  The `node:https` transports (mTLS, proxy) strip a leading UTF-8 BOM
  before parsing JSON. They no longer leave an abort listener on a
  long-lived signal after each request, and they close the tunnel socket
  when building the request throws.
  One check's abort no longer fails the shared `sys_scope` lookup for the
  other checks of the run. A backward wall-clock step no longer stalls the
  rate limiter.

- **Script scans catch more spellings; release and version gaps close**
  (RR-68, DEL-11, DEL-14, DEL-15, DEL-16) — `client-script-safety` matched
  `GlideScopedEvaluator` / `evaluateScript` with `A.*B|B.*A`, which backtracks
  quadratically: one long line repeating either name took seconds per scan.
  It now uses two anchored lookaheads (linear). The scans also catch forms
  they used to miss: `window["eval"](…)`, `(0, eval)(…)`, `Function(…)`
  without `new`, `self.Function(…)` and `globalThis["Function"](…)`
  (`client-script-safety`); `console.info` / `warn` / `trace` / `table`,
  `console["log"](…)`, `gs .log(…)` and `gs["log"](…)` (`log-leftovers`;
  client `console.error` stays allowed); `Packages["java"]`
  (`deprecated-apis`); uppercase sys_ids, and a URL is judged by the host
  `new URL()` parses, so `https://acme.service-now.com:pw@evil.example.com`
  is flagged and `https://user:pw@acme.service-now.com` is not
  (`hardcoded-identifiers`). Bracket forms match only in code, not in quoted
  text. A line counts once per finding kind, and finding kinds keep their
  ids, so baselines stay valid. `platform-release` now resolves a
  multi-word family with a suffix (`San Diego Patch 3`, `Washington DC
Patch 1`) instead of reporting it unknown, so `minRelease` is enforced on
  those instances. `scoped-app-deps` now **fails** when a required app is
  present but its installed version is unknown or unparseable while a
  `minVersion` is declared (it warned); without a `minVersion` an unknown
  version is still not judged.

- **Hygiene checks judge what really gates** (RR-59, ACL-15, ACL-16, ACL-17,
  ACL-18, ACL-19, ACL-20, ACL-21) — eight checks passed on rules that gate
  nothing or missed what the app ships. `ui-action-gating` and
  `notification-conditions` treat an always-true condition (`1==1`, `(true)`,
  `'a'=='a'`, `!0`) or a comment-only one as no condition, and
  `notification-conditions` now also flags a Notification that sends on every
  insert. `script-field-exposure` covers `script_server`, `script_client`,
  `email_script` and `condition_string` columns, and a role-gated table-level
  write ACL turns a missing field ACL into a warn instead of a pass or fail.
  `acl-out-of-scope` no longer counts a sibling scope's prefixed table
  (`x_acme_app_ext_task`) as the app's own unless the table read was trimmed
  or unproven. `module-roles` skips modules under an inactive menu, and
  `module-roles` and `portal-roles` no longer count the `public` role as a
  gate (`portal-roles` flags logged-in-only widgets only when the page is
  public). `cors-rules` also reads active rules of other scopes that target the
  app's REST APIs and fails public-suffix wildcards (`*.co.uk`,
  `*.github.io`, `*.herokuapp.com`). `scheduled-job-run-as` reads
  `sysauto_report` and `sysauto_template` next to `sysauto_script` (skipping
  a table the instance lacks) and warns when a job's Run-as cannot be read.

- **Schema-dependent checks read the columns that decide** (RR-58, ACL-4,
  ACL-5, ACL-9, ACL-10, ACL-11, ACL-12, ACL-13) — four checks filtered on, or
  judged by, the wrong columns. `property-privacy` no longer adds an
  `active=true` term (`sys_properties` has no `active` column, so the filter
  could hide every leaky property). `connection-credentials` walks the class
  tree under `discovery_credentials`, `oauth_entity` and
  `sys_auth_profile_basic` (fail) and `sys_auth_profile_oauth2` (warn — each
  customer should register their own) and looks for those classes in the
  app's `sys_metadata` and `sys_metadata_link` records, so a credential the
  app does not ship no longer fails and one added as a data record no longer
  passes; a class read that was security-trimmed or deeper than 10 levels
  fails. A REST endpoint counts as hard-coded when its host is a literal, so
  `https://api.vendor.example/v1/${path}` now warns. `table-access-settings`
  fails a public table that grants other scopes configuration
  (`alter_access`) or UI actions (`actions_access`), and a web-service table
  now needs an active table-level read ACL shipped in the app — `user_role`
  is not a web-service gate and is no longer read. `rest-endpoint-security`
  checks the ACLs each resource enforces (its `enforce_acl`, else its API's
  default list): one of them must be an active `REST_Endpoint` ACL of the app
  gated by a role other than `public`, a script or a condition. The global
  default ACL, a public-only ACL or an unrelated in-scope ACL no longer backs a
  resource (a per-resource warn finding replaces the scope-level
  `no-rest-endpoint-acl` one). Resources of an explicitly inactive API are
  skipped. A trimmed API, ACL or role-link read fails.

- **ACL checks judge what ships and what actually gates** (RR-57, ACL-2,
  ACL-3, ACL-6, ACL-7, ACL-8, ACL-14) — four ACL checks could pass on an ACL
  that does not ship with the app or does not gate anything.
  `table-crud-acl`, `client-callable-acl` and `ui-page-acl` now read each
  ACL's scope: a matching ACL that lives in another scope (customer-made on
  the dev instance, or a same-named `global` ACL such as `Ajax` for a scoped
  `x_acme_app.Ajax`) fails as "exists but does not ship", and an ACL whose
  scope cannot be read is not counted. `acl-role-sanity` treats the `public`
  role as no role, strips comments from ACL scripts and treats a
  constant-true script (`answer = true;`, `// TODO`) or a `^EQ`-only
  condition as no gate, skips inactive ACLs after flagging them (an inactive
  role-less write was a public-write fail), reads role links with the
  security-trimmed signal (a trimmed link read is "Cannot read the ACL role
  links", not a wide-open finding) and warns on a mutating ACL gated only by
  `snc_internal`. ACL reads request `operation.name`, so a custom operation
  whose reference is a GUID is still matched by name; a wide-open ACL for a
  non-CRUD mutating operation (`save_as_template`, `list_edit`, …) or an
  unknown operation fails. `table-crud-acl` walks each extended table's
  `super_class` chain: a gap warns only when an ancestor's ACL covers the
  operation, fails when no ancestor does, and fails when the chain cannot be
  read (missing parent, cycle, over 20 levels). A wide-open `execute` ACL
  stays a warning; the final form of the operation match awaits live
  query 4 (OD-9).

- **The instance registry is validated on load** (RR-56, ST-20, ST-22,
  ST-23, CFG-10, CFG-11, CFG-12) — a registry that loaded but meant the wrong
  thing is now a usage error (exit `2`). Unknown keys are refused, with a
  case hint (`promotesto` silently left an instance with no promote target).
  `stage`, `scope` (registry and instance) and `envPrefix` must be strings and
  an instance entry must be an object (a numeric `envPrefix` was a raw
  `TypeError`). Instance names — in the registry and on the command line —
  follow an allow-list (a letter or digit, then letters, digits, `.`, `_`,
  `-`; no trailing `.`), must be NFC (an NFD duplicate shared one macOS file)
  and must not be a Windows device name; NUL, `:`, `*`, `--all` and
  `__proto__` were accepted. Each instance's credential env prefix must be
  non-empty, unique (`prod-eu` / `prod_eu` / `prod.eu` shared `PROD_EU`) and
  must not make one `SNPF_*` variable read as another (`no` read
  `SNPF_NO_PROXY` as the proxy, `oauth-refresh` read the refresh token as a
  bearer token, `prod` beside `prod_no` overlapped on `SNPF_PROD_NO_PROXY`);
  an explicit `envPrefix` must be upper-snake. `resolveInstance` and
  `promotionChain` look up own keys only (`constructor` resolved Object's).

- **Auto-pagination survives a table that changes mid-walk** (RR-55, HTTP-2,
  HTTP-15) — offset windows over a live table skipped a row whenever one was
  deleted behind the current page and repeated one on each insert, and a
  caller's `ORDERBY` on a non-unique field (`sys_created_on`) left ties free
  to reorder between pages; the walk returned the damaged set as complete.
  `table().query()` / `queryWithMeta()` now page along a `sys_id` keyset
  (`sys_id>last^ORDERBYsys_id`, with `sys_id` added to `sysparm_fields` for
  the walk and stripped from the rows again). A query with its own `ORDERBY`
  or an `^NQ` keeps offset windows, gains an `ORDERBYsys_id` tiebreak unless
  `sys_id` is already an order key, and treats a moved `X-Total-Count` or a
  repeated `sys_id` as a changed set. A keyset walk whose rows do not add up
  to the first count re-reads the count with one `sysparm_limit=1` request.
  A changed set is walked once more; if it changes again the query throws
  `SnError` instead of returning rows that may be missing or doubled. A row
  without a usable `sys_id` in keyset mode is an `SnResponseError`. The RR-1
  security-trimming and RR-46 count rules are unchanged; on a heavily trimmed
  set the `maxRows` cap counts windows read and may trip slightly earlier.

- **`drift` proves identity and parity** (RR-54, ST-7, ST-8, ST-9, ST-10,
  ST-24) — a promote gate that compared the wrong things no longer passed.
  A new `manifest-identity` result fails when a manifest's `url` is not the
  URL the registry declares for its name (a prod manifest copied in as
  staging), when source and target resolve to one instance URL (two names, one
  instance) or name, and when the two were synced for different scopes; a
  manifest with no `url` warns. URLs compare normalised. `loadManifest` now
  refuses (exit `2`) a manifest with an absent, blank or non-string
  `instance` instead of filling in the requested name. `manifest-freshness`
  fails a `syncedAt` more than five minutes in the future (it was clamped to
  age zero and passed) and warns on a missing or unparseable one even without
  `--max-age`. `app-version-parity` now **fails** when an app recorded on the
  source is not installed on the target (it was an advisory `warn`, against
  the documented contract), warns when the source recorded no version, and
  compares `v`-prefixed and pre-release / build-suffixed versions instead of
  skipping them as unparseable. `promotion-order` **fails** for an instance
  the registry does not declare (a typo was an advisory `warn`); no registry,
  or no `promotesTo` pipeline, stays a `warn`. New exports
  (`servicenow-preflight/state`): `identityResults`, `IdentitySide`,
  `IDENTITY_CHECK`, `FUTURE_SYNC_SKEW_MS`.

- **`doctor` fails closed** (RR-53, ST-6, ST-15, ST-16, ST-17) — a doctor run
  that proved nothing no longer passed. `doctor-table-access` is now a
  blocker: it fails when a table a selected check requires answers HTTP 403
  (a table every reader lists in `meta.optionalTables` still only warns) or
  when read ACLs trim it (the one-row probe returns nothing although
  `X-Total-Count` counts matching rows); no rows with no count, a non-2xx or
  a body without a `result` array warns. The probe is a raw
  `GET /api/now/table/<name>?sysparm_limit=1` that reads `X-Total-Count`.
  `doctor-basic-auth` reports "not active" only when it sees both the
  `…restriction.active` and `…restriction.enforce` properties set to false
  in an untrimmed read, warns otherwise, and treats an enforcement date of
  today or earlier as enforced. `doctor-cicd` passes only on HTTP 200, 400
  or 404 carrying a ServiceNow `result` / `error` JSON envelope; a login
  page, a redirect, a 429 or any other status warns. New `DoctorOptions.now`
  (the clock for the date comparison). Fake: `request("GET",
"/api/now/table/<name>", { query })` without a canned `requests` entry is
  now served from `tables` (paging and `fail` as for `table().query`) with
  an `x-total-count` header from `totalCounts` or the matching row count,
  instead of a bare 404. Behaviour change: `doctor` exits `1` on a refused or
  trimmed required table, where it warned before.

- **Script scans no longer go blind** (RR-67, DEL-3, DEL-4, DEL-8, DEL-9,
  DEL-12) — the shared script-scan lexer could lose sync and blank every
  later line, so a secret or banned call below the trigger passed unseen. A
  regex literal is now recognised after the head of an `if` / `while` / `for`
  / `with` and after a `}`, a postfix `++` / `--` keeps the next `/` a
  division, and a lone CR, U+2028 and U+2029 end a line as in JavaScript.
  A script whose quote, regex, template, `${` or block comment is never
  closed, or whose script field the read did not return at all, is reported
  as "script not fully scanned" and turns a pass into `warn` in all five scan
  checks (`secret-in-scripts`, `log-leftovers`, `deprecated-apis`,
  `hardcoded-identifiers`, `client-script-safety`); a hit still fails or
  warns as before, with the note appended. `secret-in-scripts` now matches an
  identifier that ends in a secret name (`db_password`, `apiToken`,
  `clientSecret`, `password2`), a quoted key (`{"password": "…"}`,
  `cfg['api_key'] = '…'`, new pattern id `quoted-key-assign`) and a literal
  `Basic …` / `Bearer …` header value (new pattern id `auth-header-value`).
  Behaviour change: these checks can now return `warn` where they passed
  before. Rows of `sys_ui_action` whose instance does not return
  `client_script` now warn until RR-22 settles that field.

- **Delivery checks fail closed** (RR-66, DEL-1, DEL-2, DEL-5, DEL-6, DEL-7,
  DEL-10, DEL-13) — several delivery gates passed on reads that proved
  nothing. `atf-run` now fails a suite that reports success with no result id
  (`no-result-id`), with zero test rows (`no-tests`) or with a security-trimmed
  suite-result or test-result read (`results-trimmed`); a test row whose status
  is neither green, red nor skipped (`cancelled`, `running`, an unknown value)
  fails as `test-unverified` instead of being ignored. Both result reads use
  `queryWithMeta`. `update-set-collisions` fails when `updateSetId` names no
  `sys_update_set` row (`not-found`), warns instead of passing when the target
  set is confirmed empty ("ships nothing"), and warns when target records carry
  no readable name and so could not be compared. `update-set-state` reads
  child sets and changes with `queryWithMeta`: a trimmed read fails (a hidden
  child set may still be in progress) and a zero-row child read without a
  pre-trim count warns. `default-set-leakage` and `remote-set-preview` warn
  (unverified) instead of passing when their zero-row `sys_update_xml` /
  `sys_update_preview_problem` read carries no pre-trim count. Behaviour
  change: these checks can now return `warn` or `fail` where they passed
  before; an instance that sends `X-Total-Count` keeps its passes.

- **Missing-table skip needs a ServiceNow answer** (RR-39, N-2) — any HTTP
  404 from a read was taken for "plugin not installed" and turned the check
  into a `warn` skip, so a wrong instance path or a proxy/gateway 404 could
  skip every check that hit it, the runner catch included. The skip now
  requires the ServiceNow JSON error envelope (`error.message`) on the 404 or
  the "Invalid table" 400; an HTML, plain-text, empty or non-envelope body
  stays an `error` row. The fake client's forced `http` failures now carry
  that envelope by default, and a new `ForcedFailure.body` sets the body
  (`{ raw: "…" }` for a proxy page, `null` for an empty one). Library users:
  a custom check or test double that throws `new SnHttpError(404, …)` without
  a body no longer gets the skip — pass the envelope as the third argument.

- **The HTTP client validates its numeric options and never prints credential
  bytes** (RR-52, HTTP-4, HTTP-5, HTTP-6, CLI-9) — an oauth token or api key
  with a control character (a token file with an interior newline) or a
  non-Latin-1 character is refused at `createSnClient` with an `SnAuthError`
  that names the field, not the value; a server-issued `access_token` gets the
  same check, and a transport error that quotes the credential header has it
  replaced with `[redacted]`. Before, the transport's "invalid header value"
  message printed the whole secret (HTTP-4). `timeoutMs` (1 to 2147483647),
  `maxRows` and `cicdMaxPolls` (whole numbers from 1) and `cicdPollIntervalMs`
  (0 to 2147483647) are checked at construction and throw `SnError`: a NaN,
  negative or infinite `timeoutMs` threw a raw `RangeError` and then hung the
  next call on a leaked limiter slot, and `maxRows: NaN` turned off the
  truncation cap (HTTP-5, HTTP-6). The request timeout signal is now built
  inside the block that frees the slot. `--timeout`, `--run-timeout`,
  `SNPF_CHECK_TIMEOUT` and the `runPreflight` budgets refuse values above
  2147483647 ms (about 24.8 days; a longer Node timer fires after 1 ms, so
  every check timed out) and a value that parses to Infinity, which exited `3`
  instead of `2` (CLI-9).

- **Repo-controlled files cannot write outside the repo or redirect
  credentials** (RR-51) — `writeAtomic` (config, init, `--output`, baseline)
  creates its temp file under a random name with `O_EXCL`/`O_NOFOLLOW`, so a
  planted symlink at the old `<path>.<pid>.tmp` name is never written through;
  an existing file keeps its mode (a `0600` file stays `0600`) and the data is
  fsynced before the rename (CFG-2, CFG-7). `writeBaseline` now writes
  atomically too (CLI-19). The trace file is opened with `O_NOFOLLOW` (a
  symlink is exit `2`); `SNPF_TRACE` is read from the real environment only
  (`.env` is ignored with a warning) and must stay inside the working
  directory (CFG-1). A `.env` key in the instance namespace
  (`SNPF_PROD_INSTANCE`, `SNPF_PROD_OAUTH_TOKEN_URL`, `SNPF_PROD_PROXY`, …) no
  longer outranks the same key set unprefixed in the real environment (CFG-3).
  The registry rejects a `url` that does not parse, carries `user:password@`
  or is cleartext `http://` on a non-loopback host, and any credential-looking
  key; `sync` refuses an instance url with userinfo before it reads anything,
  so it never lands in the committed manifest (ST-21). Error messages never
  echo the credential.

- **A run that checks nothing, an empty incremental plan or a foreign baseline
  fails closed** (RR-50, CLI-4, CLI-5, CLI-6, CLI-8) — `run` with no instance
  URL (`--instance ""`, `SNPF_INSTANCE=` or a renamed CI variable) and a
  narrowed `--only` that left out `instance-url-configured` exited `0`, as did
  `--severity instance-url-configured=warn`. Now, under CI, no instance URL is
  exit `2` before any check runs (even with `--allow-no-auth`); outside CI the
  report gets a `preflight:instance` runner `fail` row unless
  `instance-url-configured` already failed. `--changed-since` against an
  update set or scope that does not exist read as "no changes" and passed:
  the update set is now looked up first, a missing set or unresolved scope
  marks the change set `missing` (`ChangeSet.missing`), every check runs and
  the `preflight:incremental` row fails; a plan with nothing left to run is a
  `fail` row too. A baseline recorded against one instance was applied to
  any other: `--write-baseline` now records the instance origin as `url`, and
  a baseline whose `instance` or `url` differs from the run's target is a
  usage error (`assertBaselineTarget`, and `applyBaseline`'s new `target`
  argument). `--write-baseline` returned before `--fail-on warn` was applied,
  so the recording run exited `0` on an unaccepted warning; it now keeps the
  exit code.
- **Runner rows are never baselined or demoted; a missing core table is an
  error** (RR-49, CLI-1, CLI-2, CLI-3, CLI-17) — every HTTP 404 (or 400
  "Invalid table") read was a "plugin not installed" skip `warn`, so a wrong
  instance path or a proxy answering 404 gave a green run that verified
  nothing. A baseline recorded and later accepted the runner's own rows
  ("No checks matched", a timeout, a thrown error), and `--severity
<check>=warn` demoted a timed-out, aborted or crashed check to `warn`. A
  check could also return a result under another check's name, or one
  without a `message`, and it was taken as given. Now the runner watches each
  check's table reads: a missing table the check does not list in the new
  `meta.optionalTables` makes its row `error` (`atf-enablement` lists
  `sys_atf_agent`, `portal-roles` lists `sp_widget` and `sp_page`). Timeout,
  abort, thrown-error and malformed-result rows carry `kind: "runner"`;
  `applyPolicy` leaves them as they are, and `baselineFromReport` /
  `applyBaseline` skip them and every row under a reserved name (`preflight`,
  `preflight:*`, `baseline`). A returned result always takes the check's
  name, and one without a `message` string is a runner `fail`. Library users:
  a custom check that skips on a missing plugin table must now list that
  table in `meta.optionalTables`.
- **Drift fails closed on empty, malformed or duplicate-id manifests** (RR-48,
  ST-2, ST-3, ST-4, ST-11) — `test-drift` passed with "all 0 active test(s)
  exist" when the source manifest was empty or all-inactive; `loadManifest`
  read a missing or non-array `tests`/`suites` field as an empty list and
  silently dropped malformed `apps` entries; two tests with one logical `id`
  collapsed into one in drift's index, so the missing one never blocked; and
  an empty source app list made `app-version-parity` pass having compared
  nothing. Now `test-drift` fails when the source has no active test, and
  `computeDrift(...).ok` is `false` in that case. `loadManifest` rejects
  (exit `2`) a missing or non-array `tests`/`suites`, a non-array `apps`, an
  app entry without a non-empty string `id` or with an empty `name`/`version`,
  and duplicate test or suite ids. `computeDrift` throws on a duplicate id
  (the runner records `fail`), `mergeManifest` (and so `sync`) throws when
  reconciliation would write one — a renamed test plus a new test with its
  old name — and an empty source app list `warn`s.
- **`sync` fails closed on a partial ATF read** (RR-47, ST-1, ST-5, ST-19) —
  a proven security-trim was acted on only when the whole snapshot was empty
  over a non-empty manifest, so a re-sync that saw 1 of 3 tests silently
  dropped two, and a first sync that saw 0 of 50 wrote an empty manifest. The
  suite→test link read had no trim signal at all, and a test row without a
  readable `active` value was recorded as inactive, so drift never blocked on
  it. Now any trimmed test, suite or link read, and any test without a
  `"true"`/`"false"` `active` value, throws the new `IncompleteSnapshotError`
  (`table`, `reason`) from `pullManifest` and `syncManifest` (exit `3`,
  nothing written); `--allow-empty` does not override it. A trimmed empty
  snapshot now raises this error instead of `EmptySnapshotError`, whose
  `securityTrimmed` is therefore always `false`.
- **An empty or low `X-Total-Count` no longer ends pagination** (RR-46,
  HTTP-1) — an empty header was read as `0` and a count below the rows already
  delivered was trusted, so a 2500-row table came back as its first 1000 rows
  with `securityTrimmed: false` and no other signal. Only a plain digit run is
  a count now (`""`, `1e3`, `+5` are absent), and once the rows delivered
  exceed the count the header is dropped: the walk goes on by page length,
  `totalCount` is reported as unknown, and the row cap still fails closed.
- **An unresolved scope fails the run** (RR-45, ACL-1, ACL-22) — a scope with
  no `sys_scope` row (a typo such as `x_acme_ap`) made every scope-bound read
  match nothing, so 18 of the 20 scope-bound checks passed with "nothing to
  check". `runPreflight` now looks at the scope lookup the checks shared (no
  extra read) and, when it found no row, puts a `preflight` `fail` row first in
  the report. A lookup that failed is still reported by each check.
  `cross-scope-privileges` now fails instead of warning on an unresolved
  scope. Checks called directly keep their own fallback.
- **The no-credentials guard covers every common CI system** (RR-37) — the
  RR-4 guard (no credentials under CI is exit `2`) read only `CI`, which Azure
  Pipelines, Jenkins, TeamCity and Buildkite do not set, so a missing secret
  there was still an all-warn green run. `TF_BUILD`, `JENKINS_URL`,
  `TEAMCITY_VERSION` and `BUILDKITE` now count as CI too (same rule: anything
  but empty, `0` or `false`), and the message names the variable it found
  (`... and TF_BUILD is set.`). `--allow-no-auth` still opts out. Inverting the
  local default (fail without credentials everywhere) is left for 2.0.

- **Release and CI gates fail closed** (RR-69, REL-1/5/6/7) —
  `ci/certification/scan.sh` exited with the blocker count, which wraps at
  256, so 256 blockers exited `0` and passed the gate; it now exits `1` on any
  blocker (the count stays in the summary and the JUnit `failures`). Its
  per-file rules word-split the file list and silently skipped a path with a
  space; the list is now read line by line. The composite action used at a
  commit SHA, a major tag or a branch ran `servicenow-preflight@latest`; it now
  runs the version in the action's own `package.json` and fails with exit `2`
  when that is not a valid version (`version: latest` still opts in). The
  release workflow published every version, a `1.0.0-rc.1` included, as
  `latest`; a prerelease now goes to the `next` dist-tag. The certification
  workflow template pins `actions/checkout` and `actions/upload-artifact` to
  commit SHAs.

- **`table().get()` fails closed on a 2xx body without a record** (RR-38) —
  `get` returned `null` ("no such record") for any 2xx answer whose `result`
  was missing, `null`, an array or a scalar, so a proxy or gateway answering
  with its own JSON under status 200, or an empty body, read as a missing
  record. It now throws `SnResponseError` naming the table and the body shape,
  as list reads do since RR-7. A 404 still resolves to `null`. The test fake's
  `get` now rejects its returned promise on a forced failure instead of
  throwing synchronously, as the real client does.

- **`--changed-since` no longer skips checks on an ACL-trimmed change read**
  (RR-10) — the update set, `sys_update_xml` and `sys_metadata` reads carried
  no trim signal, so a CI account that could not see every change narrowed the
  run to the visible tables and skipped exactly the checks covering the hidden
  ones. The reads now use `queryWithMeta`: a security-trimmed read, or a
  zero-row read without `X-Total-Count`, runs every check, with a stderr line
  that names the table. `ChangeSet` gains `trimmed` and `ambiguous`. Scope mode
  still does not see deletions (`sys_metadata_delete`); the README states it.

- **A baselined finding whose message changed is no longer demoted** (RR-9)
  — a baseline entry matched on check and status alone, so when the message
  moved (for example three new hard-coded secrets joined an accepted one) the
  row was still rewritten to `warn` and the run passed. Such a row now keeps
  its status with a `Baseline does not match (changed since …)` prefix, so it
  gates again until the baseline is re-recorded. Accepted rows carry
  `kind: "baseline"`, and `--fail-on warn` exempts rows by that marker instead
  of a message prefix a check could produce itself.

- **The post-policy / post-baseline summary fails closed on unknown statuses**
  (RR-8) — `applyPolicy`, `applyBaseline` and the CLI's incremental path
  recomputed the summary with a second counter that turned an unrecognised
  status into a `NaN` bucket and a vacuous `ok: true`. They now use the same
  `summarizeResults` as `runPreflight`, so such a row is reported as `fail`
  and the run is not ok. A severity policy no longer remaps an unrecognised
  status to its level; it only remaps `fail` / `warn` rows, as documented.

- **A 2xx Table API body without a `result` array fails closed** (RR-7) — the
  client used to coerce a missing or non-array `result` into zero rows, so a
  proxy or gateway answering with its own JSON under status 200 read as an
  empty table and checks could pass against data they never saw. Table list
  reads (`query`, `queryWithMeta`, every auto-paginated page) now throw
  `SnResponseError` naming the table and the body shape; an empty 200 body is
  treated the same way. A genuine `{"result": []}` is still an empty table.

- **The test fake evaluates `sysparm_query`** (RR-2b) — `createFakeSnClient`
  used to return every seeded row whatever the query said, so a check that
  built a wrong query still passed its tests. It now selects rows through one
  strict encoded-query interpreter (`^NQ`, then `^`, then `^OR`; `=`, `!=`,
  `IN`, `STARTSWITH`, `LIKE`, `ISEMPTY`, `ISNOTEMPTY`, `RELATIVEGE`, `ORDERBY`,
  `ORDERBYDESC`, `^EQ`) that throws `FakeQueryError` on anything else. Fixtures
  must seed every column a query filters on; the new `now` fixture anchors
  relative dates, and `queryFilter` is left for fault injection, running on the
  rows the query already selected. The per-test matchers are gone.

- **Auto-pagination no longer stops on a security-trimmed short page**
  (RR-1) — ServiceNow cuts the offset window before it drops ACL-denied rows,
  so a page can come back short while later windows still hold readable rows.
  When `X-Total-Count` is present the client now walks every window up to that
  count instead of breaking on the first short page; `query()` callers no
  longer silently lose the rows after it. Without the header a short page still
  ends the walk, and the row cap still fails closed.
- **Test fake raises auth errors like the real client** (RR-2) — the in-memory
  `createFakeSnClient` turned a forced HTTP 403 into a plain `SnHttpError`,
  while `SnClient` raises `SnAuthError` for 401 and 403. Check tests therefore
  pinned a `warn` verdict on a forbidden table that production reports as
  `fail`. `fail: { http: 401 | 403 }` now raises `SnAuthError` with the same
  message shape and diagnosis as the client (a 403 names the table), a new
  `fail: { forbidden: true }` mode spells out the 403 case, and a parity suite
  runs 401, 403, 404, exhausted 429, 500 and a network error through both the
  fake and the real client.
- **`drift` verdict is fail-closed** — results folded into a `drift` report
  (promotion order, manifest staleness, version parity) are now summarised by
  the same rule as `runPreflight`: an unrecognised status counts as a failure
  instead of a pass, so it can no longer yield `ok: true` on the promote gate.
- Test suite is hermetic against the host's proxy environment: every test
  process preloads `test/setup/hermetic-env.js`, which scrubs `SNPF_PROXY`,
  `HTTPS_PROXY`, `NO_PROXY` and their variants, so a machine exporting them no
  longer routes fetch stubs through a real proxy or bypasses a test's own mock
  proxy.
- Checks no longer report a false pass on zero-visible-rows (ACL trimming),
  reference-object field values, update-set batch child trees, or partial i18n
  coverage.
- HTTP client: non-JSON 2xx responses, mTLS and stream errors, OAuth error
  bodies, redirect and poll-budget limits, and token-refresh races are handled
  explicitly instead of failing open.
- State layer: manifest writes are atomic, slug and scope collisions are
  guarded, and an all-empty snapshot is refused unless `--allow-empty` is given.
- CLI: an extra positional instance name (`run dev prod`, `run --env dev prod`,
  `sync a b`, `drift a b c`) is a usage error instead of a silent drop.
- CLI: an explicit `--registry <path>` that does not exist (or is empty,
  blank or not a file) is a usage error (exit 2, `RegistryNotFoundError`)
  instead of silently reading as "no registry" for `run`, `sync` and `drift`;
  only the default `.preflight/instances.json` may be absent. `drift` resolves
  the registry before the manifests, so a mistyped path is not masked by a
  missing-manifest exit 1.
- Config: non-string `proxy` / `noProxy` values are rejected with a usage error
  instead of silently bypassing the configured proxy; an unreadable `.env`
  file is a usage error instead of a green run that verified nothing.
- Fail-closed sweep: a partially security-trimmed read fails
  `acl-role-sanity` instead of reporting on the visible subset; a malformed
  `requiredApps` container is its own warning; a check returning a malformed
  result fails that check (not the whole run); JUnit output strips
  XML-invalid characters.

### Documentation

- **Support and security-response statement** (RR-43, CUS-15, OD-13) — a new
  `SUPPORT.md` says where to ask (the issue forms, Discussions, private
  vulnerability reporting), what to include in a report and what to expect:
  fixes ship in the latest minor release of the current major version, security
  reports are acknowledged within 7 days (best effort), and the project has a
  single maintainer. `SECURITY.md` states the policy behind its supported-versions
  table and the README gains a short "Project status" section; a test keeps the
  three pages in agreement.
- **README is a landing page; the reference moved to `docs/`** (RR-34, DX-7,
  PO-2) — the README shrinks from about 1,500 lines to under 300: pitch with
  the Store-certification pre-check up front, install, an offline `demo`
  sample, a four-step quick start, the check catalogue by area, exit codes and
  output formats, short CI and library examples, known limits (domain
  separation, read access, drift scope) and a documentation index. The full
  text moved verbatim to `docs/checks.md`, `docs/cli.md`, `docs/auth.md`,
  `docs/configuration.md`, `docs/multi-instance.md`, `docs/reports.md`,
  `docs/ci.md` and `docs/library.md`. A new test keeps the README at most 300
  lines, asserts its check count and check table against `defaultChecks`, runs
  `demo` to confirm the README sample is real output, checks the site's static
  check count and Node floor, and resolves every relative link and heading
  anchor in the README, `CONTRIBUTING.md`, `SECURITY.md` and `docs/`. The site
  now states the real Node floor (22.12, was 20). Contributors document a check
  on its docs page instead of the README.
- **Threat model and credential flow** (RR-31, SEC-14) — `SECURITY.md` now
  describes the assets, the trust boundaries (environment vs repository files
  vs instance responses), the attackers considered, where each auth method's
  credentials are read and sent, the mitigations with pointers to the code and
  flags, and the residual risks and non-goals. A "Running on untrusted pull
  requests" section, a README note beside the GitHub Action example and a
  comment in the site's workflow sample warn against `pull_request_target` with
  a head checkout and recommend protected environments, CI-level
  `SNPF_INSTANCE` / `SNPF_ALLOWED_HOSTS`, a trusted `--config` path and minimal
  `permissions:`. The README's list of `.env` keys ignored under CI now
  includes `_ALLOW_CONFIG_CODE`.

### Security

- **Executable config is opt-in** (RR-28, SEC-4) — **Breaking:** a
  `preflight.config.js` / `.mjs` (or any non-JSON `--config` path) was
  imported automatically in the process that holds every `SNPF_*` secret, so
  a pull request adding one could run code with the credentials in reach —
  even through the "offline" `config validate`. Such a file is now loaded only
  with `--allow-config-code` or `SNPF_ALLOW_CONFIG_CODE=1` in the real
  environment (`.env` cannot set it; under CI a `.env` that tries is ignored
  with a warning). Without the opt-in the file is never imported and the run
  exits `2` with a message naming the file and both opt-ins; `config
validate` follows the same rule. JSON configs are unaffected, and a
  `preflight.config.json` still wins over a module beside it. Library:
  `loadConfig(cwd, { allowConfigCode: true })` opts in; the default reads
  `SNPF_ALLOW_CONFIG_CODE` from the `env` option (else `process.env`).

- **Instance-sourced text is neutralised before output** (RR-29, SEC-5,
  SEC-15) — record names, update-set names, ATF output and server error
  details reached the terminal and the CI log raw, so a record named
  `x\n::error::pwned` forged a GitHub Actions workflow command (`::error::`,
  `::add-mask::`, `::stop-commands::`) and ESC / OSC sequences could rewrite
  earlier lines or set the window title. Every result message and finding
  message, kind and location string (on the way through `summarizeResults`),
  every error detail taken from a response body, the non-JSON body preview and
  the top-level CLI error now lose ANSI / CSI / OSC sequences, C0 and C1
  controls (TAB kept), DEL and bidi controls; line breaks inside a single-line
  message become spaces; a line that starts with `::` and any legacy `##[` get
  a zero-width space so the runner no longer reads them as commands. Result
  messages are capped at 4000 characters, finding fields at 1000 and error
  details at 500. Finding ids are computed before, so they do not change;
  clean text is returned untouched. JSON, SARIF and JUnit carry the
  neutralised text as well.
- **No raw interpolation in any `sysparm_query`** (RR-40) — `doctor` built its
  `sys_user` lookup as a template literal (`user_name=${name}`), guarded only by
  a local charset check. It now goes through the encoded-query builder
  (`eqUserName`: the identifier charset plus `@` and `+`), so a user name with
  `^`, `=` or `%` never reaches the query and the account row reports it as
  unreadable. The ATF result read in `sync` joins its `ORDERBYDESC` clause with
  `and()` instead of a template literal. No behaviour change for valid names.
- **Credentials are not sent over cleartext `http:`** (RR-11, SEC-7;
  **breaking** for runs against an `http://` instance with credentials) —
  `createSnClient` refused nothing, so an `http://` instance URL sent basic
  auth, bearer tokens and API keys in clear text, with only a check warning
  after the fact. With auth or mTLS configured, an `http:` URL to a
  non-loopback host is now refused before any request (CLI exit `2`) with a
  message naming the origin. `--allow-insecure-http`, `SNPF_ALLOW_INSECURE_HTTP=1`
  or the library option `allowInsecureHttp: true` accepts the risk; it is
  deliberately not a config-file key. `localhost`, `127.0.0.0/8` and `[::1]`
  stay exempt.
- **Scheme-less and malformed instance URLs** (RR-11, DX-4) — a bare host in
  `--instance`, `SNPF_INSTANCE` or the config `instanceUrl` (for example
  `dev12345.service-now.com`) now gets `https://` with a one-line note; it
  used to fail later with exit `3`. Any other malformed value, or a scheme
  other than `http`/`https`, exits `2` with
  `Instance URL must be https://<host> (got "...")`, userinfo masked. A
  malformed `instanceUrl` passed to `createSnClient` is an `SnError` instead of
  a `TypeError`.

- The encoded-query builder rejects operator injection and validates the field
  and value charset; scope is resolved once per run.
- The Table API client detects response security-trimming via `X-Total-Count`
  and treats it as a signal rather than an empty-but-clean result.

## [0.5.0] - 2026-07-04

### Added

- Eight authentication methods: basic, bearer token, three OAuth flows, and
  mutual TLS.
- Multi-instance registry (`.preflight/instances.json`) with per-instance state
  manifests and a `sync` / `drift` promote gate.
- GitHub Pages departure-board documentation site.
- JUnit XML and SARIF reporters.
- Initial preflight check suite, auto-paginating Table API client, and the
  `sync` / `run` / `drift` CLI over the `runPreflight` library API.

[Unreleased]: https://github.com/IvanBBaev/servicenow-preflight/compare/v1.0.0-rc.2...HEAD
[1.0.0-rc.2]: https://github.com/IvanBBaev/servicenow-preflight/compare/v1.0.0-rc.1...v1.0.0-rc.2
[1.0.0-rc.1]: https://github.com/IvanBBaev/servicenow-preflight/compare/v0.5.0...v1.0.0-rc.1
[0.5.0]: https://github.com/IvanBBaev/servicenow-preflight/releases/tag/v0.5.0
