/**
 * RR-64: `init` safety — the CI trigger and pin (CFG-8), and a transactional
 * apply that never follows or replaces a symlink (CFG-9).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyInit, planInit } from "../build/init.js";

const BASE = { auth: "basic", multi: false, ci: "none" };
const CIS = ["github", "gitlab", "azure", "bitbucket", "jenkins"];
const noSymlinks = process.platform === "win32";
const noChmod =
  process.platform === "win32" || process.getuid?.() === 0
    ? "needs POSIX permissions as a non-root user"
    : false;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-init-safety-"));
  t.after(() => {
    chmodTree(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Make every directory writable again so the cleanup can remove it. */
function chmodTree(dir) {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) chmodTree(join(dir, entry.name));
    }
  } catch {
    // Already gone.
  }
}

const ciContent = (ci, version = "1.2.3", extra = {}) =>
  planInit({ ...BASE, ...extra, ci }, version).find(
    (op) => op.kind === "create" && op.path !== "preflight.config.json",
  ).content;

test("CFG-8: the GitHub workflow does not run on pull_request by default", () => {
  const yml = ciContent("github");
  const active = yml
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(active, /pull_request/);
  assert.match(
    active,
    /^on:\n {2}workflow_dispatch:\n {2}push:\n {4}branches: \[main\]$/m,
  );
  // The opt-in is there, commented, with the reason.
  assert.match(yml, /# pull_request: runs with the instance secrets/);
});

test("CFG-8: the Azure pipeline has no PR trigger by default", () => {
  const yml = ciContent("azure");
  assert.match(yml, /^pr: none$/m);
  assert.doesNotMatch(yml, /^pr:\n {2}- main$/m);
  assert.match(yml, /^trigger:\n {2}branches:\n {4}include:\n {6}- main$/m);
});

test("CFG-8: the Bitbucket pipeline runs on main and by hand, not on pull requests", () => {
  const yml = ciContent("bitbucket");
  const active = yml
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(active, /pull-requests|^ {2}default:/m);
  assert.match(
    active,
    /^pipelines:\n {2}branches:\n {4}main:\n {6}- step: \*holdshort\n {2}custom:\n {4}holdshort:\n {6}- step: \*holdshort$/m,
  );
  // The opt-in is there, commented, with the reason.
  assert.match(yml, /# pull-requests: runs with the repository variables/);
});

test("CFG-8: the Jenkinsfile sets no trigger of its own", () => {
  const groovy = ciContent("jenkins")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  assert.doesNotMatch(groovy, /\btriggers\b|pollSCM|cron/);
});

test("RC-8: the commented PR trigger points at the env: mapping below it", () => {
  for (const [ci, marker] of [
    ["github", "# pull_request: runs with"],
    ["azure", "# pr: runs with"],
  ]) {
    const yml = ciContent(ci);
    const comment = yml.indexOf(marker);
    assert.ok(comment >= 0, `${ci}: no commented PR trigger`);
    assert.doesNotMatch(yml, /secrets above|variables above/, ci);
    assert.match(yml.slice(comment), /env: below/, ci);
    // The credentials really are mapped after the comment.
    assert.ok(yml.indexOf("env:", comment) > comment, `${ci}: env: below`);
  }
});

test("CFG-8: a build without a release version refuses to scaffold CI", () => {
  for (const ci of CIS) {
    for (const version of ["unknown", "main", "1.2", "1.2.3\nx: y"]) {
      assert.throws(
        () => planInit({ ...BASE, ci }, version),
        /cannot pin the CI pipeline: this build's version .* is not a release/,
        `${ci} with ${JSON.stringify(version)}`,
      );
    }
  }
  // No CI file, nothing to pin.
  assert.doesNotThrow(() => planInit(BASE, "unknown"));
});

test("CFG-8: CI files pin the release, never a moving ref", () => {
  for (const ci of CIS) {
    for (const version of ["1.2.3", "1.0.0-rc.1"]) {
      const yml = ciContent(ci, version, { multi: false });
      assert.doesNotMatch(yml, /@main\b|\/main\/|@latest\b|"latest"/, ci);
      assert.ok(yml.includes(version), `${ci} pins ${version}`);
    }
  }
  assert.match(
    ciContent("github", "1.0.0-rc.1"),
    /uses: IvanBBaev\/servicenow-preflight@v1\.0\.0-rc\.1$/m,
  );
});

test("CFG-9: a file where a directory must go refuses the plan up front", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, ".github"), "not a directory\n");
  const ops = planInit({ ...BASE, ci: "github" }, "1.2.3");
  assert.throws(
    () => applyInit(dir, ops, { force: true }),
    /init needs \.github to be a directory/,
  );
  assert.deepEqual(readdirSync(dir).sort(), [".github"]);
});

