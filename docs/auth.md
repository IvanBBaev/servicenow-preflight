[Holdshort](../README.md) › Credentials & auth

# Credentials & auth

Credentials are read from the **environment only** — never from the config file,
never logged, never placed into an error message. The tool covers the full range
of ServiceNow inbound-auth methods, plus transport-level mutual TLS:

| Method                     | `kind`           | Environment inputs                                          | Applied as                    |
| -------------------------- | ---------------- | ----------------------------------------------------------- | ----------------------------- |
| Basic                      | `basic`          | `SNPF_USER` + `SNPF_PASS`                                   | `Authorization: Basic …`      |
| Basic + MFA one-time code  | `basic`          | the above + `SNPF_MFA_TOTP_SECRET` (or `SNPF_MFA_CODE`)     | code appended to the password |
| Static bearer              | `oauth`          | `SNPF_TOKEN`                                                | `Authorization: Bearer …`     |
| API key                    | `apikey`         | `SNPF_API_KEY`                                              | `x-sn-apikey: …` (Tokyo+)     |
| OAuth — password grant     | `oauth-password` | client id/secret + `SNPF_USER` / `SNPF_PASS`                | `Bearer` (acquired at run)    |
| OAuth — client credentials | `oauth-client`   | client id/secret                                            | `Bearer` (acquired at run)    |
| OAuth — refresh token      | `oauth-refresh`  | client id/secret + `SNPF_OAUTH_REFRESH_TOKEN`               | `Bearer` (acquired at run)    |
| OAuth — JWT bearer         | `oauth-jwt`      | client id + signing key / assertion                         | `Bearer` (RS256, acquired)    |
| Mutual TLS                 | _(separate)_     | `SNPF_MTLS_CERT` + `SNPF_MTLS_KEY` (+ `_CA`, `_PASSPHRASE`) | client cert on the TLS socket |

For the four **grant flows** the token is minted at run time (POST to
`${instance}/oauth_token.do`, override with `SNPF_OAUTH_TOKEN_URL`), cached until
just before expiry, and re-acquired once on a 401. JWT assertions are signed
**RS256** with `node:crypto`. **Mutual TLS is a transport concern**: a client
cert composes with _any_ header method above, or stands alone (cert-only).

**MFA for basic auth** (experimental). When the instance enforces MFA on
basic-auth API calls, set `SNPF_MFA_TOTP_SECRET` to the account's base32 TOTP
seed: every request then carries the current RFC 6238 code (SHA-1, 6 digits,
30 s; override with `SNPF_MFA_TOTP_DIGITS` / `SNPF_MFA_TOTP_PERIOD`). A code
rejected with a 401 is retried once with the next window's code. For a manual
run, `SNPF_MFA_CODE` passes a one-off code instead. The code is appended to the
password, the widely reported mechanism; ServiceNow does not document the wire
format, so treat this as unverified until it passes on your instance. Like every
credential, the seed is read from the environment only; an MFA key in the
config file is refused.

**Credential helpers: the `SNPF_*_CMD` variables.** Instead of putting a secret
in a variable or a file, name a command that prints it — the macOS Keychain,
the 1Password CLI, `pass`, a vault CLI. Every secret has one:

| Secret                     | Plain variable             | Command variable               | Used by                                            |
| -------------------------- | -------------------------- | ------------------------------ | -------------------------------------------------- |
| Password                   | `SNPF_PASS`                | `SNPF_PASSWORD_CMD`            | `basic`, `oauth-password`                          |
| Static bearer token        | `SNPF_TOKEN`               | `SNPF_TOKEN_CMD`               | `oauth` (`SNPF_AUTH=token`)                        |
| API key                    | `SNPF_API_KEY`             | `SNPF_API_KEY_CMD`             | `apikey`                                           |
| OAuth client secret        | `SNPF_OAUTH_CLIENT_SECRET` | `SNPF_OAUTH_CLIENT_SECRET_CMD` | every OAuth grant (optional for `oauth-jwt`)       |
| OAuth refresh token        | `SNPF_OAUTH_REFRESH_TOKEN` | `SNPF_OAUTH_REFRESH_TOKEN_CMD` | `oauth-refresh`                                    |
| JWT signing key (PEM)      | `SNPF_OAUTH_JWT_KEY`       | `SNPF_OAUTH_JWT_KEY_CMD`       | `oauth-jwt`                                        |
| Pre-signed JWT assertion   | `SNPF_OAUTH_JWT_ASSERTION` | `SNPF_OAUTH_JWT_ASSERTION_CMD` | `oauth-jwt`                                        |
| mTLS key passphrase        | `SNPF_MTLS_PASSPHRASE`     | `SNPF_MTLS_PASSPHRASE_CMD`     | the client certificate (`SNPF_MTLS_CERT` + `_KEY`) |
| TOTP seed (basic-auth MFA) | `SNPF_MFA_TOTP_SECRET`     | `SNPF_MFA_TOTP_SECRET_CMD`     | `basic`                                            |

