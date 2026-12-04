// RR-63: exit-code and output hygiene of the CLI (audit findings CLI-7,
// CLI-10, CLI-11, CLI-12, CLI-14, CLI-15, CLI-16, CLI-18). Every case runs the
// real launcher in a child process, so the exit code is the one a CI gate sees.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { POSIX_SIGNALS } from "./helpers/platform.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const URL_OK = "https://dev12345.service-now.com";

function cleanEnv(env = {}) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) {
    if (key.startsWith("SNPF_")) delete base[key];
  }
  return { ...base, ...env };
}

/** Run the launcher (optionally behind Node flags such as a preload). */
function runCli(args, { cwd, env, node = [] } = {}) {
  return spawnSync(process.execPath, [...node, BIN, ...args], {
    cwd: cwd ?? mkdtempSync(join(tmpdir(), "snpf-rr63-")),
    env: cleanEnv(env),
    encoding: "utf8",
  });
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snpf-rr63-"));
}

/** A project dir with a registry of the given instances. */
function project(instances) {
  const dir = tempDir();
  mkdirSync(join(dir, ".preflight"), { recursive: true });
  writeFileSync(
    join(dir, ".preflight", "instances.json"),
    JSON.stringify({ version: 1, instances }),
  );
  return dir;
}

/** A path whose parent is a regular file, so it can never be created. */
function blockedPath(dir, name) {
  const file = join(dir, "not-a-dir");
  writeFileSync(file, "x");
  return join(file, name);
}

// A preload whose fetch never settles and ignores aborts: the event loop
// drains with the run still pending.
function hangingFetchPreload() {
  const file = join(tempDir(), "hang-fetch.mjs");
  writeFileSync(file, "globalThis.fetch = () => new Promise(() => {});\n");
  // `--import` takes a URL: a bare `D:\...` path is not one on Windows.
  return pathToFileURL(file).href;
}

// --- CLI-7: report sinks ----------------------------------------------------

test("CLI-7: an --output path that cannot be written is exit 2 before the run", () => {
  const dir = tempDir();
  const res = runCli(
    [
      "--only",
      "instance-url-configured",
      "--output",
      `junit=${blockedPath(dir, "x.xml")}`,
    ],
    { cwd: dir },
  );
  assert.equal(res.status, 2, res.stderr);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /cannot be written: .*not a directory/);
});

test("CLI-7: an --output path that is a directory is exit 2", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "out"));
  const res = runCli(
    [
      "--instance",
      URL_OK,
      "--only",
      "instance-url-configured",
      "--output",
      "junit=out",
    ],
    { cwd: dir },
  );
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /cannot be written: it is a directory/);
});

test("CLI-7: a failing step-summary write is exit 3 and GITHUB_OUTPUT is still written", () => {
  const dir = tempDir();
  const output = join(dir, "gh-output");
  const res = runCli(
    ["--instance", URL_OK, "--only", "instance-url-configured"],
    {
      cwd: dir,
      env: {
        GITHUB_ACTIONS: "true",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: blockedPath(dir, "summary.md"),
      },
    },
  );
  assert.equal(res.status, 3, res.stderr);
  assert.match(res.stdout, /instance-url-configured/);
  assert.match(res.stderr, /could not write/);
  assert.match(readFileSync(output, "utf8"), /ok=/);
});

test("CLI-7: a malformed SNPF_SUMMARY is exit 2 before the run", () => {
  const res = runCli(
    ["--instance", URL_OK, "--only", "instance-url-configured"],
    {
      env: { SNPF_SUMMARY: "garbage" },
    },
  );
  assert.equal(res.status, 2, res.stderr);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /SNPF_SUMMARY/);
});

test("CLI-7: drift checks its --output path before comparing", () => {
  const dir = project({
    a: { url: URL_OK, stage: "dev" },
    b: { url: "https://test12345.service-now.com", stage: "test" },
  });
  const res = runCli(
    ["drift", "a", "b", "--output", `junit=${blockedPath(dir, "x.xml")}`],
    {
      cwd: dir,
    },
  );
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /cannot be written/);
});

