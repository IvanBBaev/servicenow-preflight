[Holdshort](../README.md) › CI integration

# CI integration

`holdshort` exits non-zero on failure, so a single step gates a
pipeline. Exit `1` means a check blocked the release; exit `3` means the tool
could not run (network, instance outage, unreadable file) — a pipeline can retry
on `3` and treat only `1` as a blocked change.

## GitHub Action

The repo is also a composite action. One step installs the CLI, runs the
checks, uploads SARIF to code scanning and writes the step summary:

```yaml
name: ServiceNow preflight
on:
  workflow_dispatch:
  push:
    branches: [main]
  # Not pull_request: this job holds the instance credentials. Enable it only
  # when every PR author is trusted with them.

jobs:
  preflight:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write # to upload SARIF
    steps:
      - uses: actions/checkout@v7
      - id: preflight
        uses: IvanBBaev/servicenow-preflight@vX.Y.Z # pin a release tag or SHA
        env:
          SNPF_INSTANCE: ${{ secrets.SNPF_INSTANCE }}
          SNPF_USER: ${{ secrets.SNPF_USER }}
          SNPF_PASS: ${{ secrets.SNPF_PASS }}
        with:
          scope: x_acme_app # without a scope the app checks skip
          fail-on: warn
      - if: always()
        run: echo "pass=${{ steps.preflight.outputs.pass }} fail=${{ steps.preflight.outputs.fail }}"
```

The action needs a release that ships it (the first release after 0.5.0);
by default it runs the CLI version matching its own `vX.Y.Z` tag. Pinned to a
commit SHA, a major tag or a branch, it runs the version in that checkout's
`package.json`, so a SHA pin also pins the npm package; it never falls back to
`latest` (pass `version: latest` to opt in). npx resolves it from
`https://registry.npmjs.org/` explicitly, so a `.npmrc` in the checked-out
repo cannot swap the package that receives the credentials; set `registry`
to use a mirror. Credentials are never inputs — pass them through `env:`.

