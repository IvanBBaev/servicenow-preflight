# Releasing `holdshort`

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
   through a PR, and make sure CI is green on `main`. `npm run check` ends in
   the pack smoke (`npm run smoke:pack`): it packs the package, installs the
   tarball offline and runs the bins and the bundled demo from that copy.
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
   in sync (OPS-7).

4. Push the commit and the tag:

   ```sh
   git push --follow-tags
   ```

5. The `Release` workflow runs and publishes. It refuses to publish if:
   - the tagged commit is **not reachable from `main`** (OPS-1 ancestry guard),
   - the tag name doesn't match `package.json` version,
   - the version is **0.x** (see below),
   - `CHANGELOG.md` has no section for the version (step 2),
   - the gate (`npm run check`: build + generated files + lint + format +
     coverage + pack smoke) fails,
   - the smoke of the release tarball fails (see below).

   The workflow packs the release tarball **once** (`npm pack`), smokes that
   file (`node scripts/pack-smoke.mjs --tarball <file>`), publishes that file
   (`npm publish <file>`) and uploads it as the `npm-tarball` artifact, so the
   bytes on npm are the bytes the smoke tested (RR-15). Publishing a tarball
   runs no lifecycle script; the `prepublishOnly` gate in `package.json` only
   guards a hand-run `npm publish` from a checkout.

   **If a run fails part-way**, use "Re-run failed jobs". When npm already
   serves the version with the packed tarball's integrity, the publish step
   skips the publish and the `github-release` job still runs; when it serves
   other bytes, the step fails and the fix is a new version. A tag is never
   moved to repair a release.

   After the publish, its `github-release` job creates the GitHub Release (see
   below).

## Rehearsing a release (dry run)

Run the `Release` workflow by hand (Actions → Release → Run workflow, or
`gh workflow run release.yml --ref main -f version=1.0.0-rc.1`). The `dry_run`
input is on by default. A dry run:

- skips only the ancestry and tag checks, so it can rehearse any branch;
- runs every other guard, including the 0.x refusal (the CHANGELOG notes
  check only warns, since a rehearsal version usually has no section yet);
  to rehearse a version other than the one in `package.json`, pass a
  `version` (e.g. `1.0.0-rc.2`), which is applied
  with `npm version --no-git-tag-version` in the runner only and never
  committed or tagged;
- runs the gate, packs and smokes the release tarball, and ends in
  `npm publish <file> --dry-run --provenance --tag <dist-tag>`, which
  publishes nothing and gets no npm token;
- uploads the tarball as the `npm-tarball` artifact and the publish output,
  with the tarball listing, as the `npm-publish-dry-run` artifact;
- creates no GitHub Release;
- runs in the `release-rehearsal` deployment environment, not `release`.
  `release` admits only `v*` tags, so a dry run on `main` could not start in
  it; `release-rehearsal` needs no protection rules, because a dry run gets no
  npm token and publishes nothing. GitHub creates it on the first dry run.

A manual run with `dry_run` off is a real publish: it must be started on a
version tag ref (`--ref v1.0.0`), takes no `version` input and meets every
guard a tag push meets. The normal path stays the tag push above.

Release runs share the `release` concurrency group: a second run queues until
the first one finishes, and none is cancelled for a newer one. GitHub keeps
only one pending run per group, so a third run started while one is pending
replaces that pending run. A run that waits for approval in `release` may
hold the group, so approve or reject it before you push the next tag; GitHub
fails it by itself after 30 days. Only `vMAJOR.MINOR.PATCH[…]` tags start a run
(`v[0-9]*.[0-9]*.[0-9]*`); a floating major tag such as `v1` does not.

## Prereleases publish under the `next` dist-tag

The publish step always passes `--tag`. A version with a prerelease part
(`1.0.0-rc.1`, `1.1.0-beta.0`) is published under `next`; any other version
under `latest`. A plain `npm install holdshort` therefore does not pick
up a release candidate; testers install it with `holdshort@next` or
the exact version. When the final release is published, `latest` moves to it;
`next` keeps pointing at the last prerelease until the next one is cut.

