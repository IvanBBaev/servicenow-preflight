/* eslint-disable no-control-regex -- the assertions look for control characters. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatSonarIssues,
  formatSonarIssuesAll,
  withSonarNote,
} from "../../build/report/sonar.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/api/internal.js";
import { makeFinding } from "../../build/findings.js";
import { summarizeResults } from "../../build/summary.js";
import * as api from "../../build/api/report.js";
import {
  emptyFailedReport,
  goldenReport,
  greenReport,
  HOSTILE,
} from "../helpers/ci-report.js";

const FILE = "preflight.config.json";

function rule(check, status, verdict, severity, impact) {
  return {
    id: `${check}.${status}`,
    name: `${check} (${status})`,
    description: `The holdshort check ${check}. This rule is raised when the check ${verdict}.`,
    engineId: "holdshort",
    type: "BUG",
    severity,
    impacts: [{ softwareQuality: "RELIABILITY", severity: impact }],
  };
}

function issue(ruleId, message) {
  return { ruleId, primaryLocation: { message, filePath: FILE } };
}

test("sonar golden: rules per check and status, one issue per finding", () => {
  const expected = {
    rules: [
      rule("acl-coverage", "fail", "failed", "BLOCKER", "HIGH"),
      rule("acl-coverage", "warn", "warned", "MAJOR", "MEDIUM"),
      rule("update-set-state", "warn", "warned", "MAJOR", "MEDIUM"),
      rule(
        "script-scan",
        "error",
        "could not verify (error)",
        "CRITICAL",
        "HIGH",
      ),
      rule("table-namespace", "fail", "failed", "BLOCKER", "HIGH"),
      rule("odd-check", "fail", "failed", "BLOCKER", "HIGH"),
    ],
    issues: [
      issue(
        "acl-coverage.fail",
        "[dev] No create ACL on x_demo_task. — record: x_demo_task (sys_db_object/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa)",
      ),
      issue(
        "acl-coverage.warn",
        "[dev] Read ACL on x_demo_note has no role. — record: sys_security_acl/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.script:3",
      ),
      issue(
        "update-set-state.warn",
        "[dev] The update set is still in progress.",
      ),
      issue("script-scan.error", "[dev] Check timed out after 30000 ms."),
      issue(
        "table-namespace.fail",
        "[dev] x_other_table is outside the scope. — record: x_demo/x_other_table",
      ),
      issue(
        "table-namespace.fail",
        "[dev] 3 tables outside the scope. (2 more finding(s) not listed)",
      ),
      issue("odd-check.fail", "[dev] Unknown verdict."),
    ],
  };
  assert.equal(
    formatSonarIssues(goldenReport(), "dev", undefined, []),
    `${JSON.stringify(expected, null, 2)}\n`,
  );
});

test("sonar: every issue references a rule, every rule is used", () => {
  const doc = JSON.parse(formatSonarIssues(goldenReport()));
  const ids = new Set(doc.rules.map((r) => r.id));
  assert.equal(ids.size, doc.rules.length);
  assert.ok(doc.issues.every((i) => ids.has(i.ruleId)));
  assert.deepEqual(new Set(doc.issues.map((i) => i.ruleId)), ids);
});

test("sonar: a known check's rule carries its description and remediation", () => {
  const check = defaultChecks.find((c) => c.meta?.remediation);
  const report = {
    ok: false,
    results: [{ name: check.name, status: "fail", message: "x" }],
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
  };
  const [r] = JSON.parse(formatSonarIssues(report)).rules;
  assert.ok(r.description.startsWith(check.description));
  assert.match(r.description, /Fix: /);
});

test("sonar: each certification finding links to both verdicts and its remedy", () => {
  const checks = defaultChecks.filter((check) => check.meta?.rule);
  assert.ok(checks.length > 0);
  const report = summarizeResults(
    checks.map(({ name }) => ({
      name,
      status: "warn",
      message: "Review this record.",
      findings: [makeFinding(name, "example", "Record detail.")],
    })),
  );
  const { rules, issues } = JSON.parse(
    formatSonarIssuesAll([
      { name: "dev", report },
      { name: "prod", report: { ...report, ok: false }, failOn: "warn" },
    ]),
  );
  const byId = new Map(rules.map((r) => [r.id, r.description]));
  assert.equal(issues.length, 2 * checks.length);
  for (const [i, { name, meta }] of checks.entries()) {
    for (const [offset, instance, status] of [
      [0, "dev", "warn"],
      [checks.length, "prod", "fail"],
    ]) {
      const { ruleId, primaryLocation } = issues[i + offset];
      assert.equal(ruleId, `${name}.${status}`);
      assert.equal(primaryLocation.message, `[${instance}] Record detail.`);
      const description = byId.get(ruleId);
      for (const part of [
        `Certification rule ${meta.rule} — ${RULE_TITLES[meta.rule]}`,
        meta.verdicts.warn,
        meta.verdicts.fail,
        meta.remediation,
      ]) {
        assert.ok(part.trim() && description.includes(part), ruleId);
      }
    }
  }
});

test("sonar: all-pass is empty, a failed empty report is not", () => {
  assert.deepEqual(JSON.parse(formatSonarIssues(greenReport())), {
    rules: [],
    issues: [],
  });
  const doc = JSON.parse(formatSonarIssues(emptyFailedReport()));
  assert.equal(doc.issues.length, 1);
  assert.equal(doc.rules[0].severity, "BLOCKER");
});

test("sonar --all: one document, instance in each message", () => {
  const doc = JSON.parse(
    formatSonarIssuesAll(
      [
        { name: "dev", report: goldenReport() },
        { name: "prod", report: goldenReport(), failOn: "warn" },
      ],
      { path: "src/app.js" },
    ),
  );
  assert.equal(doc.issues.length, 14);
  assert.ok(
    doc.issues.every((i) => i.primaryLocation.filePath === "src/app.js"),
  );
  // prod's gating warns are fail rules; dev keeps its warn rules.
  assert.ok(doc.rules.some((r) => r.id === "update-set-state.warn"));
  assert.ok(doc.rules.some((r) => r.id === "update-set-state.fail"));
  assert.equal(api.formatSonarIssuesAll, formatSonarIssuesAll);
});

test("sonar injection: hostile text stays one neutral JSON string", () => {
  const report = {
    ok: false,
    results: [{ name: "chk", status: "error", message: HOSTILE }],
    summary: { pass: 0, warn: 0, fail: 0, error: 1 },
  };
  const doc = JSON.parse(formatSonarIssues(report));
  const message = doc.issues[0].primaryLocation.message;
  assert.doesNotMatch(message, /[\u0000-\u001f\u007f\u009b]/);
  assert.doesNotMatch(message, /##vso\[|##\[/);
  assert.match(message, /pwned/);
});

test("sonar: a replay note adds its own rule and a leading issue", () => {
  const doc = JSON.parse(
    withSonarNote(formatSonarIssues(goldenReport()), "Replayed from rec"),
  );
  assert.equal(doc.issues[0].ruleId, "holdshort.note");
  assert.equal(doc.rules[0].id, "holdshort.note");
});

test("sonar: a row without a message still gets one", () => {
  const { issues } = JSON.parse(
    formatSonarIssues({
      ok: false,
      results: [{ name: "x", status: "fail", message: "" }],
      summary: { pass: 0, warn: 0, fail: 1, error: 0 },
    }),
  );
  assert.equal(issues[0].primaryLocation.message, "x: fail");
});
