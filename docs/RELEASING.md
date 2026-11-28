# Releasing `servicenow-preflight`

This project publishes to npm from CI when a `vMAJOR.MINOR.PATCH` tag is pushed. The golden
rule is **tag last**: the tag must point at a commit whose `package.json` (and
every other piece of published metadata) is already correct on `main`.

## Why tag-last matters (OPS-6)

The publish workflow (`.github/workflows/release.yml`) checks out the **tag**,
not `main`. Whatever the tagged commit is missing, npm is missing. In v0.5.0
the `homepage` fix landed _after_ the tag, so the published package's
`homepage` lagged `main`. This kind of drift **self-heals at the next release**
as long as you follow the flow below — no back-fix needed.

## The release flow

1. Land every change (including any `package.json` metadata edits) on `main`
   through a PR, and make sure CI is green on `main`. Optionally, with Docker
   available, run `npm run smoke:sdist:container`: it builds a clean checkout of
   `HEAD` in `node:22.12`/`node:22` Linux containers and runs the SDIST smoke
   (pack, offline install, `tess doctor`, `tessera-mcp`) with the network off.
2. Give the release its notes: in `CHANGELOG.md`, rename `## [Unreleased]` to
   `## [<version>] - <YYYY-MM-DD>` (the version without the `v`), add a fresh,
   empty `## [Unreleased]` above it, update the link references at the bottom,
   and land that on `main` too. The GitHub Release takes its notes from this
   section, and the `Release` workflow refuses to publish a version that has
   none. Check it with `node scripts/release-notes.mjs <version>`.
3. From an up-to-date `main` working copy, bump the version, commit, and tag in
   one atomic step with `npm version`:

   ```sh
   git switch main && git pull
   npm version patch   # or: minor | major | <exact-version>
   ```

   `npm version` writes the new version into `package.json`, regenerates
   `package-lock.json`, creates the commit, and creates the annotated tag —
   **the tag is created last, after the version commit.** This is exactly the
   ordering that prevents the OPS-6 drift and keeps the lockfile root version
   in sync (OPS-7). Its `version` lifecycle script
   (`scripts/sync-version.mjs`) also stamps the new version into the GitLab
   and Azure templates' default CLI version and stages them, so the version
   commit ships templates pinned to that exact release (RR-18). `npm run check`
   fails if they drift (`sync:version -- --check`).

4. Push the commit and the tag:

   ```sh
   git push --follow-tags
   ```

5. The `Release` workflow runs and publishes. It refuses to publish if:
   - the tagged commit is **not reachable from `main`** (OPS-1 ancestry guard),
   - the tag name doesn't match `package.json` version,
   - the version is **0.x** (see below),
   - `CHANGELOG.md` has no section for the version (step 2),
   - a release (no prerelease part) is not newer than the version npm's
     `latest` dist-tag names now (see the dist-tag policy below),
   - the `prepublishOnly` gate (`npm run check`: build + lint + format +
     coverage) fails.

   After the publish, its `github-release` job creates the GitHub Release (see
   below).

## Rehearsing a release (dry run)

Run the `Release` workflow by hand (Actions → Release → Run workflow, or
`gh workflow run release.yml --ref main -f version=1.0.0-rc.1`). The `dry_run`
input is on by default. A dry run:

- skips only the ancestry and tag checks, so it can rehearse any branch;
- runs every other guard, including the 0.x refusal (the CHANGELOG notes
  check only warns, since a rehearsal version usually has no section yet) — while `package.json`
  still says `0.5.0`, pass a `version` (e.g. `1.0.0-rc.1`), which is applied
  with `npm version --no-git-tag-version` in the runner only and never
  committed or tagged;
- ends in `npm publish --dry-run --provenance --tag <dist-tag>`, which still
  runs `prepack` and the `prepublishOnly` gate, publishes nothing and gets no
  npm token;
- uploads the publish output, with the tarball listing, as the
  `npm-publish-dry-run` artifact;
- creates no GitHub Release.

A manual run with `dry_run` off is a real publish: it must be started on a
version tag ref (`--ref v1.0.0`), takes no `version` input and meets every
guard a tag push meets. The normal path stays the tag push below.