The very first publish may be an exception: npm may also point `latest` at it,
whatever `--tag` says. Check with `npm dist-tag ls holdshort`. If it did, a
plain install gets that rc until `1.0.0` is published, which moves `latest`
(the workflow's guard allows a release over an rc of the same version).

## `main` is the 1.0.0 train — no 0.x releases from it

`main` carries the 1.0 changes, which ADR-001 promised 0.x would not ship, so
the `Release` workflow refuses every 0.x version. Until RR-B1 this also kept
Tessera out of 0.x; since the OD-2 freeze the package ships no Tessera at all
(no `tess` / `tessera-mcp` bins, no `prepack` staging), and the pack smoke
fails a tarball that carries any.

If a 0.x fix is ever needed, cut a maintenance branch from the `v0.5.0` tag and
give it its own release path. The current workflow cannot publish it as is:
the ancestry guard requires `main`, and the 0.x guard refuses the version.

## The `servicenow-preflight` → `holdshort` rename (RR-N1, OD-1)

Up to 0.5.0 the package was published as `servicenow-preflight`; from
`1.0.0-rc.2` it is published as `holdshort`. The GitHub repository, its Pages
URL (and so the schema `$id`s), the CI template file names, the bin launcher
file and the `SNPF_*` variables keep their names. The `servicenow-preflight`
and `snpf` bins stay through 1.x.

npm treats `holdshort` as a new package, so the first release under the new
name needs these owner steps, in order:

1. **Create the package.** Either let the `Release` workflow publish the first
   rc, which needs an `NPM_TOKEN` that may create a new package, not one
   limited to existing packages; or `npm login` and publish a
   `0.0.0-reserved` placeholder by hand. Do not publish the rc itself by hand:
   it would carry no provenance and the workflow could not publish that
   version again. Until the name exists on npm,
   the README's npm badges show "not found".
2. **Trusted Publishing** (see below) is configured for `holdshort`, not for
   `servicenow-preflight`. Configure it after step 1, because npmjs.com only
   offers it for an existing package.
3. **The deprecated alias.** Publish `servicenow-preflight@1.0.0` from a
   one-off directory outside this repo. Its whole content is:
   - a `package.json` with `"name": "servicenow-preflight"`,
     `"version": "1.0.0"`, `"type": "module"`,
     `"dependencies": { "holdshort": "^1.0.0" }`, the bins `servicenow-preflight` and `snpf` pointing at a two-line
     `bin.cjs` (`require("holdshort/package.json")` to resolve the path, then
     `import()` of holdshort's `bin/servicenow-preflight.cjs`), and an
     `exports` map that forwards `.` and every subpath of holdshort's map;
   - `index.js` (`export * from "holdshort";`) and one such file per subpath.

   The alias keeps the two bins so that `npx servicenow-preflight` and existing
   global installs go on working after an upgrade. The cost is that `holdshort`
   ships the same two bins, so npm refuses (`EEXIST`) to install both packages
   globally; the README's install section tells users to uninstall the old one
   first, and the deprecation message says the same.

   Then `npm deprecate servicenow-preflight "Renamed to holdshort: npm uninstall -g servicenow-preflight && npm install -g holdshort"`.
   The alias is not part of this repo's release workflow and gets no further
   releases after 1.x.

4. **Marketplace.** The Action's `name:` is now `holdshort`; re-check the
   Marketplace listing after the first published release.

An explicit Action input `version: 0.5.0` no longer resolves (the Action now
runs `holdshort@<version>`); 0.5.0 users pin the old Action ref instead.

## The GitHub Release, SBOM and attestation (OPS-15)

After a real publish, the `github-release` job of the `Release` workflow:

1. downloads the tarball npm now serves (`npm pack <name>@<version>`, waiting
   up to about 5 minutes for the registry) and stops if its sha512 differs
   from `npm view <name>@<version> dist.integrity`, or if that integrity is
   not the one of the tarball the publish job tested (RR-15), so every later
   step works on the published, tested bytes;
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
gh attestation verify holdshort-1.0.0.tgz -R IvanBBaev/servicenow-preflight
gh attestation verify holdshort-1.0.0.cdx.json -R IvanBBaev/servicenow-preflight
```

**Why the SBOM is not `npm sbom` (ADD-20).** `npm sbom` describes a project
from its lockfile or `node_modules`, not a tarball. The root package has no
runtime dependencies, so its `npm sbom` would describe the dev toolchain or
nothing, never the tarball. `release-sbom.mjs` reads the tarball instead: the
root package plus one component per `node_modules/<name>/package.json` in it,
its licence when one is declared, and the dependency graph resolved the way
Node resolves it. Since RR-B1 the tarball nests no packages, so the SBOM lists
the root package alone. The script refuses, rather than writes a
partial SBOM, when the package itself declares runtime dependencies or a
shipped package depends on something the tarball does not contain. Run it on
any tarball: `npm pack && node scripts/release-sbom.mjs <file>.tgz`.

A GitHub Marketplace listing for the action is a manual tick on the release
page; the job does not set it.

## Why the tarball ships `src/`

`package.json` `files` includes `src` on purpose: the root build emits
`sourceMap` and `declarationMap`, and both point back into `../src/`. Without
the sources, stack traces map to nothing and "go to definition" from the
`.d.ts` files dead-ends. Dropping `src` would mean turning both map options off in
`tsconfig.json` in the same change.

## Supply-chain guarantees in the pipeline

- **Ancestry guard (OPS-1):** a `v*` tag on a commit that never reached `main`
  (e.g. pushed with a leaked token straight onto an arbitrary commit) is
  rejected before publish.
- **`release` environment (OPS-1):** a real publish runs in the `release`
  deployment environment. Configure required reviewers / wait timers in repo
  Settings → Environments → `release`, and limit it to `v*` tags. A dry run
  runs in `release-rehearsal` instead (see "Rehearsing a release").
- **SHA-pinned actions (OPS-4):** every action is pinned to a full commit SHA
  with a version comment; Dependabot (`.github/dependabot.yml`) bumps the pins.
- **Provenance (OPS-2):** `npm publish --provenance` publishes a signed build
  provenance attestation (needs `id-token: write`, already set).
- **GitHub-side attestation (OPS-15):** the tarball attached to the GitHub
  Release is the one npm serves (checked against `dist.integrity`), and it and
  its SBOM carry a build-provenance attestation (see above).
- **Publish what was tested (RR-15, OPS-17):** the publish job packs once and
  smokes, publishes and uploads that one file; the release job checks the
  registry serves that file's integrity.

## Migrating to OIDC Trusted Publishing (OPS-2) — sequenced with npmjs.com

The workflow still authenticates with the `NPM_TOKEN` secret. **This has a
deadline:** npm is [targeting 28 February 2027](https://github.blog/changelog/2026-12-14-npm-ending-bypass-2fa-direct-publishing-feb-28-2027-whats-next-ga/)
to expire every token that publishes directly without 2FA, which is the kind a
CI publish needs. To migrate, once `holdshort` exists on npm:

1. Set the publish job's `node-version` to 24. Trusted Publishing needs npm
   11.5.1 or later; Node 22 ships npm 10.
2. When the next release is ready, configure this repo, `release.yml` and the
   `release` environment as a **Trusted Publisher** for `holdshort`, and allow
   direct `npm publish` (new configurations allow only `npm stage publish`).
   npm expires a configuration that has not published within 48 hours.
3. Delete the `NODE_AUTH_TOKEN` env from the publish step in `release.yml`
   and publish. After that release succeeds, delete the `NPM_TOKEN` secret.

Until then the token stays so releases keep working. `--provenance` already works with the
token, so provenance is not blocked on this migration.

## Settings-side checklist (not enforceable from the repo files)

- npm Trusted Publishing configured (then delete `NPM_TOKEN`).
- A `v*` tag ruleset restricting who may create release tags.
- Required reviewers on the `release` environment.
- `enforce_admins` enabled on `main` branch protection.
- Signed release tags (`git tag -s`) with signature verification.
- Delete the dangling `CODECOV_TOKEN` secret (nothing references it).
