/**
 * RR-69: the release and CI gates fail closed.
 *  - REL-1: `ci/certification/scan.sh` exits 1 on any blocker (never the
 *    count, which wraps at 256) and scans paths that contain spaces.
 *  - REL-5: the composite action pins the npm package for every action ref.
 *  - REL-6: `release.yml` publishes a prerelease under the `next` dist-tag.
 * RR-17 (OPS-16): a release is refused unless it is newer than `latest`.
 * RR-14 (OPS-14): `release.yml` has a manual dry-run rehearsal path, runs one
 * release at a time and ignores floating major tags.
 * RR-15 (OPS-17): the release packs once, smokes that tarball and publishes it.
 * The workflow shell blocks run for real, with `npx` / `npm` stubbed on PATH.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_SHELL } from "./helpers/platform.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const SCAN = join(ROOT, "ci", "certification", "scan.sh");
const noBash = spawnSync("bash", ["-c", "exit 0"]).status !== 0;
const skip = !RELEASE_SHELL
  ? "the release shell runs on Linux runners only"
  : noBash
    ? "bash is not available"
    : false;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-rr69-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * The body of the `run: |` block that follows `marker` in a workflow file,
 * dedented. Raw text, no YAML dependency (as in action.test.js).
 */
function runBlock(text, marker) {
  const at = text.indexOf(marker);
  assert.notEqual(at, -1, `no ${marker}`);
  const lines = text.slice(at).split("\n");
  const head = lines.findIndex((line) => /^\s*run: \|$/.test(line));
  assert.notEqual(head, -1, `no run block after ${marker}`);
  const body = [];
  let indent = -1;
  for (const line of lines.slice(head + 1)) {
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    const width = line.length - line.trimStart().length;
    if (indent === -1) indent = width;
    if (width < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

/** A stub command on PATH that logs its argv (one per line) and exits 0. */
function stub(dir, name) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, `${name}.log`);
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nexit 0\n`);
  chmodSync(file, 0o755);
  return { bin, log };
}

// ---------- REL-1: scan.sh ----------

const TABNAB = '<x><a target="_blank" href="u">l</a></x>\n';

function scan(cwd, args) {
  return spawnSync("bash", [SCAN, "--mode", "blocking", ...args], {
    cwd,
    encoding: "utf8",
  });
}

test(
  "scan.sh exits 1, not the blocker count mod 256, on 256 blockers",
  { skip },
  (t) => {
    const dir = scratch(t);
    const files = [];
    for (let i = 1; i <= 256; i++) {
      const name = `f${i}.xml`;
      writeFileSync(join(dir, name), TABNAB);
      files.push(name);
    }
    const res = scan(dir, files);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /256 blocker\(s\)/);
    assert.match(
      readFileSync(join(dir, "cert-junit.xml"), "utf8"),
      /failures="256"/,
    );
  },
);

test(
  "scan.sh exits 1 on a single blocker and 0 on a clean tree",
  { skip },
  (t) => {
    const dir = scratch(t);
    writeFileSync(join(dir, "bad.xml"), TABNAB);
    writeFileSync(join(dir, "good.xml"), "<x>clean</x>\n");
    assert.equal(scan(dir, ["bad.xml"]).status, 1);
    assert.equal(scan(dir, ["good.xml"]).status, 0);
  },
);

test(
  "scan.sh applies the per-file rules to a path with spaces",
  { skip },
  (t) => {
    const dir = scratch(t);
    mkdirSync(join(dir, "my app"));
    writeFileSync(join(dir, "my app", "page.xml"), TABNAB);
    const res = scan(dir, ["my app/page.xml"]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /BLOCKER 7\.4/);
    assert.match(res.stdout, /my app\/page\.xml:1:/);
  },
);

/** A repo whose HEAD adds `files` to a base commit that holds a blocker. */
function diffRepo(t, files) {
  const dir = scratch(t);
  const git = (...args) => {
    const res = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
  };
  git("init", "-q");
  writeFileSync(join(dir, "old.xml"), TABNAB);
  git("add", ".");
  git("commit", "-qm", "base");
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, name), text);
  git("add", ".");
  git("commit", "-qm", "change");
  return dir;
}

test(
  "scan.sh --diff scans only the changed artifacts, and none when none changed",
  { skip },
  (t) => {
    const docs = diffRepo(t, { "README.md": "docs only\n" });
    const none = scan(docs, ["--diff", "HEAD~1"]);
    assert.equal(none.status, 0, none.stdout + none.stderr);
    assert.match(none.stdout, /Scanning 0 file\(s\)/);
    // An unknown base must not pass as "nothing changed".
    const unknown = scan(docs, ["--diff", "no-such-ref"]);
    assert.equal(unknown.status, 1, unknown.stdout);
  },
);

test("scan.sh --diff scans a file with a non-ASCII name", { skip }, (t) => {
  const dir = diffRepo(t, { "café.xml": TABNAB });
  const res = scan(dir, ["--diff", "HEAD~1"]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /BLOCKER 7\.4/);
});

test("scan.sh in advisory mode still exits 0", { skip }, (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, "bad.xml"), TABNAB);
  const res = spawnSync("bash", [SCAN, "--mode", "advisory", "bad.xml"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(res.status, 0);
});

// ---------- REL-5: the action's package version ----------

const ACTION_RUN = runBlock(read("action.yml"), "- id: run");

/**
 * Runs the action's `run` step with `npx` stubbed. Returns the exit status,
 * stdout, the package spec npx was asked for (or null) and GITHUB_OUTPUT.
 */
function runAction(
  t,
  {
    ref,
    version = "",
    actionPkg,
    scope = "",
    updateSet = "",
    registry = "https://registry.npmjs.org/",
    leftovers = [],
  },
) {
  const dir = scratch(t);
  const { bin, log } = stub(dir, "npx");
  const actionPath = join(dir, "action");
  mkdirSync(actionPath);
  if (actionPkg !== undefined) {
    writeFileSync(join(actionPath, "package.json"), JSON.stringify(actionPkg));
  }
  const script = join(dir, "run.sh");
  writeFileSync(script, ACTION_RUN);
  for (const name of leftovers) writeFileSync(join(dir, name), "{}");
  const output = join(dir, "github-output");
  writeFileSync(output, "");
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    SNPF_ACTION_VERSION: version,
    SNPF_ACTION_REF: ref,
    SNPF_ACTION_PATH: actionPath,
    SNPF_ACTION_ARGS: "run",
    SNPF_ACTION_INSTANCE: "",
    SNPF_ACTION_CONFIG: "",
    SNPF_ACTION_SCOPE: scope,
    SNPF_ACTION_UPDATE_SET: updateSet,
    SNPF_ACTION_ONLY: "",
    SNPF_ACTION_SKIP: "",
    SNPF_ACTION_FAIL_ON: "fail",
    SNPF_ACTION_SARIF: "true",
    SNPF_ACTION_SUMMARY: "true",
    SNPF_ACTION_REPLAY: "",
    SNPF_ACTION_REGISTRY: registry,
    SNPF_ACTION_TEMP: dir,
    GITHUB_OUTPUT: output,
  };
  const res = spawnSync("bash", [script], { cwd: dir, env, encoding: "utf8" });
  let pkg = null;
  let argv = [];
  if (existsSync(log)) {
    argv = readFileSync(log, "utf8").split("\n");
    pkg = argv[argv.indexOf("--package") + 1];
  }
  return {
    status: res.status,
    stdout: res.stdout,
    pkg,
    argv,
    output: readFileSync(output, "utf8"),
  };
}

const PKG = { name: "holdshort", version: "1.4.0" };

test("the scope and update-set inputs reach the CLI (RR-32)", { skip }, (t) => {
  const { argv } = runAction(t, {
    ref: "v1.2.3",
    actionPkg: PKG,
    scope: "x_acme_app",
    updateSet: "0123456789abcdef0123456789abcdef",
  });
  assert.equal(argv[argv.indexOf("--scope") + 1], "x_acme_app");
  assert.equal(
    argv[argv.indexOf("--update-set") + 1],
    "0123456789abcdef0123456789abcdef",
  );
  const bare = runAction(t, { ref: "v1.2.3", actionPkg: PKG }).argv;
  assert.ok(!bare.includes("--scope") && !bare.includes("--update-set"));
});

test(
  "RR-18 (SEC-8): npx resolves the CLI from an explicit registry, npmjs by default",
  { skip },
  (t) => {
    const action = read("action.yml");
    assert.match(
      action,
      /\n {2}registry:\n(?: {4}.*\n)+? {4}default: https:\/\/registry\.npmjs\.org\/\n/,
    );
    const { argv } = runAction(t, { ref: "v1.2.3", actionPkg: PKG });
    const at = argv.indexOf("--registry=https://registry.npmjs.org/");
    assert.notEqual(at, -1, argv.join(" "));
    // An npm option: it must precede the package and the command.
    assert.ok(at < argv.indexOf("--package"), argv.join(" "));
    const mirror = runAction(t, {
      ref: "v1.2.3",
      actionPkg: PKG,
      registry: "https://npm.example.test/repo/",
    }).argv;
    assert.ok(mirror.includes("--registry=https://npm.example.test/repo/"));
  },
);

test(
  "a report left by an earlier use of the action is not passed off as this run's",
  { skip },
  (t) => {
    const { output } = runAction(t, {
      ref: "v1.2.3",
      actionPkg: PKG,
      leftovers: ["snpf.json", "snpf.sarif"],
    });
    assert.match(output, /^report-json=$/m);
    assert.match(output, /^sarif-file=$/m);
  },
);

test("a release tag ref runs the tag's version", { skip }, (t) => {
  assert.equal(
    runAction(t, { ref: "v1.2.3", actionPkg: PKG }).pkg,
    "holdshort@1.2.3",
  );
  assert.equal(
    runAction(t, { ref: "v1.0.0-rc.1", actionPkg: PKG }).pkg,
    "holdshort@1.0.0-rc.1",
  );
});

test(
  "a SHA, major-tag or branch ref runs the action's package.json version, never latest",
  { skip },
  (t) => {
    for (const ref of [
      "3d3c42e5aac5ba805825da76410c181273ba90b1",
      "v1",
      "main",
      "",
    ]) {
      const res = runAction(t, { ref, actionPkg: PKG });
      assert.equal(res.status, 0, `${ref}: ${res.stdout}`);
      assert.equal(res.pkg, "holdshort@1.4.0", ref);
    }
  },
);

test(
  "an explicit version input wins, including an opt-in latest",
  { skip },
  (t) => {
    const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
    assert.equal(
      runAction(t, { ref: sha, version: "latest", actionPkg: PKG }).pkg,
      "holdshort@latest",
    );
    assert.equal(
      runAction(t, { ref: "v1.2.3", version: "2.0.0", actionPkg: PKG }).pkg,
      "holdshort@2.0.0",
    );
    assert.equal(
      runAction(t, { ref: sha, version: "./pkg", actionPkg: PKG }).pkg,
      "./pkg",
    );
  },
);

test(
  "an unpinnable ref with no version input fails before npx runs",
  { skip },
  (t) => {
    const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
    for (const actionPkg of [undefined, { name: "x" }, { version: "latest" }]) {
      const res = runAction(t, { ref: sha, actionPkg });
      assert.equal(res.status, 2, JSON.stringify(actionPkg));
      assert.equal(res.pkg, null, "npx must not run");
      assert.match(res.stdout, /::error::Cannot pin the holdshort version/);
      assert.match(res.output, /^exit-code=2$/m);
    }
  },
);

// ---------- REL-6: the publish dist-tag ----------

function publish(t, version, env = {}) {
  const run = runBlock(
    read(".github/workflows/release.yml"),
    "- name: Publish to npm",
  );
  const dir = scratch(t);
  const { bin, log } = stub(dir, "npm");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  const tarball = join(dir, `holdshort-${version}.tgz`);
  writeFileSync(tarball, "tested bytes");
  const script = join(dir, "publish.sh");
  writeFileSync(script, run);
  const res = spawnSync("bash", ["-e", script], {
    cwd: dir,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      TARBALL: tarball,
      ...env,
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  const argv = readFileSync(log, "utf8").trim().split("\n");
  // RR-15: npm publishes the packed tarball, never the checkout.
  assert.equal(argv[1], tarball, argv.join(" "));
  assert.ok(argv.includes("--ignore-scripts"), argv.join(" "));
  return argv;
}

test(
  "the release workflow publishes a prerelease under next, a release under latest",
  { skip },
  (t) => {
    const tagOf = (argv) => argv[argv.indexOf("--tag") + 1];
    const rc = publish(t, "1.0.0-rc.1");
    assert.equal(rc[0], "publish");
    assert.ok(rc.includes("--provenance"));
    assert.equal(tagOf(rc), "next");
    assert.equal(tagOf(publish(t, "1.1.0-beta.0")), "next");
    assert.equal(tagOf(publish(t, "1.0.0")), "latest");
    assert.equal(tagOf(publish(t, "1.0.0+build-7")), "latest");
  },
);

test(
  "a re-run skips a version npm already serves with these bytes, and refuses other bytes",
  { skip },
  (t) => {
    const run = (served) => {
      const dir = scratch(t);
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const log = join(dir, "publish.log");
      writeFileSync(
        join(bin, "npm"),
        `#!/bin/sh\nif [ "$1" = view ]; then echo '${served}'; else echo "$1" > '${log}'; fi\n`,
      );
      chmodSync(join(bin, "npm"), 0o755);
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "holdshort", version: "1.0.0" }),
      );
      const TARBALL = join(dir, "holdshort-1.0.0.tgz");
      writeFileSync(TARBALL, "tested bytes");
      const script = join(dir, "publish.sh");
      writeFileSync(script, runBlock(read(RELEASE), "- name: Publish to npm"));
      const res = spawnSync("bash", ["-e", script], {
        cwd: dir,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: dir,
          TARBALL,
          INTEGRITY: "sha512-tested",
        },
        encoding: "utf8",
      });
      return { ...res, published: existsSync(log) };
    };
    const same = run("sha512-tested");
    assert.equal(same.status, 0, same.stdout + same.stderr);
    assert.match(same.stdout, /already on npm with this tarball's integrity/);
    assert.equal(same.published, false);
    const other = run("sha512-other");
    assert.equal(other.status, 1);
    assert.match(other.stdout, /already on npm with other content/);
    assert.equal(other.published, false);
    const fresh = run("");
    assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
    assert.equal(fresh.published, true);
    assert.match(
      step(read(RELEASE), "Publish to npm"),
      /^\s+INTEGRITY: \$\{\{ steps\.pack\.outputs\.integrity \}\}$/m,
    );
  },
);

