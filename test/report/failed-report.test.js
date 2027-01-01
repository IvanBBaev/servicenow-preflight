import { test } from "node:test";
import assert from "node:assert/strict";

import { formatAzureLogIssues } from "../../build/report/azure.js";
import {
  formatGitHubAnnotations,
  formatGitHubAnnotationsAll,
} from "../../build/report/github.js";
import { formatGitLabCodeQuality } from "../../build/report/gitlab.js";
import { formatJUnit, formatJUnitSuites } from "../../build/report/junit.js";
import { formatSarif } from "../../build/report/sarif.js";
import { formatSonarIssues } from "../../build/report/sonar.js";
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

test("baseline warnings cannot explain a missing gate failure", () => {
  const report = greenReport();
  report.results.push({
    name: "plugin",
    status: "warn",
    kind: "baseline",
    message: "Accepted",
  });
  report.summary.warn++;
  const opts = { failOn: "warn" };
  const failed = { ...report, ok: false };
  const xml = formatJUnit(failed, opts);
  assert.match(xml, /<testsuites tests="3" failures="1" errors="0">/);
  assert.match(xml, /<testcase name="holdshort"[^>]*>\s*<failure /);
  const [run] = JSON.parse(formatSarif(failed, [], opts)).runs;
  assert.deepEqual(
    run.results.map((r) => [r.ruleId, r.level]),
    [
      ["plugin", "warning"],
      ["holdshort", "error"],
    ],
  );
  const gh = formatGitHubAnnotations(failed, undefined, opts);
  const azure = formatAzureLogIssues(failed, undefined, opts);
  assert.match(gh, /^::warning title=plugin::Accepted/);
  assert.match(gh, /^::error title=holdshort::/m);
  assert.match(azure, /type=warning;code=plugin/);
  assert.match(azure, /type=error;code=holdshort/);
  for (const log of [gh, azure]) {
    assert.match(log, /0 failed — run failed without a reported cause/);
  }
  const issues = JSON.parse(formatGitLabCodeQuality(failed, undefined, opts));
  assert.deepEqual(
    issues.map((i) => i.severity),
    ["minor", "blocker"],
  );
  const sonar = JSON.parse(formatSonarIssues(failed, undefined, opts));
  assert.deepEqual(
    sonar.issues.map((i) => i.ruleId),
    ["plugin.warn", "holdshort.fail"],
  );
  assert.equal(failed.results.length, 2);
  assert.equal(failed.summary.fail, 0);
  assert.doesNotMatch(formatJUnit(report, opts), /<failure /);
  assert.equal(JSON.parse(formatGitLabCodeQuality(report)).length, 1);
});

test("a holdshort check cannot take the missing failure's identity", () => {
  const accepted = {
    ok: true,
    results: [
      {
        name: "holdshort",
        status: "warn",
        kind: "baseline",
        message: "Accepted",
      },
    ],
    summary: { pass: 0, warn: 1, fail: 0, error: 0 },
  };
  const failed = { ...accepted, ok: false };
  const gitlab = (r) => JSON.parse(formatGitLabCodeQuality(r, "dev"));
  const [check] = gitlab(accepted);
  const [failure] = gitlab(emptyFailedReport());
  const [warning, blocker] = gitlab(failed);
  assert.notEqual(check.fingerprint, failure.fingerprint);
  assert.equal(warning.fingerprint, check.fingerprint);
  assert.equal(blocker.fingerprint, failure.fingerprint);
  assert.equal(blocker.check_name, "preflight:run-failure");

  const ids = ["holdshort", "preflight:run-failure"];
  const xml = formatJUnit(failed);
  assert.deepEqual(
    [...xml.matchAll(/<testcase name="([^"]+)"/g)].map((m) => m[1]),
    ids,
  );
  const [run] = JSON.parse(formatSarif(failed, [])).runs;
  assert.deepEqual(
    run.results.map((r) => r.ruleId),
    ids,
  );
  assert.deepEqual(
    JSON.parse(formatSonarIssues(failed)).issues.map((i) => i.ruleId),
    ["holdshort.warn", "preflight:run-failure.fail"],
  );
  assert.match(
    formatGitHubAnnotations(failed),
    /::error title=preflight%3Arun-failure::/,
  );
  assert.match(
    formatAzureLogIssues(failed),
    /type=error;code=preflight:run-failure\]/,
  );

  const occupied = { name: ids[1], status: "pass", message: "ok" };
  const extra = gitlab({
    ...failed,
    results: [...failed.results, occupied],
    summary: { ...failed.summary, pass: 1 },
  });
  assert.equal(extra[1].check_name, "preflight:run-failure:2");
  assert.equal(extra[1].fingerprint, failure.fingerprint);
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
