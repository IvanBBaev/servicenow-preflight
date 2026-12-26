import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DiffReportError,
  diffReports,
  instanceMismatch,
  parseDiffSide,
} from "../build/diff-report.js";
import { findingId } from "../build/findings.js";

/** A finding of `check` on record `n` (the id depends on check, kind, record). */
function finding(check, n, extra = {}) {
  const location = { table: "sys_script", sysId: `id${String(n)}` };
  return {
    id: findingId(check, "k", location),
    kind: "k",
    message: `finding ${String(n)}`,
    location,
    ...extra,
  };
}

function row(name, status, findings, extra = {}) {
  return {
    name,
    status,
    message: `${name} ${status}`,
    ...(findings ? { findings } : {}),
    ...extra,
  };
}

function report(results, extra = {}) {
  return { results, ...extra };
}

function check(diff, name) {
  const found = diff.checks.find((c) => c.name === name);
  assert.ok(found, `no check ${name}`);
  return found;
}

const messages = (list) => list.map((f) => f.message);

test("classifies findings as new, fixed and unchanged by id", () => {
  const diff = diffReports(
    report([row("a", "fail", [finding("a", 1), finding("a", 2)])]),
    report([row("a", "fail", [finding("a", 2), finding("a", 3)])]),
  );
  const a = check(diff, "a");
  assert.deepEqual(messages(a.new), ["finding 3"]);
  assert.deepEqual(messages(a.fixed), ["finding 1"]);
  assert.deepEqual(messages(a.unchanged), ["finding 2"]);
  assert.deepEqual(a.unconfirmed, []);
  assert.equal(a.statusChanged, false);
  assert.deepEqual(diff.totals, {
    new: 1,
    fixed: 1,
    unchanged: 1,
    worsened: 0,
    unconfirmed: 0,
    checks: 1,
    statusChanged: 0,
    notRun: 0,
    added: 0,
    incomplete: 0,
  });
  assert.deepEqual(diff.gate, {
    fail: true,
    newFailing: 1,
    worsened: 0,
    unconfirmed: [],
    incomplete: [],
    becameError: [],
  });
});

test("matches as a multiset: the same id twice is two findings", () => {
  const f = finding("a", 1);
  const more = diffReports(
    report([row("a", "warn", [f])]),
    report([row("a", "warn", [f, f, f])]),
  );
  assert.equal(check(more, "a").unchanged.length, 1);
  assert.equal(check(more, "a").new.length, 2);
  const fewer = diffReports(
    report([row("a", "warn", [f, f, f])]),
    report([row("a", "warn", [f])]),
  );
  assert.equal(check(fewer, "a").unchanged.length, 1);
  assert.equal(check(fewer, "a").fixed.length, 2);
});

test("a non-pass row without findings stands for one implicit row finding", () => {
  const diff = diffReports(
    report([row("a", "fail"), row("b", "pass"), row("c", "warn")]),
    report([row("a", "fail"), row("b", "warn"), row("c", "pass")]),
  );
  const a = check(diff, "a");
  assert.equal(a.unchanged.length, 1);
  assert.equal(a.unchanged[0].kind, "row");
  assert.equal(a.unchanged[0].id, findingId("a", "row", { logicalId: "row" }));
  assert.equal(check(diff, "b").new.length, 1);
  assert.equal(check(diff, "b").new[0].status, "warn");
  assert.equal(check(diff, "c").fixed.length, 1);
  assert.equal(diff.gate.fail, false);
});

test("findings of a pass row are not findings", () => {
  const diff = diffReports(
    report([row("a", "pass", [finding("a", 1)])]),
    report([row("a", "pass", [finding("a", 2)])]),
  );
  const a = check(diff, "a");
  assert.deepEqual([a.new, a.fixed, a.unchanged], [[], [], []]);
});

test("reports a row status change", () => {
  const diff = diffReports(
    report([row("a", "pass"), row("b", "fail", [finding("b", 1)])]),
    report([row("a", "fail"), row("b", "warn", [finding("b", 1)])]),
  );
  assert.equal(check(diff, "a").statusChanged, true);
  assert.equal(check(diff, "a").oldStatus, "pass");
  assert.equal(check(diff, "a").newStatus, "fail");
  assert.equal(check(diff, "b").statusChanged, true);
  assert.equal(check(diff, "b").unchanged[0].status, "warn");
  assert.equal(diff.totals.statusChanged, 2);
});