test(
  "the publish step refuses to run without a packed tarball (RR-15)",
  { skip },
  (t) => {
    const dir = scratch(t);
    const { bin, log } = stub(dir, "npm");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ version: "1.0.0" }),
    );
    const script = join(dir, "publish.sh");
    writeFileSync(
      script,
      runBlock(read(".github/workflows/release.yml"), "- name: Publish to npm"),
    );
    for (const TARBALL of ["", join(dir, "missing.tgz")]) {
      const res = spawnSync("bash", ["-e", script], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TARBALL },
        encoding: "utf8",
      });
      assert.equal(res.status, 1, TARBALL);
      assert.match(res.stdout, /No packed tarball to publish/);
      assert.ok(!existsSync(log), "npm must not run");
    }
  },
);

test(
  "the pack step packs once and exports the tarball and its sha512 (RR-15)",
  { skip },
  (t) => {
    const dir = scratch(t);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(dir, "npm.log");
    // `npm pack --json --pack-destination <dir>`: write a file, print the JSON.
    writeFileSync(
      join(bin, "npm"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" >> '${log}'`,
        'while [ "$1" != "--pack-destination" ]; do shift; done',
        "printf 'packed bytes' > \"$2/holdshort-1.0.0.tgz\"",
        `printf '[{"filename":"holdshort-1.0.0.tgz"}]'`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "npm"), 0o755);
    const script = join(dir, "pack.sh");
    writeFileSync(
      script,
      runBlock(read(RELEASE), "- name: Pack the release tarball"),
    );
    const env = join(dir, "github.env");
    const output = join(dir, "github.output");
    const res = spawnSync("bash", ["-e", script], {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        RUNNER_TEMP: dir,
        GITHUB_ENV: env,
        GITHUB_OUTPUT: output,
      },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const argv = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(argv[0], "pack");
    assert.ok(argv.includes("--ignore-scripts"), argv.join(" "));
    const tarball = join(dir, "pack", "holdshort-1.0.0.tgz");
    assert.equal(readFileSync(env, "utf8"), `TARBALL=${tarball}\n`);
    const sha = createHash("sha512").update("packed bytes").digest("base64");
    assert.equal(readFileSync(output, "utf8"), `integrity=sha512-${sha}\n`);
  },
);

test("the release runs the gate, then packs, smokes, publishes and uploads one tarball (RR-15)", () => {
  const text = read(RELEASE);
  const order = [
    "Run the gate",
    "Pack the release tarball",
    "Smoke the release tarball",
    "Publish to npm",
    "Upload the release tarball",
  ].map((name) => {
    const at = text.indexOf(`- name: ${name}\n`);
    assert.ok(at > 0, name);
    assert.doesNotMatch(step(text, name), /^\s+if:/m, name);
    return at;
  });
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  assert.match(step(text, "Run the gate"), /^\s+run: npm run check$/m);
  assert.match(
    step(text, "Smoke the release tarball"),
    /^\s+run: node scripts\/pack-smoke\.mjs --tarball "\$TARBALL"$/m,
  );
  assert.match(step(text, "Pack the release tarball"), /^\s+id: pack$/m);
  assert.match(
    text,
    /^ {6}integrity: \$\{\{ steps\.pack\.outputs\.integrity \}\}$/m,
  );
  const upload = step(text, "Upload the release tarball");
  assert.match(upload, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d/);
  assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/pack\/\*\.tgz/);
  assert.match(upload, /if-no-files-found: error/);
});

