# Security policy

## Supported versions

| Version                              | Supported                          |
| ------------------------------------ | ---------------------------------- |
| 0.5.x (latest release on npm)        | Yes                                |
| `main` (the 1.0.0 train, unreleased) | Yes — fixes land here first        |
| older 0.x                            | No — upgrade to the latest release |

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub's
[private vulnerability reporting](https://github.com/IvanBBaev/servicenow-preflight/security/advisories/new)
("Report a vulnerability" on the repository's **Security** tab). Include the
version, the command or API call, what you expected and what happened, and — if
you can — a minimal reproduction. Never include real instance credentials or
customer data; use placeholders.

This is a personal project maintained in spare time. You can expect an
acknowledgement within a week; a fix or a mitigation plan follows once the
report is confirmed. Credit is given in the advisory unless you ask otherwise.

## Scope

In scope:

- credential handling (the `SNPF_*` and `SN_*` variables, the credential store,
  OAuth / mTLS flows) — leaks into logs, error messages, reports or files;
- a write to a ServiceNow instance that the documentation says is read-only, or
  a write that bypasses the Tessera role split (`--source` / `--runner` /
  `--target`) or the target guard;
- the Tessera `generate` path: instance content reaching the LLM provider
  unclassified, or generated test code escaping the `proposed/` review step;
- the `tessera-mcp` server: a tool doing more than its description says;
- the published npm tarball (unexpected files, install-time scripts).

Out of scope: vulnerabilities in ServiceNow itself, in Node.js, or in a
configuration where the user deliberately grants broader access (for example
pointing `--runner` at a production instance).

## Threat model

This section describes what the preflight CLI and library actually do today
(`src/config.ts`, `src/http/`, `src/text.ts`, `src/fixtures/redact.ts`). It
covers the preflight tool; Tessera's role split is described in its own docs.

### Assets

- **Credentials** — the `SNPF_*` secrets: passwords, bearer tokens, API keys,
  OAuth client secrets and refresh tokens, JWT signing keys, MFA TOTP seeds,
  mTLS keys and passphrases, proxy credentials.
- **Instance data** — records read through the Table API (scripts, ACLs,
  users and groups, update sets, ATF results).
- **Reports and files** — console output, `--output` / JUnit / SARIF / Markdown
  reports, the step summary, `--record` recordings, traces and the state
  manifests under `.preflight/`.

### Trust boundaries

| Source                                                                                              | Trusted for                                            |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| The real process environment (CI secrets, the shell)                                                | Credentials and where they may go                      |
| Repository files: the config file, `.env`, `.preflight/instances.json`, manifests, `--config` paths | What to check — never where credentials go (see below) |
| Instance responses (record fields, error bodies, token responses)                                   | Nothing: data to evaluate and to print safely          |

### Attackers considered

- **A malicious pull request** that edits repository files so that a job
  holding the environment's credentials sends them elsewhere, or runs code next
  to them.
- **Compromised or hostile instance data**: a record field, an error body or a
  token response crafted to inject terminal escapes, CI workflow commands, or
  misleading report lines.
- **The network**: an on-path attacker, a redirecting server, or a proxy.

### Credential flow

Every credential is read from the environment, namespaced as
`SNPF_<PREFIX>_*` with `--env` / `envPrefix` (`resolveAuthFromEnv`,
`resolveTlsFromEnv` in `src/config.ts`). A local `.env` may supply credentials
too. No instance credential is read from the config file; its `proxy` URL
may carry the proxy's own credentials.

| Method           | Read from                                                                  | Sent to                             | How                                                                  |
| ---------------- | -------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------- |
| `basic`          | `SNPF_USER`, `SNPF_PASS`                                                   | the instance                        | `Authorization: Basic`                                               |
| `basic` + MFA    | adds `SNPF_MFA_TOTP_SECRET` (seed) or a one-shot code                      | the instance                        | the current code is appended to the password; the seed is never sent |
| `oauth` (bearer) | `SNPF_TOKEN`                                                               | the instance                        | `Authorization: Bearer`                                              |
| `apikey`         | `SNPF_API_KEY`                                                             | the instance                        | `x-sn-apikey`                                                        |
| `oauth-password` | client id/secret, `SNPF_USER`, `SNPF_PASS`                                 | the token endpoint only             | form POST; the access token then goes to the instance                |
| `oauth-client`   | `SNPF_OAUTH_CLIENT_ID`, `SNPF_OAUTH_CLIENT_SECRET`                         | the token endpoint only             | as above                                                             |
| `oauth-refresh`  | client id/secret, `SNPF_OAUTH_REFRESH_TOKEN`                               | the token endpoint only             | as above; a rotated refresh token is kept in memory                  |
| `oauth-jwt`      | client id/secret, `SNPF_OAUTH_JWT_KEY` (+ kid/sub/aud/iss)                 | the token endpoint only             | the key signs an assertion locally; the key is never sent            |
| mTLS             | `SNPF_MTLS_CERT`, `SNPF_MTLS_KEY`, `SNPF_MTLS_PASSPHRASE` (PEM or `@path`) | the TLS handshake with the instance | client certificate; the key never leaves the process                 |
| proxy            | userinfo in `SNPF_PROXY` / `HTTPS_PROXY` (or the config file's `proxy`)    | the proxy only                      | `Proxy-Authorization: Basic` on the CONNECT                          |

The token endpoint is `<instance>/oauth_token.do`, or `SNPF_OAUTH_TOKEN_URL`,
which must be `https:`. Access tokens are held in memory, reused until shortly
before they expire, and re-acquired once after a `401`; nothing is written to
disk.

**Never logged:** no credential, header value, token or proxy userinfo appears
in console output, error messages, reports, recordings or traces. Transport
errors are scrubbed of the header value and token before they surface
(`withoutSecret` in `src/http/client.ts`); URLs in messages are printed without
userinfo; mismatch and allowlist errors name origins and variable names, never
values.

### Mitigations

- **Repository files cannot choose the target.** While credentials are set, a
  config `instanceUrl` that differs from `SNPF_INSTANCE`, or a registry `url`
  that differs from a set `SNPF_<PREFIX>_INSTANCE`, exits `2` before any
  request (`applyEnvFields`, `assertCredentialTarget` in `src/config.ts`;
  `SNPF_PRECEDENCE=env` lets the environment win instead).
- **`.env` is not trusted under CI** for the instance, token endpoint, proxy,
  bypass list, CA, precedence, allowlist, insecure-HTTP or config-code
  switches: those keys are ignored with one warning (`DOTENV_TRUST_KEY`; CI is
  detected from the real environment only).
- **Host allowlist.** `SNPF_ALLOWED_HOSTS` refuses an instance or token-endpoint
  host that is not listed (`*.suffix` matches subdomains only).
- **No code from the repository by default.** A `.js` / `.mjs` config is
  imported only with `--allow-config-code` or `SNPF_ALLOW_CONFIG_CODE=1` from
  the real environment.
- **Transport.** Credentials over cleartext `http:` need
  `--allow-insecure-http` / `SNPF_ALLOW_INSECURE_HTTP=1`; instance URLs with a
  path, query, fragment, userinfo or another scheme are refused. Redirects are
  never followed for API or token calls, so a `3xx` cannot carry credentials to
  another host. A proxied HTTPS request is a CONNECT tunnel with TLS verified
  end to end against the instance (`src/http/proxy.ts`).
- **Instance text is data.** Finding messages, kinds, locations, error details
  and the top-level error pass through `sanitizeText` (`src/text.ts`): control
  characters, ANSI escapes and bidi overrides are removed, line breaks are
  folded, and a leading `::` or `##[` is defanged so no CI workflow command can
  be injected.
- **Recordings are redacted** (`src/fixtures/redact.ts`): only the requested
  fields are kept, secret-looking values become `<redacted>`, user and group
  names and emails become pseudonyms unless `--record-raw`, and the host becomes
  `instance.invalid`. **Traces** carry allowlisted fields only — never query
  values, row data, headers or credentials — and stay on the machine.
- **Least privilege.** The checks only read, except running the ATF suites you
  configure. [docs/required-access.md](docs/required-access.md) lists the roles
  and tables a read-only account needs.

### Running on untrusted pull requests

- Never combine `pull_request_target` (or `workflow_run`) with a checkout of the
  pull request's head: that runs the contributor's files with your secrets.
  Plain `pull_request` from a fork gets no secrets, which is the safe default.
- Keep instance credentials in a protected **environment** with required
  reviewers or branch protection, so a pull request cannot use them unreviewed.
- Set `SNPF_INSTANCE` and `SNPF_ALLOWED_HOSTS` as CI variables, not in a
  repository file, and pass `--config` from a path the pull request cannot
  change if the config itself matters to you.
- Give the job the least `permissions:` it needs (`contents: read`, plus
  `security-events: write` only to upload SARIF), and do not set
  `--allow-config-code` on a job that runs pull-request code.

### Residual risks and non-goals

- **Outside the guards' preconditions** a repository can still pick the host:
  outside CI a `.env` may set the instance, and if `SNPF_INSTANCE` is not set in
  the environment, the config file's `instanceUrl` is used as is. Set
  `SNPF_INSTANCE` and/or `SNPF_ALLOWED_HOSTS` in the trusted environment.
- **The config file's `proxy` is not pinned.** A pull request can route traffic
  through a proxy of its choice. For `https:` instances the proxy sees only the
  target host, timing and sizes, not credentials or data, but it can block the
  run.
- **`SNPF_MTLS_CA` replaces the default trust store** rather than adding to it;
  whoever sets it decides which servers are trusted.
- **Markdown in instance text** (links, images, mentions) is not neutralised in
  the Markdown report or step summary; control characters and workflow
  commands are.
- Instance data still appears in reports, SARIF and the step summary by design;
  treat those artifacts with the same care as the instance.
- Credentials from a local `.env` sit in a plain file; that file's protection is
  the user's responsibility.
- The MFA one-time-password wire format (password suffix) is the widely
  reported mechanism, not one ServiceNow documents.
- Out of scope: a compromised CI runner, Node.js or the operating system; a
  workflow that deliberately runs untrusted code with secrets (see above); and
  an account granted broader access than
  [docs/required-access.md](docs/required-access.md) describes.

## Design notes

- Credentials are read from the environment or the credential store only —
  never from a config file — and are never logged.
- Repository-controlled files (config file, `.env`, `.preflight/instances.json`)
  cannot choose where the environment's credentials are sent: a differing
  instance URL is refused while credentials are set, `.env` cannot set the
  instance, token endpoint, proxy or CA under CI, and `SNPF_ALLOWED_HOSTS`
  restricts the hosts credentials may reach.
- A `.js`/`.mjs` config file is code that would run with every credential in
  the environment, so it is never imported unless the run opts in with
  `--allow-config-code` or `SNPF_ALLOW_CONFIG_CODE=1` set in the real
  environment (a `.env` cannot set it). This includes the offline
  `config validate`; `config migrate` reads JSON only.
- The preflight checks are read-mostly; the only write is running the ATF
  suites you configure. Tessera writes only to the `--runner` instance and
  records every write in a local journal.
- There are no runtime npm dependencies. The bundled Tessera tree
  (`build/tessera/`) vendors one third-party package, `acorn` 8.18.0 (MIT),
  and the staging script refuses any other.