Release runs share the `release` concurrency group: a second run queues until
the first one finishes, and none is cancelled for a newer one. GitHub keeps
only one pending run per group, so a third run started while one is pending
replaces that pending run. Only `vMAJOR.MINOR.PATCH[…]` tags start a run
(`v[0-9]*.[0-9]*.[0-9]*`); a floating major tag such as `v1` does not.

## Dist-tag policy: prereleases on `next`, releases on `latest` (OPS-16)

The publish step always passes `--tag`. A version with a prerelease part
(`1.0.0-rc.1`, `1.1.0-beta.0`) is published under `next`; any other version
under `latest`. A plain `npm install servicenow-preflight` therefore never picks
up a release candidate; testers install it with `servicenow-preflight@next` or
the exact version. When the final release is published, `latest` moves to it;
`next` keeps pointing at the last prerelease until the next one is cut.

`latest` only moves forward. Before publishing a release, the workflow reads
the current `latest` from the registry and refuses a version that is not newer
(publishing `1.0.1` after `1.1.0` would move every plain install back to
`1.0.1`). It also stops when it cannot read `latest`. A prerelease skips this
check, since it never touches `latest`. A fix for an older line needs its own
dist-tag and release path; this workflow does not publish one.

### The 1.0.0 release-candidate train

`main` reaches 1.0.0 through release candidates on `next`, not through 0.x
releases (see the next section):

1. Cut `1.0.0-rc.1` with the normal flow above: a
   `## [1.0.0-rc.1] - <date>` CHANGELOG section, then
   `npm version 1.0.0-rc.1` and `git push --follow-tags`. Rehearse it first
   with a dry run (`-f version=1.0.0-rc.1`).
2. Check the registry: `npm view servicenow-preflight dist-tags` must show
   `next: '1.0.0-rc.1'` with `latest` unchanged (`0.5.0`). The GitHub Release
   is marked as a prerelease.
3. Each further candidate repeats step 1 with
   `npm version prerelease --preid rc` (`1.0.0-rc.2`, …) and its own
   CHANGELOG section.
4. The final release is `npm version 1.0.0` with a `## [1.0.0]` section; it
   goes to `latest`, which the guard accepts because `1.0.0` is newer than
   `0.5.0`.

If a candidate is bad, cut the next one; npm versions cannot be reused.
`npm deprecate servicenow-preflight@1.0.0-rc.N "<reason>"` warns anyone who
installs it.

## `main` is the 1.0.0 train — no 0.x releases from it

`prepack` stages the Tessera runtime into every package packed from `main`, so
any release cut from `main` ships the `tess` and `tessera-mcp` bins. ADR-001
promises that 0.x keeps shipping the preflight checks unchanged and that
Tessera ships only at v1.0.0, after a GO review. The `Release` workflow
therefore refuses every 0.x version.

If a 0.x fix is ever needed, cut a maintenance branch from the `v0.5.0` tag and
give it its own release path. The current workflow cannot publish it as is:
the ancestry guard requires `main`, and the 0.x guard refuses the version.

## The GitHub Release, SBOM and attestation (OPS-15)

After a real publish, the `github-release` job of the `Release` workflow:

1. downloads the tarball npm now serves (`npm pack <name>@<version>`, waiting
   up to about 5 minutes for the registry) and stops if its sha512 differs
   from `npm view <name>@<version> dist.integrity`, so every later step works
   on the published bytes;
2. writes a CycloneDX 1.5 SBOM of that tarball with
   `scripts/release-sbom.mjs`;
3. cuts the release notes from the version's `CHANGELOG.md` section with
   `scripts/release-notes.mjs` (a section over GitHub's 125,000-character
   limit is shortened at a bullet and links the full section at the tag);
4. signs a build-provenance attestation over the tarball and the SBOM with
   `actions/attest-build-provenance`;
5. creates the release for the tag (`gh release create --verify-tag`), titled
   `v<version>`, with both files attached and a prerelease version marked as a
   prerelease. A re-run of the job replaces the assets of a release that
   already exists.

