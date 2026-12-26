import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  chmodSync,
  lstatSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  applyBaseline,
  baselineFromReport,
  baselinePath,
  readBaseline,
  writeBaseline,
  BASELINE_ROW,
} from "../build/api/report.js";
import { UsageError } from "../build/config.js";
import { applyFailOn, assertBaselineTarget } from "../build/baseline.js";
import { makeFinding, sanitizeFindings } from "../build/findings.js";
import { reportOf } from "./helpers/json-report.js";
import { assertMode } from "./helpers/platform.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

function runCli(args, { cwd } = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SNPF_")) delete env[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: cwd ?? tmpdir(),
    env,
    encoding: "utf8",
  });
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snpf-baseline-"));
}

const NOW = new Date("2026-10-22T12:00:00Z");

function report(results) {
  const summary = { pass: 0, warn: 0, fail: 0, error: 0 };
  for (const r of results) summary[r.status] += 1;
  return { ok: summary.fail === 0, results, summary };
}

const ACL_MSG = "2 custom table(s) lack CRUD ACLs: x_a, x_b";

function baseline(entries) {
  return { version: 1, generatedAt: "2026-10-01T00:00:00Z", entries };
}

test("applyBaseline demotes a matched fail to warn with the prefix", () => {
  const r = report([
    { name: "table-crud-acl", status: "fail", message: ACL_MSG },
    { name: "connectivity-auth", status: "pass", message: "ok" },
  ]);
  const out = applyBaseline(
    r,
    baseline([
      {
        check: "table-crud-acl",
        status: "fail",
        message: ACL_MSG,
        reason: "legacy tables, ACME-123",
        expires: "2027-01-31",
      },
    ]),
    NOW,
  );
  assert.equal(out.ok, true);
  assert.deepEqual(out.summary, { pass: 1, warn: 1, fail: 0, error: 0 });
  assert.equal(out.results[0].status, "warn");
  assert.equal(
    out.results[0].message,
    `Baselined (legacy tables, ACME-123 until 2027-01-31): ${ACL_MSG}`,
  );
  assert.equal(out.results[1].message, "ok");
  // Pure: the input report is untouched.
  assert.equal(r.results[0].status, "fail");
  assert.equal(r.ok, false);
});

test("applyBaseline uses accepted/revoked defaults and keeps a warn a warn", () => {
  const out = applyBaseline(
    report([{ name: "portal-roles", status: "warn", message: "w" }]),
    baseline([
      { check: "portal-roles", status: "warn", message: "w", reason: "" },
    ]),
    NOW,
  );
  assert.equal(out.results[0].status, "warn");
  assert.equal(out.results[0].message, "Baselined (accepted until revoked): w");
});

test("applyBaseline does not demote a fail whose message changed", () => {
  const out = applyBaseline(
    report([
      { name: "table-crud-acl", status: "fail", message: "3 tables: x_c" },
    ]),
    baseline([{ check: "table-crud-acl", status: "fail", message: ACL_MSG }]),
    NOW,
  );
  assert.equal(out.ok, false);
  assert.equal(out.results[0].status, "fail");
  assert.equal(out.results[0].kind, undefined);
  assert.equal(
    out.results[0].message,
    "Baseline does not match (changed since 2026-10-01T00:00:00Z): 3 tables: x_c",
  );
  assert.deepEqual(out.summary, { pass: 0, warn: 0, fail: 1, error: 0 });
});

/** A fail whose shortened message hides which records are behind it. */
function shortened(...sysIds) {
  return {
    name: "update-set-data-records",
    status: "fail",
    message: "2 records: a, +1 more",
    findings: sysIds.map((sysId) =>
      makeFinding("update-set-data-records", "data-record", sysId, {
        table: "sys_update_xml",
        sysId,
      }),
    ),
  };
}

test("applyBaseline does not demote a new finding hidden behind the same message", () => {
  const b = baselineFromReport(report([shortened("a", "b")]), undefined, NOW);
  const out = applyBaseline(report([shortened("a", "c")]), b, NOW);
  assert.equal(out.ok, false);
  assert.equal(out.results[0].status, "fail");
  assert.match(out.results[0].message, /^Baseline does not match/);
});

test("applyBaseline accepts the recorded findings in any order", () => {
  const b = baselineFromReport(report([shortened("a", "b")]), undefined, NOW);
  const out = applyBaseline(report([shortened("b", "a")]), b, NOW);
  assert.equal(out.ok, true);
  assert.equal(out.results[0].kind, "baseline");
});

test("a baseline entry without finding ids is compared by message only", () => {
  const { name: check, status, message } = shortened();
  const out = applyBaseline(
    report([shortened("a", "c")]),
    baseline([{ check, status, message }]),
    NOW,
  );
  assert.equal(out.ok, true);
});

