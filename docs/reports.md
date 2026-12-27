[Holdshort](../README.md) › Report formats

# Report formats

Selected with `--format` (or `--json`):

- **`pretty`** _(default)_ — human-readable lines (`✓ / ! / ✗`) plus a summary.
- **`json`** — a versioned envelope, the same shape for single-instance and
  `--all` runs (see [JSON output](#json-output)).
- **`junit`** — a JUnit XML document with **one `<testcase>` per check**: `fail`
  → `<failure>`, `error` → `<error>`, `warn` → a passing case with a
  `<system-out>` note, `pass` → an empty passing case. XML-1.0-illegal control
  characters are stripped and the five entities escaped, so arbitrary ATF output
  can't break the document.
- **`sarif`** — a SARIF 2.1.0 log for code-scanning dashboards (`fail` / `error`
  → level `error`, `warn` → `warning`). A row that lists findings yields **one
  result per non-`pass` finding**, each with the finding id as
  `partialFingerprints["findingId/v1"]` and the record as a logical location
  (`table/sys_id.field:line`), so code scanning tracks findings one by one. A
  finding a [baseline](configuration.md#baseline-accepted-findings) entry
  covers (`"baselined": true` in the JSON report) carries
  `suppressions: [{ "kind": "external" }]`, on an accepted row and on a row
  that no longer matches its baseline, so only the new findings are open
  alerts; levels are unchanged. A
  row without findings yields one result, and a row whose finding list was
  truncated keeps a row result that counts the rest. A security check that
  maps to a CWE weakness (`holdshort explain <check>` lists it) adds rule
  `relationships` to a `CWE` entry in the run's `taxonomies` and
  `external/cwe/cwe-<id>` rule tags, which code scanning shows as the CWE; see
  [CWE mapping](#cwe-mapping).
- **`markdown`** — a GitHub-flavoured Markdown block for a pull-request comment:
  a `###` heading with the instance and verdict, the bold summary, and a table
  ordered fail → warn → pass (more than five pass rows fold into `<details>`).
  Cell text is neutralised (`|`, newlines, `&`/`<`/`>`, backticks, the link,
  image and emphasis characters `[ ] ( ) ! * _ ~ \`, and `@` mentions), so a
  message from an instance can neither break the table nor render a link, an
  image or a ping in the PR comment. Fail and warn rows also carry the check's remediation hint on
  a second line (`<br><sub>Fix: …</sub>`); pass rows do not. With `--all`, a one-line roll-up (`**dev** ✅ · **prod** ❌`)
  leads one block per instance.
- **`html`** — one self-contained HTML file to open in a browser or attach
  to a change request: the verdict, the counts, the checks with their
  findings, and the control, coverage and seal sections. No script, no
  external resources, no links. See [HTML report](#html-report).
- **`github`** — GitHub Actions workflow commands: one `::error` (fail, error)
  or `::warning` (warn) line per non-`pass` check, titled with the check (and the
  instance under `--all`), then the plain summary line. Inside a GitHub job they
  become annotations on the run and the PR's Checks tab with no upload step;
  anywhere else the raw command lines are printed.
- **`azure`** — Azure Pipelines logging commands, the counterpart of `github`:
  one `##vso[task.logissue type=error|warning;code=<check>]<check>: <message>`
  line per non-`pass` check (the instance in brackets under `--all`), then the
  plain summary line. Property values and the message are escaped with the
  agent's own table (`%` → `%AZP25`, `;` → `%3B`, CR → `%0D`, LF → `%0A`,
  `]` → `%5D`); a job that sets `DECODE_PERCENTS=false` shows `%AZP25` where
  a message had `%`. The issues appear on the run summary and timeline; the
  step's result still comes from the exit code.
- **`gitlab`** — a GitLab Code Quality report: one JSON array (no BOM) for
  `artifacts:reports:codequality`. Each issue has `description` (the message,
  the instance and the ServiceNow record), `check_name`, `fingerprint`,
  `severity` and `location.path` / `location.lines.begin`. Severity: `fail` →
  `blocker`, `error` → `critical`, `warn` → `minor` (`blocker` too when it
  gates under `--fail-on warn`). The fingerprint is a SHA-256 of the
  instance, the check and the finding id (or the row), never of the message,
  so it stays the same from run to run and GitLab can tell new findings from
  fixed ones; it is unique in the document.
- **`sonar`** — SonarQube's generic issue import format, the `rules` +
  `issues` document introduced in SonarQube Server 10.3 and still the
  current one (checked against the Server 2026.6 docs), for
  `sonar.externalIssuesReportPaths`. Rules are per check and status
  (`acl-coverage.fail`, `acl-coverage.warn`), engine `holdshort`, with both
  the Standard Experience fields (`type: BUG`, `severity` `BLOCKER` for fail,
  `CRITICAL` for error, `MAJOR` for warn) and the MQR `impacts`
  (`RELIABILITY`, `HIGH` for fail and error, `MEDIUM` for warn), all values a
  10.3 server accepts. The older format without `rules` is not emitted.
- **`release`** _(`run` only)_ — a Markdown summary of what the release
  contains, for a change advisory board or a Change Request: the gate
  verdict, then the records by class and action, the deletes, the schema
  changes, the data records, the custom table definitions and who authored
  each record. See [Release content summary](#release-content-summary).
- **`release-json`** _(`run` only)_ — the same release content as a JSON
  document for a change-management integration. See
  [Release content as JSON](#release-content-as-json).

`gitlab` and `sonar` list one issue per non-`pass` finding, like `sarif`,
plus a row-level issue when no finding carries the row's verdict or the
finding list was truncated; a row without findings — an `error`, a failed
check that names no record — is one issue. A report that failed without any
non-`pass` row still gets one issue saying so, so an errored run never
renders as an empty, green-looking report. An all-pass run is `[]` (gitlab)
or empty `rules` / `issues` (sonar).

### Records are not files

Findings name ServiceNow records (`sys_script_include/<sys_id>.script:12`),
not files in the repository, and each consumer handles that differently:

| Format   | Location written                                                          | What the consumer does with it                                                                                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sarif`  | `artifactLocation.uri: "holdshort"` plus the record as a logical location | Code scanning lists the alert without a source snippet; the record is in the logical location and the message.                                                                                                                                                                                   |
| `github` | none (a title and a message)                                              | The annotation is shown on the run and the Checks tab, not on a file.                                                                                                                                                                                                                            |
| `azure`  | none (no `sourcepath`)                                                    | The issue is shown on the run summary and timeline, not on a file.                                                                                                                                                                                                                               |
| `gitlab` | `location.path` = the anchor file, line 1; the record in `description`    | The merge request **Reports** tab lists the issue with that path. The **Changes** view (Ultimate) annotates only lines in the diff, so these issues are not shown inline unless the anchor's line 1 changed. A path that is not in the repository is still listed, as a path that links nowhere. |
| `sonar`  | `filePath` = the anchor file, a file-level issue; the record in `message` | The scanner **drops** an issue whose file it does not index (it logs "External issues ignored for N unknown files"). The anchor must be a file inside `sonar.sources`, or the import shows nothing.                                                                                              |

The anchor file is `preflight.config.json` by default; set `SNPF_REPORT_PATH`
(in the environment) to another repository-relative path, for example a file
your Sonar analysis indexes. It is normalised (`\` → `/`, a leading `./`
dropped); an empty, absolute or `..` path is exit `2` before the run, and only
when a `gitlab` or `sonar` report is requested. A finding's own line number
is a line in a ServiceNow field, so it goes into the message, never into the
anchor's line. Whatever a dashboard shows, the gate is the exit code: a
consumer that drops or hides an issue does not make a failed run pass.

The row-level formats tell the same verdict as the exit code: under
`--fail-on warn` a `warn` row no baseline accepted is a JUnit `<failure>`
(counted in `failures`), a SARIF `error`, an `::error`, an Azure
`type=error`, a GitLab `blocker` and a Sonar `<check>.fail` rule, and the
`github` / `azure` summary line ends with `— failing: --fail-on warn`. A row with a status the
runner does not know counts as a failure in the summary and renders as one;
a row without a message renders with an empty message instead of failing the
reporter. The summary counts stay the row counts. Library callers pass the
threshold as `{ failOn }` (`ReportFormatOptions`) to `formatJUnit(report, opts)`,
`formatSarif(report, checks, opts)`, `formatGitHubAnnotations(report,
instance, opts)` and `formatAzureLogIssues(report, instance, opts)`;
`formatGitLabCodeQuality(report, instance, opts)` and
`formatSonarIssues(report, instance, opts, checks)` take
`AnchoredReportOptions` (`failOn` plus the anchor `path`). In the `…All`
variants (`formatJUnitSuites`, `formatGitHubAnnotationsAll`,
`formatAzureLogIssuesAll`, `formatGitLabCodeQualityAll`,
`formatSonarIssuesAll`) a `NamedReport` may carry its own `failOn`.

```bash
holdshort --format junit > preflight-junit.xml
holdshort --format sarif > preflight.sarif
holdshort --json | jq '.runs[0].report.summary'
holdshort --format markdown > preflight.md
gh pr comment "$PR_NUMBER" --body-file preflight.md
holdshort --output html=preflight.html        # a file for a browser or a change request
holdshort --format azure                      # inside an Azure Pipelines step
holdshort --output gitlab=gl-code-quality.json
SNPF_REPORT_PATH=src/app.js holdshort --output sonar=holdshort-sonar.json
```

## HTML report

`--format html` (or `--output html=<path>`, next to any other format) writes
one HTML document for people who do not read CI logs: a release manager, an
auditor, a change advisory board. `run`, `drift` and `doctor` take it.

```bash
holdshort run prod --update-set <sys_id> --output html=preflight.html
holdshort run prod --format html --controls controls.json > preflight.html
```

In this order the document holds:

- **The verdict banner:** `Passed` or `Failed`, the same decision as the exit
  code (after policy, baseline and `--fail-on`). A [partial run](#partial-runs)
  reads `Partial run` (or `Failed (partial run)`) with the partial-run note,
  never `Passed`.
- **The summary counts** (passed, warnings, failed, errors) and **the run:**
  the instance name and URL (origin only), the sealed update set or scope,
  the tool version, the time the report was written and `--fail-on warn`
  when it applies. Only what the run knows is listed.
- **The checks,** failures first, then errors, warnings and passes, each with
  its status, name and message, and the remediation hint on fail and warn
  rows. Under `--fail-on warn` a warn row that gated the run reads
  `Fail (warning, --fail-on warn)`. A row that examined nothing reads
  `Not examined` (or `Warning, not examined`), never a plain `Pass`.
- **The findings of each check** in a `<details>` element (open for rows that
  did not pass): status, kind, message, table, record name and `sys_id`,
  field and line. A finding a baseline accepted reads `Accepted (baseline)`.
  When the runner dropped findings past its cap, a note counts the rest.
- **The control table** with `--controls`, the **coverage summary** and the
  **release seal** when the report carries them, as described in the
  sections below.

What the file guarantees:

- **No script, no external resources.** The document has inline CSS only and
  a `Content-Security-Policy` of
  `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`,
  so it works offline and loads nothing when opened or attached.
- **Instance text is escaped and never linked.** Record names, messages,
  table names and every other string of the report are stripped of control,
  escape and bidirectional characters and escaped (`& < > " '`), and are
  written as text only: never into an attribute, a style, a URL or a
  comment. The document contains no links; the instance URL is plain text.
- **Readable without colour.** Every status has a text label and a mark
  (`✓`, `!`, `✗`, `–`). The page follows the light or dark colour scheme and
  has a print style without backgrounds; findings of rows that did not pass
  are open, so they print.
- **Deterministic.** Apart from the time the CLI stamps under "Run", the same
  report gives the same file.

With `--all` the document leads with the overall verdict and one line per
instance, then one section per instance. A replayed run adds its note under
the banner. Library callers use `formatHtml(report, opts)` and
`formatHtmlAll(runs, opts)` from `holdshort/report` (`HtmlOptions`:
`instance`, `url`, `version`, `generatedAt`, `failOn`, `checks`, `controls`,
`title`); the formatter reads no clock, so without `generatedAt` the document
carries no time.

## CWE mapping

Some security checks declare the CWE weaknesses they detect (`meta.cwe`),
only where the mapping clearly fits what the check finds:

| CWE                                                                             | Checks                                                                                                                       |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [CWE-95](https://cwe.mitre.org/data/definitions/95.html) Eval injection         | `client-script-safety`                                                                                                       |
| [CWE-266](https://cwe.mitre.org/data/definitions/266.html) Privilege assignment | `role-containment`                                                                                                           |
| [CWE-306](https://cwe.mitre.org/data/definitions/306.html) Missing authn        | `rest-endpoint-security`, `public-pages`                                                                                     |
| [CWE-798](https://cwe.mitre.org/data/definitions/798.html) Hard-coded creds     | `secret-in-scripts`, `connection-credentials`                                                                                |
| [CWE-862](https://cwe.mitre.org/data/definitions/862.html) Missing authz        | `table-crud-acl`, `client-callable-acl`, `ui-page-acl`, `script-field-exposure`, `acl-role-sanity`, `rest-endpoint-security` |
| [CWE-942](https://cwe.mitre.org/data/definitions/942.html) Permissive CORS      | `cors-rules`                                                                                                                 |

In `sarif`, each such rule gets one `relationships[]` entry per CWE
(`target.id` the CWE number, `target.index` its taxon,
`target.toolComponent.name` `CWE`, kind `relevant`) and a matching
`external/cwe/cwe-<id>` tag in `properties.tags`. The run's `taxonomies`
holds one `CWE` component (organization `MITRE`, version `5.1`) whose `taxa`
are the CWE ids the log's rules reference, each with its name and its
cwe.mitre.org page. A log with no such rule has no `taxonomies`. Rule ids,
results and fingerprints are the same as before.

## Control mapping

Holdshort ships no compliance framework. To show which of your controls a run
evidences, write a JSON file that maps each control to the checks that cover
it, and pass it to `run` with `--controls`:

```json
{
  "Change management: access to app tables": ["table-crud-acl", "ui-page-acl"],
  "Logical access: no shared credentials": ["secret-in-scripts"],
  "Release readiness": ["update-set-state", "remote-set-preview"]
}
```

```bash
holdshort run prod --format markdown --controls controls.json
holdshort run prod --format sarif --output markdown=preflight.md --controls controls.json
```

The markdown report then adds a table after the check results: each control
in file order with its status, and each mapped check with its own status.
The [html report](#html-report) shows the same table.

- **A control passes only when every mapped check ran and passed.** Its
  status is the worst of its checks: `error`, then `failed`, then `not run`,
  then `warning`. A check with no row in the report (deselected with `--only`
  / `--skip`, left out by `--changed-since`, or not reached because the run
  stopped) is `not run`. In a run whose request budget ran out
  (`--max-requests`) a passing check is `not run` too, since it may have met
  a refused read, so no control passes there. A check that skipped, warned, passed as not
  applicable without examining anything, or had its finding
  accepted by a baseline is a `warning`. The summary line, for example
  "Controls: 2 of 3 passed (1 not run)", names every outcome that is not a
  pass.
- **Strict file:** a JSON object whose keys are control names (at most 200
  characters, not empty) and whose values are non-empty lists of distinct
  check names of the default suite. A file that is missing, not a regular
  file, larger than 1 MiB, empty, not JSON or shaped otherwise, or that names
  an unknown check, is exit `2` before any request. Messages name the path,
  the control's position and a check name, never other text of the file.
  Give each control name once: JSON keeps only the last list of a repeated
  name, and that is not reported.
- **Markdown and html only:** the table exists only in those two reports, so
  `--controls` needs `--format markdown` or `html`, or an
  `--output markdown=<path>` or `html=<path>`; otherwise it is exit
  `2`. The GitHub step summary, which is markdown, shows the table too. With
  `--all`, every instance block has its own table.
- **Never a verdict:** the table changes no row, no summary count and not the
  exit code. Control names are neutralised like every other cell.

The library takes the same mapping: `parseControlMapping(text)` (from
`holdshort/report`) returns it, the `controls` option of `formatMarkdown`,
`formatMarkdownAll`, `formatHtml` and `formatHtmlAll` renders it, and `controlStates(report, controls)` gives
the states.

## Coverage summary

A green run says nothing about records no check looked at. When `run` has an
update set (`--update-set`) or a scope (`--scope`), it reads the release's
records after the checks and adds one line saying what the gate did **not**
look at:

```text
Coverage (update set): examined 120 of 150 records; 27 records of 4 types were not examined by any check (sys_ui_policy 12, sys_hub_flow 8, sys_ux_macroponent 5, +1 more type); 3 records unclassified.
```

- **The release:** with an update set, its `sys_update_xml` rows (and those
  of the sets batched under it); otherwise the scope's `sys_metadata` rows.
  The update set wins when both are given.
- **Record type:** in scope mode, `sys_class_name`. In update-set mode, the
  type comes from the record's `name` (`<table>_<sys_id>`, or composite such
  as `sys_dictionary_<table>_<column>`): the longest table name in
  `sys_db_object` that prefixes it. A name that matches no table is
  **unclassified** and is never counted as examined.
- **Examined** means a check that executed lists the type's table in its
  tables or optional tables (see `holdshort explain <check>`). It says a check read that
  table, not that the record passed. A check deselected by `--only` /
  `--skip` or a severity policy `off`, a check that skipped (a missing input,
  option, credential or table) and a check that ended in `error` examine
  nothing.
- **The marker:** the row of a check that examined nothing carries
  `examined: false` and a `skipReason` (`missingInput`, `notConfigured`,
  `invalidOption`, `noCredentials`, `insufficientRights`, `missingTable` or
  `notApplicable`) in the JSON report, and its status is `warn`;
  only `notApplicable` may be `pass`. A custom check sets the same two fields on its result.
- **Never a verdict:** the summary adds no result row and never changes
  `ok`, the summary counts or the exit code. If the record read is
  ACL-trimmed, hits the row cap or fails, the line starts with `!` and says
  `incomplete` or `not available` and why; it is never shown as full
  coverage. A release with no records prints no line, and so does a run
  without an update set or a scope.
- **Where it appears:** `pretty` prints the line after the summary;
  `markdown` and `html` add it under the table with every record type in a
  folded table; `json` carries the full object as `report.coverage` (`source`,
  `complete`, `records`, `examinedRecords`, `notExaminedRecords`,
  `notExaminedTypes`, `unclassified`, `types[]`, `note`). Every other format
  keeps stdout as it was and prints the line on stderr.
- **Reads:** update-set mode reads `sys_update_set`, `sys_update_xml`
  (`name`) and, when the set has records, every `sys_db_object` row once
  (`sys_id`, `name`, `super_class`); scope mode reads `sys_scope` and
  `sys_metadata` (`sys_class_name`). The checks already read these tables,
  so no new access is needed. Values, payloads and URLs are never printed.

## Release seal

A run with an update set or a scope also writes `report.seal` into the JSON
report: a digest of the release as the gate saw it, for
[`holdshort verify`](cli.md#verify-a-gated-release-verify) to compare against
just before the commit (`verify --json` prints the outcome and both digests
as a [document](cli.md#verify---json)).

```json
"seal": {
  "algorithm": "holdshort-seal-v1",
  "source": "update set",
  "target": "0123456789abcdef0123456789abcdef",
  "complete": true,
  "digest": "<64 hex digits>",
  "records": 42,
  "sets": 2
}
```

- **What is sealed:** with an update set, every `sys_update_xml` row of the
  set and of the sets batched under it (`sys_id`, `update_set`,
  `sys_updated_on`, `sys_mod_count`, `payload_hash`; `payload_hash` is empty
  on some rows, which is allowed) plus the list of those sets. With a scope,
  the app's `sys_scope.version` plus every `sys_metadata` row of the scope
  (`sys_id`, `sys_updated_on`, `sys_mod_count`). The update set wins when
  both are given. The payload is never requested.
- **Canonical encoding:** each row is a JSON array of strings, one per line,
  and the lines are sorted, so values cannot run into each other and the
  order rows come back in does not matter. A first line names the algorithm,
  the source, the target and the sorted set list (or the app version), so a
  seal of one release never matches another. The digest is SHA-256 in
  lower-case hex.
- **When it is read:** before the checks, so a change made while the gate
  runs also fails `verify`.
- **Signature:** with `SNPF_SEAL_KEY` set, the seal also carries
  `"signature": { "algorithm": "hmac-sha256", "value": "<64 hex digits>" }`,
  an HMAC over the whole run that `verify` checks; see
  [Signed reports](cli.md#signed-reports-snpf_seal_key).
- **Fail closed:** a read that is ACL-trimmed, hits the row cap, fails,
  returns no rows without a pre-trim count, or returns rows it cannot digest
  (no `sys_id`, a duplicate, an empty `sys_updated_on` or `sys_mod_count`)
  gives `complete: false`, no `digest` and a `note` saying why. So does a
  run without an instance URL, a `--replay` run, an interrupted run and a
  [partial run](#partial-runs). `verify` never accepts such a seal, nor any
  report marked partial.
- **Never a verdict:** the seal adds no result row and never changes `ok`
  or the exit code. It is written only into `json` (stdout or
  `--output json=<file>`).
- **Not a signature:** the digest is unsigned. It detects a release that
  changed after the gate, not someone who can edit both the report and its
  seal; keep the report where only the pipeline can write it.

## Release content summary

`--format release` (or `--output release=<file>`) describes what the gated
release contains, for a change advisory board or a Change Request: the other
formats say whether the release passed, this one says what is in it.

```sh
npx holdshort run prod --update-set <sys_id> --output release=release.md
```

- **The release:** with an update set, its `sys_update_xml` rows and those
  of the sets batched under it; otherwise the scope's `sys_metadata` rows.
  The update set wins when both are given. A record's class comes from the
  same resolver as the [coverage summary](#coverage-summary).
- **Sections:** the gate verdict line (the report's own `ok` and counts,
  with a note under `--fail-on warn`) and the coverage line; then
  _Artifacts by class and action_ (one column per `action`); _Deletes_
  (`DELETE` rows and who deleted them); _Schema changes_ (table definitions,
  Dictionary, dictionary override and index records); _Data records_
  (records whose class does not extend `sys_metadata`, with role and group
  grants marked, plus the records whose class could not be traced or
  resolved); _Custom tables_; _Authors_ (per author, how many records they
  created and last updated); and _Authors per artifact_ (every record with
  its `sys_created_by` / `sys_updated_by`, folded in `<details>`). In update
  set mode the authors are those of the customer update record.
- **Custom tables, honestly:** a table definition is a `sys_db_object`
  record in the release; its sys_id is looked up in `sys_db_object` to name
  the table, and a name starting with `u_` or `x_` counts as custom. A
  definition travels both when a table is created and when it is changed,
  so the summary lists the custom tables whose definition is in the release
  and says that it cannot tell which are new on the target. A definition
  whose table cannot be resolved is listed as such.
- **Scope mode** lists application files only: deletes are not visible
  (a scope holds the files that exist) and a scope holds no data records;
  both sections say so.
- **Never presented as complete when it is not:** a read that is
  ACL-trimmed, hits the row cap, fails or returns no rows without a pre-trim
  count puts a `⚠️ Incomplete` (or `not available`) line, with the reason,
  before any list. A run without an instance URL, an interrupted run and an
  instance whose run stopped say that the release was not read. A run with
  neither an update set nor a scope says there is no release to describe.
- **Escaped:** display names, author names and record keys come from the
  instance and are escaped like the `markdown` cells (links, images,
  emphasis, `|`, HTML and `@` mentions are neutralised).
- **Only when asked for:** the content is read after the checks only when
  `release` or `release-json` is the `--format` or an `--output` format, so other runs make no
  extra request. It never adds a result row and never changes `ok` or the
  exit code. It is never attached to the report, so author names appear in
  these two formats only, not in `json`, `sarif`, the other formats or the
  `--trace` file. A `--record` recording stores the release read with
  `sys_created_by` / `sys_updated_by` pseudonymised (unless `--record-raw`).
- **`--all`:** a roll-up of the verdicts (`**dev** ✅ · **prod** ❌`), then
  one block per instance, each with its own release.
- **Reads:** update set mode reads `sys_update_set`, `sys_update_xml`
  (`sys_id`, `name`, `action`, `target_name`, `sys_created_by`,
  `sys_updated_by`) and, when the set has records, every `sys_db_object` row
  once; scope mode reads `sys_scope`, `sys_metadata` (`sys_id`,
  `sys_class_name`, `sys_name`, `sys_created_by`, `sys_updated_by`) and,
  when the scope has table definitions, `sys_db_object`. The payload is
  never requested. An author field hidden by a field ACL shows as
  _unknown_.
- **As data:** `--format release-json` is the same content as a JSON
  document; see [Release content as JSON](#release-content-as-json). The
  `json` report itself still carries no release content and no author name.

### Release content as JSON

`--format release-json` (or `--output release-json=<file>`) writes the
release content summary as one JSON document, so a change-management
integration can attach it to a Change Request or evaluate it. It holds the
facts the Markdown shows and no others (no payload, no field value, no
instance URL), is read under the same conditions, and like `release` it
never changes `ok` or the exit code.

```sh
npx holdshort run prod --update-set <sys_id> --output release-json=release.json
```

```json
{
  "schemaVersion": 1,
  "tool": { "name": "holdshort", "version": "1.0.0" },
  "generatedAt": "2026-12-01T10:00:00.000Z",
  "runs": [
    {
      "instance": "prod",
      "verdict": {
        "gate": "passed",
        "ok": true,
        "failOn": "fail",
        "summary": { "pass": 41, "warn": 2, "fail": 0, "error": 0 },
        "partial": false,
        "partialReasons": [],
        "partialNote": null
      },
      "coverage": {
        "source": "update set",
        "complete": true,
        "note": null,
        "records": 12,
        "examinedRecords": 12,
        "notExaminedRecords": 0,
        "notExaminedTypes": 0,
        "unclassified": 0
      },
      "release": {
        "status": "complete",
        "reason": null,
        "source": "update set",
        "target": "<sys_id>",
        "sets": 2,
        "content": {
          "records": 12,
          "byClass": { "status": "complete", "reason": null, "classes": [] },
          "deletes": { "status": "complete", "reason": null, "records": [] },
          "schemaChanges": {
            "status": "complete",
            "reason": null,
            "records": []
          },
          "dataRecords": {
            "status": "complete",
            "reason": null,
            "records": [],
            "untraced": { "records": 0, "classes": [] },
            "unclassified": { "records": 0 }
          },
          "customTables": {
            "status": "complete",
            "reason": null,
            "definitions": 0,
            "custom": [],
            "other": [],
            "unresolved": [],
            "newOnTarget": "unknown",
            "newOnTargetReason": "a table definition travels both when a table is created and when it is changed, so the release does not tell which tables are new on the target"
          },
          "authors": { "status": "complete", "reason": null, "authors": [] },
          "artifacts": { "status": "complete", "reason": null, "records": [] }
        }
      }
    }
  ]
}
```

- **`runs`** has one entry per instance, also for a single run; `instance`
  is the registry name, or `null` for an `--instance` run. Under `--replay`
  each run carries a `replay` object (`dir`, `recordedAt`), as in the `json`
  report.
- **`verdict`** is the Markdown's verdict line: `ok` is the report's own
  `ok`, `summary` its counts and `failOn` the threshold. `gate` is
  `"passed"` or `"failed"`, and `"unknown"` for a
  [partial run](#partial-runs), whose `ok` says only how the checks that ran
  ended; `partialReasons` and `partialNote` say why.
- **`coverage`** holds the counts of the [coverage summary](#coverage-summary).
  It is `null` when the run recorded none, which does not mean every record
  was examined; `complete: false` comes with a `note`.
- **`release.status`** says how much was read: `complete`; `incomplete`
  (`content` holds only the records that could be read); `unavailable`
  (nothing could be read, the run stopped, the budget was spent or no
  instance URL resolved: `content` is `null`, which does not mean the
  release is empty); `none` (the run named no update set and no scope).
  `reason` is `null` only for `complete`. `sets` is the update set plus the
  sets batched under it, `null` in scope mode.
- **Every section** of `content` has its own `status` and `reason`:
  `complete` (the list is the whole truth), `incomplete` (more may exist)
  or `unknown` (it cannot be told; the list is `null`). An empty list means
  "none" only next to `"status": "complete"`. After an incomplete read every
  section is `incomplete`. In addition:
  - `deletes` and `dataRecords` are `unknown` with `records: null` in scope
    mode: a scope lists the application files that exist.
  - `dataRecords` is `incomplete` when a record's class could not be traced
    to `sys_metadata` (`untraced`) or matched to a table (`unclassified`):
    those records may be data.
  - `customTables` is `incomplete` when a table definition resolves to no
    table name (`unresolved`): it may define a custom table. `newOnTarget`
    is always `"unknown"`.
- **Records** carry `class` (`null` when unclassified), `record` (the
  record key), `name` (the display name, `""` when the instance has none)
  and `action` (`sys_update_xml.action`; `""` when empty, `null` in scope
  mode). `deletes` adds `deletedBy`, `dataRecords` adds `access` (`"grants"`
  or `"revokes"` for a role or group grant, else `null`), `artifacts` adds
  `createdBy` and `updatedBy`. `byClass.classes` counts `records` per class
  and per `action` (`actions` is `null` in scope mode). An author name that
  is empty or hidden by a field ACL is `null`.
- **Instance text is not escaped for Markdown here:** display names, author
  names and record keys are JSON strings with their original characters
  (control characters as `\uXXXX` escapes, as in the `json` report). Escape
  them for wherever you render them.
- **Author names** are in this document as they are in the Markdown one;
  keep the file where the change record's readers may see them.
- **Library:** `releaseDocument(runs, { version })` and `formatReleaseJson`
  on `holdshort/report` build the same document from `readReleaseContent`.

## Partial runs

A run that did not cover the whole gate is **partial**: a run whose request
budget ran out (`--max-requests`, see
[Plan and request budget](cli.md#plan-and-request-budget)), and a re-run of
an earlier report's failures (`--rerun-failed`, see
[Re-run failures](cli.md#re-run-failures)). Its `ok` says only
how the checks that ran ended, never that the gate is green, and every format
says so:

| Format     | Where the partial marker is                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| `pretty`   | a leading `!` line with the note, and `(partial run, not the gate's verdict)` after the summary      |
| `json`     | `report.partial: true` and `report.partialReasons` per run, and `partial: true` on the envelope      |
| `junit`    | the suite's `partial` and `partialReasons` properties, and the note in its `<system-out>`            |
| `sarif`    | `properties.partial` / `partialReasons` on the run, and an invocation notification carrying the note |
| `markdown` | `(partial run)` in the heading, the note as a quote below it, and `(partial)` in the `--all` roll-up |
| `html`     | `Partial run` (or `Failed (partial run)`) as the verdict, never `Passed`, and the note in the banner |
| `github`   | a leading `::warning title=holdshort partial run::` annotation, and a tail on the summary line       |
| `azure`    | a leading `##vso[task.logissue type=warning;code=holdshort]` issue, and a tail on the summary line   |
| `gitlab`   | a leading `minor` issue (`check_name` `holdshort`) carrying the note                                 |
| `sonar`    | a leading `holdshort.warn` issue carrying the note                                                   |
| `release`  | `Partial run, not the gate verdict` in place of `Gate verdict`, and the note below it                |

`partialReasons` names why: `max-requests` (the budget was spent; the run also
has a `preflight:max-requests` `error` row and exits `3`) and `rerun-failed`
(only the earlier failures ran; exit `0` says only that they pass now). A partial run's
seal is incomplete, and `verify` refuses any report marked partial. Inside GitHub Actions the step
outputs get `partial=true` as well.

## JSON output

`--format json` prints one envelope (plus a trailing newline):

```json
{
  "schemaVersion": 1,
  "tool": { "name": "holdshort", "version": "1.0.0" },
  "generatedAt": "2026-10-24T08:00:00.000Z",
  "ok": false,
  "runs": [
    {
      "instance": "dev",
      "url": "https://dev12345.service-now.com",
      "report": { "ok": false, "results": [], "summary": {} }
    }
  ]
}
```

`ok` is `true` only when every run is ok. Each run's `report` is the full
`PreflightReport` (`ok`, `results[]` with any `findings`, `summary`). `instance`
is the registry name and is left out for an ad-hoc `--instance` run; `url` is
the instance origin only, so credentials and paths never appear. `--timings`
adds a `timings` object to each run. A run with an update set or a scope adds
`report.coverage` (see [Coverage summary](#coverage-summary)) and
`report.seal` (see [Release seal](#release-seal)). A partial run adds
`report.partial` and `report.partialReasons`, and the envelope's `partial`
(see [Partial runs](#partial-runs)). `drift`
prints the same envelope with one run. `schemaVersion` changes only on a
breaking shape change.

The JSON Schema (draft 2020-12) ships in the package as
`holdshort/schemas/report.v1.json` (and `finding.v1.json` for a
single `Finding`) and is published at
<https://ivanbbaev.github.io/servicenow-preflight/schemas/report.v1.json>. It is
generated from the TypeScript types (`npm run gen:schema`), and `npm run check`
fails when the committed copy is stale. The library builds the same envelope
with `toEnvelope(runs, { version })` and `formatJson(envelope)`.

Three commands read a saved JSON report: `run --rerun-failed <file>`
([Re-run failures](cli.md#re-run-failures)), `verify --report <file>`
([Verify a gated release](cli.md#verify-a-gated-release-verify)) and
`diff <old.json> <new.json>`
([Compare two reports](cli.md#compare-two-reports-diff)), which lists the
findings that are new, fixed and unchanged between two of them.