// --- CLI-10: closed stdout --------------------------------------------------

test("CLI-10: a reader that closes stdout early keeps the verdict (no EPIPE crash)", async () => {
  const child = spawn(
    process.execPath,
    [
      BIN,
      "--instance",
      URL_OK,
      "--only",
      "instance-url-configured",
      "--format",
      "json",
    ],
    { cwd: tempDir(), env: cleanEnv() },
  );
  child.stdout.destroy();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const status = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stderr, /EPIPE|Unhandled/);
});

// --- CLI-11: event-loop drain -----------------------------------------------

test("CLI-11: a run whose event loop drains before it settles is exit 3, not 0", () => {
  const res = runCli(["--instance", URL_OK, "--only", "connectivity-auth"], {
    node: ["--import", hangingFetchPreload()],
    env: { SNPF_USER: "u", SNPF_PASS: "p" },
  });
  assert.equal(res.status, 3, res.stderr);
});

// --- CLI-12: launcher failures ----------------------------------------------

test("CLI-12: the Node version guard exits 3 (runtime error), not 1", () => {
  const preload = join(tempDir(), "old-node.cjs");
  writeFileSync(
    preload,
    'Object.defineProperty(process.versions, "node", { value: "18.0.0" });\n',
  );
  const res = runCli(["--version"], { node: ["--require", preload] });
  assert.equal(res.status, 3, res.stderr);
  assert.match(res.stderr, /requires Node\.js >= 22\.12/);
});

// RR-18 (OD-8): the floor is 22.12, so a 22.x below it is refused too and the
// floor itself passes the guard.
for (const [version, refused] of [
  ["20.19.0", true],
  ["22.11.0", true],
  ["22.12.0", false],
  ["24.0.0", false],
]) {
  test(`RR-18: the Node version guard ${refused ? "refuses" : "accepts"} ${version}`, () => {
    const preload = join(tempDir(), `node-${version}.cjs`);
    writeFileSync(
      preload,
      `Object.defineProperty(process.versions, "node", { value: "${version}" });\n`,
    );
    const res = runCli(["--version"], { node: ["--require", preload] });
    if (refused) {
      assert.equal(res.status, 3, res.stderr);
      assert.match(
        res.stderr,
        new RegExp(`but this is ${version.replace(/\./g, "\\.")}`),
      );
    } else {
      assert.equal(res.status, 0, res.stderr);
      assert.doesNotMatch(res.stderr, /requires Node\.js/);
    }
  });
}

test("CLI-12: a launcher that cannot load the CLI exits 3, not 1", () => {
  const dir = tempDir();
  mkdirSync(join(dir, "bin"));
  const bin = join(dir, "bin", "servicenow-preflight.cjs");
  copyFileSync(BIN, bin);
  const res = spawnSync(process.execPath, [bin, "--version"], {
    cwd: dir,
    env: cleanEnv(),
    encoding: "utf8",
  });
  assert.equal(res.status, 3, res.stderr);
  assert.match(res.stderr, /failed to start/);
});

// --- CLI-14: optional baseline path -----------------------------------------

test("CLI-14: --write-baseline never takes the next token as its path", () => {
  const dir = project({ dev: { url: URL_OK, stage: "dev" } });
  const res = runCli(
    ["run", "--only", "instance-url-configured", "--write-baseline", "dev"],
    {
      cwd: dir,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(join(dir, ".preflight", "baseline.dev.json")));
  assert.ok(
    !existsSync(join(dir, "dev")),
    "no baseline file named after the instance",
  );
});

// --- CLI-15: flag parsing ---------------------------------------------------

test("CLI-15: a value flag given twice is a usage error", () => {
  const res = runCli([
    "--instance",
    URL_OK,
    "--only",
    "instance-url-configured",
    "--only",
    "connectivity-auth",
  ]);
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /--only was given more than once/);
});

