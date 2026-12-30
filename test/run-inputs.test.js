// RR-32 (DX-3, CUS-16, CUS-17, PO-4): `run --scope` / `--update-set`,
// SNPF_SCOPE, surface-neutral skip messages and the grouped pretty line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  INPUT_HINT,
  SKIP_GROUP_MIN,
  inputSkipMessage,
  prettyResultLines,
  skipForInput,
} from "../build/checks/needs-input.js";
import { reportOf } from "./helpers/json-report.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const REPLAY = fileURLToPath(
  new URL("./fixtures/replay-sample", import.meta.url),
);
const SYS_ID = "0123456789abcdef0123456789abcdef";

function runCli(args, env = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_")) delete clean[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: tmpdir(),
    env: { ...clean, ...env },
    encoding: "utf8",
  });
}

/** A replayed run's report (json), asserting it was not a usage error. */
function replayReport(args, env) {
  const res = runCli(
    ["run", "--replay", REPLAY, "--format", "json", ...args],
    env,
  );
  assert.notEqual(res.status, 2, res.stderr);
  return reportOf(res.stdout);
}

const needing = (report, input) =>
  report.results.filter((r) => r.needs === input).map((r) => r.name);

test("a no-input run names no library field in pretty or json output", () => {
  for (const format of ["pretty", "json"]) {
    const res = runCli(["run", "--replay", REPLAY, "--format", format]);
    assert.notEqual(res.status, 2, res.stderr);
    const out = res.stdout + res.stderr;
    assert.doesNotMatch(out, /PreflightContext/, format);
    assert.doesNotMatch(out, /\bctx\./, format);
  }
});

test("no-scope skips carry needs and name every way to set the scope", () => {
  const report = replayReport([]);
  const scoped = report.results.filter((r) => r.needs === "scope");
  assert.ok(scoped.length >= SKIP_GROUP_MIN, String(scoped.length));
  for (const row of scoped) {
    assert.equal(row.status, "warn", row.name);
    assert.match(row.message, /^No scope set, so .+ was skipped: /, row.name);
    assert.ok(row.message.includes(INPUT_HINT.scope), row.name);
  }
  assert.deepEqual(needing(report, "updateSet"), [
    "update-set-state",
    "update-set-data-records",
  ]);
  assert.deepEqual(needing(report, "scopeOrUpdateSet"), [
    "update-set-collisions",
  ]);
});

test("the pretty report folds the no-scope skips into one line", () => {
  const json = replayReport([]);
  const scoped = needing(json, "scope");
  const res = runCli(["run", "--replay", REPLAY]);
  assert.notEqual(res.status, 2, res.stderr);
  const lines = res.stdout.split("\n");
  const grouped = lines.filter((l) => /checks skipped because/.test(l));
  assert.deepEqual(grouped, [
    `! ${scoped.length} checks skipped because no scope is set: ${scoped.join(", ")}. To run them, ${INPUT_HINT.scope}.`,
  ]);
  assert.ok(!lines.some((l) => l.startsWith("! table-namespace:")));
  // Update-set skips below the group threshold keep their own lines.
  assert.ok(
    lines.some((l) => l.startsWith("! update-set-state: No update set given")),
  );
  // The counts are the json report's counts: only the text is folded.
  const { pass, warn, fail } = json.summary;
  assert.ok(
    res.stdout.includes(
      `${pass} passed, ${warn} warning${warn === 1 ? "" : "s"}, ${fail} failed`,
    ),
    res.stdout,
  );
});

test("run --scope targets that scope and wins over SNPF_SCOPE", () => {
  for (const args of [["--scope", "x_flag"], ["--scope=x_flag"]]) {
    const report = replayReport([...args, "--only", "table-namespace"], {
      SNPF_SCOPE: "x_env",
    });
    assert.deepEqual(needing(report, "scope"), [], args.join(" "));
    const text = JSON.stringify(report);
    assert.match(text, /x_flag/);
    assert.doesNotMatch(text, /x_env/);
  }
});

test("SNPF_SCOPE supplies the scope when no flag is given", () => {
  const report = replayReport(["--only", "table-namespace"], {
    SNPF_SCOPE: "x_env",
  });
  assert.deepEqual(needing(report, "scope"), []);
  assert.match(JSON.stringify(report), /x_env/);
});

test("run --update-set targets that update set", () => {
  const report = replayReport([
    "--update-set",
    SYS_ID,
    "--only",
    "update-set-state",
  ]);
  assert.deepEqual(needing(report, "updateSet"), []);
  assert.match(JSON.stringify(report), new RegExp(SYS_ID));
});

test("an unsafe --scope / --update-set / SNPF_SCOPE is a usage error", () => {
  for (const [args, env, pattern] of [
    [["--scope", "x^ORsys_id!=0"], {}, /--scope "x\^ORsys_id!=0" contains/],
    [["--update-set", "a^b"], {}, /--update-set "a\^b" contains/],
    [[], { SNPF_SCOPE: "x^y" }, /SNPF_SCOPE "x\^y" contains/],
  ]) {
    const res = runCli(["run", "--replay", REPLAY, ...args], env);
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stderr, pattern);
  }
});

test("--scope and --update-set are refused where they mean nothing", () => {
  for (const [args, pattern] of [
    [
      ["doctor", "--scope", "x_acme"],
      /--scope applies to init and run only, not doctor/,
    ],
    [
      ["list", "--scope", "x_acme"],
      /--scope applies to init and run only, not list/,
    ],
    [
      ["init", "--update-set", SYS_ID],
      /--update-set applies to run only, not init/,
    ],
    [
      ["doctor", "--update-set", SYS_ID],
      /--update-set applies to run only, not doctor/,
    ],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
    assert.match(res.stderr, pattern);
  }
});

test("skipForInput keeps the check's row and marks the input", () => {
  const row = skipForInput(
    (status, message) => ({ name: "demo", status, message }),
    "updateSet",
    "the demo check",
  );
  assert.deepEqual(row, {
    name: "demo",
    status: "warn",
    message: inputSkipMessage("updateSet", "the demo check"),
    needs: "updateSet",
    examined: false,
    skipReason: "missingInput",
  });
  assert.match(
    row.message,
    /^No update set given, so the demo check was skipped: /,
  );
  assert.ok(row.message.endsWith(`To run it, ${INPUT_HINT.updateSet}.`));
});

test("prettyResultLines groups only warn rows of one input, from the threshold", () => {
  const line = (r) => `${r.status} ${r.name}`;
  const skip = (name, needs = "scope") => ({
    name,
    status: "warn",
    message: "m",
    needs,
  });
  const below = [
    skip("a"),
    { name: "p", status: "pass", message: "ok" },
    skip("b"),
  ];
  assert.deepEqual(prettyResultLines(below, line, "!"), [
    "warn a",
    "pass p",
    "warn b",
  ]);

  const rows = [
    { name: "p", status: "pass", message: "ok" },
    skip("a"),
    skip("u", "updateSet"),
    skip("b"),
    { name: "f", status: "fail", message: "x", needs: "scope" },
    skip("c"),
  ];
  assert.deepEqual(prettyResultLines(rows, line, "!"), [
    "pass p",
    `! 3 checks skipped because no scope is set: a, b, c. To run them, ${INPUT_HINT.scope}.`,
    "warn u",
    "fail f",
  ]);
});
