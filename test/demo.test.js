// RR-35 (DX-6): `servicenow-preflight demo` replays the default checks offline
// against the bundled recording of a synthetic scoped app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEMO_BANNER, demoDir, runDemo } from "../build/demo.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

/** The checks the synthetic app fails on purpose. */
const STAGED_FAILURES = [
  "acl-role-sanity",
  "client-callable-acl",
  "table-crud-acl",
];

/**
 * Runs the CLI in an empty directory whose environment points at an
 * unreachable instance and a missing config file: the demo must read neither.
 */
function runCli(args, env = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "snpf-demo-"));
  try {
    return spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        SNPF_INSTANCE: "http://127.0.0.1:1",
        SNPF_CONFIG: join(cwd, "missing.json"),
        ...env,
      },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("demo: pretty run exits 0 with the banner and a pass/warn/fail mix", () => {
  const res = runCli(["demo"]);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.startsWith(`${DEMO_BANNER}\n`), res.stdout);
  assert.doesNotMatch(res.stdout, /No recorded response/);
  assert.match(res.stdout, /^✓ /m);
  assert.match(res.stdout, /^! /m);
  for (const name of STAGED_FAILURES) {
    assert.match(res.stdout, new RegExp(`^✗ ${name}:`, "m"), name);
  }
  assert.match(res.stdout, /\d+ passed, \d+ warnings?, 3 failed/);
  assert.match(res.stdout, /the demo always exits 0/);
  assert.match(res.stdout, /servicenow-preflight init/);
});

test("demo: output is the same on every run", () => {
  const a = runCli(["demo"]);
  const b = runCli(["demo"]);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.stdout, b.stdout);
});

test("demo: --json writes a parseable report and the banner to stderr", () => {
  for (const args of [
    ["demo", "--json"],
    ["demo", "--format", "json"],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /^DEMO: /);
    const envelope = JSON.parse(res.stdout);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.runs.length, 1);
    const { instance, report } = envelope.runs[0];
    assert.equal(instance, "demo");
    assert.equal(report.summary.fail, 3);
    assert.ok(report.summary.pass > 0 && report.summary.warn > 0);
  }
});

test("demo: rejects instance, config and unknown flags with exit 2", () => {
  for (const args of [
    ["demo", "--instance", "https://x.service-now.com"],
    ["demo", "--replay", "fixtures/dev"],
    ["demo", "--format", "junit"],
    ["demo", "extra"],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
  }
});

test("demo: library run matches the staged failures", async () => {
  const { report, replay } = await runDemo();
  assert.match(replay.dir, /bundled/);
  const failed = report.results
    .filter((r) => r.status === "fail")
    .map((r) => r.name)
    .sort();
  assert.deepEqual(failed, STAGED_FAILURES);
});

test("demo: the bundled recording stays small", () => {
  const dir = demoDir();
  const bytes = readdirSync(dir).reduce(
    (sum, f) => sum + statSync(join(dir, f)).size,
    0,
  );
  assert.ok(bytes < 500 * 1024, `${bytes} bytes`);
});