test("writeBaseline and readBaseline keep the finding ids", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "b.json");
    const b = baselineFromReport(report([shortened("a", "b")]), undefined, NOW);
    assert.equal(b.entries[0].findings.length, 2);
    writeBaseline(path, b);
    assert.deepEqual(readBaseline(path), b);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fail row listing one finding per sys_id (repeats give repeated ids). */
function listed(sysIds, extra = {}) {
  return {
    ...shortened(...sysIds),
    message: `${sysIds.length} records: ${sysIds.join(", ")}`,
    ...extra,
  };
}

/** The `baselined` mark of each finding of a row, in order. */
function marks(row) {
  return row.findings.map((f) => f.baselined === true);
}

test("baselineFromReport records the finding ids sorted, with duplicates", () => {
  const row = listed(["b", "a", "b"]);
  const [idB, idA] = row.findings.map((f) => f.id);
  const b = baselineFromReport(report([row]), undefined, NOW);
  assert.deepEqual(b.entries[0].findings, [idA, idB, idB].sort());
  assert.equal("findingsTruncated" in b.entries[0], false);
});

test("baselineFromReport records that the findings were truncated", () => {
  const b = baselineFromReport(
    report([listed(["a", "b"], { findingsTruncated: 7 })]),
    undefined,
    NOW,
  );
  assert.equal(b.entries[0].findingsTruncated, 7);
});

test("a fixed finding keeps the baseline valid although the message changed", () => {
  const b = baselineFromReport(
    report([listed(["a", "b", "c"])]),
    undefined,
    NOW,
  );
  const input = report([listed(["a", "c"])]);
  const out = applyBaseline(input, b, NOW);
  assert.equal(out.ok, true);
  assert.equal(out.results[0].status, "warn");
  assert.equal(out.results[0].kind, "baseline");
  assert.equal(
    out.results[0].message,
    "Baselined (accepted until revoked): 2 records: a, c",
  );
  assert.deepEqual(marks(out.results[0]), [true, true]);
  // Pure: the input findings carry no mark.
  assert.equal(
    input.results[0].findings.some((f) => "baselined" in f),
    false,
  );
});

test("a new finding id fails the row and the message counts the new findings", () => {
  const b = baselineFromReport(report([listed(["a", "b"])]), undefined, NOW);
  const input = report([listed(["a", "x", "y"])]);
  const out = applyBaseline(input, b, NOW);
  assert.equal(out.ok, false);
  assert.equal(out.results[0].status, "fail");
  assert.equal(out.results[0].kind, undefined);
  assert.equal(
    out.results[0].message,
    "Baseline does not match (changed since 2026-10-22T12:00:00.000Z; 2 new finding(s)): 3 records: a, x, y",
  );
  assert.deepEqual(marks(out.results[0]), [true, false, false]);
  assert.equal(
    input.results[0].findings.some((f) => "baselined" in f),
    false,
  );
  assert.notEqual(out.results[0].findings, input.results[0].findings);
});

test("an extra occurrence of a recorded finding id fails the row", () => {
  const b = baselineFromReport(
    report([listed(["a", "a", "b"])]),
    undefined,
    NOW,
  );
  const same = applyBaseline(report([listed(["a", "b", "a"])]), b, NOW);
  assert.equal(same.ok, true);
  assert.deepEqual(marks(same.results[0]), [true, true, true]);

  const out = applyBaseline(report([listed(["a", "a", "a"])]), b, NOW);
  assert.equal(out.ok, false);
  assert.equal(out.results[0].status, "fail");
  assert.match(
    out.results[0].message,
    /^Baseline does not match \(changed since [^;]+; 1 new finding\(s\)\): /,
  );
  // Two occurrences were recorded, so two of the three are covered.
  assert.deepEqual(marks(out.results[0]), [true, true, false]);
});

test("a truncated row falls back to the strict rule", () => {
  const b = baselineFromReport(
    report([listed(["a", "b", "c"])]),
    undefined,
    NOW,
  );
  // Fewer findings and all recorded, but the cap hides the rest of the row.
  const cut = listed(["a", "b"], { findingsTruncated: 1 });
  const out = applyBaseline(report([cut]), b, NOW);
  assert.equal(out.ok, false);
  assert.equal(out.results[0].status, "fail");
  assert.equal(
    out.results[0].message,
    `Baseline does not match (changed since 2026-10-22T12:00:00.000Z): ${cut.message}`,
  );
  assert.deepEqual(marks(out.results[0]), [true, true]);

  // The same message and only recorded ids: accepted, as before.
  const sameMessage = { ...cut, message: listed(["a", "b", "c"]).message };
  const ok = applyBaseline(report([sameMessage]), b, NOW);
  assert.equal(ok.ok, true);
  assert.equal(ok.results[0].kind, "baseline");

  // The same message with an unrecorded id: refused without a count.
  const swapped = { ...listed(["a", "x"]), message: sameMessage.message };
  swapped.findingsTruncated = 1;
  const no = applyBaseline(report([swapped]), b, NOW);
  assert.equal(no.ok, false);
  assert.doesNotMatch(no.results[0].message, /new finding/);
  assert.deepEqual(marks(no.results[0]), [true, false]);
});

