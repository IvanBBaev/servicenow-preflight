/* eslint-disable no-control-regex -- the assertions look for control characters. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatGitLabCodeQuality,
  formatGitLabCodeQualityAll,
  withCodeQualityNote,
} from "../../build/report/gitlab.js";
import * as api from "../../build/api/report.js";
import {
  emptyFailedReport,
  goldenReport,
  greenReport,
  HOSTILE,
} from "../helpers/ci-report.js";

const AT = { path: "preflight.config.json", lines: { begin: 1 } };

test("gitlab golden: one issue per non-pass finding, row issues where needed", () => {
  const expected = [
    {
      description:
        "[dev] No create ACL on x_demo_task. — record: x_demo_task (sys_db_object/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)",
      check_name: "acl-coverage",
      fingerprint:
        "ac6654d1c7bb24eedc4f12302b5a836efef01fcff7d02064e6052cfe1b8ea6d8",
      severity: "blocker",
      location: AT,
    },
    {
      description:
        "[dev] Read ACL on x_demo_note has no role. — record: sys_security_acl/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.script:3",
      check_name: "acl-coverage",
      fingerprint:
        "69d57ff00713e0b3301e70766cc66d7c92e94c8b0f42e8f8a985888d93cf2ef3",
      severity: "minor",
      location: AT,
    },
    {
      description: "[dev] The update set is still in progress.",
      check_name: "update-set-state",
      fingerprint:
        "04c9a38c6370e9c0416af8ac7c81ebad53043a44e8463b95100a2af6450e700a",
      severity: "minor",
      location: AT,
    },
    {
      description: "[dev] Check timed out after 30000 ms.",
      check_name: "script-scan",
      fingerprint:
        "4953aeed22fc170427db8f1de1cc51bc3c2de71ca1b098b57ecdd236f927aa47",
      severity: "critical",
      location: AT,
    },
    {
      description:
        "[dev] x_other_table is outside the scope. — record: x_demo/x_other_table",
      check_name: "table-namespace",
      fingerprint:
        "e42fcbe967447cf36230adcc7cf5f1f5973c37e147526bbb5cc207dcbe871a94",
      severity: "blocker",
      location: AT,
    },
    {
      description:
        "[dev] 3 tables outside the scope. (2 more finding(s) not listed)",
      check_name: "table-namespace",
      fingerprint:
        "cdf445418e298d490f9ab63dc5691e7447f68700ee9298050345ab60eef5314f",
      severity: "blocker",
      location: AT,
    },
    {
      description: "[dev] Unknown verdict.",
      check_name: "odd-check",
      fingerprint:
        "0cc7a677a2121c9399fa12e58477e247d0b412bb021e04c19da77f3d0811f48b",
      severity: "blocker",
      location: AT,
    },
  ];
  assert.equal(
    formatGitLabCodeQuality(goldenReport(), "dev"),
    `${JSON.stringify(expected, null, 2)}\n`,
  );
});

test("gitlab: an all-pass report is an empty array, a failed empty one is not", () => {
  assert.equal(formatGitLabCodeQuality(greenReport()), "[]\n");
  const issues = JSON.parse(formatGitLabCodeQuality(emptyFailedReport()));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, "blocker");
  assert.match(issues[0].description, /run failed/);
});

test("gitlab: the anchor path is configurable and normalised", () => {
  const out = JSON.parse(
    formatGitLabCodeQuality(goldenReport(), undefined, {
      path: ".\\ci\\holdshort.json",
    }),
  );
  assert.ok(out.every((i) => i.location.path === "ci/holdshort.json"));
  for (const path of ["", "/etc/passwd", "C:\\x", "../outside", "a\nb"]) {
    assert.throws(
      () => formatGitLabCodeQuality(goldenReport(), undefined, { path }),
      TypeError,
    );
  }
});

test("gitlab: fingerprints are stable, unique and differ per instance", () => {
  const once = JSON.parse(formatGitLabCodeQuality(goldenReport(), "dev"));
  const twice = JSON.parse(formatGitLabCodeQuality(goldenReport(), "dev"));
  assert.deepEqual(
    once.map((i) => i.fingerprint),
    twice.map((i) => i.fingerprint),
  );
  // A row message that changes (a count) keeps the row's fingerprint.
  const changed = goldenReport();
  changed.results[2].message = "The update set changed.";
  assert.equal(
    JSON.parse(formatGitLabCodeQuality(changed, "dev"))[2].fingerprint,
    once[2].fingerprint,
  );
  const all = JSON.parse(
    formatGitLabCodeQualityAll([
      { name: "dev", report: goldenReport() },
      { name: "prod", report: goldenReport() },
    ]),
  );
  assert.equal(all.length, once.length * 2);
  assert.equal(new Set(all.map((i) => i.fingerprint)).size, all.length);
  assert.ok(
    all.slice(once.length).every((i) => i.description.startsWith("[prod] ")),
  );
  // Duplicate identities in a malformed report still get distinct prints.
  const dup = goldenReport();
  dup.results.push({ ...dup.results[2] });
  const dupIssues = JSON.parse(formatGitLabCodeQuality(dup));
  assert.equal(
    new Set(dupIssues.map((i) => i.fingerprint)).size,
    dupIssues.length,
  );
  assert.equal(api.formatGitLabCodeQualityAll, formatGitLabCodeQualityAll);
});

test("gitlab: a partial-run notice never takes the failure fingerprint", () => {
  const render = (report) => JSON.parse(formatGitLabCodeQuality(report, "dev"));
  const [failure] = render(emptyFailedReport());
  const [notice] = render({
    ...greenReport(),
    partial: true,
    partialReasons: ["rerun-failed"],
  });
  const [partial, blocker] = render({
    ...emptyFailedReport(),
    partial: true,
    partialReasons: ["max-requests"],
  });
  assert.equal(partial.severity, "minor");
  assert.equal(blocker.severity, "blocker");
  assert.notEqual(failure.fingerprint, notice.fingerprint);
  assert.equal(partial.fingerprint, notice.fingerprint);
  assert.equal(blocker.fingerprint, failure.fingerprint);
});

test("gitlab: --fail-on warn makes a gating warn a blocker", () => {
  const issues = JSON.parse(
    formatGitLabCodeQuality(goldenReport(), undefined, { failOn: "warn" }),
  );
  assert.ok(issues.every((i) => i.severity !== "minor"));
});

test("gitlab injection: hostile text stays one neutral JSON string", () => {
  const report = {
    ok: false,
    results: [
      {
        name: `chk${HOSTILE}`,
        status: "fail",
        message: HOSTILE,
        findings: [
          {
            id: "f1:00000000000000ff",
            kind: "k",
            message: HOSTILE,
            location: {
              table: "t",
              sysId: "c".repeat(32),
              recordName: HOSTILE,
            },
          },
        ],
      },
    ],
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
  };
  const out = formatGitLabCodeQuality(report);
  const issues = JSON.parse(out);
  assert.equal(issues.length, 1);
  for (const field of [issues[0].description, issues[0].check_name]) {
    assert.doesNotMatch(field, /[\u0000-\u001f\u007f\u009b]/);
    assert.doesNotMatch(field, /##vso\[|##\[/);
    assert.match(field, /pwned/);
  }
});

test("gitlab: a replay note leads as an info issue", () => {
  const out = withCodeQualityNote(
    formatGitLabCodeQuality(goldenReport()),
    "Replayed from rec recorded 2026-01-01",
  );
  const [first, ...rest] = JSON.parse(out);
  assert.equal(first.severity, "info");
  assert.equal(first.check_name, "holdshort");
  assert.equal(rest.length, 7);
});
