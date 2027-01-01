[Holdshort](../README.md) › Multi-instance: registry, sync & drift

# Multi-instance: registry, sync & drift

A single `--instance` URL is fine for a one-off check. Real deployments move a
change through a pipeline — `dev → staging → test → prod` — and what you want to
guarantee is that a promote never drops validated coverage. That is what the
**registry**, `sync` and `drift` add on top of the single-instance `run`. It is
**opt-in**: with no `.preflight/instances.json`, the tool behaves as before.

The **registry** (`.preflight/instances.json`) is a committed description of the
instances a project targets and the order they promote in — it holds **no
credentials**: a credential-looking key (`password`, `token`, `clientSecret`,
`user`, …) is rejected, and so is a `url` that does not parse, carries
`user:password@`, or is not `https://` (cleartext `http://` only for a loopback
host). Each instance needs a `url`; `promotesTo` chains the pipeline (or
`null` for the terminal stage) and is enforced by `drift`; the optional `scope`,
`stage` and `envPrefix` refine per-instance behaviour. A `promotesTo` that names
an undeclared instance, the instance itself, or closes a cycle is rejected when
the registry loads (exit `2`). Only the default location may be absent: an
explicit `--registry <path>` that does not exist, is empty, or is not a regular
file (a directory, say) is a usage error (exit `2`) for `run`, `sync` and
`drift` — a directory used to fail with a raw `EISDIR` read error (exit `1`).

```json
{
  "version": 1,
  "scope": "x_acme_app",
  "instances": {
    "dev": {
      "url": "https://dev12345.service-now.com",
      "promotesTo": "staging"
    },
    "staging": {
      "url": "https://acmestaging.service-now.com",
      "promotesTo": "prod"
    },
    "prod": {
      "url": "https://acme.service-now.com",
      "promotesTo": null,
      "envPrefix": "PROD"
    }
  }
}
```

**Per-instance credentials** resolve from the environment exactly as above,
except each instance looks up a **namespaced** variable first: an instance whose
`envPrefix` is `PROD` reads `SNPF_PROD_*` before falling back to the unprefixed
`SNPF_*`. `envPrefix` defaults to the instance name upper-cased (`dev` →
`SNPF_DEV_*`). Every method and every `SNPF_*` variable works this way.

The registry is **validated when it loads** (exit `2`): an unknown key is
refused (a `promotesto` typo used to drop the promote target); `stage`,
`scope` and `envPrefix` must be strings; an instance name must start with a
letter or digit, hold only letters, digits, `.`, `_` and `-`, not end with `.`,
be in Unicode NFC form and not be a Windows device name (`con`, `nul`, `com1`,
…). Every instance needs its **own credential namespace**: two names that
derive one prefix (`prod-eu`, `prod_eu`, `prod.eu` → `PROD_EU`), a name with no
`A-Z`/`0-9` (empty prefix), and a prefix under which one variable would read as
another (`no` → `SNPF_NO_PROXY` as the proxy, `oauth-refresh` → the refresh
token as a bearer token; `prod` next to `prod_no`) are rejected — set a
distinct upper-snake `envPrefix`. A top-level `$schema` key is allowed.

- **`run <env>`** (or `--all`) runs the full suite against a named instance,
  resolving its `url`/`scope`/`envPrefix` from the registry and loading a
  committed manifest, if present. With `--all`, `pretty` tags each instance block
  (`== staging ==`) and the run exits `1` if any instance has a failing check.
- **`sync <env>`** pulls the instance's ATF tests and suites — strictly
  **read-only** Table API reads — into a committed **state manifest** at
  `.preflight/state/<env>.state.json`. Each entry gets a **logical `id`**
  (`scope/slug`) stable across instances, so a re-sync yields a minimal, reviewable
  diff. Slugs keep letters of any script; tests or suites in one scope whose
  names slug alike get their `sys_id` prefix appended (`login-1a2b3c4d`), and a
  renamed test keeps its committed `id` and records the new one in `aliases`.
  `--with-last-run` also records each test's most recent result. The
  manifest also captures the instance's **platform identity**
  (`glide.buildname` / `glide.war`) and its **installed apps and plugins** with
  versions, feeding the parity gates below. Manifests carry `"version": 1`;
  one without a version reads as 1, and a newer version is refused (exit `2`)
  with a hint to upgrade the tool. A malformed manifest also exits `2`.
  `sync` fails closed (exit `3`, nothing written) when the instance proves a
  test, suite or suite-membership read is security-trimmed (`X-Total-Count`
  above the visible rows) or a test comes back without a readable `active`
  value; `--allow-empty` does not override either. One `sync` per manifest runs
  at a time: it holds `<manifest>.lock` from read to write, and a second one is
  exit `2` (delete a lock left by a killed run by hand).
