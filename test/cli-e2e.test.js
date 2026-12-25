import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runPreflight } from "../build/index.js";
import { formatJUnit } from "../build/report/junit.js";
import { formatSarif } from "../build/report/sarif.js";
import { createFakeSnClient } from "../build/http/fake.js";
import { reportOf } from "./helpers/json-report.js";
import { POSIX_SIGNALS, assertMode } from "./helpers/platform.js";

// Absolute path to the CommonJS launcher (the real process entry).
const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

/**
 * Run the built CLI binary with `args`. We isolate it from any ambient
 * credentials / config file by pointing `cwd` at an empty temp dir and
 * stripping SNPF_* from the environment, so runs are deterministic.
 */
function runCli(args, { cwd, env } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("SNPF_")) delete cleanEnv[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: cwd ?? tmpdir(),
    env: { ...cleanEnv, ...env },
    encoding: "utf8",
  });
}

/**
 * Asynchronous counterpart of {@link runCli}, resolving to the same
 * `{ status, stdout, stderr }` shape once the CLI exits. `runCli` uses
 * `spawnSync`, which blocks this process's event loop for the child's entire
 * lifetime — fine when the child only talks to the outside world, but fatal
 * when it must reach a server running *in this same test process* (e.g. an
 * in-process mock proxy): the blocked loop can never accept the child's
 * connection, so it would hang until the request times out. Awaiting an async
 * `spawn` keeps the loop free to serve those connections.
 */
function runCliAsync(args, { cwd, env } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("SNPF_")) delete cleanEnv[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: cwd ?? tmpdir(),
    env: { ...cleanEnv, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("CLI --only runs just the named check and exits 0 on pass", () => {
  const res = runCli([
    "--only",
    "instance-url-configured",
    "--instance",
    "https://dev12345.service-now.com",
    "--format",
    "json",
  ]);
  assert.equal(res.status, 0);
  const report = reportOf(res.stdout);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].name, "instance-url-configured");
  assert.equal(report.results[0].status, "pass");
  assert.equal(report.ok, true);
});

test("CLI exits 1 when a check fails (no instance URL)", () => {
  const res = runCli(["--only", "instance-url-configured", "--format", "json"]);
  assert.equal(res.status, 1);
  const report = reportOf(res.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.summary.fail, 1);
});

test("CLI --skip drops the named check from the default run", () => {
  const res = runCli([
    "--skip",
    "instance-url-configured",
    "--instance",
    "https://dev12345.service-now.com",
    "--format",
    "json",
  ]);
  assert.equal(res.status, 0, res.stderr);
  const report = reportOf(res.stdout);
  const names = report.results.map((r) => r.name);
  assert.ok(!names.includes("instance-url-configured"));
  // The remaining default checks all ran.
  assert.ok(report.results.length >= 1);
});