test("pack-smoke --tarball refuses a missing file with exit 2 (RR-15)", (t) => {
  const dir = scratch(t);
  for (const args of [["--tarball"], ["--tarball", join(dir, "none.tgz")]]) {
    const res = spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "pack-smoke.mjs"), ...args],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 2, args.join(" "));
    assert.match(res.stderr, /--tarball needs an existing file/);
  }
});

test("the release workflow has exactly one npm publish, and it passes --tag", () => {
  const text = read(".github/workflows/release.yml");
  const publishes = [...text.matchAll(/^[^#\n]*\bnpm publish\b.*$/gm)].map(
    (m) => m[0],
  );
  assert.equal(publishes.length, 1, publishes.join("\n"));
  assert.match(publishes[0], /--tag "\$DIST_TAG"/);
});

// ---------- RR-17 (OPS-16): latest only moves forward ----------

/**
 * Runs the "Keep the latest dist-tag moving forward" step for `version`
 * against a registry whose `latest` is `latest` (`null`: the read fails;
 * `404`: the package is not on the registry).
 */
function forward(t, version, latest) {
  const run = runBlock(
    read(".github/workflows/release.yml"),
    "- name: Keep the latest dist-tag moving forward",
  );
  const dir = scratch(t);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "npm.log");
  const answer =
    latest === null
      ? "echo 'npm error code ETIMEDOUT' >&2\nexit 1"
      : latest === 404
        ? "echo 'npm error code E404' >&2\necho 'npm error 404 Not Found' >&2\nexit 1"
        : `printf '%s\\n' '${latest}'`;
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n${answer}\n`,
  );
  chmodSync(join(bin, "npm"), 0o755);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "holdshort", version }),
  );
  const script = join(dir, "forward.sh");
  writeFileSync(script, run);
  const res = spawnSync("bash", ["-eo", "pipefail", script], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir },
    encoding: "utf8",
  });
  const argv = existsSync(log) ? readFileSync(log, "utf8").trim() : null;
  return { ...res, argv };
}

test(
  "a release must be newer than latest; a prerelease never reads or moves latest",
  { skip },
  (t) => {
    const ok = (version, latest) => {
      const res = forward(t, version, latest);
      assert.equal(res.status, 0, `${version} over ${latest}: ${res.stdout}`);
      return res;
    };
    const refused = (version, latest, message) => {
      const res = forward(t, version, latest);
      assert.equal(res.status, 1, `${version} over ${latest}: ${res.stdout}`);
      assert.match(res.stdout, message);
    };
    const first = ok("1.0.0", "0.5.0");
    assert.equal(
      first.argv,
      ["view", "holdshort", "dist-tags.latest"].join("\n"),
    );
    ok("1.0.1", "1.0.0");
    ok("1.1.0", "1.0.9");
    ok("2.0.0", "1.10.3");
    ok("1.10.0", "1.9.0");
    ok("1.0.0+build.7", "0.5.0");
    // latest wrongly on an rc of the same version: the release supersedes it.
    ok("1.0.0", "1.0.0-rc.2");
    const back = /is not newer than latest .* move latest backwards/;
    refused("1.0.1", "1.1.0", back);
    refused("1.9.0", "1.10.0", back);
    // A re-run after the publish: the publish step compares the bytes.
    ok("1.0.0", "1.0.0");
    refused("1.0.0+build.8", "1.0.0", back);
    refused("0.9.0", "1.0.0", back);
    refused("1.0.0", null, /Could not read the latest dist-tag/);
    refused("1.0.0", "", /Could not read the latest dist-tag/);
    for (const rc of ["1.0.0-rc.1", "1.1.0-beta.0", "0.1.0-rc.1+b.1"]) {
      const res = ok(rc, null);
      assert.equal(res.argv, null, `${rc} read the registry`);
      assert.match(res.stdout, /prerelease: it goes to next/);
    }
  },
);

test(
  "RC-3: the first release of a package not yet on npm passes the latest guard",
  { skip },
  (t) => {
    const first = forward(t, "1.0.0", 404);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(
      first.stdout,
      /not on the registry yet: 1\.0\.0 is its first release/,
    );
    // Any other failed read still stops the release.
    const down = forward(t, "1.0.0", null);
    assert.equal(down.status, 1);
    assert.match(down.stdout, /Could not read the latest dist-tag/);
    assert.match(down.stderr, /ETIMEDOUT/);
  },
);

test("the latest guard runs before the publish, in dry runs too", () => {
  const text = read(".github/workflows/release.yml");
  const guard = text.indexOf("- name: Keep the latest dist-tag moving forward");
  assert.ok(guard > 0);
  assert.ok(guard < text.indexOf("- name: Publish to npm"));
  assert.doesNotMatch(
    step(text, "Keep the latest dist-tag moving forward"),
    /^\s+if:/m,
  );
});

// ---------- RR-14 (OPS-14): rehearsal path, concurrency, tag filter ----------

const RELEASE = ".github/workflows/release.yml";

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

/** GitHub's tag filter glob: `*` = any run of non-`/` chars, `[0-9]` = a digit. */
function globMatch(glob, ref) {
  const source = glob
    .split(/(\[[^\]]*\]|\*)/)
    .map((part) =>
      part === "*"
        ? "[^/]*"
        : part.startsWith("[")
          ? part
          : part.replace(/[.+?^${}()|\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`).test(ref);
}

