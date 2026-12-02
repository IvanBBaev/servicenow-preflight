/**
 * RR-16 (OPS-15, ADD-20): the release workflow creates a GitHub Release with
 * the CHANGELOG notes, the published tarball, a CycloneDX SBOM of it and a
 * build-provenance attestation.
 *  - scripts/release-notes.mjs cuts one version's CHANGELOG section;
 *  - scripts/release-sbom.mjs describes what a tarball ships;
 *  - release.yml checks the notes before publishing, and its github-release
 *    job runs only after a real publish, checks the downloaded tarball
 *    against dist.integrity and marks a prerelease as one.
 * The workflow shell blocks run for real, with `npm` / `gh` stubbed on PATH.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_SHELL } from "./helpers/platform.js";
import { gzipSync } from "node:zlib";

import {
  BODY_LIMIT,
  NotesError,
  fitBody,
  releaseNotes,
  repoUrl,
  sectionFor,
} from "../scripts/release-notes.mjs";
import { SbomError, purl, sbom, tarFiles } from "../scripts/release-sbom.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const RELEASE = ".github/workflows/release.yml";
const NOTES = join(ROOT, "scripts", "release-notes.mjs");
const SBOM = join(ROOT, "scripts", "release-sbom.mjs");
const noBash = spawnSync("bash", ["-c", "exit 0"]).status !== 0;
const skip = !RELEASE_SHELL
  ? "the release shell runs on Linux runners only"
  : noBash
    ? "bash is not available"
    : false;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-rr16-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------- release-notes.mjs ----------

const CHANGELOG = `# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- Something new.

## [1.0.0-rc.1] - 2026-12-01

### Added

- The GitHub Release.

### Fixed

- A bug.

## [0.5.0] - 2026-07-04

- The first one.

## [0.4.0]

[Unreleased]: https://github.com/o/r/compare/v1.0.0-rc.1...HEAD
[1.0.0-rc.1]: https://github.com/o/r/compare/v0.5.0...v1.0.0-rc.1
[0.5.0]: https://github.com/o/r/releases/tag/v0.5.0
`;

test("release-notes cuts one version's section, without its heading", () => {
  assert.equal(
    sectionFor(CHANGELOG, "1.0.0-rc.1"),
    "### Added\n\n- The GitHub Release.\n\n### Fixed\n\n- A bug.",
  );
  assert.equal(sectionFor(CHANGELOG, "0.5.0"), "- The first one.");
  assert.equal(
    sectionFor(CHANGELOG, "Unreleased"),
    "### Added\n\n- Something new.",
  );
  // CRLF line ends read the same.
  assert.equal(
    sectionFor(CHANGELOG.replace(/\n/g, "\r\n"), "0.5.0"),
    "- The first one.",
  );
});

test("release-notes refuses a missing or empty section", () => {
  assert.throws(() => sectionFor(CHANGELOG, "1.0.0"), NotesError);
  // `1.0.0` is no prefix match for `1.0.0-rc.1`, nor `0.5` for `0.5.0`.
  assert.throws(() => sectionFor(CHANGELOG, "0.5"), NotesError);
  // The last section holds only the link references.
  assert.throws(() => sectionFor(CHANGELOG, "0.4.0"), /is empty/);
});

test("release-notes shortens a body over the limit at a block, with a footer", () => {
  const body = ["### Added", "", "- one", "- two", "- three", "- four"].join(
    "\n",
  );
  assert.deepEqual(fitBody(body, "F", 1000), { text: body, truncated: false });
  const { text, truncated } = fitBody(body, "FOOTER", 30);
  assert.ok(truncated);
  assert.ok(text.length <= 30, text);
  assert.equal(text, "### Added\n\n- one\n\nFOOTER");
  const notes = releaseNotes(
    `## [1.0.0]\n\n${"- an entry\n".repeat(20_000)}`,
    "1.0.0",
    { url: "git+https://github.com/o/r.git" },
  );
  assert.ok(notes.truncated);
  assert.ok(notes.text.length <= BODY_LIMIT);
  assert.match(
    notes.text,
    /- an entry\n\nThe notes above are shortened; the full list is in \[CHANGELOG\.md\]\(https:\/\/github\.com\/o\/r\/blob\/v1\.0\.0\/CHANGELOG\.md\)\.$/,
  );
  assert.equal(repoUrl("https://github.com/o/r"), "https://github.com/o/r");
  assert.equal(repoUrl(undefined), undefined);
});

function notesCli(t, args, changelog = CHANGELOG) {
  const dir = scratch(t);
  writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ repository: { url: "git+https://github.com/o/r.git" } }),
  );
  return spawnSync(process.execPath, [NOTES, ...args], {
    cwd: dir,
    encoding: "utf8",
  });
}

test("the release-notes CLI prints the notes, exits 1 on no section, 2 on usage", (t) => {
  const ok = notesCli(t, ["0.5.0"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "- The first one.\n");
  const missing = notesCli(t, ["9.9.9"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no "## \[9\.9\.9\]" section/);
  for (const args of [[], ["v1.0.0"], ["1.0.0", "x"], ["1.0.0", "--changelog"]])
    assert.equal(notesCli(t, args).status, 2, args.join(" "));
  const other = notesCli(t, ["0.5.0", "--changelog", "nope.md"]);
  assert.equal(other.status, 1);
});

// ---------- release-sbom.mjs ----------

/** A ustar archive: `{ path, data }` files, plus pax headers for long paths. */
function tar(files) {
  const blocks = [];
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return h;
  };
  const pad = (data) =>
    Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  for (const { path, data } of files) {
    const bytes = Buffer.from(data);
    let name = path;
    if (Buffer.byteLength(path) > 100) {
      const body = ` path=${path}\n`;
      let length = body.length;
      while (`${length}${body}`.length !== length)
        length = `${length}${body}`.length;
      const record = Buffer.from(`${length}${body}`);
      blocks.push(header("PaxHeader", record.length, "x"), pad(record));
      name = path.slice(0, 100);
    }
    blocks.push(header(name, bytes.length, "0"), pad(bytes));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const pkg = (manifest) => JSON.stringify(manifest);
const STAGED = "package/build/tessera/node_modules";

function tarball(extra = [], root = {}) {
  return gzipSync(
    tar([
      {
        path: "package/package.json",
        data: pkg({
          name: "holdshort",
          version: "1.0.0",
          license: "MIT",
          ...root,
        }),
      },
      { path: "package/build/index.js", data: "export {};\n" },
      {
        path: `${STAGED}/@tessera/cli/package.json`,
        data: pkg({
          name: "@tessera/cli",
          version: "0.0.0",
          dependencies: { "@tessera/core": "0.0.0", acorn: "^8" },
        }),
      },
      {
        path: `${STAGED}/@tessera/core/package.json`,
        data: pkg({ name: "@tessera/core", version: "0.0.0" }),
      },
      {
        path: `${STAGED}/acorn/package.json`,
        data: pkg({ name: "acorn", version: "8.18.0", license: "MIT" }),
      },
      // A fixture package.json inside a package is not a component.
      {
        path: `${STAGED}/acorn/dist/test/package.json`,
        data: pkg({ name: "fixture", version: "1.0.0" }),
      },
      ...extra,
    ]),
  );
}

const refs = (list) => list.map((c) => c["bom-ref"]);

test("release-sbom lists the package and every package shipped inside it", () => {
  const bytes = tarball();
  const doc = sbom(bytes, {
    now: new Date("2026-12-01T00:00:00Z"),
    serial: "00000000-0000-4000-8000-000000000000",
  });
  assert.equal(doc.bomFormat, "CycloneDX");
  assert.equal(doc.specVersion, "1.5");
  assert.equal(
    doc.serialNumber,
    "urn:uuid:00000000-0000-4000-8000-000000000000",
  );
  assert.equal(doc.metadata.timestamp, "2026-12-01T00:00:00.000Z");
  const main = doc.metadata.component;
  assert.equal(main.purl, "pkg:npm/holdshort@1.0.0");
  assert.deepEqual(main.licenses, [{ license: { id: "MIT" } }]);
  assert.deepEqual(main.hashes, [
    {
      alg: "SHA-512",
      content: createHash("sha512").update(bytes).digest("hex"),
    },
  ]);
  assert.deepEqual(refs(doc.components), [
    "pkg:npm/%40tessera/cli@0.0.0",
    "pkg:npm/%40tessera/core@0.0.0",
    "pkg:npm/acorn@8.18.0",
  ]);
  const cli = doc.components[0];
  assert.equal(cli.licenses, undefined);
  assert.deepEqual(cli.properties, [
    {
      name: "cdx:npm:package:path",
      value: "build/tessera/node_modules/@tessera/cli",
    },
  ]);
  assert.deepEqual(doc.dependencies, [
    { ref: main["bom-ref"], dependsOn: ["pkg:npm/%40tessera/cli@0.0.0"] },
    {
      ref: "pkg:npm/%40tessera/cli@0.0.0",
      dependsOn: ["pkg:npm/%40tessera/core@0.0.0", "pkg:npm/acorn@8.18.0"],
    },
    { ref: "pkg:npm/%40tessera/core@0.0.0", dependsOn: [] },
    { ref: "pkg:npm/acorn@8.18.0", dependsOn: [] },
  ]);
});

test("release-sbom resolves a dependency the way Node does: nearest node_modules first", () => {
  const nested = `${STAGED}/@tessera/cli/node_modules/acorn/package.json`;
  const doc = sbom(
    tarball([
      {
        path: nested,
        data: pkg({ name: "acorn", version: "7.0.0", license: "MIT" }),
      },
    ]),
  );
  const cli = doc.dependencies.find(
    (d) => d.ref === "pkg:npm/%40tessera/cli@0.0.0",
  );
  assert.ok(
    cli.dependsOn.includes("pkg:npm/acorn@7.0.0"),
    cli.dependsOn.join(" "),
  );
  // acorn 8 is now needed by no one, so the package itself depends on it.
  assert.deepEqual(doc.dependencies[0].dependsOn, [
    "pkg:npm/%40tessera/cli@0.0.0",
    "pkg:npm/acorn@8.18.0",
  ]);
});

test("release-sbom writes licences as an id, an expression or a name", () => {
  const licence = (license) =>
    sbom(tarball([], { license })).metadata.component.licenses;
  assert.deepEqual(licence("Apache-2.0"), [{ license: { id: "Apache-2.0" } }]);
  assert.deepEqual(licence("(MIT OR Apache-2.0)"), [
    { expression: "(MIT OR Apache-2.0)" },
  ]);
  assert.deepEqual(licence("UNLICENSED"), [
    { license: { name: "UNLICENSED" } },
  ]);
  assert.deepEqual(licence("SEE LICENSE IN x"), [
    { license: { name: "SEE LICENSE IN x" } },
  ]);
  assert.equal(licence(undefined), undefined);
  assert.equal(purl("@a/b", "1.0.0"), "pkg:npm/%40a/b@1.0.0");
});

test("release-sbom reads a pax long path", () => {
  const long = `package/${"d/".repeat(60)}node_modules/deep/package.json`;
  const files = tarFiles(
    tar([{ path: long, data: pkg({ name: "deep", version: "1.0.0" }) }]),
  );
  assert.deepEqual(
    files.map((f) => f.path),
    [long],
  );
});

test("release-sbom fails closed on what the tarball cannot describe", () => {
  assert.throws(
    () => sbom(tarball([], { dependencies: { chalk: "^5" } })),
    /declares dependencies \(chalk\)/,
  );
  assert.throws(
    () => sbom(tarball([], { optionalDependencies: { fsevents: "*" } })),
    /declares optionalDependencies/,
  );
  const orphan = {
    path: `${STAGED}/@tessera/mcp/package.json`,
    data: pkg({
      name: "@tessera/mcp",
      version: "0.0.0",
      dependencies: { left: "1" },
    }),
  };
  assert.throws(
    () => sbom(tarball([orphan])),
    /depends on left, which is not in the tarball/,
  );
  assert.throws(
    () => sbom(Buffer.from("plain")),
    /not a gzip-compressed tarball/,
  );
  assert.throws(
    () => sbom(gzipSync(tar([{ path: "package/README.md", data: "x" }]))),
    /no package\/package\.json/,
  );
  assert.throws(
    () => sbom(gzipSync(tar([{ path: "package/package.json", data: "{" }]))),
    SbomError,
  );
});

test("the release-sbom CLI writes JSON, exits 1 on a refusal, 2 on usage", (t) => {
  const dir = scratch(t);
  const good = join(dir, "good.tgz");
  writeFileSync(good, tarball());
  const ok = spawnSync(process.execPath, [SBOM, good], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).components.length, 3);
  const bad = spawnSync(process.execPath, [SBOM, join(dir, "missing.tgz")], {
    encoding: "utf8",
  });
  assert.equal(bad.status, 1);
  assert.equal(spawnSync(process.execPath, [SBOM]).status, 2);
});

