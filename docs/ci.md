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
- **An HTML report** for people outside the pipeline: add
  `--output html=preflight.html` and upload the file as a job artifact. It is
  one self-contained file (see [HTML report](reports.md#html-report)).
- **SonarQube**: write `--output sonar=holdshort-sonar.json` with
  `SNPF_REPORT_PATH` set to a file your analysis indexes, then pass
  `sonar.externalIssuesReportPaths=holdshort-sonar.json` to the scanner.

## Bitbucket Pipelines and Jenkins

Two more templates live in [`ci/`](../ci/); `holdshort init --ci bitbucket`
and `--ci jenkins` write the same files into your repository. Both pin the CLI
to the exact release they come from, never `latest`, pass an explicit npm
registry, and take the credentials from the environment only.

> **Not run by the maintainer.** Both templates were written from the
> products' documented syntax and are not yet confirmed on a Bitbucket or
> Jenkins server. The files `init` writes are checked for their shape, the
> pinned version and the report paths, not for how the products run them.
> Treat them as unverified until they pass in your pipeline, and please
> [report](../SUPPORT.md) what needed changing.

**Bitbucket Pipelines** — copy
[`ci/bitbucket/bitbucket-pipelines.yml`](../ci/bitbucket/bitbucket-pipelines.yml)
to `bitbucket-pipelines.yml` in the repository root, or merge its step into the
file you have:

```yaml
image: node:22

definitions:
  steps:
    - step: &holdshort
        name: holdshort
        script:
          - >-
            npx --yes --registry=https://registry.npmjs.org/
            holdshort@X.Y.Z run
            --output junit=test-results/holdshort.xml
            --output json=snpf.json
            --output markdown=snpf.md
        artifacts:
          - snpf.json
          - snpf.md

pipelines:
  branches:
    main:
      - step: *holdshort
  custom:
    holdshort:
      - step: *holdshort
```

- **Variables.** Add `SNPF_INSTANCE`, `SNPF_USER` and `SNPF_PASS` under
  _Repository settings › Repository variables_ and mark the credentials
  **Secured**, so Bitbucket masks them in the log. Bitbucket puts repository
  variables in the script's environment, so the file maps nothing and no
  secret is on the command line. A deployment variable reaches only a step
  that names a `deployment:` environment; the template's step does not.
- **Reports.** Bitbucket picks up JUnit XML by itself from a directory named
  `test-results` or `test-reports`, which is why the JUnit file is written to
  `test-results/`, and the pipeline shows the checks as test results.
  `snpf.json` and `snpf.md` are the step's artifacts. Whether Bitbucket keeps
  the artifacts of a failed step is not yet confirmed.
- **When it runs.** On pushes to `main` and by hand (_Run pipeline_ ›
  `custom: holdshort`), not on pull requests: the step holds the instance
  credentials. The `pull-requests` pipeline is in the file as a comment.
- **Build status.** Any exit code but `0` fails the step. Bitbucket shows no
  difference between them; the code is in the step's log: `1` a check blocked
  the release, `2` a usage or configuration error (a variable that is not
  defined), `3` the tool could not run, or the request budget ran out before
  the whole gate was covered (a [partial run](reports.md#partial-runs)). Only
  `3` is worth a re-run.

**Jenkins** — copy [`ci/jenkins/Jenkinsfile`](../ci/jenkins/Jenkinsfile) to
`Jenkinsfile` in the repository root, or merge its stage and `post` block into
the pipeline you have:

```groovy
pipeline {
  agent {
    docker { image 'node:22' }
  }
  stages {
    stage('holdshort') {
      steps {
        withCredentials([
          usernamePassword(
            credentialsId: 'holdshort-servicenow',
            usernameVariable: 'SNPF_USER',
            passwordVariable: 'SNPF_PASS'
          )
        ]) {
          sh '''
            export npm_config_cache="$WORKSPACE/.npm-cache"
            npx --yes --registry=https://registry.npmjs.org/ \
              holdshort@X.Y.Z run \
              --output junit=snpf-junit.xml \
              --output json=snpf.json \
              --output markdown=snpf.md
          '''
        }
      }
    }
  }
  post {
    always {
      junit testResults: 'snpf-junit.xml', allowEmptyResults: true
      archiveArtifacts artifacts: 'snpf.json, snpf.md', allowEmptyArchive: true
    }
  }
}
```

- **Node.js 22.** The default is a `docker { image 'node:22' }` agent (the
  Docker Pipeline plugin, and Docker on the agent): the Jenkinsfile itself
  fixes the Node version and nothing is installed on the controller. Without
  Docker, use the NodeJS plugin: `agent any` plus `tools { nodejs 'node-22' }`,
  where `node-22` is a Node.js 22 installation under _Manage Jenkins › Tools_.
- **Credentials.** Create a _Username with password_ credential with the ID
  `holdshort-servicenow`; `withCredentials` binds it to `SNPF_USER` and
  `SNPF_PASS` for the steps inside it, and Jenkins masks both in the log.
  `init --auth oauth-client` binds the same kind of credential to the OAuth
  client ID and secret, `--auth bearer` a _Secret text_ credential to
  `SNPF_TOKEN`, and `--auth mtls` two _Secret file_ credentials whose paths
  the script passes on as `@path` values. Set `SNPF_INSTANCE` as a global
  environment variable (_Manage Jenkins › System › Global properties_) or in
  an `environment { }` block, or put `instanceUrl` in the config file.
- **Keep the `sh` string single-quoted.** In a double-quoted Groovy string,
  Groovy would put a secret into the command text before the shell runs,
  where the process list shows it; Jenkins warns about exactly that. The
  template's script names no credential: the CLI reads them from the
  environment.
- **Reports.** `junit` puts the checks under the build's _Test Result_, and
  `archiveArtifacts` keeps `snpf.json` and `snpf.md` with the build. Both are
  in `post { always { … } }`, so a failed gate still publishes them.
- **Build status.** Any exit code but `0` fails the stage and the build, with
  the same meanings as above (`1` blocked, `2` usage or configuration, `3`
  could not run or partial); the code is in the console log. The file sets no
  trigger: the job decides when it runs, and it holds the instance
  credentials, so do not let it build pull requests from authors who are not
  trusted with them.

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
of `CI` (GitHub Actions, GitLab, Bitbucket Pipelines and most others), `TF_BUILD` (Azure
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