test("release.yml starts only on a vMAJOR.MINOR.PATCH tag, never on a floating v1", () => {
  const text = read(RELEASE);
  const block = /^ {2}push:\n {4}tags:\n((?: {6}.*\n)+)/m.exec(text);
  assert.ok(block, "no push.tags block");
  const globs = [...block[1].matchAll(/^ {6}- "([^"]+)"$/gm)].map((m) => m[1]);
  assert.deepEqual(globs, ["v[0-9]*.[0-9]*.[0-9]*"]);
  const starts = (ref) => globs.some((g) => globMatch(g, ref));
  for (const ref of ["v1.0.0", "v1.0.0-rc.1", "v10.2.33", "v1.0.0+build.7"])
    assert.ok(starts(ref), ref);
  for (const ref of ["v1", "v1.0", "vnext", "release-1.0.0", "1.0.0"])
    assert.ok(!starts(ref), ref);
});

test("release.yml has a manual dry-run trigger, on by default, and a release concurrency group", () => {
  const text = read(RELEASE);
  assert.match(
    text,
    /^ {2}workflow_dispatch:\n {4}inputs:\n {6}dry_run:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: true\n/m,
  );
  assert.match(text, /^ {6}version:\n(?: {8}.*\n)*? {8}type: string\n/m);
  assert.match(
    text,
    /^concurrency:\n {2}group: release\n {2}cancel-in-progress: false\n/m,
  );
  assert.match(
    text,
    /^ {6}DRY_RUN: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.dry_run \}\}$/m,
  );
});