test("release-sbom reads an archive written by the system tar", (t) => {
  if (spawnSync("tar", ["--version"]).status !== 0) {
    t.skip("tar is not available");
    return;
  }
  const dir = scratch(t);
  const deep = join("package", "x".repeat(70), "node_modules", "y".repeat(40));
  mkdirSync(join(dir, deep), { recursive: true });
  writeFileSync(
    join(dir, "package", "package.json"),
    pkg({ name: "p", version: "1.0.0" }),
  );
  writeFileSync(
    join(dir, deep, "package.json"),
    pkg({ name: "y".repeat(40), version: "2.0.0" }),
  );
  const out = join(dir, "p.tgz");
  const res = spawnSync("tar", ["-czf", out, "package"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const doc = sbom(readFileSync(out));
  assert.deepEqual(refs(doc.components), [`pkg:npm/${"y".repeat(40)}@2.0.0`]);
});

// ---------- release.yml ----------

/** The YAML text of one top-level job, from `  <name>:` to the next job. */
function job(text, name) {
  const at = text.indexOf(`\n  ${name}:\n`);
  assert.notEqual(at, -1, `no job ${name}`);
  const rest = text.slice(at + 1);
  const next = rest.slice(1).search(/\n {2}[\w-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The YAML text of one step, from its `- name:` line to the next step. */
function step(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(at, -1, `no step ${name}`);
  const indent = lines[at].length - lines[at].trimStart().length;
  const body = [lines[at]];
  for (const line of lines.slice(at + 1)) {
    const width = line.length - line.trimStart().length;
    if (line.trim() !== "" && width <= indent) break;
    body.push(line);
  }
  return body.join("\n");
}

/** The dedented body of the `run: |` block of one step. */
function runOf(text, name) {
  const lines = step(text, name).split("\n");
  const head = lines.findIndex((line) => /^\s*run: \|$/.test(line));
  assert.notEqual(head, -1, `no run block in ${name}`);
  const body = lines.slice(head + 1);
  const indent = Math.min(
    ...body.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length),
  );
  return body.map((l) => l.slice(indent)).join("\n");
}

/** Runs `script` in bash in `dir`, with `bin` first on PATH. */
function bash(dir, script, env = {}, bin) {
  const file = join(dir, "step.sh");
  writeFileSync(file, script);
  return spawnSync("bash", ["-e", file], {
    cwd: dir,
    env: {
      PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH,
      HOME: dir,
      ...env,
    },
    encoding: "utf8",
  });
}

/** An executable node script on `<dir>/bin` named `name`. */
function nodeStub(dir, name, source) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, name);
  writeFileSync(file, `#!${process.execPath}\n${source}`);
  chmodSync(file, 0o755);
  return bin;
}

test("release.yml checks the CHANGELOG notes before publishing, in every run", () => {
  const text = read(RELEASE);
  const publish = job(text, "publish");
  const name = "Verify the CHANGELOG has notes for this version";
  assert.doesNotMatch(step(publish, name), /^\s+if:/m);
  assert.ok(
    publish.indexOf(`- name: ${name}`) <
      publish.indexOf("- name: Publish to npm"),
    "the notes check runs before npm publish",
  );
});

function notesStep(t, env, changelog = CHANGELOG) {
  const dir = scratch(t);
  mkdirSync(join(dir, "scripts"));
  copyFileSync(NOTES, join(dir, "scripts", "release-notes.mjs"));
  writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  writeFileSync(join(dir, "package.json"), pkg({ version: env.VERSION }));
  return bash(
    dir,
    runOf(read(RELEASE), "Verify the CHANGELOG has notes for this version"),
    env,
  );
}

test(
  "the notes check stops a real release with no section; a dry run only warns",
  { skip },
  (t) => {
    assert.equal(notesStep(t, { VERSION: "1.0.0-rc.1" }).status, 0);
    const real = notesStep(t, { VERSION: "1.0.0", DRY_RUN: "false" });
    assert.equal(real.status, 1);
    assert.match(
      real.stdout,
      /::error::CHANGELOG\.md has no notes for 1\.0\.0/,
    );
    const dry = notesStep(t, { VERSION: "1.0.0", DRY_RUN: "true" });
    assert.equal(dry.status, 0);
    assert.match(dry.stdout, /::warning::/);
  },
);

test("the github-release job runs after a real publish only, with the release permissions", () => {
  const release = job(read(RELEASE), "github-release");
  assert.match(release, /^ {4}needs: publish$/m);
  assert.match(
    release,
    /^ {4}if: \$\{\{ !\(github\.event_name == 'workflow_dispatch' && inputs\.dry_run\) \}\}$/m,
  );
  const perms = /^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(release);
  assert.ok(perms, "no job permissions");
  const granted = [...perms[1].matchAll(/^ {6}([\w-]+): (\w+)$/gm)].map(
    (m) => `${m[1]}: ${m[2]}`,
  );
  assert.deepEqual(granted.sort(), [
    "attestations: write",
    "contents: write",
    "id-token: write",
  ]);
  assert.doesNotMatch(release, /^ {4}environment:/m);
  assert.doesNotMatch(release, /NPM_TOKEN|npm ci|npm publish/);
  assert.match(release, /persist-credentials: false/);
  const attest = step(release, "Attest the tarball and the SBOM");
  assert.match(
    attest,
    /uses: actions\/attest-build-provenance@[0-9a-f]{40} # v\d+\.\d+\.\d+/,
  );
  assert.match(attest, /\$\{\{ runner\.temp \}\}\/release\/\*\.tgz/);
  assert.match(attest, /\$\{\{ runner\.temp \}\}\/release\/\*\.cdx\.json/);
  assert.match(
    runOf(release, "Read the package name and version"),
    /RELEASE_DIR=\$RUNNER_TEMP\/release/,
  );
});

/**
 * Runs the download step with an `npm` stub: `view` prints `integrity`
 * (nothing when it is empty), `pack` writes `bytes` to the destination.
 * `tested` is the publish job's integrity output (default: `integrity`).
 */
function download(
  t,
  { integrity, bytes = Buffer.from("tarball"), tested = integrity },
) {
  const dir = scratch(t);
  const env = join(dir, "github.env");
  writeFileSync(join(dir, "bytes"), bytes);
  const bin = nodeStub(
    dir,
    "npm",
    `const fs = require("fs"), path = require("path");
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "view") { if (process.env.STUB_INTEGRITY) process.stdout.write(process.env.STUB_INTEGRITY + "\\n"); process.exit(0); }
if (cmd === "pack") {
  const dest = rest[rest.indexOf("--pack-destination") + 1];
  fs.copyFileSync(${JSON.stringify(join(dir, "bytes"))}, path.join(dest, "p-1.0.0.tgz"));
  process.stdout.write(JSON.stringify([{ filename: "p-1.0.0.tgz" }]));
  process.exit(0);
}
process.exit(9);
`,
  );
  const res = bash(
    dir,
    runOf(
      job(read(RELEASE), "github-release"),
      "Download the published tarball",
    ),
    {
      NAME: "p",
      VERSION: "1.0.0",
      RELEASE_DIR: join(dir, "release"),
      GITHUB_ENV: env,
      RETRY_SECONDS: "0",
      STUB_INTEGRITY: integrity ?? "",
      TESTED_INTEGRITY: tested ?? "",
    },
    bin,
  );
  let written = "";
  try {
    written = readFileSync(env, "utf8");
  } catch {
    // The step failed before writing GITHUB_ENV.
  }
  return { res, written, dir };
}

test(
  "the release takes the published tarball only when it matches dist.integrity",
  { skip },
  (t) => {
    const bytes = Buffer.from("the published bytes");
    const good = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const ok = download(t, { integrity: good, bytes });
    assert.equal(ok.res.status, 0, ok.res.stderr + ok.res.stdout);
    assert.match(ok.written, /^TARBALL=.*\/release\/p-1\.0\.0\.tgz$/m);
    assert.match(ok.written, /^SBOM=.*\/release\/p-1\.0\.0\.cdx\.json$/m);
    const tampered = download(t, {
      integrity: good,
      bytes: Buffer.from("other"),
    });
    assert.equal(tampered.res.status, 1);
    assert.match(
      tampered.res.stdout,
      /does not match the registry's dist\.integrity/,
    );
    assert.doesNotMatch(tampered.written, /TARBALL=/);
    const absent = download(t, { integrity: "" });
    assert.equal(absent.res.status, 1);
    assert.match(absent.res.stdout, /attempt 10/);
    assert.match(absent.res.stdout, /never appeared on the registry/);
  },
);

test(
  "the release stops when the registry serves other bytes than the publish job tested (RR-15)",
  { skip },
  (t) => {
    const bytes = Buffer.from("the published bytes");
    const good = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const other = `sha512-${createHash("sha512").update("other").digest("base64")}`;
    for (const tested of [other, ""]) {
      const res = download(t, { integrity: good, bytes, tested });
      assert.equal(res.res.status, 1, tested);
      assert.match(
        res.res.stdout,
        /is not the tarball the publish job tested/,
        tested,
      );
      assert.doesNotMatch(res.written, /TARBALL=/);
    }
    assert.match(
      job(read(RELEASE), "github-release"),
      /^\s+TESTED_INTEGRITY: \$\{\{ needs\.publish\.outputs\.integrity \}\}$/m,
    );
  },
);

/** Runs the create-release step with a `gh` stub; `exists` = release view succeeds. */
function createRelease(t, version, exists = false) {
  const dir = scratch(t);
  const log = join(dir, "gh.log");
  const bin = nodeStub(
    dir,
    "gh",
    `const args = process.argv.slice(2);
if (args[0] === "release" && args[1] === "view") process.exit(${exists ? 0 : 1});
require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
`,
  );
  const res = bash(
    dir,
    runOf(job(read(RELEASE), "github-release"), "Create the GitHub Release"),
    {
      VERSION: version,
      GITHUB_REF_NAME: `v${version}`,
      TARBALL: "/r/p.tgz",
      SBOM: "/r/p.cdx.json",
      RELEASE_DIR: "/r",
      RUNNER_TEMP: "/t",
    },
    bin,
  );
  assert.equal(res.status, 0, res.stderr);
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test(
  "the GitHub Release is created from the tag, a prerelease marked as one",
  { skip },
  (t) => {
    const [rc] = createRelease(t, "1.0.0-rc.1");
    assert.deepEqual(rc.slice(0, 3), ["release", "create", "v1.0.0-rc.1"]);
    for (const arg of [
      "/r/p.tgz",
      "/r/p.cdx.json",
      "--verify-tag",
      "--prerelease",
    ])
      assert.ok(rc.includes(arg), arg);
    assert.equal(rc[rc.indexOf("--notes-file") + 1], "/t/release-notes.md");
    assert.equal(rc[rc.indexOf("--title") + 1], "v1.0.0-rc.1");
    for (const version of ["1.0.0", "1.0.0+build-7"]) {
      const [stable] = createRelease(t, version);
      assert.ok(!stable.includes("--prerelease"), version);
    }
    const [again] = createRelease(t, "1.0.0", true);
    assert.deepEqual(again, [
      "release",
      "upload",
      "v1.0.0",
      "/r/p.tgz",
      "/r/p.cdx.json",
      "--clobber",
    ]);
  },
);

test("the release job's steps that run code run the two scripts from the tag's checkout", () => {
  const release = job(read(RELEASE), "github-release");
  assert.match(
    runOf(release, "Generate the CycloneDX SBOM"),
    /^node scripts\/release-sbom\.mjs "\$TARBALL" > "\$SBOM"$/m,
  );
  assert.match(
    runOf(release, "Cut the release notes from CHANGELOG.md"),
    /^node scripts\/release-notes\.mjs "\$VERSION" > "\$RUNNER_TEMP\/release-notes\.md"$/m,
  );
});