test("a check that did not run in the new report is not run, never fixed", () => {
  const diff = diffReports(
    report([row("a", "fail", [finding("a", 1), finding("a", 2)])]),
    report([row("b", "pass")]),
  );
  const a = check(diff, "a");
  assert.equal(a.oldStatus, "fail");
  assert.equal(a.newStatus, undefined);
  assert.deepEqual(a.fixed, []);
  assert.equal(a.unconfirmed.length, 2);
  assert.equal(a.unconfirmedReason, "not-run");
  assert.equal(diff.totals.fixed, 0);
  assert.equal(diff.totals.unconfirmed, 2);
  assert.equal(diff.totals.notRun, 1);
  // A failing finding nobody looked at again is not a pass.
  assert.deepEqual(diff.gate.unconfirmed, ["a"]);
  assert.equal(diff.gate.fail, true);
  const b = check(diff, "b");
  assert.equal(b.oldStatus, undefined);
  assert.equal(diff.totals.added, 1);
});

test("a check only in the new report: its findings are new", () => {
  const diff = diffReports(
    report([]),
    report([row("a", "fail", [finding("a", 1)])]),
  );
  assert.equal(check(diff, "a").new.length, 1);
  assert.equal(diff.gate.newFailing, 1);
});

test("truncated findings in the new report: incomplete, nothing counts as fixed", () => {
  const diff = diffReports(
    report([row("a", "fail", [finding("a", 1), finding("a", 2)])]),
    report([row("a", "fail", [finding("a", 2)], { findingsTruncated: 7 })]),
  );
  const a = check(diff, "a");
  assert.deepEqual(a.incomplete, ["new-truncated"]);
  assert.deepEqual(a.fixed, []);
  assert.deepEqual(messages(a.unconfirmed), ["finding 1"]);
  assert.equal(a.unconfirmedReason, "truncated");
  assert.deepEqual(diff.gate.incomplete, ["a"]);
  assert.equal(diff.gate.fail, true);
  assert.equal(diff.totals.incomplete, 1);
});

test("truncated findings in the old report: incomplete even with no new finding", () => {
  const diff = diffReports(
    report([row("a", "warn", [finding("a", 1)], { findingsTruncated: 1 })]),
    report([row("a", "warn", [finding("a", 1)])]),
  );
  const a = check(diff, "a");
  assert.deepEqual(a.incomplete, ["old-truncated"]);
  assert.deepEqual(a.new, []);
  assert.equal(diff.gate.newFailing, 0);
  assert.equal(diff.gate.fail, true);
});

test("a new error row verified nothing: old findings are unconfirmed", () => {
  const diff = diffReports(
    report([row("a", "fail", [finding("a", 1)]), row("b", "error")]),
    report([row("a", "error"), row("b", "error")]),
  );
  const a = check(diff, "a");
  assert.deepEqual(a.fixed, []);
  assert.equal(a.unconfirmed.length, 1);
  assert.equal(a.unconfirmedReason, "error");
  assert.equal(a.new.length, 1);
  assert.equal(a.new[0].status, "error");
  assert.deepEqual(diff.gate.becameError, ["a"]);
  assert.equal(check(diff, "b").unchanged.length, 1);
});

test("an error row on both sides alone does not fail the gate", () => {
  const diff = diffReports(
    report([row("b", "error")]),
    report([row("b", "error")]),
  );
  assert.equal(diff.gate.fail, false);
});

test("a new row that examined nothing does not fix the old findings", () => {
  const diff = diffReports(
    report([row("a", "fail", [finding("a", 1)])]),
    report([
      row("a", "pass", undefined, {
        examined: false,
        skipReason: "notApplicable",
      }),
    ]),
  );
  const a = check(diff, "a");
  assert.deepEqual(a.fixed, []);
  assert.equal(a.unconfirmed.length, 1);
  assert.equal(a.unconfirmedReason, "not-examined");
  assert.equal(diff.gate.fail, true);
});

