#!/usr/bin/env node
// Stamp the package version into the CI templates (GitLab, Azure, Bitbucket
// Pipelines, Jenkins), so each release's templates default to that exact CLI
// version instead of `latest` (RR-18: OPS-27, SEC-8, CUS-6).
//
//   node scripts/sync-version.mjs            rewrite the templates in place
//   node scripts/sync-version.mjs --check    exit 1 if a template is stale
//   --root <dir>                             operate on another tree (tests)
//
// Wired as the npm `version` lifecycle script, so `npm version X.Y.Z` stamps
// and stages the templates in the version commit. The release dry run bumps
// with --ignore-scripts and calls this script itself.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Each template and the one line that carries its default CLI version. */
export const TEMPLATES = [
  {
    path: "ci/gitlab/servicenow-preflight.gitlab-ci.yml",
    pattern: /^( {2}SNPF_VERSION: )"[^"\n]*"$/m,
    line: (version) => `$1"${version}"`,
  },
  {
    path: "ci/azure/servicenow-preflight.yml",
    pattern: /^( {2}- name: version\n {4}type: string\n {4}default: ).*$/m,
    line: (version) => `$1${version}`,
  },
  // The two below pin the version in the command itself: `holdshort@<version>`
  // at the start of its own line.
  {
    path: "ci/bitbucket/bitbucket-pipelines.yml",
    pattern: /^( +holdshort@)[^\s@]+(?= )/m,
    line: (version) => `$1${version}`,
  },
  {
    path: "ci/jenkins/Jenkinsfile",
    pattern: /^( +holdshort@)[^\s@]+(?= )/m,
    line: (version) => `$1${version}`,
  },
];

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * Bring every template in `root` to `version`. Returns the paths that were
 * (or, with `write: false`, would be) changed. Throws when a template lost
 * the line this script rewrites, so a reshaped template fails loudly.
 */
export function syncVersion(root, version, { write = true } = {}) {
  if (!SEMVER.test(version)) {
    throw new Error(`package.json version is not semver: ${version}`);
  }
  const stale = [];
  for (const { path, pattern, line } of TEMPLATES) {
    const file = join(root, path);
    const text = readFileSync(file, "utf8");
    if (!pattern.test(text)) {
      throw new Error(`${path}: no default version line to stamp`);
    }
    const next = text.replace(pattern, line(version));
    if (next === text) continue;
    stale.push(path);
    if (write) writeFileSync(file, next);
  }
  return stale;
}

function main(argv) {
  let root = join(dirname(fileURLToPath(import.meta.url)), "..");
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--check") check = true;
    else if (argv[i] === "--root" && i + 1 < argv.length) root = argv[(i += 1)];
    else {
      console.error(`sync-version: unknown argument: ${argv[i]}`);
      return 2;
    }
  }
  const { version } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const stale = syncVersion(root, version, { write: !check });
  if (check && stale.length > 0) {
    console.error(
      `sync-version: ${stale.join(", ")} not at ${version}; run \`node scripts/sync-version.mjs\`.`,
    );
    return 1;
  }
  for (const path of stale) console.log(`sync-version: ${path} -> ${version}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `sync-version: ${error instanceof Error ? error.message : error}`,
    );
    process.exitCode = 1;
  }
}