test("a truncated entry falls back to the strict rule", () => {
  const recorded = listed(["a", "b", "c"], { findingsTruncated: 4 });
  const b = baselineFromReport(report([recorded]), undefined, NOW);
  assert.equal(b.entries[0].findingsTruncated, 4);

  // A finding was fixed, but the entry cannot prove what it accepted.
  const fixed = applyBaseline(report([listed(["a", "b"])]), b, NOW);
  assert.equal(fixed.ok, false);
  assert.equal(
    fixed.results[0].message,
    "Baseline does not match (changed since 2026-10-22T12:00:00.000Z): 2 records: a, b",
  );

  // Unchanged: the same message and only recorded ids.
  const same = applyBaseline(report([recorded]), b, NOW);
  assert.equal(same.ok, true);
  assert.equal(same.results[0].kind, "baseline");

  // The same message with an unrecorded id is refused without a count.
  const swapped = { ...listed(["a", "b", "x"]), message: recorded.message };
  const no = applyBaseline(report([swapped]), b, NOW);
  assert.equal(no.ok, false);
  assert.doesNotMatch(no.results[0].message, /new finding/);
});

test("a row without findings is compared strictly against an entry with findings", () => {
  const b = baselineFromReport(report([listed(["a", "b"])]), undefined, NOW);
  const bare = { ...listed(["a", "b"]) };
  delete bare.findings;
  const out = applyBaseline(report([bare]), b, NOW);
  assert.equal(out.ok, false);
  assert.equal(
    out.results[0].message,
    `Baseline does not match (changed since 2026-10-22T12:00:00.000Z): ${bare.message}`,
  );
  assert.equal("findings" in out.results[0], false);
});

test("an entry without findings accepts by message only and marks nothing", () => {
  const row = listed(["a", "b"]);
  const { name: check, status, message } = row;
  const b = baseline([{ check, status, message }]);
  const out = applyBaseline(report([row]), b, NOW);
  assert.equal(out.ok, true);
  assert.deepEqual(marks(out.results[0]), [false, false]);

  // A fixed finding changes the message, and nothing else can vouch for it.
  const fixed = applyBaseline(report([listed(["a"])]), b, NOW);
  assert.equal(fixed.ok, false);
  assert.equal(
    fixed.results[0].message,
    "Baseline does not match (changed since 2026-10-01T00:00:00Z): 1 records: a",
  );
});

test("applyBaseline clears a baselined mark it did not set", () => {
  const b = baselineFromReport(report([listed(["a"])]), undefined, NOW);
  const row = listed(["a", "x"]);
  row.findings[1].baselined = true;
  const out = applyBaseline(report([row]), b, NOW);
  assert.equal(out.ok, false);
  assert.deepEqual(marks(out.results[0]), [true, false]);
  assert.equal("baselined" in out.results[0].findings[1], false);
});

test("an expired entry accepts and marks nothing, even with fewer findings", () => {
  const b = baselineFromReport(report([listed(["a", "b"])]), undefined, NOW);
  b.entries[0].expires = "2026-10-21";
  const out = applyBaseline(report([listed(["a"])]), b, NOW);
  assert.equal(out.ok, false);
  assert.equal(out.results[0].status, "fail");
  assert.equal(out.results[0].message, "1 records: a");
  assert.deepEqual(marks(out.results[0]), [false]);
  assert.equal(out.results[1].name, BASELINE_ROW);
});

test("writeBaseline and readBaseline keep duplicates and findingsTruncated", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "b.json");
    const b = baselineFromReport(
      report([listed(["a", "a", "b"], { findingsTruncated: 3 })]),
      undefined,
      NOW,
    );
    assert.equal(b.entries[0].findings.length, 3);
    assert.equal(new Set(b.entries[0].findings).size, 2);
    writeBaseline(path, b);
    const back = readBaseline(path);
    assert.deepEqual(back, b);
    assert.equal(back.entries[0].findingsTruncated, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a check cannot mark its own findings baselined", () => {
  const finding = makeFinding("c", "k", "m", { table: "t", sysId: "s" });
  const { findings } = sanitizeFindings(
    "c",
    [{ ...finding, baselined: true }],
    0,
  );
  assert.deepEqual(findings, [finding]);
  assert.equal("baselined" in findings[0], false);
});