- **`drift <src> <dst>`** compares two committed manifests **offline** by logical
  `id` (or one of a test's recorded `aliases`). A test **active upstream but missing downstream** fails the gate (exit 1)
  — it would ship a promote without coverage upstream has validated. Extra tests
  downstream `warn`; a fully-covered target `pass`es. Only _active_ source tests
  can block, and a source with **no active test at all fails** — nothing was
  compared, so nothing is proven. A manifest with a missing or malformed
  `tests`/`suites` field, a malformed `apps` entry, or two tests or suites sharing one logical
  `id`, is refused (exit `2`) instead of being read as empty or collapsed.
  Two **version-parity** results ride along: `instance-version-parity`
  fails on a release-family mismatch (`glide.buildname`, case-insensitive) or a
  target `glide.war` on an older patch or hotfix, and warns on other patch-level
  skew. The full family name before the date in `glide.war` must match a
  known family or alias for the build to prove a mismatch or downgrade.
  Within a family, differing builds with malformed, repeated or
  out-of-range patch or hotfix numbers produce a warning because the
  comparison cannot establish which build is older.
  `app-version-parity` (app ids case-insensitive, one recorded twice
  fails) fails when an app or plugin installed
  on the source is missing or older on the target (versions may carry a `v`
  prefix and a pre-release or build suffix; `2.0.0-rc.1` is older than
  `2.0.0`), and warns when the source recorded no version for an app. Manifests
  written by older versions of the tool (no identity/app data) degrade to an
  advisory `warn`, never a crash; a source manifest that records an empty app
  list `warn`s.
  A **`manifest-identity`** result proves the pair is what it claims: a
  manifest synced from another URL than the registry declares for its name, two
  names that resolve to **one instance URL**, or manifests synced for
  **different scopes** fail; a manifest with no `url` warns (its origin is
  unverified). URLs compare normalised (host case, default port, trailing
  slash). A manifest with no string `instance` field is refused (exit `2`).
  **`manifest-freshness`** warns past 30 days and fails past `--max-age`; a
  manifest with no readable `syncedAt` (missing, or without a time zone) warns
  (fails under `--max-age`), and one dated more than five minutes in the future
  fails. When the source recorded runs (`sync --with-last-run`), a
  **`source-test-runs`** result warns on an active test whose last run did not
  pass or was not recorded; `--require-passing-runs` makes that, and a source
  with no recorded runs, fail.
  A **`promotion-order`** result checks the pair against the
  registry's `promotesTo` chain: the declared next stage `pass`es; a target
  further down that **skips a stage** fails (a `warn` under
  `--allow-stage-skip`, for a deliberate hotfix); a target **upstream** of the
  source, on **no shared chain**, or **not declared** in the registry fails.
  With no registry, or no `promotesTo` anywhere, it is an advisory `warn`.
  `drift` honours `--fail-on warn` (an extra downstream test then blocks) and
  `--output <format>=<path>`, like `run`; the threshold comes from the flag
  only. `sync` writes a manifest, not a report, so it refuses both flags
  (exit `2`) instead of ignoring them. From code, `runDrift(opts)`
  (`holdshort/state`) returns the same report `drift` prints; pass
  it to `evaluate(report, { failOn })` for the exit decision.

```bash
holdshort sync staging            # commit the two manifests, then gate the promote
holdshort sync prod
holdshort drift staging prod      # exit 1 if staging has active tests prod lacks
holdshort run prod                # only if the gate passes
```
