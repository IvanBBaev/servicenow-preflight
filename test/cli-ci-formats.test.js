// N-28: `--format azure|gitlab|sonar` (and `--output`) end to end, on the
// bundled replay sample — no instance, no credentials.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const REPLAY = fileURLToPath(
  new URL("./fixtures/replay-sample", import.meta.url),
);

function cli(args, env = {}, cwd = tmpdir()) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_")) delete clean[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...clean, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
}

/** The replayed run in json, to compare the CI formats against. */
function jsonReport() {
  const res = cli(["run", "--replay", REPLAY, "--json"]);
  assert.notEqual(res.status, 2, res.stderr);
  return { status: res.status, report: JSON.parse(res.stdout).runs[0].report };
}

test("run --format azure prints the replay note, logissue lines and the summary", () => {
  const { status, report } = jsonReport();
  const res = cli(["run", "--replay", REPLAY, "--format", "azure"]);
  assert.equal(res.status, status, res.stderr);
  const lines = res.stdout.trimEnd().split("\n");
  assert.match(lines[0], /^Replayed from .* recorded \d{4}-/);
  const issues = lines.filter((l) => l.startsWith("##vso[task.logissue "));
  const nonPass = report.results.filter((r) => r.status !== "pass");
  assert.equal(issues.length, nonPass.length);
  assert.match(lines.at(-1), /^\d+ passed, \d+ warnings?, \d+ failed/);
});

test("run --format gitlab prints a Code Quality array that keeps every failure", () => {
  const { status, report } = jsonReport();
  const res = cli(["run", "--replay", REPLAY, "--format", "gitlab"]);
  assert.equal(res.status, status, res.stderr);
  assert.ok(!res.stdout.startsWith("\uFEFF"));
  const issues = JSON.parse(res.stdout);
  assert.equal(issues[0].severity, "info");
  assert.match(issues[0].description, /^Replayed from /);
  for (const r of report.results.filter((x) => x.status === "fail")) {
    assert.ok(
      issues.some((i) => i.check_name === r.name && i.severity === "blocker"),
      r.name,
    );
  }
  for (const i of issues) {
    assert.equal(i.location.path, "preflight.config.json");
    assert.equal(i.location.lines.begin, 1);
    assert.match(i.fingerprint, /^[0-9a-f]{64}$/);
  }
});

test("--output sonar= writes the generic import; SNPF_REPORT_PATH moves the anchor", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-n28-"));
  try {
    const res = cli(
      ["run", "--replay", REPLAY, "--output", "sonar=out/sonar.json"],
      { SNPF_REPORT_PATH: "./src/app.js" },
      dir,
    );
    assert.notEqual(res.status, 2, res.stderr);
    const doc = JSON.parse(
      readFileSync(join(dir, "out", "sonar.json"), "utf8"),
    );
    assert.ok(Array.isArray(doc.rules) && doc.rules.length > 0);
    assert.ok(doc.issues.length > 0);
    assert.ok(
      doc.issues.every((i) => i.primaryLocation.filePath === "src/app.js"),
    );
    const ids = new Set(doc.rules.map((r) => r.id));
    assert.ok(doc.issues.every((i) => ids.has(i.ruleId)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bad SNPF_REPORT_PATH is exit 2 before the run, only when it is used", () => {
  for (const format of ["gitlab", "sonar"]) {
    const res = cli(["run", "--replay", REPLAY, "--format", format], {
      SNPF_REPORT_PATH: "../outside.json",
    });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /SNPF_REPORT_PATH must not contain \.\./);
    assert.equal(res.stdout, "");
  }
  const azure = cli(["run", "--replay", REPLAY, "--format", "azure"], {
    SNPF_REPORT_PATH: "/abs.json",
  });
  assert.notEqual(azure.status, 2, azure.stderr);
});

test("an unknown --format lists the new formats", () => {
  const res = cli(["run", "--format", "teamcity"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /github, azure, gitlab, sonar/);
  const out = cli(["run", "--output", "teamcity=x"]);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /github, azure, gitlab, sonar/);
});
