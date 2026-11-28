/**
 * RR-18 (OPS-27, SEC-8, CUS-6): the GitLab and Azure templates default to the
 * exact CLI version they ship with, never `latest`, and resolve it from an
 * explicit registry. scripts/sync-version.mjs keeps the default in step with
 * package.json; the npm `version` lifecycle script runs it on every bump.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { TEMPLATES, syncVersion } from "../scripts/sync-version.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "sync-version.mjs");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const PKG = JSON.parse(read("package.json"));
const GITLAB = "ci/gitlab/servicenow-preflight.gitlab-ci.yml";
const AZURE = "ci/azure/servicenow-preflight.yml";

/** A scratch tree holding a copy of the templates at `version`. */
function tree(t, version) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-rr18-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const { path } of TEMPLATES) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), read(path));
  }
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "servicenow-preflight", version }),
  );
  return dir;
}

const cli = (args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

test("the committed templates default to package.json's exact version", () => {
  assert.match(
    read(GITLAB),
    new RegExp(`^ {2}SNPF_VERSION: "${PKG.version}"$`, "m"),
  );
  assert.match(
    read(AZURE),
    new RegExp(
      `- name: version\\n {4}type: string\\n {4}default: ${PKG.version}\\n`,
    ),
  );
  assert.deepEqual(syncVersion(ROOT, PKG.version, { write: false }), []);
  assert.equal(cli(["--check"]).status, 0);
});

test("no template resolves latest, and each passes an explicit registry", () => {
  for (const path of [GITLAB, AZURE]) {
    const text = read(path);
    assert.doesNotMatch(text, /\blatest\b(?!`)/, path);
    assert.match(text, /npx --yes --registry=/, path);
    assert.match(text, /https:\/\/registry\.npmjs\.org\//, path);
  }
});

test("sync stamps every template, is idempotent and leaves the rest alone", (t) => {
  const dir = tree(t, "2.3.4-rc.1");
  const before = Object.fromEntries(
    TEMPLATES.map(({ path }) => [path, readFileSync(join(dir, path), "utf8")]),
  );
  const res = cli(["--root", dir]);
  assert.equal(res.status, 0, res.stderr);
  for (const { path } of TEMPLATES) {
    const after = readFileSync(join(dir, path), "utf8");
    assert.match(after, /2\.3\.4-rc\.1/, path);
    // Only the one version line changed.
    const changed = after
      .split("\n")
      .filter((line, i) => line !== before[path].split("\n")[i]);
    assert.equal(changed.length, 1, `${path}: ${changed.join(" | ")}`);
  }
  assert.deepEqual(syncVersion(dir, "2.3.4-rc.1"), []);
  assert.equal(cli(["--root", dir, "--check"]).status, 0);
});

test("--check exits 1 and names a stale template without writing it", (t) => {
  const dir = tree(t, "9.0.0");
  const res = cli(["--root", dir, "--check"]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /servicenow-preflight\.gitlab-ci\.yml/);
  assert.match(res.stderr, /not at 9\.0\.0/);
  assert.doesNotMatch(readFileSync(join(dir, GITLAB), "utf8"), /9\.0\.0/);
});

test("a template that lost its version line, or a non-semver version, fails", (t) => {
  const dir = tree(t, "1.0.0");
  writeFileSync(join(dir, GITLAB), "variables:\n  SNPF_ARGS: run\n");
  assert.throws(() => syncVersion(dir, "1.0.0"), /no default version line/);
  assert.equal(cli(["--root", dir]).status, 1);
  assert.throws(() => syncVersion(ROOT, "latest"), /not semver/);
});

test("the npm version hook stamps and stages the templates", () => {
  assert.match(PKG.scripts.version, /node scripts\/sync-version\.mjs/);
  for (const { path } of TEMPLATES)
    assert.ok(PKG.scripts.version.includes(path), path);
  assert.match(PKG.scripts.check, /sync:version -- --check/);
});
