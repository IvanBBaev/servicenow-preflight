// RR-41 (OPS-23, CUS-7): CI covers the active Node LTS and the Windows and
// macOS agents the CLI runs on. These are text checks on the workflow and the
// package scripts; the runs themselves happen only on GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const CI = read(".github/workflows/ci.yml");
const PKG = JSON.parse(read("package.json"));

/** The body of top-level job `name` under `jobs:` (two-space indent). */
function job(text, name) {
  const lines = text.split("\n");
  const head = lines.indexOf(`  ${name}:`);
  assert.notEqual(head, -1, `no ${name} job in ci.yml`);
  const end = lines.findIndex((l, i) => i > head && /^ {2}\S/.test(l));
  return lines.slice(head + 1, end === -1 ? undefined : end).join("\n");
}

/** The `run:` commands of a job, comments dropped. */
function runs(body) {
  return [...body.matchAll(/^\s+- run: (.+)$/gm)].map((m) => m[1].trim());
}

/** The steps of a job as {name, if, run} objects (single-line values only). */
function steps(body) {
  return body
    .split(/\n(?= {6}- )/)
    .filter((chunk) => /^ {6}- /.test(chunk))
    .map((chunk) => {
      const field = (key) =>
        chunk
          .match(new RegExp(`^ {6}(?:- | {2})${key}: (.+)$`, "m"))?.[1]
          .trim();
      return { name: field("name"), if: field("if"), run: field("run") };
    });
}

/** The `npm run <x>` steps of a script, in order. */
const parts = (script) => script.split(" && ");

test("the full gate runs on Linux with the 22.12 floor, current 22 and Node 24", () => {
  const build = job(CI, "build");
  assert.match(build, /runs-on: ubuntu-latest/);
  assert.match(build, /node-version: \["22\.12", 22, 24\]/);
  const run = steps(build).filter((s) => s.run);
  assert.deepEqual(
    run.map((s) => [s.if, s.run]),
    [
      [undefined, "npm ci"],
      ["matrix.node-version != '22.12'", "npm run check"],
      ["matrix.node-version == '22.12'", "npm run check:floor"],
    ],
  );
});

// RC-7: eslint 10 supports ^20.19 || ^22.13 || >=24, so the engines-floor leg
// (22.12) must not lint; it runs every other part of the gate.
test("the 22.12 floor leg runs the gate without lint and format:check", () => {
  const full = parts(PKG.scripts.check);
  const floor = parts(PKG.scripts["check:floor"]);
  assert.ok(full.includes("npm run lint"), PKG.scripts.check);
  assert.ok(full.includes("npm run format:check"), PKG.scripts.check);
  assert.deepEqual(
    floor,
    full.filter((p) => p !== "npm run lint" && p !== "npm run format:check"),
  );
  assert.ok(floor.includes("npm run test:coverage"));
  assert.ok(floor.includes("npm run smoke:pack"));
});

test("the Pages workflow grants write and OIDC only to the deploy job", () => {
  const PAGES = read(".github/workflows/pages.yml");
  const top = PAGES.slice(0, PAGES.indexOf("\njobs:"));
  assert.match(top, /^permissions:\n {2}contents: read\n(?! {2}\S)/m);
  assert.doesNotMatch(top, /pages: write|id-token: write/);
  const deploy = job(PAGES, "deploy");
  assert.match(
    deploy,
    /^ {4}permissions:\n {6}contents: read\n {6}pages: write\n {6}id-token: write$/m,
  );
});

test("the smoke job builds, tests and pack-smokes on Windows and macOS", () => {
  const smoke = job(CI, "smoke");
  assert.match(smoke, /runs-on: \$\{\{ matrix\.os \}\}/);
  assert.match(smoke, /os: \[windows-latest, macos-latest\]/);
  assert.match(smoke, /fail-fast: false/);
  assert.match(smoke, /node-version: 22\n/);
  assert.deepEqual(runs(smoke), ["npm ci", "npm test", "npm run smoke:pack"]);
  // `npm test` builds first, so the smoke job really builds.
  assert.equal(PKG.scripts.pretest, "npm run build");
});

test("the smoke job pins the same action SHAs as the gate", () => {
  const uses = (body) => [...body.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.deepEqual(uses(job(CI, "smoke")), uses(job(CI, "build")));
  for (const ref of uses(CI)) assert.match(ref, /@[0-9a-f]{40}$/, ref);
});

test("the root test scripts find tests with a quoted glob, not a POSIX shell", () => {
  for (const name of ["test", "test:coverage", "verify"]) {
    const script = PKG.scripts[name];
    assert.ok(script.includes('"test/**/*.test.js"'), `${name}: ${script}`);
    assert.doesNotMatch(script, /\$\(|find /, name);
  }
});
