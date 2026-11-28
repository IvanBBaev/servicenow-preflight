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

test("the full gate runs on Linux with the 22.12 floor, current 22 and Node 24", () => {
  const build = job(CI, "build");
  assert.match(build, /runs-on: ubuntu-latest/);
  assert.match(build, /node-version: \["22\.12", 22, 24\]/);
  assert.deepEqual(runs(build), ["npm ci", "npm run check"]);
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