test("CLI --format junit emits a well-formed JUnit document", () => {
  const res = runCli([
    "--only",
    "instance-url-configured",
    "--instance",
    "https://dev12345.service-now.com",
    "--format",
    "junit",
  ]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(res.stdout, /<testsuite name="holdshort"/);
  assert.match(res.stdout, /name="instance-url-configured"/);
});

test("CLI --format sarif emits a valid SARIF 2.1.0 log", () => {
  const res = runCli([
    "--only",
    "instance-url-configured",
    "--instance",
    "https://dev12345.service-now.com",
    "--format",
    "sarif",
  ]);
  assert.equal(res.status, 0);
  const log = JSON.parse(res.stdout);
  assert.equal(log.version, "2.1.0");
  assert.equal(log.runs[0].tool.driver.name, "holdshort");
});

test("CLI --format markdown emits a Markdown table", () => {
  const res = runCli([
    "--only",
    "instance-url-configured",
    "--instance",
    "https://dev12345.service-now.com",
    "--format",
    "markdown",
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^### holdshort — preflight — ✅ passed/);
  assert.match(res.stdout, /\| ✅ \| `instance-url-configured` \|/);
});

test("CLI --format markdown adds the ran check's remediation to a fail row", () => {
  const res = runCli([
    "--only",
    "instance-url-configured",
    "--format",
    "markdown",
  ]);
  assert.equal(res.status, 1);
  assert.match(
    res.stdout,
    /^\| ❌ \| `instance-url-configured` \| .*<br><sub>Fix: Pass --instance &lt;url&gt;, .*<\/sub> \|$/m,
  );
});

test("CLI --format github prints annotations and the summary line", () => {
  const res = runCli([
    "--only",
    "instance-url-configured",
    "--format",
    "github",
  ]);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /^::error title=instance-url-configured::/m);
  assert.match(res.stdout, /0 passed, 0 warnings, 1 failed\n$/);
});

test("CLI run --all --format github tags each annotation with its instance", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com", stage: "dev" },
    prod: { url: "https://prod98765.service-now.com", stage: "prod" },
  });
  try {
    const res = runCli(
      ["run", "--all", "--only", "test-drift", "--format", "github"],
      { cwd: dir },
    );
    assert.equal(res.status, 1);
    assert.match(res.stdout, /^::error title=preflight \(dev\)::/m);
    assert.match(res.stdout, /^::error title=preflight \(prod\)::/m);
    assert.match(res.stdout, /^prod: 0 passed, 0 warnings, 1 failed$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accepts --format markdown before failing on a missing registry (exit 2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-md-"));
  try {
    const res = runCli(["run", "--all", "--format", "markdown"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--all needs a registry/);
    assert.doesNotMatch(res.stderr, /Unknown --format/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --help prints usage and exits 0 without running checks", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Usage:/);
  assert.match(res.stdout, /--format/);
  assert.match(res.stdout, /--version/);
  assert.match(runCli(["run", "--help"]).stdout, /--only/);
});

test("CLI --version prints the package version and exits 0", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  for (const flag of ["--version", "-v"]) {
    const res = runCli([flag]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), pkg.version);
    // A version query must never run checks or touch an instance.
    assert.equal(res.stderr, "");
  }
});

test("CLI reads instance + selection from a --config file", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-cli-"));
  const cfgPath = join(dir, "preflight.config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      instanceUrl: "https://dev12345.service-now.com",
      select: { only: ["instance-url-configured"] },
    }),
  );
  try {
    const res = runCli(["--config", cfgPath, "--format", "json"], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.results.length, 1);
    assert.equal(report.results[0].name, "instance-url-configured");
    assert.equal(report.results[0].status, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPreflight + fake client feeds a reporter end-to-end", async () => {
  // The library path: build a context with the fake client, run every default
  // check, then render the report through both reporters. Exercises the same
  // wiring the CLI uses, but without a live instance.
  const http = createFakeSnClient();
  const report = await runPreflight({
    instanceUrl: "https://dev12345.service-now.com",
    http,
  });

  // instanceUrlConfigured passes; the rest warn/pass without network state.
  assert.equal(
    report.results.length,
    report.summary.pass + report.summary.warn + report.summary.fail,
  );

  const junit = formatJUnit(report);
  assert.match(junit, /<testsuite name="holdshort"/);
  assert.match(junit, /tests="\d+"/);

  const sarif = JSON.parse(formatSarif(report));
  assert.equal(sarif.version, "2.1.0");
  // Every SARIF result maps to a non-pass check.
  assert.equal(
    sarif.runs[0].results.length,
    report.summary.warn + report.summary.fail,
  );
});

// --- Multi-instance subcommands -------------------------------------------

/** Seed a temp project with `.preflight/instances.json` and return its dir. */
function projectWithRegistry(instances, scope) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  mkdirSync(join(dir, ".preflight"), { recursive: true });
  writeFileSync(
    join(dir, ".preflight", "instances.json"),
    JSON.stringify({ version: 1, ...(scope ? { scope } : {}), instances }),
  );
  return dir;
}

/** Write a committed state manifest for `instance` under `dir`. */
function writeStateManifest(dir, instance, manifest) {
  mkdirSync(join(dir, ".preflight", "state"), { recursive: true });
  writeFileSync(
    join(dir, ".preflight", "state", `${instance}.state.json`),
    JSON.stringify(manifest),
  );
}

test("CLI run <env> resolves the instance URL from the registry", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com", stage: "dev" },
  });
  try {
    const res = runCli(
      ["dev", "--only", "instance-url-configured", "--format", "json"],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.results[0].name, "instance-url-configured");
    assert.equal(report.results[0].status, "pass");
    assert.match(report.results[0].message, /dev12345/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run --all aggregates a report per instance", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com", stage: "dev" },
    prod: { url: "https://prod98765.service-now.com", stage: "prod" },
  });
  try {
    const res = runCli(
      ["run", "--all", "--only", "instance-url-configured", "--format", "json"],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.schemaVersion, 1);
    assert.equal(out.ok, true);
    assert.deepEqual(
      out.runs.map((r) => r.instance),
      ["dev", "prod"],
    );
    assert.deepEqual(
      out.runs.map((r) => r.url),
      ["https://dev12345.service-now.com", "https://prod98765.service-now.com"],
    );
    assert.equal(out.runs[0].report.results[0].status, "pass");
    assert.equal(out.runs[1].report.results[0].status, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run --all --format markdown renders a roll-up and a block per instance", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com", stage: "dev" },
    prod: { url: "https://prod98765.service-now.com", stage: "prod" },
  });
  try {
    const res = runCli(
      [
        "run",
        "--all",
        "--only",
        "instance-url-configured",
        "--format",
        "markdown",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^\*\*dev\*\* ✅ · \*\*prod\*\* ✅\n/);
    assert.match(res.stdout, /^### holdshort — dev — ✅ passed$/m);
    assert.match(res.stdout, /^### holdshort — prod — ✅ passed$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run <env> --format markdown names the instance in the heading", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com", stage: "dev" },
  });
  try {
    const res = runCli(
      ["dev", "--only", "instance-url-configured", "--format", "markdown"],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^### holdshort — dev — ✅ passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run --all without a registry errors cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  try {
    const res = runCli(["run", "--all"], { cwd: dir });
    // Missing-registry is a usage error → exit 2 (CC-41).
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--all needs a registry/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run --all rejects a conflicting --instance", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
    prod: { url: "https://prod12345.service-now.com" },
  });
  try {
    // One URL cannot stand in for every instance: silently honouring
    // --instance would check a single target and label the results dev/prod.
    const res = runCli(
      ["run", "--all", "--instance", "https://x.example.com"],
      {
        cwd: dir,
      },
    );
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--instance cannot be combined with --all/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run <env> rejects a conflicting --instance", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
  });
  try {
    const res = runCli(["run", "dev", "--instance", "https://x.example.com"], {
      cwd: dir,
    });
    assert.equal(res.status, 2);
    assert.match(
      res.stderr,
      /--instance conflicts with the registry instance "dev"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run <unknown-env> lists the known instances and exits 2", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
  });
  try {
    const res = runCli(["staging"], { cwd: dir });
    // A typo'd instance name is a usage error (exit 2), not a failed check.
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Unknown instance "staging"/);
    assert.match(res.stderr, /Known instances: dev/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI sync without a registry errors cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  try {
    const res = runCli(["sync", "dev"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /sync needs a registry/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI sync without an instance name errors cleanly", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
  });
  try {
    const res = runCli(["sync"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /sync needs an instance name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI drift passes (exit 0) when the target has every active source test", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  try {
    const tests = [
      { id: "x/a", name: "A", active: true },
      { id: "x/b", name: "B", active: true },
    ];
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests,
      suites: [],
    });
    writeStateManifest(dir, "prod", { instance: "prod", tests, suites: [] });
    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.results[0].name, "test-drift");
    assert.equal(report.results[0].status, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI drift fails (exit 1) when the target is missing an active source test", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  try {
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [
        { id: "x/a", name: "A", active: true },
        { id: "x/b", name: "B", active: true },
      ],
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests: [{ id: "x/a", name: "A", active: true }],
      suites: [],
    });
    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 1);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.results[0].status, "fail");
    assert.match(report.results[0].message, /missing on "prod"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI drift errors when a manifest is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  try {
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [],
      suites: [],
    });
    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /No manifest for "prod"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI drift exits 2 on a corrupt, mismatched or newer manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  try {
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [],
      suites: [],
    });
    writeFileSync(join(dir, ".preflight", "state", "prod.state.json"), "{");
    const corrupt = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(corrupt.status, 2);
    assert.match(corrupt.stderr, /is not valid JSON/);
    writeStateManifest(dir, "prod", {
      instance: "staging",
      tests: [],
      suites: [],
    });
    const mismatch = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(mismatch.status, 2);
    assert.match(mismatch.stderr, /declares instance "staging"/);
    writeStateManifest(dir, "prod", {
      version: 2,
      instance: "prod",
      tests: [],
      suites: [],
    });
    const newer = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(newer.status, 2);
    assert.match(newer.stderr, /has version 2; .* upgrade the tool\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI drift without two instances prints usage guidance", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-mi-"));
  try {
    const res = runCli(["drift", "staging"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /drift needs two instances/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Fail-closed CLI behaviour --------------------------------------------

test("CLI fails closed (exit 1) when --only matches no checks (Q-1 vacuous guard)", () => {
  // test-drift is a known name (RR-11b) but not part of the run suite.
  const res = runCli([
    "--only",
    "test-drift",
    "--instance",
    "https://dev12345.service-now.com",
    "--format",
    "json",
  ]);
  assert.equal(res.status, 1);
  const report = reportOf(res.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.summary.fail, 1);
  assert.equal(report.results[0].name, "preflight");
  assert.match(report.results[0].message, /nothing was verified/i);
});

test("CLI rejects an unknown --format value (Q-4, exit 2)", () => {
  const res = runCli([
    "--only",
    "instance-url-configured",
    "--instance",
    "https://dev12345.service-now.com",
    "--format",
    "xml",
  ]);
  // An unknown --format is a usage error → exit 2 (CC-41).
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Unknown --format/);
  assert.match(res.stderr, /xml/);
});

// --- An instance name the CLI cannot honour is never silently dropped ------
//
// Every shape here used to read only the first name and exit 0, which an
// operator reads as "every instance I named passed".

const TWO_INSTANCES = {
  dev: { url: "https://dev12345.service-now.com" },
  prod: { url: "https://prod12345.service-now.com" },
};

test("CLI run with a second instance name is a usage error (exit 2)", () => {
  const dir = projectWithRegistry(TWO_INSTANCES);
  try {
    const res = runCli(
      ["run", "dev", "prod", "--only", "instance-url-configured"],
      {
        cwd: dir,
      },
    );
    assert.equal(res.status, 2);
    assert.match(res.stderr, /at most one instance name/);
    // The dropped name is named back, so the operator sees what was ignored.
    assert.match(res.stderr, /prod/);
    assert.doesNotMatch(res.stdout, /passed/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run rejects a positional that contradicts --env (exit 2)", () => {
  // `--env dev prod` slipped past a count-only guard: one positional, but the
  // `--env ?? positional` precedence still dropped "prod".
  const dir = projectWithRegistry(TWO_INSTANCES);
  try {
    const res = runCli(
      ["run", "--env", "dev", "prod", "--only", "instance-url-configured"],
      { cwd: dir },
    );
    assert.equal(res.status, 2);
    assert.match(res.stderr, /two different instance names/);
    assert.match(res.stderr, /dev/);
    assert.match(res.stderr, /prod/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run accepts a positional that merely repeats --env", () => {
  // Same name twice is not a contradiction: nothing is being dropped, so the
  // guard must not fire. Reaching a check (exit 0) proves resolution happened.
  const dir = projectWithRegistry(TWO_INSTANCES);
  try {
    const res = runCli(
      ["run", "--env", "dev", "dev", "--only", "instance-url-configured"],
      { cwd: dir },
    );
    assert.equal(res.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run --all alongside an instance name is a usage error (exit 2)", () => {
  const dir = projectWithRegistry(TWO_INSTANCES);
  try {
    const res = runCli(
      ["run", "--all", "dev", "--only", "instance-url-configured"],
      { cwd: dir },
    );
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--all cannot be combined with an instance name/);
    assert.match(res.stderr, /dev/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI sync with a second instance name is a usage error (exit 2)", () => {
  // Refused before any network call: no manifest is written for "dev" while
  // "prod" goes unsynced.
  const dir = projectWithRegistry(TWO_INSTANCES);
  try {
    const res = runCli(["sync", "dev", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /at most one instance name/);
    assert.match(res.stderr, /prod/);
    assert.ok(!existsSync(join(dir, ".preflight", "state", "dev.state.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI drift with a third instance name is a usage error (exit 2)", () => {
  const dir = projectWithRegistry(TWO_INSTANCES);
  try {
    const res = runCli(["drift", "dev", "prod", "staging"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /exactly two instances/);
    assert.match(res.stderr, /staging/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Empty / malformed registry (CC-19) -----------------------------------

test("CLI run --all against an empty registry fails, never 'All 0 passed' (CC-19)", () => {
  // A registry whose "instances" map is empty must not report a vacuous pass:
  // a pre-deployment gate that verified nothing has to fail closed (exit 2).
  const dir = projectWithRegistry({});
  try {
    const res = runCli(["run", "--all", "--only", "instance-url-configured"], {
      cwd: dir,
    });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /matched no instances/);
    assert.doesNotMatch(res.stdout, /All 0 instance\(s\) passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects a registry whose instances is a JSON array (CC-19, exit 2)", () => {
  const dir = projectWithRegistry([
    { url: "https://dev12345.service-now.com" },
  ]);
  try {
    const res = runCli(["run", "--all"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /has no "instances" map/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- --all aggregate reporters emit ONE valid document (CC-20) -------------

test("CLI run --all --format junit emits a single JUnit document (CC-20)", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
    prod: { url: "https://prod98765.service-now.com" },
  });
  try {
    const res = runCli(
      [
        "run",
        "--all",
        "--only",
        "instance-url-configured",
        "--format",
        "junit",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    // Exactly one prolog and one <testsuites> root — not concatenated documents.
    assert.equal((res.stdout.match(/<\?xml/g) ?? []).length, 1);
    assert.equal((res.stdout.match(/<testsuites\b/g) ?? []).length, 1);
    // One <testsuite> per instance, named after it.
    assert.match(res.stdout, /<testsuite name="dev"/);
    assert.match(res.stdout, /<testsuite name="prod"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run --all --format sarif emits a single SARIF log with a run per instance (CC-20)", () => {
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
    prod: { url: "https://prod98765.service-now.com" },
  });
  try {
    const res = runCli(
      [
        "run",
        "--all",
        "--only",
        "instance-url-configured",
        "--format",
        "sarif",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    // The whole output parses as one JSON SARIF log (not concatenated docs).
    const log = JSON.parse(res.stdout);
    assert.equal(log.version, "2.1.0");
    assert.equal(log.runs.length, 2);
    const ids = log.runs.map((r) => r.automationDetails.id).sort();
    assert.deepEqual(ids, ["dev", "prod"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- --all through the DEFAULT (pretty) renderer ---------------------------

test("CLI run --all renders a pretty block per instance and a passing rollup", () => {
  // No --format: this is the default human-readable path an operator actually
  // sees. `staging` is deliberately http:// so the run also exercises the warn
  // icon and proves a warning does NOT fail the aggregate gate. It is a
  // loopback host: the registry refuses cleartext http elsewhere (ST-21).
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
    staging: { url: "http://localhost:9" },
  });
  try {
    const res = runCli(["run", "--all", "--only", "instance-url-configured"], {
      cwd: dir,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(
      res.stdout,
      [
        "== dev ==",
        "✓ instance-url-configured: Instance URL looks good: https://dev12345.service-now.com",
        "",
        "1 passed, 0 warnings, 0 failed",
        "",
        "== staging ==",
        "! instance-url-configured: Instance URL should use https, got http.",
        "",
        "0 passed, 1 warnings, 0 failed",
        "",
        "All 2 instance(s) passed.",
        "",
      ].join("\n"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI run --all pretty names the failing instances and exits 1", () => {
  // The vacuous-selection guard fails every instance, so the rollup must switch
  // from "All N passed" to the failed-instance list and the run must exit 1.
  const dir = projectWithRegistry({
    dev: { url: "https://dev12345.service-now.com" },
    prod: { url: "https://prod98765.service-now.com" },
  });
  try {
    const res = runCli(["run", "--all", "--only", "test-drift"], {
      cwd: dir,
    });
    assert.equal(res.status, 1);
    const failLine =
      '✗ preflight: No checks matched the selection (--only / --skip, or "select" in the config file); nothing was verified.';
    assert.equal(
      res.stdout,
      [
        "== dev ==",
        failLine,
        "",
        "0 passed, 0 warnings, 1 failed",
        "",
        "== prod ==",
        failLine,
        "",
        "0 passed, 0 warnings, 1 failed",
        "",
        "Failed on: dev, prod",
        "",
      ].join("\n"),
    );
    assert.doesNotMatch(res.stdout, /All 2 instance\(s\) passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Argument-parser hardening (CC-22 / CC-23 / CC-24) ---------------------

test("CLI rejects an unknown option (CC-23, exit 2)", () => {
  const res = runCli(["--bogus"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Unknown option "--bogus"/);
});

test("CLI rejects a value-flag with no value at the end of argv (CC-24, exit 2)", () => {
  const res = runCli(["--instance"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--instance requires a value/);
});

test("CLI rejects a value-flag that would swallow the next option (CC-24, exit 2)", () => {
  // `--only` must not eat `--format` as its value and drop `json` on the floor.
  const res = runCli(["--only", "--format", "json"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--only requires a value/);
});

test("CLI rejects an empty --only value (CC-22, exit 2)", () => {
  const res = runCli(["--only", ""]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /at least one check name/);
});

test("CLI rejects an empty --skip= inline value (CC-22, exit 2)", () => {
  const res = runCli(["--skip="]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /at least one check name/);
});

// --- Split exit codes: usage (2) vs check failure (1) (CC-41) --------------

test("CLI splits exit codes: a check failure is 1, a usage error is 2 (CC-41)", () => {
  // A check that runs and fails → exit 1.
  const failed = runCli([
    "--only",
    "instance-url-configured",
    "--format",
    "json",
  ]);
  assert.equal(failed.status, 1);
  const report = reportOf(failed.stdout);
  assert.equal(report.ok, false);

  // A malformed invocation never runs a check → exit 2.
  const misused = runCli(["--nope"]);
  assert.equal(misused.status, 2);
  assert.match(misused.stderr, /Unknown option "--nope"/);
});

test("CLI exits 2 when an SNPF_* '@' file cannot be read (config error, A-4)", () => {
  const res = runCli(["--only", "instance-url-configured"], {
    env: {
      SNPF_INSTANCE: "https://example.service-now.com",
      SNPF_OAUTH_CLIENT_ID: "cid",
      SNPF_OAUTH_CLIENT_SECRET: "csecret",
      SNPF_OAUTH_JWT_KEY: "@/no/such/file.key",
    },
  });
  assert.equal(res.status, 2, res.stderr);
  assert.match(
    res.stderr,
    /Could not read the file referenced by an SNPF_\* '@' value/,
  );
});

test("CLI help documents exit 3 for runtime errors (A-4)", () => {
  const res = runCli(["help", "exit-codes"]);
  assert.equal(res.status, 0);
  assert.match(
    res.stdout,
    /\n {2}3 {2}a runtime error: the tool could not run/,
  );
});

// --- Config-file proxy / noProxy reach the client (SR-5) -------------------

/**
 * A minimal CONNECT-capturing mock proxy. Its `connect` handler records the
 * target of every CONNECT the instant it arrives — BEFORE any tunnelling — and
 * then tears the socket down with a 502. We only assert that a CONNECT reached
 * the proxy, not that a real tunnel was established. Kept local to this file
 * (test files do not cross-import).
 */
async function startCapturingProxy() {
  const connects = [];
  const server = createHttpServer();
  server.on("connect", (req, clientSocket) => {
    connects.push(req.url); // e.g. "localhost:39999"
    clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); // no real tunnel needed
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    connects,
    async stop() {
      server.close();
      await once(server, "close");
    },
  };
}

test("CLI applies HTTPS_PROXY from .env without exporting it (F-X-9)", async () => {
  // `.env` no longer mutates process.env, so its proxy variable reaches the
  // client only through loadConfig's env copy. A CONNECT proves it did.
  const proxy = await startCapturingProxy();
  const dir = mkdtempSync(join(tmpdir(), "snpf-dotenv-proxy-"));
  try {
    writeFileSync(
      join(dir, ".env"),
      [
        `HTTPS_PROXY=${proxy.url}`,
        "SNPF_INSTANCE=https://localhost:39998",
        "SNPF_USER=u",
        "SNPF_PASS=p",
        "",
      ].join("\n"),
    );
    await runCliAsync(["--only", "connectivity-auth"], { cwd: dir });
    assert.ok(
      proxy.connects.some((c) => c.includes("localhost:39998")),
      `expected a CONNECT to the instance, got ${JSON.stringify(proxy.connects)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await proxy.stop();
  }
});

test("CLI forwards the --config proxy / noProxy settings to the client (SR-5)", async () => {
  // Regression guard for cli.ts runOneInstance: the loaded config's `proxy` and
  // `noProxy` must be forwarded to createSnClient. The proxy is configured ONLY
  // via the --config file (never SNPF_PROXY/HTTPS_PROXY), so a dropped
  // passthrough cannot be masked by resolveProxy's env fallbacks. The single
  // https:// dial is made by connectivity-auth, which only fires when
  // credentials are present — hence SNPF_USER / SNPF_PASS via the env. We assert
  // only on whether the mock proxy saw a CONNECT; the CLI's exit status/stdout
  // are irrelevant (the fake target is unreachable, so the check fails anyway).
  // The proxy runs in this process, so the CLI must be launched with the async
  // `runCliAsync` (never the synchronous `runCli`) — see its doc comment.
  const proxy = await startCapturingProxy();
  const dir = mkdtempSync(join(tmpdir(), "snpf-proxy-"));
  try {
    // (1) With `proxy` set and no bypass, the https dial must tunnel through the
    // proxy: the mock records a CONNECT to the instance host:port.
    const withProxyCfg = join(dir, "with-proxy.config.json");
    writeFileSync(
      withProxyCfg,
      JSON.stringify({
        instanceUrl: "https://localhost:39999",
        proxy: proxy.url,
        select: { only: ["connectivity-auth"] },
      }),
    );
    await runCliAsync(["--config", withProxyCfg], {
      cwd: dir,
      env: { SNPF_USER: "u", SNPF_PASS: "p" },
    });
    // A CONNECT for the instance proves the `proxy` passthrough survived.
    // (Drop it → no proxy → no CONNECT → empty array → this assertion fails.)
    assert.ok(
      proxy.connects.some((c) => c.includes("localhost:39999")),
      `expected a CONNECT to the instance, got ${JSON.stringify(proxy.connects)}`,
    );

    // (2) With `noProxy: "localhost"`, the bypass must reach the client so the
    // request goes direct — the proxy records NO CONNECT.
    proxy.connects.length = 0;
    const noProxyCfg = join(dir, "no-proxy.config.json");
    writeFileSync(
      noProxyCfg,
      JSON.stringify({
        instanceUrl: "https://localhost:39999",
        proxy: proxy.url,
        noProxy: "localhost",
        select: { only: ["connectivity-auth"] },
      }),
    );
    await runCliAsync(["--config", noProxyCfg], {
      cwd: dir,
      env: { SNPF_USER: "u", SNPF_PASS: "p" },
    });
    // No CONNECT proves the `noProxy` passthrough survived.
    // (Drop it → proxy still used → a CONNECT appears → this assertion fails.)
    assert.equal(
      proxy.connects.length,
      0,
      `expected no CONNECT with noProxy set, got ${JSON.stringify(proxy.connects)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await proxy.stop();
  }
});

// --- sync success path (fake instance) -------------------------------------

/**
 * A minimal in-process stand-in for a ServiceNow instance's Table API: it
 * answers `GET /api/now/table/<name>` with `{ result: [...] }` taken from
 * `tables` (an unlisted table answers with no rows), which is all `sync` reads.
 * Plain http on loopback — the client only ever proxies https:// targets, so
 * ambient proxy variables cannot divert these requests.
 * Kept local to this file (test files do not cross-import).
 */
async function startFakeInstance(tables) {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const table = url.pathname.replace("/api/now/table/", "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: tables[table] ?? [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

test("CLI sync writes the manifest and reports what it pulled", async () => {
  // The success path of `sync`: pull ATF tests/suites from an instance, write
  // `.preflight/state/<instance>.state.json`, and report the counts. Everything
  // is served in-process, so the CLI must be launched with the async
  // `runCliAsync` (never the synchronous `runCli`) — see its doc comment.
  const instance = await startFakeInstance({
    sys_atf_test: [
      {
        sys_id: "t1",
        name: "Alpha Test",
        active: "true",
        "sys_scope.scope": "x_acme_app",
      },
      {
        sys_id: "t2",
        name: "Beta Test",
        active: "false",
        "sys_scope.scope": "x_acme_app",
      },
    ],
    sys_atf_test_suite: [
      { sys_id: "s1", name: "Smoke Suite", "sys_scope.scope": "x_acme_app" },
    ],
    sys_atf_test_suite_test: [{ sys_id: "l1", test_suite: "s1", test: "t1" }],
  });
  const dir = projectWithRegistry({ dev: { url: instance.url } });
  try {
    const res = await runCliAsync(["sync", "dev"], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    // The operator-facing receipt: the counts and the file it landed in. The
    // path is matched loosely because macOS resolves tmpdir() through a symlink
    // (/var/… vs the child's /private/var/…).
    assert.match(
      res.stdout,
      /^Synced 2 test\(s\), 1 suite\(s\) from "dev" → .*[/\\]\.preflight[/\\]state[/\\]dev\.state\.json\n$/,
    );

    // The message is not enough — the manifest must actually be on disk, with
    // the pulled rows normalised into logical ids and the suite's membership
    // resolved from the m2m table.
    const manifest = JSON.parse(
      readFileSync(join(dir, ".preflight", "state", "dev.state.json"), "utf8"),
    );
    assert.equal(manifest.instance, "dev");
    assert.equal(manifest.url, instance.url);
    assert.match(manifest.syncedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(manifest.tests, [
      {
        id: "x_acme_app/alpha-test",
        sysId: "t1",
        name: "Alpha Test",
        active: true,
      },
      {
        id: "x_acme_app/beta-test",
        sysId: "t2",
        name: "Beta Test",
        active: false,
      },
    ]);
    assert.deepEqual(manifest.suites, [
      {
        id: "x_acme_app/smoke-suite",
        sysId: "s1",
        name: "Smoke Suite",
        testIds: ["x_acme_app/alpha-test"],
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI rejects per-check options naming an unknown check (exit 2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-cli-"));
  const cfgPath = join(dir, "preflight.config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      instanceUrl: "https://dev12345.service-now.com",
      checks: { "i18n-completness": { languages: ["fr"] } },
    }),
  );
  try {
    const res = runCli(["--config", cfgPath, "--format", "json"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(
      res.stderr,
      /Config checks names unknown check\(s\): i18n-completness/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI accepts per-check options for a known check", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-cli-"));
  const cfgPath = join(dir, "preflight.config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      instanceUrl: "https://dev12345.service-now.com",
      select: { only: ["instance-url-configured"] },
      checks: { "instance-url-configured": { note: "x" } },
    }),
  );
  try {
    const res = runCli(["--config", cfgPath, "--format", "json"], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(reportOf(res.stdout).results[0].status, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// F-X-4: --timeout / --run-timeout / SNPF_CHECK_TIMEOUT and SIGINT.

/** A loopback instance that accepts every request and never answers it. */
async function startHangingInstance() {
  let received = 0;
  const waiters = [];
  const server = createHttpServer(() => {
    received += 1;
    for (const wake of waiters.splice(0)) wake();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    /** Resolves once the server has seen at least one request. */
    requested: () =>
      received > 0 ? Promise.resolve() : new Promise((r) => waiters.push(r)),
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

for (const [label, args, env] of [
  ["--timeout abc", ["--timeout", "abc"], {}],
  ["--timeout=0s", ["--timeout=0s"], {}],
  ["--run-timeout=-5s", ["--run-timeout=-5s"], {}],
  ["SNPF_CHECK_TIMEOUT=abc", [], { SNPF_CHECK_TIMEOUT: "abc" }],
  // RR-52 (CLI-9): above 2^31-1 ms a timer fires after 1 ms; 400 digits parse
  // to Infinity and used to exit 3.
  ["--timeout 30d", ["--timeout", "30d"], {}],
  ["--run-timeout=25d", ["--run-timeout=25d"], {}],
  ["--timeout <400 digits>h", ["--timeout", `${"9".repeat(400)}h`], {}],
  ["SNPF_CHECK_TIMEOUT=30d", [], { SNPF_CHECK_TIMEOUT: "30d" }],
]) {
  test(`CLI rejects an invalid budget (${label}) with exit 2`, () => {
    const res = runCli(
      [
        ...args,
        "--only",
        "instance-url-configured",
        "--instance",
        "https://dev12345.service-now.com",
      ],
      { env },
    );
    assert.equal(res.status, 2);
    assert.match(
      res.stderr,
      /Invalid (--timeout|--run-timeout|SNPF_CHECK_TIMEOUT)/,
    );
  });
}

// F-X-1: --max-inflight / --rps / SNPF_MAX_INFLIGHT / SNPF_RPS.
for (const [label, args, env, pattern] of [
  ["--rps 0", ["--rps", "0"], {}, /--rps must be a number between 0.5 and 100/],
  [
    "--max-inflight=99",
    ["--max-inflight=99"],
    {},
    /--max-inflight must be a whole number between 1 and 64/,
  ],
  ["--max-inflight", ["--max-inflight"], {}, /--max-inflight/],
  ["SNPF_RPS=fast", [], { SNPF_RPS: "fast" }, /SNPF_RPS must be a number/],
]) {
  test(`CLI rejects an invalid request limit (${label}) with exit 2`, () => {
    const res = runCli(
      [
        ...args,
        "--only",
        "instance-url-configured",
        "--instance",
        "https://dev12345.service-now.com",
      ],
      { env },
    );
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, pattern);
  });
}

test("CLI accepts valid request limits", () => {
  const res = runCli(
    [
      "--max-inflight",
      "2",
      "--rps=5",
      "--only",
      "instance-url-configured",
      "--instance",
      "https://dev12345.service-now.com",
    ],
    { env: { SNPF_MAX_INFLIGHT: "8" } },
  );
  assert.equal(res.status, 0, res.stderr);
});

test("CLI --timeout fails a check whose instance never answers", async () => {
  const instance = await startHangingInstance();
  try {
    const res = await runCliAsync(
      [
        "--instance",
        instance.url,
        "--only",
        "connectivity-auth",
        "--timeout",
        "200ms",
        "--format",
        "json",
      ],
      { env: { SNPF_USER: "u", SNPF_PASS: "p" } },
    );
    assert.equal(res.status, 1, res.stderr);
    const row = reportOf(res.stdout).results.find(
      (r) => r.name === "connectivity-auth",
    );
    assert.equal(row.status, "fail");
    assert.match(row.message, /Check timed out after 200 ms \(--timeout\)/);
  } finally {
    await instance.stop();
  }
});

test("CLI SNPF_CHECK_TIMEOUT sets the per-check budget", async () => {
  const instance = await startHangingInstance();
  try {
    const res = await runCliAsync(
      [
        "--instance",
        instance.url,
        "--only",
        "connectivity-auth",
        "--format",
        "json",
      ],
      { env: { SNPF_USER: "u", SNPF_PASS: "p", SNPF_CHECK_TIMEOUT: "150ms" } },
    );
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /Check timed out after 150 ms/);
  } finally {
    await instance.stop();
  }
});

test(
  "CLI exits 130 on SIGINT and still prints the partial report",
  { skip: !POSIX_SIGNALS && "Windows has no catchable SIGINT for a child" },
  async () => {
    const instance = await startHangingInstance();
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith("SNPF_")) delete cleanEnv[key];
    }
    const child = spawn(
      process.execPath,
      [
        BIN,
        "--instance",
        instance.url,
        "--only",
        "connectivity-auth",
        "--format",
        "json",
      ],
      { cwd: tmpdir(), env: { ...cleanEnv, SNPF_USER: "u", SNPF_PASS: "p" } },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    try {
      await instance.requested();
      child.kill("SIGINT");
      const [status] = await once(child, "close");
      assert.equal(status, 130);
      const row = reportOf(stdout).results.find(
        (r) => r.name === "connectivity-auth",
      );
      assert.equal(row.status, "fail");
      assert.match(row.message, /Run aborted while this check was running/);
    } finally {
      child.kill("SIGKILL");
      await instance.stop();
    }
  },
);

// F-X-2: the CLI shares identical reads between checks; --no-cache /
// SNPF_CACHE=0 restore one fetch per read without changing the report.
test("CLI read cache cuts table GETs and leaves the report unchanged", async () => {
  let gets = 0;
  const server = createHttpServer((req, res) => {
    if (req.method === "GET") gets += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "snpf-cache-"));
  writeFileSync(
    join(dir, "preflight.config.json"),
    JSON.stringify({ scope: "x_acme_app" }),
  );
  const env = { SNPF_USER: "u", SNPF_PASS: "p" };
  const run = async (extra, extraEnv = {}) => {
    gets = 0;
    const res = await runCliAsync(
      ["run", "--instance", url, "--format", "json", ...extra],
      { cwd: dir, env: { ...env, ...extraEnv } },
    );
    return { gets, report: reportOf(res.stdout) };
  };
  try {
    const cached = await run([]);
    const flag = await run(["--no-cache"]);
    const envOff = await run([], { SNPF_CACHE: "0" });
    assert.ok(
      cached.gets <= flag.gets * 0.75,
      `cached ${cached.gets} vs uncached ${flag.gets}`,
    );
    assert.equal(envOff.gets, flag.gets);
    assert.deepEqual(cached.report, flag.report);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects an unknown SNPF_CACHE value with exit 2", () => {
  const res = runCli(
    [
      "--only",
      "instance-url-configured",
      "--instance",
      "https://dev12345.service-now.com",
    ],
    { env: { SNPF_CACHE: "maybe" } },
  );
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /SNPF_CACHE must be one of/);
});

// F-X-3: --concurrency / SNPF_CONCURRENCY.
for (const [label, args, env] of [
  ["--concurrency 0", ["--concurrency", "0"], {}],
  ["--concurrency=33", ["--concurrency=33"], {}],
  ["SNPF_CONCURRENCY=x", [], { SNPF_CONCURRENCY: "x" }],
]) {
  test(`CLI rejects an invalid concurrency (${label}) with exit 2`, () => {
    const res = runCli(
      [
        ...args,
        "--only",
        "instance-url-configured",
        "--instance",
        "https://dev12345.service-now.com",
      ],
      { env },
    );
    assert.equal(res.status, 2, res.stderr);
    assert.match(
      res.stderr,
      /(--concurrency|SNPF_CONCURRENCY) must be a whole number between 1 and 32/,
    );
  });
}

test("CLI reports are identical at --concurrency 1 and 4 in every format", async () => {
  const server = createHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: [] }));
  });
  // Node drops an idle connection after 5 s. On a loaded machine the CLI pauses
  // longer than that, and a request sent as the stub closes gets ECONNRESET.
  server.keepAliveTimeout = 120_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "snpf-concurrency-"));
  writeFileSync(
    join(dir, "preflight.config.json"),
    JSON.stringify({ scope: "x_acme_app" }),
  );
  const run = async (format, concurrency) => {
    const res = await runCliAsync(
      ["run", "--instance", url, "--format", format, ...concurrency],
      { cwd: dir, env: { SNPF_USER: "u", SNPF_PASS: "p" } },
    );
    // Timestamps and JUnit timings are wall-clock; they legitimately differ.
    return res.stdout
      .replace(/time="[^"]*"/g, 'time=""')
      .replace(/timestamp="[^"]*"/g, 'timestamp=""')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>");
  };
  try {
    for (const format of ["json", "sarif", "junit"]) {
      const serial = await run(format, ["--concurrency", "1"]);
      const pooled = await run(format, ["--concurrency=4"]);
      assert.ok(serial.length > 0, format);
      assert.equal(pooled, serial, format);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// F-X-5: --timings / --trace / SNPF_TRACE.
async function startEmptyInstance() {
  const server = createHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: [] }));
  });
  // Node drops an idle connection after 5 s. On a loaded machine the CLI pauses
  // longer than that, and a request sent as the stub closes gets ECONNRESET.
  server.keepAliveTimeout = 120_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

function projectDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(
    join(dir, "preflight.config.json"),
    JSON.stringify({ scope: "x_acme_app" }),
  );
  return dir;
}

const CREDS = { SNPF_USER: "tracer-user", SNPF_PASS: "s3cret-pass" };

// F-X-17: against an http loopback instance, instance-url-configured warns
// and is the only row, so the run has one warn and zero fails.
const ONE_WARN = ["--only", "instance-url-configured"];

test("CLI --fail-on: a lone warn exits 0 by default and 1 with warn", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-failon-");
  try {
    const base = ["run", "--instance", instance.url, ...ONE_WARN, "--json"];
    const plain = await runCliAsync(base, { cwd: dir, env: CREDS });
    assert.equal(plain.status, 0, plain.stderr);
    const plainOut = JSON.parse(plain.stdout);
    assert.equal(plainOut.failOn, undefined);
    assert.deepEqual(plainOut.runs[0].report.summary, {
      pass: 0,
      warn: 1,
      fail: 0,
      error: 0,
    });

    const strict = await runCliAsync([...base, "--fail-on", "warn"], {
      cwd: dir,
      env: CREDS,
    });
    assert.equal(strict.status, 1, strict.stderr);
    const out = JSON.parse(strict.stdout);
    assert.equal(out.failOn, "warn");
    assert.equal(out.ok, false);
    assert.equal(out.runs[0].report.ok, false);
    // Rows stay truthful: the same statuses and summary as the default run.
    assert.deepEqual(
      out.runs[0].report.results,
      plainOut.runs[0].report.results,
    );
    assert.match(strict.stderr, /1 warning\(s\) with --fail-on warn/);

    const viaEnv = await runCliAsync(base, {
      cwd: dir,
      env: { ...CREDS, SNPF_FAIL_ON: "warn" },
    });
    assert.equal(viaEnv.status, 1, viaEnv.stderr);
    const flagWins = await runCliAsync([...base, "--fail-on=fail"], {
      cwd: dir,
      env: { ...CREDS, SNPF_FAIL_ON: "warn" },
    });
    assert.equal(flagWins.status, 0, flagWins.stderr);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --fail-on warn: a baselined warn does not fail the run", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-failon-bl-");
  try {
    const base = ["run", "--instance", instance.url, ...ONE_WARN];
    const written = await runCliAsync([...base, "--write-baseline"], {
      cwd: dir,
      env: CREDS,
    });
    assert.match(written.stderr, /Wrote baseline with 1 entry/);
    const res = await runCliAsync(
      [...base, "--baseline", "--fail-on", "warn"],
      { cwd: dir, env: CREDS },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Baselined/);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --fail-on rejects a value other than fail or warn with exit 2", () => {
  for (const args of [
    ["run", "--fail-on", "pass"],
    ["run", "--fail-on="],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(" "));
    assert.match(res.stderr, /--fail-on/);
  }
});

test("CLI --trace writes a 0600 NDJSON trace from run.start to run.end", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-trace-");
  try {
    const res = await runCliAsync(
      ["run", "--instance", instance.url, "--json", "--trace", "trace.ndjson"],
      { cwd: dir, env: CREDS },
    );
    assert.ok(res.status === 0 || res.status === 1, res.stderr);
    const file = join(dir, "trace.ndjson");
    assertMode(file, 0o600);
    const text = readFileSync(file, "utf8");
    const events = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(events[0].type, "run.start");
    assert.equal(events[0].instanceHost, "127.0.0.1");
    // The seal reads before the run starts; its requests are kept, in order.
    assert.equal(events[1].type, "http");
    assert.equal(events[1].check, undefined);
    assert.equal(events.at(-1).type, "run.end");
    assert.ok(events.some((e) => e.type === "http" && e.status === 200));
    assert.ok(events.some((e) => e.type === "check.end"));
    assert.doesNotMatch(text, /tracer-user|s3cret-pass|x_acme_app|sysparm/);
    // The report itself is unchanged by tracing: no timings without --timings.
    assert.equal(JSON.parse(res.stdout).runs[0].timings, undefined);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI reads SNPF_TRACE and narrows an existing trace file to 0600", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-trace-env-");
  const file = join(dir, "env.ndjson");
  writeFileSync(file, "old\n", { mode: 0o644 });
  try {
    await runCliAsync(["run", "--instance", instance.url, "--json"], {
      cwd: dir,
      env: { ...CREDS, SNPF_TRACE: "env.ndjson" },
    });
    assertMode(file, 0o600);
    const first = readFileSync(file, "utf8").split("\n", 1)[0];
    assert.equal(JSON.parse(first).type, "run.start");
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI ignores SNPF_TRACE from .env and warns (CFG-1)", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-trace-dotenv-");
  writeFileSync(join(dir, ".env"), "SNPF_TRACE=dotenv.ndjson\n");
  try {
    const res = await runCliAsync(
      ["run", "--instance", instance.url, "--json"],
      {
        cwd: dir,
        env: CREDS,
      },
    );
    assert.ok(!existsSync(join(dir, "dotenv.ndjson")));
    assert.match(res.stderr, /SNPF_TRACE in \.env is ignored/);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI refuses an environment SNPF_TRACE outside the working directory (CFG-1)", () => {
  const dir = projectDir("snpf-trace-outside-");
  const outside = mkdtempSync(join(tmpdir(), "snpf-trace-victim-"));
  try {
    for (const value of [join(outside, "t.ndjson"), "../t.ndjson"]) {
      const res = runCli(["run", "--instance", "https://x.service-now.com"], {
        cwd: dir,
        env: { ...CREDS, SNPF_TRACE: value },
      });
      assert.equal(res.status, 2, res.stderr);
      assert.match(res.stderr, /SNPF_TRACE must name a file inside/);
    }
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("CLI never writes a trace through a symbolic link (CFG-1)", () => {
  const dir = projectDir("snpf-trace-link-");
  try {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "untouched\n");
    symlinkSync(victim, join(dir, "t.ndjson"));
    for (const extra of [
      { args: ["--trace", "t.ndjson"] },
      { env: { SNPF_TRACE: "t.ndjson" } },
    ]) {
      const res = runCli(
        [
          "run",
          "--instance",
          "https://x.service-now.com",
          ...(extra.args ?? []),
        ],
        { cwd: dir, env: { ...CREDS, ...extra.env } },
      );
      assert.equal(res.status, 2, res.stderr);
      assert.match(res.stderr, /symbolic link/);
      assert.equal(readFileSync(victim, "utf8"), "untouched\n");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects an empty --trace path with exit 2", () => {
  const res = runCli(["run", "--trace="]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--trace needs a file path/);
});

test("CLI --timings adds a timings object per run to the JSON", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-timings-json-");
  try {
    const res = await runCliAsync(
      ["run", "--instance", instance.url, "--json", "--timings"],
      { cwd: dir, env: CREDS },
    );
    const run = JSON.parse(res.stdout).runs[0];
    const names = run.report.results.map((r) => r.name);
    assert.ok(run.timings.requests > 0);
    assert.ok(run.timings.ms >= 0);
    // Every check that ran is listed, in report (registry) order.
    assert.deepEqual(
      run.timings.checks.map((c) => c.check),
      names.filter((n) => run.timings.checks.some((c) => c.check === n)),
    );
    assert.equal(
      run.timings.checks.reduce((sum, c) => sum + c.requests, 0),
      run.timings.requests,
    );
    assert.doesNotMatch(res.stderr, /Timings/);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --timings prints a stderr table after a pretty report", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-timings-pretty-");
  try {
    const res = await runCliAsync(
      ["run", "--instance", instance.url, "--timings"],
      { cwd: dir, env: CREDS },
    );
    assert.match(res.stdout, /passed, \d+ warnings, \d+ failed/);
    assert.match(
      res.stderr,
      /^Timings:\ncheck +ms +requests +retries +cache hits\n/m,
    );
    assert.match(res.stderr, /^total +\d+ +\d+ +\d+ +\d+$/m);
    assert.doesNotMatch(res.stdout, /Timings/);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --record then --replay runs credential-free and notes the replay", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-record-");
  let recorded;
  try {
    recorded = await runCliAsync(
      ["run", "--instance", instance.url, "--json", "--record", "rec"],
      { cwd: dir, env: CREDS },
    );
  } finally {
    instance.stop();
  }
  assert.ok(recorded.status === 0 || recorded.status === 1, recorded.stderr);
  const recordedRun = JSON.parse(recorded.stdout).runs[0];
  assert.equal(recordedRun.replay, undefined);
  const stored = readdirSync(join(dir, "rec"))
    .map((name) => readFileSync(join(dir, "rec", name), "utf8"))
    .join("\n");
  assert.ok(!stored.includes(CREDS.SNPF_PASS));
  assert.ok(!stored.includes(CREDS.SNPF_USER));
  assert.ok(!stored.includes("127.0.0.1"));

  // No SNPF_* credentials and no instance: everything comes from rec/.
  const replayed = await runCliAsync(["run", "--json", "--replay", "rec"], {
    cwd: dir,
  });
  assert.equal(replayed.status, recorded.status, replayed.stderr);
  const run = JSON.parse(replayed.stdout).runs[0];
  assert.equal(run.replay.dir, "rec");
  assert.match(run.replay.recordedAt, /^\d{4}-\d{2}-\d{2}T/);
  // The URL check differs by design: the recording hit plain-http loopback,
  // the replay sees the https placeholder origin.
  const statuses = (report) =>
    report.results
      .filter((r) => r.name !== "instance-url-configured")
      .map((r) => [r.name, r.status]);
  assert.deepEqual(statuses(run.report), statuses(recordedRun.report));
  assert.doesNotMatch(replayed.stdout, /No credentials|SNPF_USER/);

  const pretty = await runCliAsync(["run", "--replay=rec"], { cwd: dir });
  assert.match(pretty.stdout, /^Replayed from rec recorded \d{4}-/);
  const github = await runCliAsync(
    ["run", "--replay", "rec", "--format", "github"],
    { cwd: dir },
  );
  assert.match(github.stdout, /^::notice::Replayed from rec/);
  const junit = await runCliAsync(
    ["run", "--replay", "rec", "--format", "junit"],
    { cwd: dir },
  );
  assert.match(junit.stdout, /^<\?xml[^>]*\?>\n<!-- Replayed from rec /);
  const sarif = await runCliAsync(
    ["run", "--replay", "rec", "--format", "sarif"],
    { cwd: dir },
  );
  assert.equal(JSON.parse(sarif.stdout).runs[0].properties.replay.dir, "rec");
  const markdown = await runCliAsync(
    ["run", "--replay", "rec", "--format", "markdown"],
    { cwd: dir },
  );
  assert.match(markdown.stdout, /^> Replayed from rec/);
});

test("CLI rejects bad --record / --replay combinations with exit 2", () => {
  const dir = projectDir("snpf-record-usage-");
  const cases = [
    [["run", "--record", "a", "--replay", "b"], /cannot be combined/],
    [["run", "--record-raw"], /--record-raw needs --record/],
    [["run", "--all", "--replay", "b"], /without --all/],
    [["run", "--record="], /--record needs a directory/],
    [["run", "--replay", "missing"], /is not a recording/],
    [["run", "--record", "rec"], /--record needs the instance URL/],
  ];
  for (const [args, message] of cases) {
    const res = runCli(args, { cwd: dir });
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stderr, message);
  }
});

test("CLI --output writes extra report files beside stdout", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-output-");
  try {
    const res = await runCliAsync(
      [
        "run",
        "--instance",
        instance.url,
        ...ONE_WARN,
        "--json",
        "--output",
        "sarif=reports/preflight.sarif",
        "--output=junit=reports/nested/junit.xml",
      ],
      { cwd: dir, env: CREDS },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).runs[0].report.summary.warn, 1);
    const sarif = JSON.parse(
      readFileSync(join(dir, "reports", "preflight.sarif"), "utf8"),
    );
    assert.equal(sarif.version, "2.1.0");
    const junit = readFileSync(
      join(dir, "reports", "nested", "junit.xml"),
      "utf8",
    );
    assert.match(junit, /^<\?xml/);
    assert.match(junit, /<\/testsuites>\s*$/);
    // Atomic writes leave no temp file behind.
    assert.deepEqual(readdirSync(join(dir, "reports")).sort(), [
      "nested",
      "preflight.sarif",
    ]);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI appends a step summary and outputs inside GitHub Actions", async () => {
  const instance = await startEmptyInstance();
  const dir = projectDir("snpf-gha-");
  try {
    const summary = join(dir, "summary.md");
    const output = join(dir, "output.txt");
    writeFileSync(summary, "# Earlier step\n");
    const env = {
      ...CREDS,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
    };
    const base = ["run", "--instance", instance.url, ...ONE_WARN];
    const res = await runCliAsync(base, { cwd: dir, env });
    assert.equal(res.status, 0, res.stderr);
    const md = readFileSync(summary, "utf8");
    assert.ok(md.startsWith("# Earlier step\n"), md);
    assert.match(md, /instance-url-configured/);
    assert.equal(
      readFileSync(output, "utf8"),
      "ok=true\npass=0\nwarn=1\nfail=0\nerror=0\n",
    );

    for (const [args, extra] of [
      [[...base, "--no-summary"], {}],
      [base, { SNPF_SUMMARY: "0" }],
    ]) {
      const quiet = await runCliAsync(args, {
        cwd: dir,
        env: { ...env, ...extra },
      });
      assert.equal(quiet.status, 0, quiet.stderr);
      assert.equal(readFileSync(summary, "utf8"), md);
    }
    // Outputs are still appended when the summary is off.
    assert.equal(readFileSync(output, "utf8").split("\n").length - 1, 15);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: a baselined finding whose read later fails is an error and exits 1 (RR-3)", async () => {
  // Phase 1 serves a wildcard CORS rule (a blocker finding) so the baseline
  // records it; phase 2 answers 403. The read failure must not ride the
  // baseline entry: it is an `error` row and the run fails.
  let forbidden = false;
  const server = createHttpServer((req, res) => {
    if (forbidden) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "User Not Authorized" } }));
      return;
    }
    const table = new URL(req.url, "http://127.0.0.1").pathname.replace(
      "/api/now/table/",
      "",
    );
    const rows =
      table === "sys_cors_rule"
        ? [
            {
              sys_id: "r1",
              name: "Open Door",
              domain: "*",
              active: "true",
              "sys_scope.scope": "x_acme_app",
            },
          ]
        : table === "sys_scope"
          ? // The configured scope resolves, so no runner row joins the baseline (RR-45).
            [{ sys_id: "a".repeat(32), scope: "x_acme_app" }]
          : [];
    res.writeHead(200, {
      "content-type": "application/json",
      "x-total-count": String(rows.length),
    });
    res.end(JSON.stringify({ result: rows }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = projectDir("snpf-rr3-");
  try {
    const base = ["run", "--instance", url, "--only", "cors-rules"];
    const first = await runCliAsync([...base, "--write-baseline"], {
      cwd: dir,
      env: CREDS,
    });
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /Wrote baseline with 1 entry/);

    const accepted = await runCliAsync([...base, "--baseline", "--json"], {
      cwd: dir,
      env: CREDS,
    });
    assert.equal(accepted.status, 0, accepted.stderr);

    forbidden = true;
    const res = await runCliAsync([...base, "--baseline", "--json"], {
      cwd: dir,
      env: CREDS,
    });
    assert.equal(res.status, 1, res.stderr);
    const out = JSON.parse(res.stdout).runs[0].report;
    assert.equal(out.ok, false);
    assert.equal(out.results[0].status, "error");
    assert.doesNotMatch(out.results[0].message, /^Baselined/);
    assert.deepEqual(out.summary, { pass: 0, warn: 0, fail: 0, error: 1 });
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: a baseline accepts findings one by one (fixed stays accepted, new fails)", async () => {
  // The served wildcard CORS rules change between runs: two are recorded, one
  // is then fixed (still accepted), and a third appears (the run fails again).
  let ids = ["r1", "r2"];
  const server = createHttpServer((req, res) => {
    const table = new URL(req.url, "http://127.0.0.1").pathname.replace(
      "/api/now/table/",
      "",
    );
    const rows =
      table === "sys_cors_rule"
        ? ids.map((id) => ({
            sys_id: id,
            name: `Open Door ${id}`,
            domain: "*",
            active: "true",
            "sys_scope.scope": "x_acme_app",
          }))
        : table === "sys_scope"
          ? [{ sys_id: "a".repeat(32), scope: "x_acme_app" }]
          : [];
    res.writeHead(200, {
      "content-type": "application/json",
      "x-total-count": String(rows.length),
    });
    res.end(JSON.stringify({ result: rows }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const dir = projectDir("snpf-baseline-findings-");
  try {
    const base = ["run", "--instance", url, "--only", "cors-rules"];
    const apply = (format) =>
      runCliAsync([...base, "--baseline", ...format], {
        cwd: dir,
        env: CREDS,
      });
    const first = await runCliAsync([...base, "--write-baseline"], {
      cwd: dir,
      env: CREDS,
    });
    assert.equal(first.status, 1, first.stderr);
    const entry = JSON.parse(
      readFileSync(join(dir, ".preflight", "baseline.json"), "utf8"),
    ).entries[0];
    assert.equal(entry.findings.length, 2);
    assert.equal(Object.hasOwn(entry, "findingsTruncated"), false);

    // One rule is fixed: the message changes, the baseline still holds.
    ids = ["r2"];
    const fixed = await apply(["--json"]);
    assert.equal(fixed.status, 0, fixed.stderr);
    const fixedRow = JSON.parse(fixed.stdout).runs[0].report.results[0];
    assert.equal(fixedRow.status, "warn");
    assert.match(fixedRow.message, /^Baselined \(accepted until revoked\)/);
    assert.notEqual(fixedRow.message.split("): ")[1], entry.message);
    assert.deepEqual(
      fixedRow.findings.map((f) => f.baselined),
      [true],
    );

    // A new rule joins: the run fails and names how many findings are new.
    ids = ["r2", "r3"];
    const grown = await apply(["--json"]);
    assert.equal(grown.status, 1, grown.stderr);
    const grownRow = JSON.parse(grown.stdout).runs[0].report.results[0];
    assert.equal(grownRow.status, "fail");
    assert.match(
      grownRow.message,
      /^Baseline does not match \(changed since [^;)]+; 1 new finding\(s\)\): /,
    );
    assert.deepEqual(
      grownRow.findings.map((f) => f.baselined === true),
      [true, false],
    );

    // SARIF: only the new finding is an open alert.
    const sarif = await apply(["--format", "sarif"]);
    assert.equal(sarif.status, 1, sarif.stderr);
    const results = JSON.parse(sarif.stdout).runs[0].results;
    assert.deepEqual(
      results.map((r) => Object.hasOwn(r, "suppressions")),
      [true, false],
    );
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects bad --output values with exit 2", () => {
  const dir = projectDir("snpf-output-usage-");
  const cases = [
    [["run", "--output", "html=a.html"], /Unknown --output format "html"/],
    [["run", "--output", "sarif"], /--output sarif= needs a file path/],
    [["run", "--output=json="], /--output json= needs a file path/],
    [
      ["run", "--output", "json=a.json", "--output", "sarif=./a.json"],
      /names \.\/a\.json more than once/,
    ],
  ];
  for (const [args, message] of cases) {
    const res = runCli(args, { cwd: dir });
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stderr, message);
  }
});

// F-X-10: the instance's real answer to bad basic credentials (PDI, 2026-10-28).
async function startRefusingInstance() {
  const server = createHttpServer((req, res) => {
    res.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": 'Basic realm="Service-now"',
    });
    res.end(
      JSON.stringify({
        error: {
          message: "User is not authenticated",
          detail: "Required to provide Auth information",
        },
        status: "failure",
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("CLI explains a basic-auth 401 in the row and on a sync error", async () => {
  const instance = await startRefusingInstance();
  const dir = projectWithRegistry({ dev: { url: instance.url } });
  try {
    const run = await runCliAsync(
      ["run", "dev", "--only", "connectivity-auth", "--json"],
      { cwd: dir, env: CREDS },
    );
    assert.equal(run.status, 1, run.stderr);
    const [row] = reportOf(run.stdout).results;
    assert.equal(row.status, "fail");
    assert.match(row.message, /Possible causes: Wrong user name or password/);
    assert.ok(!row.message.includes(CREDS.SNPF_PASS));

    // The refused request fails a check row inside `run` (exit 1) but escapes
    // `sync` as a runtime error: exit 3, the tool could not run (A-4).
    const sync = await runCliAsync(["sync", "dev"], { cwd: dir, env: CREDS });
    assert.equal(sync.status, 3);
    assert.match(
      sync.stderr,
      /authentication failed \(401\): User is not authenticated\.\n {2}Possible causes:\n {2}- Wrong user name or password/,
    );
    assert.ok(!sync.stderr.includes(CREDS.SNPF_PASS));
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-X-8: an env value differing from the config file warns once on stderr; stdout JSON stays clean", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-fx8-"));
  writeFileSync(
    join(dir, "preflight.config.json"),
    JSON.stringify({ instanceUrl: "https://file.service-now.com" }),
  );
  try {
    const env = { SNPF_INSTANCE: "https://env.service-now.com" };
    const res = runCli(["run", "--only", "instance-url-configured", "--json"], {
      cwd: dir,
      env,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, true);
    const lines = res.stderr
      .split("\n")
      .filter((l) => l.includes("SNPF_INSTANCE (env) differs"));
    assert.equal(lines.length, 1, res.stderr);
    assert.match(
      lines[0],
      /^holdshort: config warning: SNPF_INSTANCE \(env\) differs from instanceUrl in preflight\.config\.json;/,
    );
    assert.doesNotMatch(
      res.stderr,
      /env\.service-now\.com|file\.service-now\.com/,
    );
    assert.doesNotMatch(res.stdout, /differs/);

    const optedIn = runCli(
      ["run", "--only", "instance-url-configured", "--json"],
      { cwd: dir, env: { ...env, SNPF_PRECEDENCE: "env" } },
    );
    assert.equal(optedIn.status, 0, optedIn.stderr);
    assert.doesNotMatch(optedIn.stderr, /differs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