test("CLI-15: a short and a long spelling of one flag count as a repeat", () => {
  const res = runCli([
    "-i",
    URL_OK,
    "--instance=https://other.service-now.com",
  ]);
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /--instance was given more than once/);
});

test("CLI-15: empty values for core flags are usage errors", () => {
  for (const args of [
    ["--instance", URL_OK, "--concurrency", ""],
    ["--instance="],
    ["--instance", " "],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stderr, /requires a non-empty value/);
  }
});

test("CLI-15: `--` ends the options; later tokens are positionals", () => {
  const dir = project({ dev: { url: URL_OK, stage: "dev" } });
  const res = runCli(
    ["run", "--only", "instance-url-configured", "--", "dev"],
    {
      cwd: dir,
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /instance-url-configured/);
});

// --- CLI-16: run-only flags elsewhere ---------------------------------------

test("CLI-16: --fail-on / --output / --changed-since are refused outside the commands that use them", () => {
  for (const args of [
    ["doctor", "--instance", URL_OK, "--fail-on", "warn"],
    ["doctor", "--instance", URL_OK, "--output", "junit=x.xml"],
    ["list", "--output", "junit=x.xml"],
    ["doctor", "--instance", URL_OK, "--changed-since", "1d"],
    ["drift", "a", "b", "--changed-since", "1d"],
  ]) {
    const dir = tempDir();
    const res = runCli(args, { cwd: dir });
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stderr, /appl(y|ies) to run/);
    assert.ok(!existsSync(join(dir, "x.xml")));
  }
});

// --- CLI-18: --all and interrupts -------------------------------------------

test("CLI-18: --all turns one instance's runtime error into an error row and keeps the rest", () => {
  const dir = project({
    dev: { url: URL_OK, stage: "dev" },
    prod: { url: "https://prod12345.service-now.com", stage: "prod" },
  });
  // A directory where prod's baseline must be written: that instance throws.
  mkdirSync(join(dir, ".preflight", "baseline.prod.json"));
  const res = runCli(
    [
      "run",
      "--all",
      "--only",
      "instance-url-configured",
      "--write-baseline",
      "--force",
      "--format",
      "json",
    ],
    { cwd: dir },
  );
  assert.equal(res.status, 1, res.stderr);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.runs.length, 2);
  const prod = doc.runs.find((r) => r.instance === "prod");
  assert.equal(prod.url, "https://prod12345.service-now.com");
  const row = prod.report.results.find((r) => r.name === "preflight");
  assert.equal(row.status, "error");
  assert.equal(row.kind, "runner");
  assert.match(row.message, /The run on this instance stopped/);
  assert.equal(doc.runs.find((r) => r.instance === "dev").report.ok, true);
});

test(
  "CLI-18: a SIGINT whose run then throws still exits 130",
  { skip: !POSIX_SIGNALS && "Windows has no catchable SIGINT for a child" },
  async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "baseline-dir"));
    // A fetch that waits until the run is aborted, and announces the call.
    const preload = join(tempDir(), "abortable-fetch.mjs");
    writeFileSync(
      preload,
      [
        "const keep = setInterval(() => {}, 1000);",
        'process.once("SIGINT", () => clearInterval(keep));',
        "globalThis.fetch = (_url, init) => {",
        '  process.stderr.write("FETCH\\n");',
        "  return new Promise((_resolve, reject) => {",
        "    const signal = init && init.signal;",
        "    if (signal) signal.addEventListener('abort', () => reject(signal.reason));",
        "  });",
        "};",
        "",
      ].join("\n"),
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        preload,
        BIN,
        "--instance",
        URL_OK,
        "--only",
        "connectivity-auth",
        "--write-baseline=baseline-dir",
        "--force",
      ],
      { cwd: dir, env: cleanEnv({ SNPF_USER: "u", SNPF_PASS: "p" }) },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (chunk.includes("FETCH")) child.kill("SIGINT");
    });
    child.stdout.resume();
    const status = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(status, 130, stderr);
    assert.match(stderr, /baseline-dir/);
  },
);