test("only a real publish enters the protected release environment; a dry run rehearses outside it", () => {
  const text = read(RELEASE);
  // The `release` environment admits only `v*` tags, so a dry run on `main`
  // must not enter it. The condition is the DRY_RUN one, so a tag push and a
  // real manual publish always run in `release`.
  const lines = text.match(/^ {4}environment: .*$/gm);
  assert.deepEqual(lines, [
    "    environment: ${{ (github.event_name == 'workflow_dispatch' && inputs.dry_run) && 'release-rehearsal' || 'release' }}",
  ]);
});

test("a dry run skips only the ancestry and tag checks; the 0.x guard and the gate still run", () => {
  const text = read(RELEASE);
  for (const name of [
    "Verify tagged commit is an ancestor of main",
    "Verify tag matches package.json version",
  ])
    assert.match(step(text, name), /^\s+if: env\.DRY_RUN != 'true'$/m, name);
  for (const name of [
    "Refuse a 0.x version from the 1.0.0 train",
    "Publish to npm",
  ])
    assert.doesNotMatch(step(text, name), /^\s+if:/m, name);
});

test("the release no longer builds, stages or smokes Tessera (RR-B1)", () => {
  const text = read(RELEASE);
  assert.doesNotMatch(text, /working-directory: tessera/);
  assert.doesNotMatch(text, /tessera\/package-lock\.json/);
  assert.doesNotMatch(text, /smoke:sdist|stage-tessera/);
});