test("applyBaseline marks an accepted row kind baseline", () => {
  const out = applyBaseline(
    report([{ name: "table-crud-acl", status: "fail", message: ACL_MSG }]),
    baseline([{ check: "table-crud-acl", status: "fail", message: ACL_MSG }]),
    NOW,
  );
  assert.equal(out.results[0].status, "warn");
  assert.equal(out.results[0].kind, "baseline");
});

test("applyFailOn warn: a changed baselined warn still counts", () => {
  const r = applyBaseline(
    report([{ name: "b", status: "warn", message: "advisory, now 2" }]),
    baseline([{ check: "b", status: "warn", message: "advisory" }]),
    NOW,
  );
  assert.equal(r.ok, true);
  assert.equal(r.results[0].status, "warn");
  assert.equal(applyFailOn(r, "warn").ok, false);
});

test("applyFailOn warn: a check message that looks baselined is not exempt", () => {
  const r = report([
    { name: "b", status: "warn", message: "Baselined (x until y): spoof" },
  ]);
  assert.equal(applyFailOn(r, "warn").ok, false);
});

test("applyBaseline ignores an expired entry and appends a baseline warn row", () => {
  const out = applyBaseline(
    report([{ name: "table-crud-acl", status: "fail", message: ACL_MSG }]),
    baseline([
      {
        check: "table-crud-acl",
        status: "fail",
        message: ACL_MSG,
        expires: "2026-10-21",
      },
    ]),
    NOW,
  );
  assert.equal(out.ok, false);
  assert.deepEqual(out.summary, { pass: 0, warn: 1, fail: 1, error: 0 });
  assert.equal(out.results[0].status, "fail");
  assert.equal(out.results[0].message, ACL_MSG);
  assert.deepEqual(out.results[1], {
    name: BASELINE_ROW,
    status: "warn",
    kind: "baseline",
    message:
      "Baseline entry for table-crud-acl expired on 2026-10-21; the finding fails again next run if still present.",
  });
});

test("a date-only expires is valid through the end of that day", () => {
  const entry = {
    check: "x",
    status: "fail",
    message: "m",
    expires: "2026-10-22",
  };
  const r = report([{ name: "x", status: "fail", message: "m" }]);
  assert.equal(applyBaseline(r, baseline([entry]), NOW).ok, true);
  const nextDay = new Date("2026-10-23T00:00:00Z");
  assert.equal(applyBaseline(r, baseline([entry]), nextDay).ok, false);
  // A full timestamp expires at that instant.
  const ts = { ...entry, expires: "2026-10-22T11:00:00Z" };
  assert.equal(applyBaseline(r, baseline([ts]), NOW).ok, false);
});

test("applyBaseline ignores unmatched entries and status mismatches", () => {
  const r = report([{ name: "a", status: "fail", message: "m" }]);
  const out = applyBaseline(
    r,
    baseline([
      { check: "skipped-check", status: "fail", message: "m" },
      { check: "a", status: "warn", message: "m" },
    ]),
    NOW,
  );
  assert.equal(out.ok, false);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].message, "m");
});

test("baselineFromReport records non-pass rows only", () => {
  const b = baselineFromReport(
    report([
      { name: "a", status: "pass", message: "fine" },
      { name: "b", status: "warn", message: "meh" },
      { name: "c", status: "fail", message: "bad" },
    ]),
    "dev",
    NOW,
  );
  assert.deepEqual(b, {
    version: 1,
    generatedAt: NOW.toISOString(),
    instance: "dev",
    entries: [
      { check: "b", status: "warn", message: "meh", reason: "" },
      { check: "c", status: "fail", message: "bad", reason: "" },
    ],
  });
  const single = baselineFromReport(report([]), undefined, NOW);
  assert.equal("instance" in single, false);
  assert.deepEqual(single.entries, []);
});

test("baselinePath picks the shared or per-instance file", () => {
  assert.equal(
    baselinePath("/repo"),
    resolve("/repo", ".preflight", "baseline.json"),
  );
  assert.equal(
    baselinePath("/repo", "dev"),
    resolve("/repo", ".preflight", "baseline.dev.json"),
  );
});