```bash
export SNPF_PASSWORD_CMD="security find-generic-password -s <item> -w"
export SNPF_OAUTH_CLIENT_SECRET_CMD="op read op://<vault>/<item>/credential"
```

A user name, a client id, a key id, a certificate and a URL are not secrets and
have no command form. The rules below are the same for every row; they are
spelled with the password's names.

- **Where it may be set.** The real environment only (your shell profile, the
  CI secret store); `SNPF_<ENV>_PASSWORD_CMD` works per instance like every
  `SNPF_*` key. Holdshort has no user-level config file, so there is no other
  place. A `SNPF_PASSWORD_CMD` (or `SNPF_<ENV>_PASSWORD_CMD`) in `.env`, or a
  config-file key that looks like one (`passwordCmd`, `token_command`, …),
  is refused with exit `2` and nothing is run: both files live in the
  repository, and a cloned repository must not choose a program to run.
- **Precedence against the plain variable.** For one instance, the
  instance-specific variable wins: `SNPF_<ENV>_PASSWORD_CMD` is used over a
  shared `SNPF_PASS`, and `SNPF_<ENV>_PASS` over a shared `SNPF_PASSWORD_CMD`
  (which is then not run; a warning says so). Both at the same level —
  `SNPF_PASS` (from the environment or `.env`) with `SNPF_PASSWORD_CMD`, or
  `SNPF_<ENV>_PASS` with `SNPF_<ENV>_PASSWORD_CMD` — is exit `2`: holdshort
  does not guess which password you meant.
- **When it runs.** Only when the auth method in use takes that secret (the
  "Used by" column; the passphrase only with a client certificate), once per
  instance, before the first request. The secret is then kept in memory for
  the run: a token that is acquired again (an expiry, a `401`) does not start
  the command again. Several commands run one after another. A command whose
  secret is not in use is not run (a warning says so), and none is run by
  commands that need no credentials: `list`, `explain`, `demo`, `init`,
  `help` / `--help`, `config validate`, `run --replay`. `run --plan` checks
  the command lines but does not run them. For auto-detection a command
  variable counts as its plain variable being set, and a credential-gap
  message that names the plain variable says which command stands in for it.
  `doctor` names the command variables in use (`SNPF_PASSWORD_CMD read from a
command`), never a command line or a value.
- **How it runs.** Through `execFile`, without a shell, with stdin closed,
  the real environment (never `.env` values) and your home directory as the
  working directory. The program must be an absolute path or a bare name
  looked up on `PATH`; a relative path such as `./get-pass` or `bin/get-pass`
  is refused, since it would resolve inside the repository. It is stopped
  after 60 s. Its stdout, minus trailing line breaks, is the secret, read as
  the plain variable is: a password and a passphrase keep leading, inner and
  trailing spaces, every other secret is trimmed. The value is used as
  printed, so an `@path` is not followed: print the key itself.
- **Failures are exit `2`.** A program that is not found or cannot start, a
  non-zero exit, a signal, the timeout, output over 64 KiB, empty output and
  output of more than one line (`pass show` prints the whole entry: wrap it
  so only the secret is printed; only the PEM key of `SNPF_OAUTH_JWT_KEY_CMD`
  may span lines) all stop the run, and so does a `SNPF_MFA_TOTP_SECRET_CMD`
  value that is not base32. The message names the
  variable and the exit status or error code — never the command line, which
  may hold a secret, and never what the program printed. Its stdout and
  stderr are not logged, traced, recorded or shown anywhere.
- **Azure Pipelines.** An undefined pipeline variable arrives as the literal
  `$(name)`; under `TF_BUILD` a command variable holding one counts as unset,
  like every credential variable, and is never started as a program.