test(
  "a dry run publishes with --dry-run and the explicit dist-tag, and logs the listing",
  { skip },
  (t) => {
    const temp = scratch(t);
    const argv = publish(t, "1.0.0-rc.1", {
      DRY_RUN: "true",
      RUNNER_TEMP: temp,
    });
    assert.equal(argv[0], "publish");
    assert.ok(argv.includes("--dry-run"), argv.join(" "));
    assert.ok(argv.includes("--provenance"));
    assert.equal(argv[argv.indexOf("--tag") + 1], "next");
    assert.ok(existsSync(join(temp, "npm-publish.log")));
    for (const env of [{}, { DRY_RUN: "false" }])
      assert.ok(!publish(t, "1.0.0", env).includes("--dry-run"));
  },
);

test("a dry run never receives the npm token and uploads the listing", () => {
  const text = read(RELEASE);
  assert.match(
    step(text, "Publish to npm"),
    /^\s+NODE_AUTH_TOKEN: \$\{\{ env\.DRY_RUN != 'true' && secrets\.NPM_TOKEN \|\| '' \}\}$/m,
  );
  const upload = step(text, "Upload the dry-run tarball listing");
  assert.match(upload, /^\s+if: env\.DRY_RUN == 'true'$/m);
  assert.match(upload, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d/);
  assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/npm-publish\.log/);
  assert.match(upload, /if-no-files-found: error/);
});

