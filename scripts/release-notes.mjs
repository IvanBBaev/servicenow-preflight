#!/usr/bin/env node
// Release notes for one version, cut from CHANGELOG.md (RR-16, OPS-15). The
// release workflow checks them before `npm publish` and uses them as the body
// of the GitHub Release.
//
// The section is the `## [<version>]` heading (Keep a Changelog, optionally
// followed by ` - <date>`) up to the next `## ` heading. The heading itself is
// dropped (the release has its own title), and so are trailing link reference
// definitions (`[0.5.0]: https://…`), which follow the last section.
//
// A GitHub Release body holds at most 125,000 characters. A longer section is
// cut at the last block (bullet or heading) that fits, and a footer links the
// full section in CHANGELOG.md at the release tag, so the release never fails
// on the notes' length.
//
// Usage: node scripts/release-notes.mjs <version> [--changelog <path>]
//        (<version> without the `v`; the default changelog is ./CHANGELOG.md)
// Exit:  0 notes on stdout; 1 no section or an empty one; 2 usage error.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** GitHub's limit on a release body, in characters. */
export const BODY_LIMIT = 125_000;

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** A missing or empty section; the CLI exits 1 on it. */
export class NotesError extends Error {}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The body of the `## [version]` section of `changelog`, trimmed. Throws a
 * NotesError when the section is missing or holds no text.
 */
export function sectionFor(changelog, version) {
  const lines = changelog.replace(/\r\n?/g, "\n").split("\n");
  const heading = new RegExp(`^## \\[${escape(version)}\\](?:\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1)
    throw new NotesError(`CHANGELOG.md has no "## [${version}]" section`);
  const end = lines.findIndex((line, i) => i > start && /^## /.test(line));
  const body = lines.slice(start + 1, end === -1 ? undefined : end);
  while (body.length && /^(?:\[[^\]]+\]: \S+)?\s*$/.test(body.at(-1)))
    body.pop();
  while (body.length && body[0].trim() === "") body.shift();
  if (body.length === 0)
    throw new NotesError(
      `the "## [${version}]" section of CHANGELOG.md is empty`,
    );
  return body.join("\n");
}

/**
 * `body` if it fits in `limit` characters, otherwise its longest prefix that
 * ends before a bullet, heading or blank line, followed by `footer`.
 */
export function fitBody(body, footer, limit = BODY_LIMIT) {
  if (body.length <= limit) return { text: body, truncated: false };
  const budget = limit - footer.length - 2;
  const lines = body.split("\n");
  let cut = 0;
  let length = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && /^(?:- |#{1,6} |\s*$)/.test(lines[i]) && length <= budget)
      cut = i;
    length += lines[i].length + 1;
  }
  const kept = lines.slice(0, cut).join("\n").trimEnd();
  return { text: `${kept}\n\n${footer}`, truncated: true };
}

/** `https://github.com/<owner>/<repo>` from a package.json `repository`. */
export function repoUrl(repository) {
  const url = typeof repository === "string" ? repository : repository?.url;
  if (typeof url !== "string") return undefined;
  return url.replace(/^git\+/, "").replace(/\.git$/, "");
}

/** The release body for `version`: the section, cut to the body limit. */
export function releaseNotes(changelog, version, repository, limit) {
  const body = sectionFor(changelog, version);
  const base = repoUrl(repository);
  const where = base
    ? `[CHANGELOG.md](${base}/blob/v${version}/CHANGELOG.md)`
    : "CHANGELOG.md";
  const footer = `The notes above are shortened; the full list is in ${where}.`;
  return fitBody(body, footer, limit);
}

function main(argv) {
  const args = [...argv];
  let changelogPath = "CHANGELOG.md";
  const at = args.indexOf("--changelog");
  if (at !== -1) {
    changelogPath = args[at + 1];
    args.splice(at, 2);
  }
  const [version, ...rest] = args;
  if (!version || rest.length || !changelogPath || !SEMVER.test(version)) {
    process.stderr.write(
      "usage: release-notes.mjs <version> [--changelog <path>] (version without the v)\n",
    );
    return 2;
  }
  let pkg = {};
  try {
    pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  } catch {
    // No package.json: the footer names CHANGELOG.md without a link.
  }
  try {
    const changelog = readFileSync(resolve(changelogPath), "utf8");
    const { text, truncated } = releaseNotes(
      changelog,
      version,
      pkg.repository,
    );
    if (truncated)
      process.stderr.write(
        `release-notes: the ${version} section is longer than ${BODY_LIMIT} characters; shortened\n`,
      );
    process.stdout.write(`${text}\n`);
    return 0;
  } catch (error) {
    if (error instanceof NotesError || error?.code === "ENOENT") {
      process.stderr.write(`release-notes: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = main(process.argv.slice(2));