- **Argument splitting.** Whitespace separates arguments; `'…'` is literal;
  `"…"` is literal except that `\"` is a quote; a backslash anywhere else is
  an ordinary character, so Windows paths need no doubling; quoted and
  unquoted parts next to each other join (`item="a b"` is one argument).
  Nothing is expanded: no `$VAR`, `~`, globs, pipes or redirections. For any
  of those, write a small script and name its interpreter:
  `SNPF_PASSWORD_CMD="/bin/sh /home/me/bin/snpf-pass.sh"`.
- **Windows.** Without a shell, Node cannot run a `.cmd` or `.bat` file (it
  refuses since CVE-2024-27980), so such a program is refused with a hint;
  npm-installed shims are `.cmd` files. Point at the `.exe`, or run a script
  through its interpreter: `"C:\Program Files\PowerShell\7\pwsh.exe"
-NoProfile -File C:\Users\me\snpf-pass.ps1`, or `node C:\Users\me\pass.mjs`.
  A bare name finds `name.exe` (or `.com`) on `PATH`, not other `PATHEXT`
  extensions.

> **A note on token lifetimes.** A static `SNPF_TOKEN` bearer is convenient, but
> on a real instance it is usually an OAuth **access token** carrying the
> platform-default **1800-second (30-minute) TTL** — so in a CI pipeline it is
> reliably _expired_ by the time the job runs. For anything unattended, prefer a
> **grant flow** (which mints a fresh token each run) or an **API key**
> (`SNPF_API_KEY`), which is not on that 30-minute cadence. Note too that
> `oauth-client` (the client-credentials grant) is **Vancouver+ only** and
> requires the OAuth registry record (`oauth_entity`) to be bound to an
> integration user — without that binding the grant returns no token.

Beyond the matrix inputs: `SNPF_INSTANCE`, `SNPF_SCOPE`, `SNPF_UPDATE_SET`,
`SNPF_PROXY` and `SNPF_NO_PROXY` supply `instanceUrl`, `scope`, `updateSetId`,
`proxy` and `noProxy`
(precedence below); `SNPF_AUTH` forces a method — `basic`, `token`, `apikey`,
`oauth-password`, `oauth-client`, `oauth-refresh` or `oauth-jwt` (case-insensitive;
`bearer` and `oauth` are aliases of `token`; any other value exits `2`); JWT
claims come from `SNPF_OAUTH_JWT_KID`
/ `_SUB` / `_AUD` / `_ISS` (or supply a pre-signed `_ASSERTION`). Any PEM / key /
assertion variable accepts an **`@path` value** (read from that file, e.g.
`SNPF_MTLS_KEY=@./certs/client.key`); a missing `@`-file is a hard error reported
with the path only, never contents.

**Instance URL and cleartext http.** A bare host in `--instance`,
`SNPF_INSTANCE` or the config `instanceUrl` (`dev12345.service-now.com`) gets
`https://` prepended, with a one-line note on stderr; any other malformed value
exits `2` (`Instance URL must be https://<host> (got "...")`). Credentials are
never sent over cleartext `http:`: with any auth method or mTLS configured, an
`http://` URL to a non-loopback host is refused before the first request (exit
`2`). Pass `--allow-insecure-http` or set `SNPF_ALLOW_INSECURE_HTTP=1` to accept
the risk (library: `allowInsecureHttp: true`); the opt-in is deliberately not a
config-file key. `localhost`, `127.0.0.0/8` and `[::1]` are exempt, so a local
mock or tunnel works without it.

**Config precedence** for `instanceUrl`, `updateSetId`, `proxy` and `noProxy`,
highest first:

| 1.x default (`SNPF_PRECEDENCE` unset or `file`) | Opt-in / 2.0 default (`SNPF_PRECEDENCE=env`) |
| ----------------------------------------------- | -------------------------------------------- |
| CLI flag (`--instance`) or registry instance    | CLI flag (`--instance`) or registry instance |
| config file                                     | `SNPF_<PREFIX>_X` (registry `envPrefix`)     |
| `SNPF_<PREFIX>_X` (registry `envPrefix`)        | `SNPF_X`                                     |
| `SNPF_X`                                        | config file                                  |

In 1.x, when a field is set in both the file and the environment with different
values and `SNPF_PRECEDENCE` is unset, the CLI prints one stderr warning per key
(`SNPF_INSTANCE (env) differs from instanceUrl in preflight.config.json; the file
wins in 1.x, env will win in 2.0. …`). The warning names keys only, never values.
Set `SNPF_PRECEDENCE=env` to adopt the 2.0 order now, or `SNPF_PRECEDENCE=file`
to keep the file and silence the warning.

