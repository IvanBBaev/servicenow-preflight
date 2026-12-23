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
  (`table/sys_id.field:line`), so code scanning tracks findings one by one; a
  row without findings yields one result, and a row whose finding list was
  truncated keeps a row result that counts the rest.
- **`markdown`** — a GitHub-flavoured Markdown block for a pull-request comment:
  a `###` heading with the instance and verdict, the bold summary, and a table
  ordered fail → warn → pass (more than five pass rows fold into `<details>`).
  Cell text is neutralised (`|`, newlines, `&`/`<`/`>`, backticks, the link,
  image and emphasis characters `[ ] ( ) ! * _ ~ \`, and `@` mentions), so a
  message from an instance can neither break the table nor render a link, an
  image or a ping in the PR comment. Fail and warn rows also carry the check's remediation hint on
  a second line (`<br><sub>Fix: …</sub>`); pass rows do not. With `--all`, a one-line roll-up (`**dev** ✅ · **prod** ❌`)
  leads one block per instance.
- **`github`** — GitHub Actions workflow commands: one `::error` (fail, error)
  or `::warning` (warn) line per non-`pass` check, titled with the check (and the
  instance under `--all`), then the plain summary line. Inside a GitHub job they
  become annotations on the run and the PR's Checks tab with no upload step;
  anywhere else the raw command lines are printed.

The row-level formats tell the same verdict as the exit code: under
`--fail-on warn` a `warn` row no baseline accepted is a JUnit `<failure>`
(counted in `failures`), a SARIF `error` and an `::error`, and the `github`
summary line ends with `— failing: --fail-on warn`. A row with a status the
runner does not know counts as a failure in the summary and renders as one;
a row without a message renders with an empty message instead of failing the
reporter. The summary counts stay the row counts. Library callers pass the
threshold as `{ failOn }` (`ReportFormatOptions`) to `formatJUnit(report, opts)`,
`formatSarif(report, checks, opts)` and `formatGitHubAnnotations(report,
instance, opts)`; in `formatJUnitSuites` / `formatGitHubAnnotationsAll` a
`NamedReport` may carry its own `failOn`.

```bash
holdshort --format junit > preflight-junit.xml
holdshort --format sarif > preflight.sarif
holdshort --json | jq '.runs[0].report.summary'
holdshort --format markdown > preflight.md
gh pr comment "$PR_NUMBER" --body-file preflight.md
```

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
- **Never a verdict:** the summary adds no result row and never changes
  `ok`, the summary counts or the exit code. If the record read is
  ACL-trimmed, hits the row cap or fails, the line starts with `!` and says
  `incomplete` or `not available` and why; it is never shown as full
  coverage. A release with no records prints no line, and so does a run
  without an update set or a scope.
- **Where it appears:** `pretty` prints the line after the summary;
  `markdown` adds it under the table with every record type in a folded
  table; `json` carries the full object as `report.coverage` (`source`,
  `complete`, `records`, `examinedRecords`, `notExaminedRecords`,
  `notExaminedTypes`, `unclassified`, `types[]`, `note`). Every other format
  keeps stdout as it was and prints the line on stderr.
- **Reads:** update-set mode reads `sys_update_set`, `sys_update_xml`
  (`name`) and, when the set has records, every `sys_db_object` row once
  (`sys_id`, `name`, `super_class`); scope mode reads `sys_scope` and
  `sys_metadata` (`sys_class_name`). The checks already read these tables,
  so no new access is needed. Values, payloads and URLs are never printed.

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
`report.coverage` (see [Coverage summary](#coverage-summary)). `drift`
prints the same envelope with one run. `schemaVersion` changes only on a
breaking shape change.

The JSON Schema (draft 2020-12) ships in the package as
`holdshort/schemas/report.v1.json` (and `finding.v1.json` for a
single `Finding`) and is published at
<https://ivanbbaev.github.io/servicenow-preflight/schemas/report.v1.json>. It is
generated from the TypeScript types (`npm run gen:schema`), and `npm run check`
fails when the committed copy is stale. The library builds the same envelope
with `toEnvelope(runs, { version })` and `formatJson(envelope)`.