function manualInputs(t, env) {
  const run = runBlock(read(RELEASE), "- name: Check the manual-run inputs");
  const dir = scratch(t);
  const script = join(dir, "inputs.sh");
  writeFileSync(script, run);
  return spawnSync("bash", ["-e", script], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, ...env },
    encoding: "utf8",
  });
}

test(
  "manual runs: a dry run takes a semver version; a real publish needs a tag and no version",
  { skip },
  (t) => {
    const ok = (env) =>
      assert.equal(manualInputs(t, env).status, 0, JSON.stringify(env));
    const refused = (env, message) => {
      const res = manualInputs(t, env);
      assert.equal(res.status, 1, JSON.stringify(env));
      assert.match(res.stdout, message);
    };
    const dry = { DRY_RUN: "true", GITHUB_REF: "refs/heads/main" };
    ok(dry);
    ok({ ...dry, REHEARSAL_VERSION: "1.0.0-rc.1" });
    ok({ ...dry, REHEARSAL_VERSION: "1.0.0+build.7" });
    for (const bad of [
      "1.0",
      "v1.0.0",
      "1.0.0; rm -rf /",
      "1.0.0\nx",
      "latest",
    ])
      refused({ ...dry, REHEARSAL_VERSION: bad }, /is not a semver version/);
    ok({ DRY_RUN: "false", GITHUB_REF: "refs/tags/v1.0.0" });
    refused(
      { DRY_RUN: "false", GITHUB_REF: "refs/heads/main" },
      /must run on a version tag, not refs\/heads\/main/,
    );
    refused(
      {
        DRY_RUN: "false",
        GITHUB_REF: "refs/tags/v1.0.0",
        REHEARSAL_VERSION: "1.0.0",
      },
      /for dry runs only/,
    );
  },
);