test("writeBaseline round-trips and refuses to overwrite without force", () => {
  const dir = tempDir();
  try {
    const path = join(dir, ".preflight", "baseline.json");
    const b = {
      version: 1,
      generatedAt: "2026-10-22T00:00:00Z",
      instance: "dev",
      entries: [
        {
          check: "a",
          status: "fail",
          message: "m",
          reason: "r",
          expires: "2027-01-31",
        },
      ],
    };
    writeBaseline(path, b);
    assert.deepEqual(readBaseline(path), b);
    assert.throws(
      () => writeBaseline(path, b, {}),
      (err) => err instanceof UsageError && /--force/.test(err.message),
    );
    writeBaseline(path, { ...b, entries: [] }, { force: true });
    assert.deepEqual(readBaseline(path).entries, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeBaseline --force writes atomically: keeps 0600, never writes through a symlink (CLI-19)", () => {
  const dir = tempDir();
  try {
    const b = { version: 1, generatedAt: "2026-10-22T00:00:00Z", entries: [] };
    const path = join(dir, "baseline.json");
    writeFileSync(path, "{}\n");
    chmodSync(path, 0o600);
    writeBaseline(path, b, { force: true });
    assert.deepEqual(readBaseline(path), b);
    assertMode(path, 0o600);

    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "untouched\n");
    const linked = join(dir, "linked.json");
    symlinkSync(victim, linked);
    writeBaseline(linked, b, { force: true });
    assert.equal(readFileSync(victim, "utf8"), "untouched\n");
    assert.ok(lstatSync(linked).isFile());
    assert.deepEqual(readBaseline(linked), b);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readBaseline rejects each malformed shape with UsageError", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "b.json");
    const entry = { check: "a", status: "fail", message: "m" };
    const cases = [
      ["not json", /not valid JSON/],
      [[], /must be a JSON object/],
      [{ version: 2, generatedAt: "x", entries: [] }, /"version": 1/],
      [{ version: 1, entries: [] }, /generatedAt/],
      [{ version: 1, generatedAt: "x", instance: 5, entries: [] }, /instance/],
      [{ version: 1, generatedAt: "x", url: 5, entries: [] }, /"url"/],
      [{ version: 1, generatedAt: "x", entries: {} }, /"entries" array/],
      [{ version: 1, generatedAt: "x", entries: [null] }, /entries\[0\]/],
      [baseline([entry, { ...entry, check: "" }]), /entries\[1\].*check/],
      [baseline([{ ...entry, status: "pass" }]), /entries\[0\].*status/],
      [baseline([{ ...entry, message: 1 }]), /entries\[0\].*message/],
      [baseline([{ ...entry, findings: "f1" }]), /entries\[0\].*findings/],
      [baseline([{ ...entry, findings: [1] }]), /entries\[0\].*findings/],
      [
        baseline([{ ...entry, findingsTruncated: "1" }]),
        /entries\[0\].*findingsTruncated/,
      ],
      [
        baseline([{ ...entry, findingsTruncated: -1 }]),
        /entries\[0\].*findingsTruncated/,
      ],
      [
        baseline([{ ...entry, findingsTruncated: 1.5 }]),
        /entries\[0\].*findingsTruncated/,
      ],
      [baseline([{ ...entry, reason: 1 }]), /entries\[0\].*reason/],
      [baseline([{ ...entry, expires: "soon" }]), /entries\[0\].*expires/],
      [baseline([{ ...entry, expires: 20270131 }]), /entries\[0\].*expires/],
      [baseline([{ ...entry, expires: "2027-13-45" }]), /expires/],
    ];
    for (const [content, pattern] of cases) {
      writeFileSync(
        path,
        typeof content === "string" ? content : JSON.stringify(content),
      );
      assert.throws(
        () => readBaseline(path),
        (err) => err instanceof UsageError && pattern.test(err.message),
        `expected ${pattern} for ${JSON.stringify(content)}`,
      );
    }
    assert.throws(
      () => readBaseline(join(dir, "missing.json")),
      (err) => err instanceof UsageError && /not found/.test(err.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- CLI ---------------------------------------------------------------------

test("CLI: --baseline with a missing file exits 2 naming the path", () => {
  const dir = tempDir();
  try {
    const res = runCli(["run", "--baseline=missing.json"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /missing\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: --baseline together with --write-baseline exits 2", () => {
  const res = runCli(["run", "--baseline", "--write-baseline"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /choose one/);
});

test("CLI: run --help lists the baseline flags", () => {
  const res = runCli(["run", "--help"]);
  assert.equal(res.status, 0);
  for (const flag of ["--baseline", "--write-baseline", "--force"]) {
    assert.ok(res.stdout.includes(flag), flag);
  }
});

test("CLI: --write-baseline then --baseline turns a known fail into a pass", () => {
  const dir = tempDir();
  try {
    // instance-url-configured fails offline when no instance is given.
    const only = ["--only", "instance-url-configured"];
    const first = runCli(["run", ...only, "--write-baseline"], { cwd: dir });
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /Wrote baseline with 1 entry/);
    const path = join(dir, ".preflight", "baseline.json");
    assert.equal(
      readBaseline(path).entries[0].check,
      "instance-url-configured",
    );

    const again = runCli(["run", ...only, "--write-baseline"], { cwd: dir });
    assert.equal(again.status, 2);
    assert.match(again.stderr, /already exists/);
    const forced = runCli(["run", ...only, "--write-baseline", "--force"], {
      cwd: dir,
    });
    assert.equal(forced.status, 1);

    const applied = runCli(["run", ...only, "--baseline", "--json"], {
      cwd: dir,
    });
    assert.equal(applied.status, 0, applied.stderr);
    const out = reportOf(applied.stdout);
    assert.equal(out.ok, true);
    assert.match(
      out.results[0].message,
      /^Baselined \(accepted until revoked\)/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: a baselined finding whose message changed fails the run again", () => {
  const dir = tempDir();
  try {
    const only = ["--only", "instance-url-configured"];
    const first = runCli(["run", ...only, "--write-baseline"], { cwd: dir });
    assert.equal(first.status, 1, first.stderr);
    const path = join(dir, ".preflight", "baseline.json");
    const b = JSON.parse(readFileSync(path, "utf8"));
    b.entries[0].message = "an older message";
    writeFileSync(path, JSON.stringify(b), "utf8");

    const applied = runCli(["run", ...only, "--baseline", "--json"], {
      cwd: dir,
    });
    assert.equal(applied.status, 1, applied.stderr);
    const out = reportOf(applied.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.results[0].status, "fail");
    assert.match(out.results[0].message, /^Baseline does not match/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: config baseline key enables the file; flag path wins; bad type exits 2", () => {
  const dir = tempDir();
  try {
    const only = ["--only", "instance-url-configured"];
    mkdirSync(join(dir, "alt"));
    const alt = join(dir, "alt", "accepted.json");
    assert.equal(
      runCli(["run", ...only, "--write-baseline=alt/accepted.json"], {
        cwd: dir,
      }).status,
      1,
    );
    assert.ok(existsSync(alt));

    writeFileSync(
      join(dir, "preflight.config.json"),
      JSON.stringify({ baseline: "alt/accepted.json" }),
    );
    assert.equal(runCli(["run", ...only], { cwd: dir }).status, 0);

    // The flag outranks the config key: the default file does not exist.
    const flagWins = runCli(["run", ...only, "--baseline"], { cwd: dir });
    assert.equal(flagWins.status, 2);
    assert.match(flagWins.stderr, /baseline\.json/);

    writeFileSync(
      join(dir, "preflight.config.json"),
      JSON.stringify({ baseline: 5 }),
    );
    const bad = runCli(["run", ...only], { cwd: dir });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Config baseline must be/);

    writeFileSync(
      join(dir, "preflight.config.json"),
      JSON.stringify({ baseline: false }),
    );
    assert.equal(runCli(["run", ...only], { cwd: dir }).status, 1);
    assert.match(readFileSync(alt, "utf8"), /instance-url-configured/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: per-instance baseline file is preferred, with a shared fallback", () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, ".preflight"));
    writeFileSync(
      join(dir, ".preflight", "instances.json"),
      JSON.stringify({
        instances: { dev: { url: "https://dev1.service-now.com" } },
      }),
    );
    // Only file resolution is asserted here: each case stops at the baseline
    // usage error before any network call is made.
    const only = ["--only", "instance-url-configured"];
    const shared = runCli(["run", "dev", ...only, "--baseline"], {
      cwd: dir,
    });
    assert.equal(shared.status, 2);
    assert.match(shared.stderr, /baseline\.json/);

    writeFileSync(
      join(dir, ".preflight", "baseline.dev.json"),
      JSON.stringify({ version: 1, generatedAt: "x", entries: "bad" }),
    );
    const own = runCli(["run", "dev", ...only, "--baseline"], { cwd: dir });
    assert.equal(own.status, 2);
    assert.match(own.stderr, /baseline\.dev\.json/);

    const wrote = runCli(["run", "dev", ...only, "--write-baseline"], {
      cwd: dir,
    });
    assert.equal(wrote.status, 2);
    assert.match(wrote.stderr, /baseline\.dev\.json already exists/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: baseline flags are refused outside run and with --all + a path", () => {
  const drift = runCli(["drift", "dev", "prod", "--baseline"]);
  assert.equal(drift.status, 2);
  assert.match(drift.stderr, /run only/);
  const all = runCli(["run", "--all", "--write-baseline=x.json"]);
  assert.equal(all.status, 2);
  assert.match(all.stderr, /--all/);
  const empty = runCli(["run", "--baseline="]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /needs a path/);
});

test("applyFailOn warn: an unaccepted warn row makes the report not ok", () => {
  const r = report([
    { name: "a", status: "pass", message: "ok" },
    { name: "b", status: "warn", message: "advisory" },
  ]);
  const out = applyFailOn(r, "warn");
  assert.equal(out.ok, false);
  assert.deepEqual(out.results, r.results);
  assert.deepEqual(out.summary, r.summary);
  assert.equal(applyFailOn(r, "fail"), r);
});

test("applyFailOn warn: baselined rows and expiry notes do not count", () => {
  const r = applyBaseline(
    report([{ name: "table-crud-acl", status: "fail", message: ACL_MSG }]),
    baseline([
      {
        check: "table-crud-acl",
        status: "fail",
        message: ACL_MSG,
        reason: "legacy",
        expires: "2027-01-01",
      },
      {
        check: "gone",
        status: "warn",
        message: "old",
        reason: "x",
        expires: "2026-01-01",
      },
    ]),
    NOW,
  );
  assert.equal(r.summary.warn, 2);
  assert.equal(applyFailOn(r, "warn").ok, true);
});

test("applyFailOn warn leaves a failing report as it is", () => {
  const r = report([{ name: "a", status: "fail", message: "bad" }]);
  assert.equal(applyFailOn(r, "warn"), r);
});

test("applyBaseline fails closed on an unrecognised status (RR-8)", () => {
  const r = {
    ok: true,
    results: [
      { name: "connectivity-auth", status: "pass", message: "ok" },
      { name: "table-crud-acl", status: "bogus", message: ACL_MSG },
    ],
    summary: { pass: 1, warn: 0, fail: 0, error: 0 },
  };
  const out = applyBaseline(r, baseline([]), NOW);
  assert.equal(out.ok, false);
  assert.deepEqual(out.summary, { pass: 1, warn: 0, fail: 1, error: 0 });
  assert.equal(out.results[1].status, "fail");
  assert.match(out.results[1].message, /unrecognised status "bogus"/);
});

test("assertBaselineTarget refuses a baseline of another instance (RR-50)", () => {
  const b = {
    ...baseline([]),
    instance: "dev",
    url: "https://a.service-now.com",
  };
  const usage = (re) => (err) =>
    err instanceof UsageError && re.test(err.message);
  assert.throws(
    () => assertBaselineTarget(b, { instance: "prod" }, "x.json"),
    usage(/Baseline x\.json was recorded for instance "dev", not "prod"/),
  );
  assert.throws(
    () => assertBaselineTarget(b, { url: "https://b.service-now.com" }),
    usage(/recorded against https:\/\/a\.service-now\.com, not https:\/\/b/),
  );
  // Same origin despite case, a trailing slash or a path.
  assert.doesNotThrow(() =>
    assertBaselineTarget(b, {
      instance: "dev",
      url: "HTTPS://A.service-now.com/now/nav/ui",
    }),
  );
  // A side without the field is not compared.
  assert.doesNotThrow(() =>
    assertBaselineTarget(baseline([]), {
      instance: "x",
      url: "https://b.example",
    }),
  );
  assert.doesNotThrow(() => assertBaselineTarget(b, {}));
});

test("applyBaseline with a target throws before demoting (RR-50)", () => {
  const r = report([{ name: "acl", status: "fail", message: ACL_MSG }]);
  const b = {
    ...baseline([{ check: "acl", status: "fail", message: ACL_MSG }]),
    url: "https://a.service-now.com",
  };
  assert.throws(
    () => applyBaseline(r, b, NOW, { url: "https://b.service-now.com" }),
    UsageError,
  );
  const same = applyBaseline(r, b, NOW, { url: "https://a.service-now.com/" });
  assert.equal(same.results[0].status, "warn");
});

test("baselineFromReport records the instance origin and readBaseline keeps it (RR-50)", () => {
  const r = report([{ name: "acl", status: "fail", message: ACL_MSG }]);
  assert.equal(
    baselineFromReport(r, undefined, NOW, "https://A.service-now.com/x").url,
    "https://a.service-now.com",
  );
  assert.equal("url" in baselineFromReport(r, undefined, NOW), false);
  assert.equal("url" in baselineFromReport(r, undefined, NOW, "  "), false);
  const dir = tempDir();
  try {
    const path = join(dir, "b.json");
    writeFileSync(
      path,
      JSON.stringify({ ...baseline([]), url: "https://a.service-now.com" }),
    );
    assert.equal(readBaseline(path).url, "https://a.service-now.com");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: a baseline recorded against another instance URL exits 2 (RR-50)", () => {
  const dir = tempDir();
  try {
    const only = ["--only", "update-set-state"];
    const a = ["--instance", "https://a.service-now.com"];
    const first = runCli(["run", ...a, ...only, "--write-baseline"], {
      cwd: dir,
    });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(
      readBaseline(join(dir, ".preflight", "baseline.json")).url,
      "https://a.service-now.com",
    );
    const same = runCli(["run", ...a, ...only, "--baseline"], { cwd: dir });
    assert.equal(same.status, 0, same.stderr);
    const other = runCli(
      ["run", "--instance", "https://b.service-now.com", ...only, "--baseline"],
      { cwd: dir },
    );
    assert.equal(other.status, 2);
    assert.match(
      other.stderr,
      /recorded against https:\/\/a\.service-now\.com/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: --write-baseline keeps --fail-on warn (RR-50)", () => {
  const dir = tempDir();
  try {
    const args = [
      "run",
      "--instance",
      "https://a.service-now.com",
      "--only",
      "update-set-state",
      "--fail-on",
      "warn",
    ];
    const plain = runCli(args, { cwd: dir });
    assert.equal(plain.status, 1, plain.stderr);
    const wrote = runCli([...args, "--write-baseline"], { cwd: dir });
    assert.equal(wrote.status, 1, wrote.stderr);
    assert.match(wrote.stderr, /Wrote baseline with 1 entry/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a finding accepted as a warning is not accepted once it fails", () => {
  const row = (status) => ({
    name: "deprecated-apis",
    status: "fail",
    message: "2 hits",
    findings: [
      makeFinding("deprecated-apis", "java", "a", { sysId: "a" }),
      makeFinding("deprecated-apis", "family", "b", { sysId: "b" }, status),
    ],
  });
  const b = baselineFromReport(report([row("warn")]), undefined, NOW);
  const same = applyBaseline(report([row("warn")]), b, NOW);
  assert.equal(same.results[0].kind, "baseline");
  const worse = applyBaseline(report([row("fail")]), b, NOW);
  assert.equal(worse.results[0].status, "fail");
  assert.match(worse.results[0].message, /1 new finding\(s\)/);
  assert.deepEqual(
    worse.results[0].findings.map((f) => f.baselined === true),
    [true, false],
  );
});

test("a row that fails for another reason is not accepted on its findings alone", () => {
  const found = (message) => ({
    name: "secret-in-scripts",
    status: "fail",
    message,
    findings: [makeFinding("secret-in-scripts", "k", "x", { sysId: "x" })],
  });
  const b = baselineFromReport(
    report([found("1 hard-coded secret(s) in 1 artifact(s): X (script:1)")]),
    undefined,
    NOW,
  );
  // The same finding, but the verdict is now about a read that was trimmed.
  for (const message of [
    'Cannot fully scan scripts in scope "x" — the read of sys_script.script was security-trimmed. (Found so far: 1 hard-coded secret(s) in 1 artifact(s): X (script:1).)',
    "1 hard-coded secret(s) in 1 artifact(s): X (script:1) (Not confirmed: sys_script.script returned no rows and no count.)",
  ]) {
    const out = applyBaseline(report([found(message)]), b, NOW);
    assert.equal(out.results[0].status, "fail", message);
    assert.equal(out.ok, false);
    assert.match(out.results[0].message, /^Baseline does not match/);
  }
  // A changed count alone is the same verdict.
  const fewer = applyBaseline(
    report([found("1 hard-coded secret(s) in 1 artifact(s): X (script:9)")]),
    b,
    NOW,
  );
  assert.equal(fewer.results[0].kind, "baseline");
});

test("an entry written by 1.0.0-rc.2 (bare unique ids) keeps its rule", () => {
  const f = (n, status) =>
    makeFinding("deprecated-apis", "k", n, { sysId: n }, status);
  const row = (message, findings) => ({
    name: "deprecated-apis",
    status: "fail",
    message,
    findings,
  });
  const twice = [f("a"), f("a"), f("b", "warn")];
  const entry = {
    check: "deprecated-apis",
    status: "fail",
    message: "3 hits",
    findings: [twice[0].id, twice[2].id],
  };
  const same = applyBaseline(
    report([row("3 hits", twice)]),
    baseline([entry]),
    NOW,
  );
  assert.equal(same.results[0].kind, "baseline", same.results[0].message);
  // Its rule compares the message too, so a fixed finding still needs a re-record.
  const fixed = applyBaseline(
    report([row("2 hits", twice.slice(1))]),
    baseline([entry]),
    NOW,
  );
  assert.equal(fixed.results[0].status, "fail");
  assert.doesNotMatch(fixed.results[0].message, /new finding/);
  // A baseline written now says which rule it follows.
  const written = baselineFromReport(
    report([row("3 hits", twice)]),
    undefined,
    NOW,
  );
  assert.equal(written.entries[0].findingsFormat, 2);
});