test("a finding's own status decides the gate, else the row's", () => {
  const warnOnly = diffReports(
    report([row("a", "pass")]),
    report([row("a", "fail", [finding("a", 1, { status: "warn" })])]),
  );
  assert.equal(check(warnOnly, "a").new[0].status, "warn");
  assert.equal(warnOnly.gate.newFailing, 0);
  assert.equal(warnOnly.gate.fail, false);
  const failing = diffReports(
    report([row("a", "pass")]),
    report([row("a", "warn", [finding("a", 1, { status: "fail" })])]),
  );
  assert.equal(failing.gate.newFailing, 1);
  const inherited = diffReports(
    report([row("a", "pass")]),
    report([row("a", "fail", [finding("a", 1)])]),
  );
  assert.equal(check(inherited, "a").new[0].status, "fail");
  assert.equal(inherited.gate.fail, true);
});

test("baselined is kept on findings", () => {
  const diff = diffReports(
    report([row("a", "warn", [finding("a", 1, { baselined: true })])]),
    report([
      row("a", "warn", [
        finding("a", 1, { baselined: true }),
        finding("a", 2, { baselined: true }),
      ]),
    ]),
  );
  const a = check(diff, "a");
  assert.equal(a.unchanged[0].baselined, true);
  assert.equal(a.new.length, 1);
});

test("rows of one name are compared as one check", () => {
  const diff = diffReports(
    report([row("baseline", "warn"), row("baseline", "warn")]),
    report([row("baseline", "warn")]),
  );
  const b = check(diff, "baseline");
  assert.equal(b.unchanged.length, 1);
  assert.equal(b.fixed.length, 1);
  assert.equal(diff.checks.length, 1);
});

test("checks come in the new report's order, then the old-only ones", () => {
  const diff = diffReports(
    report([row("z", "pass"), row("a", "pass"), row("b", "pass")]),
    report([row("b", "pass"), row("a", "pass"), row("n", "pass")]),
  );
  assert.deepEqual(
    diff.checks.map((c) => c.name),
    ["b", "a", "n", "z"],
  );
});

// --- reading a saved report ------------------------------------------------

function envelope(results, { run = {}, report: extra = {}, top = {} } = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    tool: { name: "holdshort", version: "1.2.3" },
    generatedAt: "2026-01-02T03:04:05.000Z",
    ok: false,
    ...top,
    runs: [
      {
        instance: "dev",
        url: "https://dev.example.com",
        ...run,
        report: { ok: false, results, summary: {}, ...extra },
      },
    ],
  });
}

test("parseDiffSide takes the identity, the rows and the partial marker", () => {
  const side = parseDiffSide(
    envelope([row("a", "fail", [finding("a", 1)])], {
      report: { partial: true, partialReasons: ["rerun-failed", "bogus"] },
    }),
  );
  assert.equal(side.toolVersion, "1.2.3");
  assert.equal(side.generatedAt, "2026-01-02T03:04:05.000Z");
  assert.equal(side.instance, "dev");
  assert.equal(side.url, "https://dev.example.com");
  assert.equal(side.partial, true);
  assert.deepEqual(side.partialReasons, ["rerun-failed"]);
  assert.equal(side.results.length, 1);
  assert.equal(side.results[0].findings.length, 1);
});

test("parseDiffSide strips terminal controls from report text", () => {
  const side = parseDiffSide(
    envelope([
      {
        name: "a",
        status: "fail",
        message: "bad\u001b[31m row\nline",
        findings: [
          {
            ...finding("a", 1),
            message: "\u001b]0;title\u0007hit",
            location: { table: "t", sysId: "s", recordName: "n\u001b[2Jx" },
          },
        ],
      },
    ]),
  );
  const [r] = side.results;
  assert.equal(r.message, "bad row line");
  assert.equal(r.findings[0].message, "hit");
  assert.equal(r.findings[0].location.recordName, "nx");
});