test("CFG-9: a directory at a file target is refused, nothing written", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "preflight.config.json"));
  assert.throws(
    () => applyInit(dir, planInit(BASE, "1.2.3"), { force: true }),
    /preflight\.config\.json, but it is not a regular file/,
  );
  assert.equal(existsSync(join(dir, ".gitignore")), false);
});

test(
  "CFG-9: a dangling symlink at a target is refused, even with --force",
  { skip: noSymlinks },
  (t) => {
    const dir = tempDir(t);
    const outside = join(tempDir(t), "victim.json");
    symlinkSync(outside, join(dir, "preflight.config.json"));
    for (const force of [false, true]) {
      assert.throws(
        () => applyInit(dir, planInit(BASE, "1.2.3"), { force }),
        /will not write through the symlink preflight\.config\.json/,
      );
    }
    assert.equal(existsSync(outside), false);
    assert.ok(lstatSync(join(dir, "preflight.config.json")).isSymbolicLink());
    assert.equal(existsSync(join(dir, ".gitignore")), false);
  },
);

test(
  "CFG-9: a symlinked .gitignore is neither replaced nor written through",
  { skip: noSymlinks },
  (t) => {
    const dir = tempDir(t);
    const shared = join(tempDir(t), "shared.gitignore");
    writeFileSync(shared, "node_modules/\n");
    symlinkSync(shared, join(dir, ".gitignore"));
    assert.throws(
      () => applyInit(dir, planInit(BASE, "1.2.3"), { force: true }),
      /will not write through the symlink \.gitignore/,
    );
    assert.ok(lstatSync(join(dir, ".gitignore")).isSymbolicLink());
    assert.equal(readFileSync(shared, "utf8"), "node_modules/\n");
    assert.equal(existsSync(join(dir, "preflight.config.json")), false);
  },
);

test(
  "CFG-9: a symlinked directory on the way is refused",
  { skip: noSymlinks },
  (t) => {
    const dir = tempDir(t);
    const elsewhere = tempDir(t);
    symlinkSync(elsewhere, join(dir, ".github"));
    assert.throws(
      () =>
        applyInit(dir, planInit({ ...BASE, ci: "github" }, "1.2.3"), {
          force: true,
        }),
      /will not write through the symlink \.github; replace it with a regular directory/,
    );
    assert.deepEqual(readdirSync(elsewhere), []);
  },
);

test(
  "CFG-9: a write that fails mid-way rolls the earlier writes back",
  { skip: noChmod },
  (t) => {
    const dir = tempDir(t);
    writeFileSync(join(dir, "preflight.config.json"), "{}\n");
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    // `.github` passes the pre-flight (a directory) but refuses the mkdir.
    mkdirSync(join(dir, ".github"));
    chmodSync(join(dir, ".github"), 0o500);
    const ops = planInit({ ...BASE, ci: "github" }, "1.2.3");
    assert.throws(() => applyInit(dir, ops, { force: true }), /EACCES/);
    chmodSync(join(dir, ".github"), 0o700);
    assert.equal(
      readFileSync(join(dir, "preflight.config.json"), "utf8"),
      "{}\n",
    );
    assert.equal(
      readFileSync(join(dir, ".gitignore"), "utf8"),
      "node_modules/\n",
    );
    assert.deepEqual(readdirSync(join(dir, ".github")), []);
    assert.deepEqual(readdirSync(dir).sort(), [
      ".github",
      ".gitignore",
      "preflight.config.json",
    ]);
  },
);

test(
  "CFG-9: the rollback removes new files and the directories it created",
  { skip: noChmod },
  (t) => {
    const dir = tempDir(t);
    // The workflow is written (creating .github/workflows), then the
    // .gitignore write fails: the directory is read-only by then.
    const ops = planInit({ ...BASE, ci: "github" }, "1.2.3");
    const failing = [
      ops[0],
      ops[1],
      { kind: "create", path: "locked/file.txt", content: "x\n" },
    ];
    mkdirSync(join(dir, "locked"));
    chmodSync(join(dir, "locked"), 0o500);
    assert.throws(() => applyInit(dir, failing, { force: false }), /EACCES/);
    chmodSync(join(dir, "locked"), 0o700);
    assert.deepEqual(readdirSync(dir).sort(), ["locked"]);
  },
);