**Where credentials may go.** The config file, `.env` and
`.preflight/instances.json` live in the repository, so a pull request can edit
them; the environment's credentials must not follow such an edit to another
host. With any auth method or mTLS configured:

- an instance URL in `SNPF_INSTANCE` (or `SNPF_<PREFIX>_INSTANCE`) whose origin
  differs from the config file's `instanceUrl` is refused before the first
  request (exit `2`) instead of warned about, unless `SNPF_PRECEDENCE=env` lets
  the environment's URL win. The error names both origins, never a credential;
- a registry instance whose `url` differs from a set `SNPF_<PREFIX>_INSTANCE`
  is refused the same way (`run`, `--all`, `doctor`, `sync`);
- under CI (`CI`, `TF_BUILD`, `JENKINS_URL`, `TEAMCITY_VERSION` or `BUILDKITE`
  set, other than `0` or `false`) `.env` cannot set `SNPF_[<PREFIX>_]INSTANCE`,
  `_OAUTH_TOKEN_URL`, `_PROXY`, `_NO_PROXY`, `_MTLS_CA`, `_PRECEDENCE`,
  `_ALLOWED_HOSTS`, `_ALLOW_INSECURE_HTTP`, `_ALLOW_CONFIG_CODE`, `HTTPS_PROXY` or `NO_PROXY`: those
  keys are ignored with one stderr warning that names them (never their
  values). Set them in the CI environment instead. Credentials themselves may
  still come from `.env`;
- `SNPF_ALLOWED_HOSTS` (or `SNPF_<PREFIX>_ALLOWED_HOSTS`), a comma-separated
  list of hosts such as `*.service-now.com,dev.example.com:8443`, pins where
  credentials may be sent: an instance host or `SNPF_OAUTH_TOKEN_URL` host not
  on the list exits `2` before any request. `*.suffix` matches subdomains only
  (not the bare `suffix`); an entry without a port matches any port. Unset, no
  allowlist applies. Set it in the CI environment for a pipeline that runs on
  pull requests.

## Troubleshooting 401 / 403

A refused request is explained, not just reported. The `connectivity-auth` row
and a `sync`/`drift` error both list the likely causes for the auth method in
use, most likely first — built only from the status, the method's kind, the
instance's own error text and the request path, never from a credential:

```text
ServiceNow authentication failed (401): User is not authenticated.
  Possible causes:
  - Wrong user name or password, or the account is locked or inactive.
  - The instance may restrict basic auth for API calls: …
  - Prefer OAuth (SNPF_AUTH=oauth-client and SNPF_OAUTH_CLIENT_ID/SECRET) or mutual TLS for CI accounts.
```

| Symptom                       | Usual cause                                                                                  |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `401` with basic auth         | wrong password, locked/inactive user, MFA on the account, or a basic-auth restriction policy |
| `401` with `SNPF_TOKEN`       | the static bearer expired (see the token-lifetime note above) — use a grant flow             |
| `401` from `/oauth_token.do`  | OAuth application registry entry: client id/secret, allowed grant type, JWT verifier         |
| `403` on `/api/now/table/<t>` | the account authenticates but lacks read access to `<t>` (ACL or role)                       |

For the instance-side settings (OAuth application registry, inbound REST
authentication policies, ACLs), see the ServiceNow product documentation for
your release.

## Readiness check: `doctor`

```bash
npx holdshort doctor -i https://dev12345.service-now.com
npx holdshort doctor dev --json   # a registry instance
```

`doctor` answers "can this account run the gate here?" before the first real
run. It only reads (Table API `GET`s — the access probe asks for one row and
reads `X-Total-Count` — and one `GET` on the CI/CD API) and prints one row per
question:

| Row                   | What it checks                                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor-config`       | where the instance URL (flag, registry, config file or `SNPF_INSTANCE`), the config file and the credentials come from, and which `SNPF_*_CMD` variables supplied a secret — fails with no URL |
| `doctor-reachability` | the host (or the proxy host) resolves; proxy settings parse; warns on plain `http://`                                                                                                          |
| `connectivity-auth`   | the credentials authenticate (the same row `run` has)                                                                                                                                          |
| `doctor-basic-auth`   | the instance's basic-auth API restriction (`glide.authenticate.basic_auth.restriction.*`) and whether this account stays allowed under it                                                      |
| `doctor-account`      | the account has `snc_basic_auth_api_access` or is Web Service Access Only                                                                                                                      |
| `doctor-table-access` | the account reads every table the selected checks query (`--only` / `--skip` / config `select`); a `403` or trimmed table fails and names the checks it affects                                |
| `doctor-cicd`         | the CI/CD API answers with a ServiceNow JSON body (HTTP 200, 400 or 404), only when `atf-run` is selected                                                                                      |
| `doctor-runtime`      | Node.js and holdshort versions                                                                                                                                                                 |

Every warning carries the fix. The rows fail closed: a table a selected
check requires that answers `403`, or that read ACLs trim (no row returned
although the instance counts matches), fails `doctor-table-access`; a refused
optional plugin table, or an empty answer without a count, warns. A
restriction property or role table the account cannot read is a warning ("ask
an admin to confirm"): the basic-auth row says "not active" only when it sees
both restriction switches off, and an enforcement date that has passed counts
as enforced. `doctor` exits `0` when every row passes or warns and `1` when
one fails; `--format` works as for `run`. The basic-auth property names and the `sys_user_has_role` read are
not yet confirmed on a live instance.

**Least-privilege account.** [docs/required-access.md](required-access.md)
lists every table each check reads (generated from the code, so it cannot
drift) with a role recipe for a read-only CI user; `doctor-table-access`
probes exactly those tables.

## HTTP(S) proxy

Outbound requests can be routed through a forward proxy via standard `CONNECT`
tunneling — still zero runtime dependencies. Precedence, first match wins: the
config file's `proxy` → `SNPF_PROXY` → `HTTPS_PROXY` → `https_proxy`. Only
`https:` targets are ever proxied (every ServiceNow instance is `https`), so
`HTTP_PROXY` is deliberately ignored. Both `http://` and `https://` proxy URLs
work (the latter speaks TLS to the proxy itself, then TLS to the instance
through it), proxy credentials go in the URL userinfo
(`http://user:pass@proxy:3128`, always redacted from errors and logs), and
mutual TLS composes through the tunnel. TLS verification of the instance is
never weakened by proxying.

Bypass hosts with `NO_PROXY`-style lists — the union of the config file's
`noProxy`, `SNPF_NO_PROXY`, and `NO_PROXY`/`no_proxy` applies: comma-separated
entries, each a hostname, a domain suffix (`example.com`, `.example.com` or
`*.example.com`), a `host:port`, a bracketed IPv6 literal, a CIDR range for IP
targets (`10.0.0.0/8`, `fd00::/8`), or `*` (bypass everything). Any other
wildcard form never matches, so the proxy stays in use.

**Detection precedence** (with `SNPF_AUTH` unset, first match wins): OAuth client
id + secret + refresh token → `oauth-refresh`; client id + JWT key/assertion →
`oauth-jwt` (the client secret is optional); client id + secret →
`oauth-password` if user + pass are set, else `oauth-client`; then `SNPF_TOKEN` →
`SNPF_API_KEY` → `SNPF_USER` + `SNPF_PASS` → no header auth. Mutual TLS
(`SNPF_MTLS_*`) resolves **independently** and attaches on top of whatever is
selected. An `@path` value is read relative to the working directory the config
is loaded from. A password or passphrase loses a trailing newline (a secret read
from a file); a blank one is an error. A `.env` file in the working directory is
loaded automatically, but **real environment variables always win** over it (an
empty or blank real variable counts as unset and does not hide the `.env` value) — also
across an instance namespace: a `.env` `SNPF_PROD_PROXY` is dropped when the
real environment sets `SNPF_PROXY`. Its values are read into a private copy and
are never exported into `process.env`. The file follows the dotenv grammar:
`export KEY=value`, `#` comments, a `#` in an unquoted value starts a
comment only after whitespace, single, double and backtick quotes (which may
span lines, so a PEM key fits), and `\n` / `\t` / `\"` escapes inside double
quotes. A line it cannot read — no `=`, an unterminated quote, text after a
closing quote — fails the run with its file and line number (never its
value) instead of being skipped. With no
credentials at all, `connectivity-auth` reports `warn` (not `fail`) and
network-dependent checks degrade to advisory warnings.