The job holds `contents: write`, `id-token: write` and `attestations: write`,
runs no `npm ci` and no project code but those two scripts, and never sees
the npm token.

Verify a release from the outside:

```sh
gh release download v1.0.0 -R IvanBBaev/servicenow-preflight
gh attestation verify servicenow-preflight-1.0.0.tgz -R IvanBBaev/servicenow-preflight
gh attestation verify servicenow-preflight-1.0.0.cdx.json -R IvanBBaev/servicenow-preflight
```

**Why the SBOM is not `npm sbom` (ADD-20).** `npm sbom` describes a project
from its lockfile or `node_modules`, not a tarball. The root package has no
runtime dependencies, so its `npm sbom` would list nothing, while the tarball
ships the staged Tessera closure under `build/tessera/node_modules/`
(`scripts/stage-tessera.mjs`) that no root lockfile lists; `npm sbom` in `tessera/` would list
packages that are never staged (`@tessera/store`, `@tessera/fake-instance`).
`release-sbom.mjs` reads the tarball instead: one component per
`node_modules/<name>/package.json` in it, its licence when one is declared,
and the dependency graph resolved the way Node resolves it. Today that is the
staged `@tessera/*` packages (private, `0.0.0`, no licence field) and one
third-party package, `acorn` (MIT). The script refuses, rather than writes a
partial SBOM, when the package itself declares runtime dependencies or a
shipped package depends on something the tarball does not contain. Run it on
any tarball: `npm pack && node scripts/release-sbom.mjs <file>.tgz`.

A GitHub Marketplace listing for the action is a manual tick on the release
page; the job does not set it.

## Why the tarball ships `src/`

`package.json` `files` includes `src` on purpose: the root build emits
`sourceMap` and `declarationMap`, and both point back into `../src/`. Without
the sources, stack traces map to nothing and "go to definition" from the
`.d.ts` files dead-ends. The staged Tessera closure under `build/tessera/` is
different: `stage-tessera.mjs` copies no source maps, so it ships no Tessera
sources. Dropping `src` would mean turning both map options off in
`tsconfig.json` in the same change.

## Supply-chain guarantees in the pipeline

- **Ancestry guard (OPS-1):** a `v*` tag on a commit that never reached `main`
  (e.g. pushed with a leaked token straight onto an arbitrary commit) is
  rejected before publish.
- **`release` environment (OPS-1):** the publish job runs in the `release`
  deployment environment. Configure required reviewers / wait timers in repo
  Settings → Environments → `release`.
- **SHA-pinned actions (OPS-4):** every action is pinned to a full commit SHA
  with a version comment; Dependabot (`.github/dependabot.yml`) bumps the pins.
- **Provenance (OPS-2):** `npm publish --provenance` publishes a signed build
  provenance attestation (needs `id-token: write`, already set).
- **GitHub-side attestation (OPS-15):** the tarball attached to the GitHub
  Release is the one npm serves (checked against `dist.integrity`), and it and
  its SBOM carry a build-provenance attestation (see above).

## Migrating to OIDC Trusted Publishing (OPS-2) — sequenced with npmjs.com

The workflow still authenticates with the long-lived `NPM_TOKEN` secret. To
remove that standing credential:

1. On npmjs.com, configure this repo + `release.yml` as a **Trusted Publisher**
   for the `servicenow-preflight` package.
2. Only **after** step 1 is live, delete the `NODE_AUTH_TOKEN` env from the
   publish step in `release.yml` **and** delete the `NPM_TOKEN` repo secret.

The workflow change and the npmjs.com setup must land together; until then the
token stays so releases keep working. `--provenance` already works with the
token, so provenance is not blocked on this migration.

## Settings-side checklist (not enforceable from the repo files)

- npm Trusted Publishing configured (then delete `NPM_TOKEN`).
- A `v*` tag ruleset restricting who may create release tags.
- Required reviewers on the `release` environment.
- `enforce_admins` enabled on `main` branch protection.
- Signed release tags (`git tag -s`) with signature verification.
- Delete the dangling `CODECOV_TOKEN` secret (nothing references it).