> **Untrusted pull requests.** Fork pull requests get no secrets under
> `pull_request`, which is the safe default. Never pair `pull_request_target`
> (or `workflow_run`) with a checkout of the pull request's head; keep the
> credentials in a protected environment, set `SNPF_INSTANCE` and
> `SNPF_ALLOWED_HOSTS` as CI variables, pass `--config` from a path the pull
> request cannot change, and grant only the `permissions:` shown above. See the
> [threat model](../SECURITY.md#threat-model).

| Input               | Default              | Meaning                                                 |
| ------------------- | -------------------- | ------------------------------------------------------- |
| `version`           | the action's version | npm version / tag, or a local package path              |
| `args`              | `run`                | subcommand and extra flags, split on spaces             |
| `instance`          |                      | registry instance (`--env`)                             |
| `config`            |                      | config file (`--config`)                                |
| `scope`             |                      | target app scope, name or sys_id (`--scope`)            |
| `update-set`        |                      | target update set sys_id (`--update-set`)               |
| `only` / `skip`     |                      | comma-separated check names                             |
| `fail-on`           | `fail`               | exit threshold: `fail` or `warn`                        |
| `sarif`             | `true`               | upload SARIF (needs `security-events: write`)           |
| `sarif-category`    | `holdshort`          | code scanning category                                  |
| `summary`           | `true`               | write the Markdown report to the step summary           |
| `replay`            |                      | recording directory (`--replay`); no credentials needed |
| `registry`          | npmjs                | npm registry npx resolves the CLI from (your mirror)    |
| `node-version`      | `22`                 | Node.js to set up                                       |
| `working-directory` | `.`                  | directory to run in                                     |

Outputs: `ok`, `pass`, `warn`, `fail`, `error` (summed over every instance),
`sarif-file` and `report-json` (paths under `runner.temp`), and `exit-code`
(`1` a check failed, `3` the tool could not run). On pull requests
from forks set `sarif: false` — the token cannot upload there. The repo's own
`action-selftest` workflow runs the action against the committed
`test/fixtures/replay-sample` recording with no secrets.

## GitLab CI and Azure Pipelines

Ready-made templates live in [`ci/`](../ci/). GitLab — include the job and set
the `SNPF_*` variables as masked CI/CD variables:

```yaml
include:
  - remote: https://raw.githubusercontent.com/IvanBBaev/servicenow-preflight/vX.Y.Z/ci/gitlab/servicenow-preflight.gitlab-ci.yml

holdshort:
  variables:
    SNPF_ARGS: run --fail-on warn
```

It publishes a JUnit report plus JSON and Markdown artifacts. Both templates
default to the exact CLI version of the release they come from (`SNPF_VERSION`
in GitLab, the `version` parameter in Azure), never `latest`, and pass an
explicit npm registry (`SNPF_NPM_REGISTRY` / `registry`). Upgrade by moving the
include tag or the version together. Azure Pipelines
— copy [`ci/azure/servicenow-preflight.yml`](../ci/azure/servicenow-preflight.yml)
into your repo and use it as a step template; it maps the secret variables
`SNPF_INSTANCE`, `SNPF_USER` and `SNPF_PASS`, publishes JUnit test results and
a JSON artifact:

```yaml
steps:
  - template: ci/azure/servicenow-preflight.yml
    parameters:
      args: run --baseline
```

The templates do not add the formats below; add them to `SNPF_ARGS` / `args`
when you want them. The issues they produce point at a file, not a record —
see [records are not files](reports.md#records-are-not-files).

- **GitLab Code Quality** (the merge request Reports tab):

  ```yaml
  holdshort:
    variables:
      SNPF_ARGS: run --output gitlab=gl-code-quality.json
    artifacts:
      reports:
        codequality: gl-code-quality.json
  ```

- **Azure Pipelines issues** on the run summary: `args: run --format azure`
  (stdout is then the logging commands, not the pretty report).
- **SonarQube**: write `--output sonar=holdshort-sonar.json` with
  `SNPF_REPORT_PATH` set to a file your analysis indexes, then pass
  `sonar.externalIssuesReportPaths=holdshort-sonar.json` to the scanner.

## Plain `npx`

For annotations without any upload step, use `--format github` instead — each
failing or warning check shows up on the run summary and the PR's Checks tab:

```yaml
jobs:
  preflight:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: npx --yes holdshort@X.Y.Z --format github
        env:
          SNPF_INSTANCE: ${{ secrets.SNPF_INSTANCE }}
          SNPF_USER: ${{ secrets.SNPF_USER }}
          SNPF_PASS: ${{ secrets.SNPF_PASS }}
```

Store credentials as CI secrets — the tool only ever reads them from the
environment. Pin an exact version in CI (`@X.Y.Z`, not `latest`), so a re-run
of change N uses the code that gated it. For an integrity check as well, add
the package as a dev dependency instead: the lockfile records its `integrity`
hash, `npm ci` verifies it, and `npm audit signatures` checks the registry
signature and provenance attestation before `npx holdshort` runs
the local copy.

A missing secret fails closed. When the run is under CI and no credentials
resolve, `run` and `sync` stop with exit `2` before any request. CI means any
of `CI` (GitHub Actions, GitLab and most others), `TF_BUILD` (Azure
Pipelines), `JENKINS_URL` (Jenkins), `TEAMCITY_VERSION` (TeamCity) or
`BUILDKITE` (Buildkite) set to anything but empty, `0` or `false`; the message
names the variable it found:

```text
No credentials resolved for https://acme.service-now.com and CI is set. Set SNPF_USER and SNPF_PASS (basic), SNPF_TOKEN (bearer), SNPF_API_KEY, SNPF_OAUTH_CLIENT_ID and SNPF_OAUTH_CLIENT_SECRET (OAuth), or SNPF_MTLS_CERT and SNPF_MTLS_KEY (mTLS); a missing or renamed CI secret reads as unset. Pass --allow-no-auth for an anonymous instance.
```

Azure Pipelines does not leave an undefined variable empty: it passes the
literal text `$(NAME)` on. Under `TF_BUILD` a credential variable that holds
only such text counts as unset, with a stderr warning that names it, so it is
never sent to the instance as a login.

No instance URL fails closed the same way: under CI, a `run` with no
`--instance`, no `SNPF_INSTANCE` (an empty value counts as unset) and no
`instanceUrl` in the config file stops with exit `2`, even with
`--allow-no-auth`. Outside CI the run goes on, and a narrowed run (`--only`)
that leaves out `instance-url-configured` gets a `preflight:instance` fail
row, so a run that checked nothing against an instance never exits `0`.

Half a credential set is exit `2` everywhere, CI or not, and names the missing
variable (`SNPF_USER is set but SNPF_PASS is not.`). Pass `--allow-no-auth`
only for an instance that really needs no credentials.

## Several formats in one run, step summary and outputs

`--output <format>=<path>` writes an extra copy of the report (repeatable), so
one run can print annotations and still leave SARIF and JUnit files for upload
steps. Each file is written atomically and its folders are created.

Inside GitHub Actions the run also appends the markdown report to the job's
step summary (`GITHUB_STEP_SUMMARY`; turn it off with `--no-summary` or
`SNPF_SUMMARY=0`) and writes `ok`, `pass`, `warn`, `fail` and `error` to the step
outputs (`GITHUB_OUTPUT`), summed over every instance, plus `partial=true` when
a run is partial ([Partial runs](reports.md#partial-runs)):

```yaml
- id: preflight
  run: >
    npx holdshort --format github
    --output sarif=reports/preflight.sarif
    --output junit=reports/junit.xml
- if: always() && steps.preflight.outputs.warn != '0'
  run: echo "Preflight warned ${{ steps.preflight.outputs.warn }} time(s)"
```

## Credential-free CI

A reviewed recording committed to the repo lets pull-request CI run every
check with no instance secrets at all — useful for forks and for testing your
own policy, baseline and report wiring:

```yaml
- run: npx holdshort run --replay fixtures/dev --format github
```

Refresh the recording (`--record`) from a job or machine that does have
credentials when the instance or the checks change.
