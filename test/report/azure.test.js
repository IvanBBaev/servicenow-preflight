/* eslint-disable no-control-regex -- the assertions look for control characters. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  escapeAzure,
  formatAzureLogIssues,
  formatAzureLogIssuesAll,
} from "../../build/report/azure.js";
import * as api from "../../build/api/report.js";
import {
  emptyFailedReport,
  goldenReport,
  greenReport,
  HOSTILE,
} from "../helpers/ci-report.js";

/**
 * The Azure Pipelines agent's parser, ported from microsoft/azure-pipelines-agent
 * (`Command.TryParse` + `CommandStringConvertor.Unescape`, percent decoding on):
 * the first `##vso[` anywhere in the line, properties up to the first `]`,
 * split on `;`, the rest is the message; both are unescaped.
 */
function agentParse(line) {
  const prefix = line.indexOf("##vso[");
  if (prefix < 0) return undefined;
  const rb = line.indexOf("]", prefix);
  if (rb < 0) return undefined;
  const info = line.slice(prefix + 6, rb);
  const space = info.indexOf(" ");
  const name = space < 0 ? info : info.slice(0, space);
  const unescape = (v) =>
    v
      .replaceAll("%3B", ";")
      .replaceAll("%0D", "\r")
      .replaceAll("%0A", "\n")
      .replaceAll("%5D", "]")
      .replaceAll("%AZP25", "%");
  const properties = {};
  if (space > 0) {
    for (const pair of info
      .slice(space + 1)
      .split(";")
      .filter(Boolean)) {
      const eq = pair.indexOf("=");
      if (eq > 0) properties[pair.slice(0, eq)] = unescape(pair.slice(eq + 1));
    }
  }
  return { name, properties, data: unescape(line.slice(rb + 1)) };
}

test("azure golden: one logissue per non-pass row, then the summary", () => {
  assert.equal(
    formatAzureLogIssues(goldenReport(), "dev"),
    [
      "##vso[task.logissue type=error;code=acl-coverage]acl-coverage (dev): 2 tables have gaps.",
      "##vso[task.logissue type=warning;code=update-set-state]update-set-state (dev): The update set is still in progress.",
      "##vso[task.logissue type=error;code=script-scan]script-scan (dev): Check timed out after 30000 ms.",
      "##vso[task.logissue type=error;code=table-namespace]table-namespace (dev): 3 tables outside the scope.",
      "##vso[task.logissue type=error;code=odd-check]odd-check (dev): Unknown verdict.",
      "1 passed, 1 warnings, 3 failed, 1 error",
      "",
    ].join("\n"),
  );
});

test("azure: an all-pass report is the summary line only", () => {
  assert.equal(
    formatAzureLogIssues(greenReport()),
    "1 passed, 0 warnings, 0 failed\n",
  );
});

test("azure: a failed report with no rows still logs an error", () => {
  const out = formatAzureLogIssues(emptyFailedReport());
  assert.match(
    out,
    /^##vso\[task\.logissue type=error;code=holdshort\]holdshort: the run failed/m,
  );
});

test("azure: --fail-on warn turns a gating warn into an error", () => {
  const out = formatAzureLogIssues(goldenReport(), undefined, {
    failOn: "warn",
  });
  assert.match(
    out,
    /^##vso\[task\.logissue type=error;code=update-set-state\]/m,
  );
  assert.match(out, /— failing: --fail-on warn$/m);
});

test("azure --all: issues per instance, then a summary per instance", () => {
  const out = formatAzureLogIssuesAll([
    { name: "dev", report: greenReport() },
    { name: "prod", report: goldenReport(), failOn: "warn" },
  ]);
  const lines = out.trimEnd().split("\n");
  assert.equal(lines.at(-2), "dev: 1 passed, 0 warnings, 0 failed");
  assert.match(
    lines.at(-1),
    /^prod: 1 passed, 1 warnings, 3 failed, 1 error — failing/,
  );
  assert.ok(lines.slice(0, -2).every((l) => l.includes("(prod): ")));
  assert.equal(api.formatAzureLogIssuesAll, formatAzureLogIssuesAll);
});

test("escapeAzure follows the agent's escape table, % first", () => {
  assert.equal(escapeAzure("100%"), "100%AZP25");
  assert.equal(escapeAzure("a;b]c\r\nd"), "a%3Bb%5Dc%0D%0Ad");
  // A literal escape sequence survives the agent's unescape unchanged.
  for (const text of ["%3B", "%5D", "%0A", "%AZP25", "50% off; ok]"]) {
    assert.equal(
      agentParse(`##vso[task.logissue type=error]${escapeAzure(text)}`).data,
      text,
    );
  }
});

test("azure injection: a hostile message and check name forge no command", () => {
  const report = {
    ok: false,
    results: [{ name: `chk${HOSTILE}`, status: "fail", message: HOSTILE }],
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
  };
  const out = formatAzureLogIssues(report, "dev");
  const lines = out.trimEnd().split("\n");
  // One issue line and the summary: no line break got through.
  assert.equal(lines.length, 2, out);
  assert.doesNotMatch(out, /[\u001b\r]/);
  const [issue] = lines;
  // The only live `##vso[` is ours, at the start of the line; the payload's
  // copies are defanged, so no other parser position can pick them up.
  assert.equal(issue.indexOf("##vso["), 0);
  assert.equal(issue.split("##vso[").length, 2, issue);
  assert.doesNotMatch(issue, /##\[/);
  const parsed = agentParse(issue);
  assert.equal(parsed.name, "task.logissue");
  // Exactly the two properties we set: the payload added none (no
  // `variable=`, no `result=`), and the type stayed `error`.
  assert.deepEqual(Object.keys(parsed.properties).sort(), ["code", "type"]);
  assert.equal(parsed.properties.type, "error");
  assert.match(parsed.properties.code, /^chkx\]#\u200b#vso\[task\.setvariable/);
  assert.match(parsed.data, /pwned/);
  assert.doesNotMatch(parsed.data, /##vso\[|[\r\n]/);
});

test("azure: the summary line of a hostile instance name is neutralised", () => {
  const out = formatAzureLogIssuesAll([
    { name: "##vso[task.complete result=Succeeded]x", report: greenReport() },
  ]);
  assert.doesNotMatch(out, /##vso\[/);
});
