import { test } from "node:test";
import assert from "node:assert/strict";

import { formatAzureLogIssues } from "../../build/report/azure.js";
import {
  formatGitHubAnnotations,
  formatGitHubAnnotationsAll,
} from "../../build/report/github.js";
import { formatJUnit, formatJUnitSuites } from "../../build/report/junit.js";
import { formatSarif } from "../../build/report/sarif.js";
import { emptyFailedReport, greenReport } from "../helpers/ci-report.js";

test("a failed empty report reaches CI even when no check explains it", () => {
  const report = emptyFailedReport();
  const xml = formatJUnit(report);
  assert.match(xml, /<testsuites tests="1" failures="1" errors="0">/);
  assert.match(xml, /<testcase name="holdshort"[^>]*>\s*<failure /);
  const [run] = JSON.parse(formatSarif(report)).runs;
  assert.equal(run.results.length, 1);
  assert.equal(run.results[0].level, "error");
  assert.equal(run.results[0].ruleId, "holdshort");
  assert.equal(run.tool.driver.rules[0].id, "holdshort");
  assert.match(formatGitHubAnnotations(report), /^::error title=holdshort::/);
  for (const log of [formatGitHubAnnotations, formatAzureLogIssues]) {
    assert.match(log(report), /0 failed — run failed without a reported cause/);
  }
  assert.deepEqual(report, emptyFailedReport());
});

test("only the failed instance with missing evidence gets a fallback", () => {
  const failed = { ...greenReport(), ok: false };
  const named = [
    { name: "dev", report: greenReport() },
    { name: "prod", report: failed },
  ];
  const xml = formatJUnitSuites(named);
  assert.match(xml, /<testsuites tests="3" failures="1" errors="0">/);
  assert.match(xml, /<testsuite name="dev" tests="1" failures="0"/);
  assert.match(xml, /<testsuite name="prod" tests="2" failures="1"/);
  const log = formatGitHubAnnotationsAll(named);
  assert.match(log, /^::error title=holdshort \(prod\)::/);
  assert.equal(log.match(/::error /g).length, 1);
  assert.deepEqual(failed, { ...greenReport(), ok: false });
});

test("partial evidence stays separate from a missing failure", () => {
  const partial = { ...greenReport(), partial: true };
  const failed = { ...partial, ok: false };
  assert.doesNotMatch(formatJUnit(partial), /<failure /);
  assert.equal(JSON.parse(formatSarif(partial)).runs[0].results.length, 0);
  assert.match(formatGitHubAnnotations(failed), /^::warning .*\n::error /);
  const [run] = JSON.parse(formatSarif(failed)).runs;
  assert.equal(run.properties.partial, true);
  assert.equal(run.results[0].level, "error");
});

test("a gating warning is explained by its own check only", () => {
  const report = {
    ok: false,
    results: [{ name: "plugin", status: "warn", message: "missing" }],
    summary: { pass: 0, warn: 1, fail: 0, error: 0 },
  };
  const options = { failOn: "warn" };
  assert.match(formatJUnit(report, options), /tests="1" failures="1"/);
  const [run] = JSON.parse(formatSarif(report, [], options)).runs;
  assert.deepEqual(
    run.results.map((r) => r.ruleId),
    ["plugin"],
  );
  const log = formatGitHubAnnotations(report, "dev", options);
  assert.match(log, /^::error title=plugin \(dev\)::missing/m);
  assert.doesNotMatch(log, /without a reported cause/);
});