test("parseDiffSide refuses what is not a v1 report or has a malformed row", () => {
  const bad = [
    "not json",
    JSON.stringify({ schemaVersion: 2, tool: { name: "holdshort" }, runs: [] }),
    JSON.stringify({ schemaVersion: 1, tool: { name: "other" }, runs: [{}] }),
    envelope([{ name: "a", status: "nope", message: "m" }]),
    envelope([{ name: "a", status: "fail" }]),
    envelope([{ name: "a", status: "fail", message: "m", findings: "x" }]),
    envelope([{ name: "a", status: "fail", message: "m", findings: [{}] }]),
    envelope([
      {
        name: "a",
        status: "fail",
        message: "m",
        findings: [{ id: "nope", kind: "k", message: "m" }],
      },
    ]),
    envelope([
      {
        name: "a",
        status: "fail",
        message: "m",
        findings: [{ ...finding("a", 1), status: "bogus" }],
      },
    ]),
    envelope([row("a", "fail", undefined, { findingsTruncated: -1 })]),
    envelope([row("a", "fail", undefined, { findingsTruncated: "3" })]),
  ];
  for (const text of bad) {
    assert.throws(() => parseDiffSide(text), DiffReportError, text);
  }
});

test("parseDiffSide needs the instance name for a multi-run report", () => {
  const two = JSON.stringify({
    schemaVersion: 1,
    tool: { name: "holdshort", version: "1" },
    runs: [
      { instance: "dev", report: { results: [row("a", "pass")] } },
      { instance: "test", report: { results: [row("a", "fail")] } },
    ],
  });
  assert.throws(() => parseDiffSide(two), /--env/);
  assert.equal(parseDiffSide(two, "test").results[0].status, "fail");
});

test("instanceMismatch compares the recorded origins", () => {
  const side = (run) => parseDiffSide(envelope([], { run }));
  assert.equal(instanceMismatch(side({}), side({})), undefined);
  assert.match(
    instanceMismatch(side({}), side({ url: "https://prod.example.com" })),
    /different instances/,
  );
  // Only one side records a URL: the instance cannot be shown to be the same.
  assert.match(
    instanceMismatch(side({}), side({ url: undefined })),
    /records no instance URL/,
  );
  // Neither records a URL: the names decide, when both have one.
  assert.equal(
    instanceMismatch(side({ url: undefined }), side({ url: undefined })),
    undefined,
  );
  assert.match(
    instanceMismatch(
      side({ url: undefined }),
      side({ url: undefined, instance: "prod" }),
    ),
    /different instances/,
  );
});

test("a finding that was a warning and now fails is worsened, and gates", () => {
  const old = report([
    row("a", "fail", [finding("a", 1), finding("a", 2, { status: "warn" })]),
  ]);
  const next = report([row("a", "fail", [finding("a", 1), finding("a", 2)])]);
  const diff = diffReports(old, next);
  assert.equal(diff.totals.new, 0);
  assert.equal(diff.totals.unchanged, 2);
  assert.equal(diff.totals.worsened, 1);
  assert.deepEqual(
    check(diff, "a").unchanged.map((f) => f.was),
    [undefined, "warn"],
  );
  assert.equal(diff.gate.worsened, 1);
  assert.equal(diff.gate.fail, true);
  // The other way round is no regression.
  const back = diffReports(next, old);
  assert.equal(back.totals.worsened, 0);
  assert.equal(back.gate.fail, false);
});

test("a failing finding the new report cannot vouch for fails the gate", () => {
  const old = report([row("a", "fail", [finding("a", 1)])]);
  // The check was switched off, errored, examined nothing or was cut.
  const cases = [
    report([]),
    report([row("a", "error")]),
    report([row("a", "pass", undefined, { examined: false })]),
  ];
  for (const next of cases) {
    const diff = diffReports(old, next);
    assert.deepEqual(diff.gate.unconfirmed, ["a"], JSON.stringify(next));
    assert.equal(diff.gate.fail, true);
  }
  // A warning that went the same way is no failure to lose.
  const warned = diffReports(
    report([row("a", "warn", [finding("a", 1)])]),
    report([]),
  );
  assert.deepEqual(warned.gate.unconfirmed, []);
  assert.equal(warned.gate.fail, false);
});
