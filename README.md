# Holdshort — preflight checks for ServiceNow

<!-- badges:start -->

|                                                   [![npm version](https://img.shields.io/npm/v/holdshort?style=flat-square&logo=npm&logoColor=white&label=npm)](https://www.npmjs.com/package/holdshort)                                                   |                              [![npm downloads](https://img.shields.io/npm/dm/holdshort?style=flat-square&logo=npm&logoColor=white&label=downloads)](https://www.npmjs.com/package/holdshort)                              | [![node](https://img.shields.io/node/v/holdshort?style=flat-square&logo=nodedotjs&logoColor=white&label=node)](https://www.npmjs.com/package/holdshort) |                                 [![license](https://img.shields.io/npm/l/holdshort?style=flat-square&color=blue&label=license)](LICENSE)                                  |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| [![CI](https://img.shields.io/github/actions/workflow/status/IvanBBaev/servicenow-preflight/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI)](https://github.com/IvanBBaev/servicenow-preflight/actions/workflows/ci.yml) | [![last commit](https://img.shields.io/github/last-commit/IvanBBaev/servicenow-preflight?style=flat-square&logo=git&logoColor=white&label=last%20commit)](https://github.com/IvanBBaev/servicenow-preflight/commits/main) |             [![Known Vulnerabilities](https://snyk.io/test/npm/holdshort/badge.svg?style=flat-square)](https://snyk.io/test/npm/holdshort)              | [![built with TypeScript](https://img.shields.io/badge/built%20with-TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org) |

<!-- badges:end -->

[![docs & live demo](https://img.shields.io/badge/docs-live%20demo-2ea44f?style=flat-square)](https://ivanbbaev.github.io/servicenow-preflight/)

Pre-deployment **preflight checks** for ServiceNow — validate a target instance
and your changes _before_ you ship them. Point it at an instance and it catches
what quietly breaks a deploy: an update set that isn't really complete, failing
ATF tests, a missing plugin dependency, untranslated strings, a wide-open ACL.

- **A Store-certification pre-check.** Most app checks map to a numbered rule
  in this project's own [certification checklist](ci/certification/CHECKLIST.md),
  distilled from recurring certification findings (ACLs, REST and script
  exposure, CORS, secrets, namespacing). The numbers are ours, not
  ServiceNow's. Run them before you submit, not after a rejection;
  `holdshort explain <check>` names the rule.
- **A CI gate.** One command, non-zero exit on a blocking finding, SARIF,
  JUnit and Markdown output, and a GitHub Action.
- **A promote gate.** Compare instances along `dev → test → prod` and stop a
  promotion that would ship drift.
- **A library.** The same checks as a small, dependency-free API.

> **Renamed:** this package was published as `servicenow-preflight` up to
> 0.5.0. From 1.0 it is `holdshort`; the `servicenow-preflight` and `snpf`
> commands keep working through 1.x, and so do the `SNPF_*` variables.

> Independent, community-built project. Not affiliated with, endorsed by, or
> sponsored by ServiceNow, Inc.

## Install

**Node.js >= 22.12**, no runtime dependencies. Run it with `npx`, or install it:

```bash
npm install --save-dev holdshort   # or: npm install --global holdshort
```

Three identical binaries ship: `holdshort`, the short alias `snpf`, and
`servicenow-preflight` (the pre-1.0 name, kept through 1.x). A global install of
the old package owns those two commands, so remove it first:
`npm uninstall --global servicenow-preflight && npm install --global holdshort`.
Linux runs the full
gate on Node 22.12, 22 and 24; Windows and macOS run the build, the tests and
the pack smoke on Node 22.

## Try it offline: `demo`

No instance, config or credentials: `demo` replays the default checks against
bundled synthetic sample data. The sample app fails some checks on purpose;
the demo always exits `0`.

```bash
npx holdshort demo
```

<!-- demo-sample:start -->

```text
✓ update-set-state: Update set "Demo Requests 1.2" is complete and consistent (2 change(s)).
! atf-run: No ATF suite configured (set options.atfSuites or options.atfSuiteId); skipping.
✗ acl-role-sanity: 1 mutating ACL(s) grant public access with no role/condition/script: x_demo_app_task (write).
✗ client-callable-acl: 1 client-callable Script Include(s) have no execute ACL — any logged-in user can invoke them via GlideAjax: RequestUtils.
✗ table-crud-acl: 1 table(s) lack an active table-level ACL for every CRUD operation: x_demo_app_task (no delete ACL).
! log-leftovers: 1 log leftover(s) in 1 artifact(s): Highlight urgent (script:3, console). Use jslog() on the client, gs.info/gs.warn on the server, and remove debug alert() calls.

50 passed, 11 warnings, 3 failed
```

<!-- demo-sample:end -->

The sample above is an excerpt; the full output has one line per check.

## Quick start

```bash
# 1. Scaffold a config file and a CI pipeline (never writes credentials).
npx holdshort init --instance https://dev12345.service-now.com \
  --scope x_acme_app --ci github

# 2. Provide credentials through the environment (or an untracked .env file).
export SNPF_USER=admin
export SNPF_PASS='***'

# 3. Ask whether this account can run the gate here.
npx holdshort doctor

# 4. Run the checks.
npx holdshort
```

Most checks read only your app's records, so they need its scope (`--scope`,
`SNPF_SCOPE` or `"scope"` in the config); the rest switch on once you give
their inputs (an update set, ATF suites, required apps). A check that is
missing an input warns and says what to set — it never passes silently.

See [`init`](docs/cli.md#scaffold-a-project-init),
[`doctor`](docs/auth.md#readiness-check-doctor), the
[auth methods](docs/auth.md) and the [config file](docs/configuration.md).

## What it checks

<!-- check-count -->64 checks ship in the default suite.

| Area                   | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Instance and access    | `instance-url-configured`, `connectivity-auth`, `remote-set-preview`, `atf-enablement`, `platform-release`, `certificate-expiry`, `auth-readiness`                                                                                                                                                                                                                                                                                          |
| Update sets            | `update-set-state`, `default-set-leakage`, `update-set-collisions`, `update-set-data-records`, `source-control-branch`                                                                                                                                                                                                                                                                                                                      |
| Tests and dependencies | `atf-run`, `atf-test-quality`, `scoped-app-deps`                                                                                                                                                                                                                                                                                                                                                                                            |
| Translations           | `i18n-completeness`                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Access control         | `acl-role-sanity`, `client-callable-acl`, `rest-endpoint-security`, `script-field-exposure`, `table-crud-acl`, `ui-page-acl`, `ui-action-gating`, `acl-out-of-scope`, `portal-roles`, `module-roles`, `cors-rules`, `table-access-settings`, `cross-scope-privileges`, `public-pages`, `role-containment`, `ai-artifacts`                                                                                                                   |
| Scripts and secrets    | `script-hygiene`, `hardcoded-identifiers`, `client-script-safety`, `onchange-isloading`, `deprecated-apis`, `log-leftovers`, `secret-in-scripts`, `before-br-recursion`, `connection-credentials`, `property-privacy`, `rowcount-for-count`, `dynamic-encoded-query`, `unchecked-get`, `getrefrecord-guard`, `dotwalk-sys-id`, `sync-outbound-rest`, `gliderecord-secure`, `jelly-escaping`, `jelly-evaluate`, `external-sri`, `tabnabbing` |
| App hygiene            | `scheduled-job-run-as`, `mobile-menu-hygiene`, `table-namespace`, `inactive-artifacts`, `notification-conditions`, `notification-recipients`, `oob-table-artifacts`, `scripted-rest-versioning`, `transform-map-coalesce`, `flow-hygiene`, `store-readiness`                                                                                                                                                                                |

Each check returns `pass`, `warn` (advisory), `fail` (blocks) or `error` (the
instance could not be read). A `fail` or an `error` fails the run. Checks are
read-mostly: the only write is running the ATF suites you configure.

`holdshort list` prints the catalogue and `holdshort explain <check>` shows one
check's rule, tables, verdicts and fix. The full table is in
[docs/checks.md](docs/checks.md); the
[live catalogue](https://ivanbbaev.github.io/servicenow-preflight/) is on the
docs site.

## Exit codes and output formats

| Exit  | Meaning                                                                                     |
| ----- | ------------------------------------------------------------------------------------------- |
| `0`   | No check failed or errored.                                                                 |
| `1`   | A check failed or errored (or warned, under `--fail-on warn`) — the release is blocked.     |
| `2`   | Usage error: a bad flag, an invalid config, registry or manifest — caught before any check. |
| `3`   | The tool could not run (network, unreadable file, crash), or `--max-requests` ran out.      |
| `130` | Interrupted with Ctrl-C; the report of what ran is still printed.                           |

| `--format`     | Output                                                             |
| -------------- | ------------------------------------------------------------------ |
| `pretty`       | Human-readable lines and a summary (default).                      |
| `json`         | A versioned envelope, the same shape for one instance and `--all`. |
| `junit`        | JUnit XML, one test case per check.                                |
| `sarif`        | SARIF 2.1.0 for code scanning, one result per finding.             |
| `markdown`     | A table for a pull-request comment.                                |
| `html`         | One self-contained file for a browser or a change request.         |
| `github`       | GitHub Actions annotations.                                        |
| `azure`        | Azure Pipelines `##vso[task.logissue]` lines.                      |
| `gitlab`       | GitLab Code Quality JSON for the merge-request Reports tab.        |
| `sonar`        | SonarQube generic issue import (`rules` + `issues`, 10.3+).        |
| `release`      | What the release contains, for a change advisory board (`run`).    |
| `release-json` | The same release content as a JSON document (`run`).               |

`--output <format>=<path>` (repeatable) writes more formats in the same run. Details:
[exit codes](docs/checks.md), [report formats](docs/reports.md).

## After the gate

| Command                               | What it answers                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `holdshort run --plan`                | Which checks would run or skip, and which tables they read. Sends no request.      |
| `holdshort run --rerun-failed <file>` | Are the failures fixed? Runs only the checks that failed in that JSON report.      |
| `holdshort run --format release`      | What does the release contain? A summary for the change advisory board.            |
| `holdshort verify --report <file>`    | Is the update set still the one that passed the gate? Run it just before a commit. |
| `holdshort order <sys_id> <sys_id>…`  | In which order do several update sets have to be committed?                        |
| `holdshort diff <old> <new>`          | Which findings are new, fixed or unchanged between two JSON reports?               |

A re-run is a partial result: gate the final state with a full run. Details are in
[docs/cli.md](docs/cli.md).

## CI

The repository is a composite GitHub Action that installs the CLI, runs the
checks, uploads SARIF and writes the step summary:

```yaml
- uses: IvanBBaev/servicenow-preflight@vX.Y.Z # pin a release tag or SHA
  env:
    SNPF_INSTANCE: ${{ secrets.SNPF_INSTANCE }}
    SNPF_USER: ${{ secrets.SNPF_USER }}
    SNPF_PASS: ${{ secrets.SNPF_PASS }}
  with:
    scope: x_acme_app
    fail-on: warn
```

Credentials are never action inputs — pass them through `env:`. GitLab CI,
Azure Pipelines, Bitbucket Pipelines, Jenkins, plain `npx`, credential-free
runs and the untrusted pull-request rules are in [docs/ci.md](docs/ci.md).

## Library

```ts
import { runPreflight, createSnClient } from "holdshort";

const instanceUrl = "https://dev12345.service-now.com";
const http = createSnClient({
  instanceUrl,
  auth: {
    kind: "basic",
    user: process.env.SNPF_USER!,
    pass: process.env.SNPF_PASS!,
  },
});

const report = await runPreflight({ instanceUrl, http, scope: "x_acme_app" });
console.log(report.ok, report.summary);
```

Custom checks, subpath exports, cancellation and the gate verdict are in
[docs/library.md](docs/library.md).

## Known limits

- **Not yet run end to end on a live instance:** the tables and columns the
  checks read were compared with a real instance's dictionary, and the test
  suite runs against a simulated instance. Review the first verdicts by hand,
  and [report a wrong one](https://github.com/IvanBBaev/servicenow-preflight/issues/new/choose).
- **Domain separation:** on a domain-separated instance the results reflect
  what the service account's domain can see.
- **Read access decides coverage:** a table the account cannot read makes the
  checks that need it `error` or `fail` (never pass); `doctor` lists the gaps
  and [docs/required-access.md](docs/required-access.md) gives a
  least-privilege recipe.
- **Drift compares ATF tests, the platform release and app versions** — not
  ACLs, properties or other metadata.

## Documentation

| Page                                       | What is in it                                                        |
| ------------------------------------------ | -------------------------------------------------------------------- |
| [Checks](docs/checks.md)                   | Every check, its inputs and verdicts; statuses and exit codes.       |
| [CLI](docs/cli.md)                         | Subcommands, flags, `init`, performance, diagnostics, record/replay. |
| [Credentials & auth](docs/auth.md)         | The auth methods, 401/403 troubleshooting, `doctor`, proxies.        |
| [Configuration](docs/configuration.md)     | Config file, `extends`, validation, severity, `--fail-on`, baseline. |
| [Multi-instance](docs/multi-instance.md)   | The instance registry, `sync`, `drift` and the promote gate.         |
| [Report formats](docs/reports.md)          | Every `--format`, the JSON envelope.                                 |
| [CI integration](docs/ci.md)               | GitHub Action, GitLab, Azure, Bitbucket, Jenkins, plain `npx`.       |
| [Library API](docs/library.md)             | The exported API and writing your own checks.                        |
| [Required access](docs/required-access.md) | The tables each check reads and a least-privilege recipe.            |
| [Releasing](docs/RELEASING.md)             | How a release is cut.                                                |
| [Changelog](CHANGELOG.md)                  | What changed in each version.                                        |

## Development

```bash
npm install
npm run build        # tsc -> build/ (tests import from build/, so build first)
npm test
npm run check        # the full local gate: build, generated files, lint, format, coverage, pack smoke
```

A new or changed check is documented on the docs page for its area; run
`npm run gen:site` to refresh the site catalogue. See
[CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Credentials come from the **environment only** — never from the config file,
never logged. Repository files cannot send them to another host, and
`SNPF_ALLOWED_HOSTS` pins the allowed hosts
([where credentials may go](docs/auth.md)). The threat model is in
[SECURITY.md](SECURITY.md#threat-model); report a vulnerability as described
there.

## Project status

A personal project with a single maintainer, kept up in spare time. Fixes ship
in the latest minor release of the current major version; security reports are
acknowledged within 7 days, best effort. Where to ask and what to expect:
[SUPPORT.md](SUPPORT.md).

## Support

Built and maintained in my own time. If it saves you or your team time, please
consider supporting its continued development — sponsorship directly funds new
features, fixes and maintenance.

- **[GitHub Sponsors](https://github.com/sponsors/IvanBBaev)** — one-off or
  recurring, with no platform fee (the preferred option).
- **[Ko-fi](https://ko-fi.com/ivanbbaev)** — quick one-off support; also accepts
  **PayPal**, the fallback for anyone without a GitHub account.
- **[Donate (Donatree)](https://donatr.ee/ivanbbaev/)** — a no-account donation
  page (card, PayPal and more) for a one-off tip.

[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/IvanBBaev)
[![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-Support-ff5e5b?style=flat-square&logo=kofi&logoColor=white)](https://ko-fi.com/ivanbbaev)
[![Donate via Donatree](https://img.shields.io/badge/Donate-Donatree-22c55e?style=flat-square&logo=liberapay&logoColor=white)](https://donatr.ee/ivanbbaev/)

## License

[MIT](LICENSE) © Ivan Baev
