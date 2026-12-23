// N-29: a partial report (`report.partial`) says so in every format, and a
// green partial run never renders as the gate's verdict.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  evaluate,
  formatAzureLogIssues,
  formatAzureLogIssuesAll,
  formatGitHubAnnotations,
  formatGitHubAnnotationsAll,
  formatGitLabCodeQuality,
  formatJUnit,
  formatJUnitSuites,
  formatMarkdown,
  formatMarkdownAll,
  formatRelease,
  formatSarif,
  formatSonarIssues,
  formatJson,
  isPartial,
  partialNote,
  toEnvelope,
  withPartial,
} from "../../build/api/report.js";
import { greenReport } from "../helpers/ci-report.js";

const partialGreen = () => withPartial(greenReport(), ["max-requests"]);

test("withPartial marks the report and keeps ok, results and summary", () => {
  const base = greenReport();
  const marked = partialGreen();
  assert.equal(marked.partial, true);
  assert.deepEqual(marked.partialReasons, ["max-requests"]);
  assert.equal(marked.ok, base.ok);
  assert.deepEqual(marked.results, base.results);
  assert.deepEqual(marked.summary, base.summary);
  assert.equal(isPartial(marked), true);
  assert.equal(isPartial(base), false);
  assert.equal(partialNote(base), undefined);
  assert.equal(withPartial(base, []), base);
  // Merging keeps one entry per reason.
  assert.deepEqual(withPartial(marked, ["max-requests"]).partialReasons, [
    "max-requests",
  ]);
  assert.match(partialNote(marked), /^Partial run \(--max-requests\): /);
  assert.match(partialNote(marked), /not the gate's verdict/);
});

test("evaluate keeps the partial marker whatever the policy says", () => {
  const { report } = evaluate(partialGreen(), {
    policy: { "connectivity-auth": "warn" },
  });
  assert.equal(report.partial, true);
  assert.deepEqual(report.partialReasons, ["max-requests"]);
  assert.equal(evaluate(greenReport()).report.partial, undefined);
});

test("json: the run's report and the envelope are marked", () => {
  const out = JSON.parse(
    formatJson(
      toEnvelope([{ report: partialGreen() }, { report: greenReport() }], {
        version: "0.0.0",
      }),
    ),
  );
  assert.equal(out.partial, true);
  assert.equal(out.runs[0].report.partial, true);
  assert.deepEqual(out.runs[0].report.partialReasons, ["max-requests"]);
  assert.equal(out.runs[1].report.partial, undefined);
  const full = JSON.parse(
    formatJson(toEnvelope([{ report: greenReport() }], { version: "0.0.0" })),
  );
  assert.equal("partial" in full, false);
});

test("junit: suite properties and system-out, never an extra test case", () => {
  const xml = formatJUnit(partialGreen());
  assert.match(xml, /<property name="partial" value="true" \/>/);
  assert.match(xml, /<property name="partialReasons" value="max-requests" \/>/);
  assert.match(xml, /<system-out>Partial run \(--max-requests\)/);
  const tests = Number(/<testsuites tests="(\d+)"/.exec(xml)[1]);
  assert.equal(tests, greenReport().results.length);
  assert.doesNotMatch(formatJUnit(greenReport()), /partial/i);
  const all = formatJUnitSuites([
    { name: "dev", report: partialGreen() },
    { name: "prod", report: greenReport() },
  ]);
  assert.equal(all.match(/name="partial"/g)?.length, 1);
});

test("sarif: run properties and an invocation notification", () => {
  const log = JSON.parse(formatSarif(partialGreen()));
  const [run] = log.runs;
  assert.deepEqual(run.properties, {
    partial: true,
    partialReasons: ["max-requests"],
  });
  assert.equal(run.invocations[0].executionSuccessful, false);
  assert.match(
    run.invocations[0].toolExecutionNotifications[0].message.text,
    /Partial run/,
  );
  const full = JSON.parse(formatSarif(greenReport())).runs[0];
  assert.equal(full.properties, undefined);
  assert.equal(full.invocations, undefined);
});

test("markdown: the heading and a note; the roll-up says partial", () => {
  const md = formatMarkdown(partialGreen(), "dev");
  assert.match(md, /^### holdshort — dev — ✅ passed \(partial run\)\n/);
  assert.match(md, /\n> ⚠️ Partial run \\\(--max-requests\\\): /);
  assert.doesNotMatch(formatMarkdown(greenReport(), "dev"), /partial/i);
  const all = formatMarkdownAll([
    { name: "dev", report: partialGreen() },
    { name: "prod", report: greenReport() },
  ]);
  assert.match(all, /^\*\*dev\*\* ✅ \(partial\) · \*\*prod\*\* ✅\n/);
});

test("release: never a gate verdict for a partial run", () => {
  const md = formatRelease({ report: partialGreen() });
  assert.doesNotMatch(md, /Gate verdict/);
  assert.match(
    md,
    /\*\*Partial run, not the gate verdict: ✅ the checks that ran passed\*\*/,
  );
  assert.match(md, /> ⚠️ Partial run/);
  assert.match(
    formatRelease({ report: greenReport() }),
    /Gate verdict: ✅ passed/,
  );
});

test("github and azure: a leading warning and a summary tail", () => {
  const gh = formatGitHubAnnotations(partialGreen(), "dev").split("\n");
  assert.match(
    gh[0],
    /^::warning title=holdshort partial run \(dev\)::Partial run/,
  );
  assert.match(gh.at(-2), / — partial run, not the gate's verdict$/);
  assert.doesNotMatch(formatGitHubAnnotations(greenReport()), /partial/i);
  const ghAll = formatGitHubAnnotationsAll([
    { name: "dev", report: partialGreen() },
  ]);
  assert.match(ghAll, /^::warning title=holdshort partial run \(dev\)::/);

  const az = formatAzureLogIssues(partialGreen()).split("\n");
  assert.match(
    az[0],
    /^##vso\[task\.logissue type=warning;code=holdshort\]holdshort: Partial run/,
  );
  assert.match(az.at(-2), / — partial run, not the gate's verdict$/);
  assert.doesNotMatch(formatAzureLogIssues(greenReport()), /partial/i);
  assert.match(
    formatAzureLogIssuesAll([{ name: "dev", report: partialGreen() }]),
    /code=holdshort\]holdshort \(dev\): Partial run/,
  );
});

test("gitlab and sonar: a leading issue carrying the note", () => {
  const gl = JSON.parse(formatGitLabCodeQuality(partialGreen()));
  assert.equal(gl.length, 1);
  assert.equal(gl[0].check_name, "holdshort");
  assert.equal(gl[0].severity, "minor");
  assert.match(gl[0].description, /^Partial run/);
  assert.deepEqual(JSON.parse(formatGitLabCodeQuality(greenReport())), []);

  const sonar = JSON.parse(formatSonarIssues(partialGreen()));
  assert.equal(sonar.issues.length, 1);
  assert.equal(sonar.issues[0].ruleId, "holdshort.warn");
  assert.match(sonar.issues[0].primaryLocation.message, /^Partial run/);
  assert.deepEqual(JSON.parse(formatSonarIssues(greenReport())).issues, []);
});

test("N-31: a re-run is partial with its own reason, and both reasons merge in order", () => {
  const rerun = withPartial(greenReport(), ["rerun-failed"]);
  assert.match(
    partialNote(rerun),
    /^Partial run \(--rerun-failed\): only the checks that failed/,
  );
  const both = withPartial(rerun, ["max-requests"]);
  assert.deepEqual(both.partialReasons, ["max-requests", "rerun-failed"]);
  assert.match(
    partialNote(both),
    /^Partial run \(--max-requests, --rerun-failed\): /,
  );
  // A green re-run did finish: its SARIF invocation succeeded.
  const run = JSON.parse(formatSarif(rerun)).runs[0];
  assert.equal(run.invocations[0].executionSuccessful, true);
  assert.equal(
    run.invocations[0].toolExecutionNotifications[0].level,
    "warning",
  );
  assert.match(
    formatRelease({ report: rerun }),
    /Partial run, not the gate verdict/,
  );
});