test(
  "the rehearsal version step runs only in a dry run and never commits or tags",
  { skip },
  (t) => {
    const text = read(RELEASE);
    const rehearse = step(text, "Rehearse as the requested version (dry run)");
    assert.match(
      rehearse,
      /^\s+if: env\.DRY_RUN == 'true' && inputs\.version != ''$/m,
    );
    const dir = scratch(t);
    const { bin, log } = stub(dir, "npm");
    // RR-18: the step also stamps the CI templates, which the stubbed
    // `npm version` cannot do. A copy of the tree at the "bumped" version.
    for (const path of [
      "scripts/sync-version.mjs",
      "ci/gitlab/servicenow-preflight.gitlab-ci.yml",
      "ci/azure/servicenow-preflight.yml",
      "ci/bitbucket/bitbucket-pipelines.yml",
      "ci/jenkins/Jenkinsfile",
    ]) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), read(path));
    }
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "holdshort", version: "1.0.0-rc.1" }),
    );
    const script = join(dir, "rehearse.sh");
    writeFileSync(
      script,
      runBlock(text, "- name: Rehearse as the requested version"),
    );
    const res = spawnSync("bash", ["-e", script], {
      cwd: dir,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        REHEARSAL_VERSION: "1.0.0-rc.1",
      },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const argv = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(argv.slice(0, 2), ["version", "1.0.0-rc.1"]);
    for (const flag of ["--no-git-tag-version", "--ignore-scripts"])
      assert.ok(argv.includes(flag), flag);
    const gitlab = readFileSync(
      join(dir, "ci/gitlab/servicenow-preflight.gitlab-ci.yml"),
      "utf8",
    );
    assert.match(gitlab, /^ {2}SNPF_VERSION: "1\.0\.0-rc\.1"$/m);
    const azure = readFileSync(
      join(dir, "ci/azure/servicenow-preflight.yml"),
      "utf8",
    );
    assert.match(azure, /^ {4}default: 1\.0\.0-rc\.1$/m);
    for (const path of [
      "ci/bitbucket/bitbucket-pipelines.yml",
      "ci/jenkins/Jenkinsfile",
    ]) {
      assert.match(
        readFileSync(join(dir, path), "utf8"),
        /^ +holdshort@1\.0\.0-rc\.1 run/m,
        path,
      );
    }
  },
);
