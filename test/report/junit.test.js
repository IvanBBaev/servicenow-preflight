import { test } from "node:test";
import assert from "node:assert/strict";

import { formatJUnit, formatJUnitSuites } from "../../build/report/junit.js";

/** A report with a mix of pass / warn / fail results plus XML-hostile chars. */
function mixedReport() {
  return {
    ok: false,
    results: [
      { name: "instanceUrlConfigured", status: "pass", message: "ok" },
      {
        name: "scopeExists",
        status: "warn",
        message: "scope <default> not pinned & maybe wrong",
      },
      {
        name: "updateSetOpen",
        status: "fail",
        message: 'update set "prod" is closed',
      },
    ],
    summary: { pass: 1, warn: 1, fail: 1, error: 0 },
  };
}

test("formatJUnit emits a well-formed XML prolog and testsuite roots", () => {
  const xml = formatJUnit(mixedReport());
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.match(xml, /<testsuites\b[^>]*>/);
  assert.match(xml, /<\/testsuites>\s*$/);
  assert.match(xml, /<testsuite\b[^>]*>/);
  assert.match(xml, /<\/testsuite>/);
});

test("formatJUnit sets tests and failures counts on the testsuite", () => {
  const xml = formatJUnit(mixedReport());
  // 3 results total, exactly 1 fail.
  assert.match(xml, /<testsuite[^>]*\btests="3"/);
  assert.match(xml, /<testsuite[^>]*\bfailures="1"/);
});

test("formatJUnit renders one testcase per result", () => {
  const xml = formatJUnit(mixedReport());
  const opens = xml.match(/<testcase\b/g) ?? [];
  assert.equal(opens.length, 3);
});

test("formatJUnit maps fail -> <failure> with the message", () => {
  const xml = formatJUnit(mixedReport());
  assert.match(xml, /<testcase name="updateSetOpen"[^>]*>/);
  assert.match(xml, /<failure message="[^"]*update set/);
  // Exactly one <failure> for the single failing check.
  const failures = xml.match(/<failure\b/g) ?? [];
  assert.equal(failures.length, 1);
});

test("formatJUnit maps warn -> passing testcase with a system-out note", () => {
  const xml = formatJUnit(mixedReport());
  assert.match(xml, /<testcase name="scopeExists"[^>]*>[\s\S]*?<system-out>/);
  // A warn must NOT be counted as a failure.
  const failures = xml.match(/<failure\b/g) ?? [];
  assert.equal(failures.length, 1);
});

test("JUnit distinguishes missing ATF evidence from a passing suite", async () => {
  const { atfRun } = await import("../../build/checks/atf-run.js");
  const unavailable = await atfRun.run({});
  assert.equal(unavailable.examined, false);
  assert.equal(unavailable.skipReason, "notConfigured");
  const report = {
    ok: true,
    results: [unavailable],
    summary: { pass: 0, warn: 1, fail: 0, error: 0 },
  };
  const skipped = formatJUnit(report);
  assert.match(skipped, /<skipped message="No ATF suite configured/);
  assert.equal(skipped.match(/skipped="1"/g).length, 2);
  assert.doesNotMatch(skipped, /<failure\b/);

  const verified = formatJUnit({
    ok: true,
    results: [{ name: "atf-run", status: "pass", message: "All passed" }],
    summary: { pass: 1, warn: 0, fail: 0, error: 0 },
  });
  assert.match(verified, /<testcase name="atf-run"[^>]*\/>/);
  assert.doesNotMatch(verified, /<skipped\b/);
});

test("an unexamined ATF pass is skipped but an unexamined error stays an error", () => {
  const absent = {
    name: "atf-run",
    message: "No applicable tests",
    status: "pass",
    examined: false,
    skipReason: "notApplicable",
  };
  const xml = formatJUnit({
    ok: false,
    results: [
      absent,
      { ...absent, name: "other" },
      {
        ...absent,
        status: "error",
        message: "Read failed",
        skipReason: "insufficientRights",
      },
    ],
    summary: { pass: 2, warn: 0, fail: 0, error: 1 },
  });
  assert.match(xml, /tests="3" failures="0" errors="1" skipped="1"/);
  assert.match(xml, /<skipped message="No applicable tests"/);
  assert.match(xml, /<error message="Read failed"/);
  assert.match(xml, /<testcase name="other"[^>]*\/>/);
});

test("JUnit counts pending ATF once per suite and respects failOn", () => {
  const report = {
    ok: true,
    results: [{ name: "atf-run", status: "warn", message: 'Pending "A&B"' }],
    summary: { pass: 0, warn: 1, fail: 0, error: 0 },
  };
  const xml = formatJUnitSuites([
    { name: "first", report },
    { name: "strict", report, failOn: "warn" },
  ]);
  assert.match(xml, /tests="2" failures="1" errors="0" skipped="1"/);
  assert.match(xml, /<testsuite name="first"[^>]*skipped="1"/);
  assert.match(xml, /<testsuite name="strict"[^>]*failures="1" errors="0">/);
  assert.equal(xml.match(/<failure\b/g).length, 1);
  assert.equal(xml.match(/<skipped\b/g).length, 1);
  assert.match(xml, /<skipped message="Pending &quot;A&amp;B&quot;"/);
});

test("formatJUnit maps pass -> plain testcase (no failure, no system-out)", () => {
  const xml = formatJUnit(mixedReport());
  const passCase = xml.match(/<testcase name="instanceUrlConfigured"[^>]*\/>/);
  assert.ok(passCase, "pass result should be a self-closed testcase");
});

test("formatJUnit escapes XML special characters in messages", () => {
  const xml = formatJUnit(mixedReport());
  // The raw hostile chars from the warn/fail messages must be escaped.
  assert.ok(!/scope <default>/.test(xml), "unescaped '<' leaked into output");
  assert.match(xml, /scope &lt;default&gt; not pinned &amp; maybe wrong/);
  assert.match(xml, /update set &quot;prod&quot; is closed/);
});

test("formatJUnit escapes special characters in the check name too", () => {
  const xml = formatJUnit({
    ok: false,
    results: [{ name: 'check <a> & "b"', status: "fail", message: "boom" }],
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
  });
  assert.match(xml, /name="check &lt;a&gt; &amp; &quot;b&quot;"/);
});

test("formatJUnit strips XML-1.0-illegal control characters from messages", () => {
  // NUL, SOH and a vertical tab are forbidden by XML 1.0 even when escaped;
  // tab (\t) and newline (\n) are legal and must survive.
  const xml = formatJUnit({
    ok: false,
    results: [
      {
        name: "atfRun",
        status: "fail",
        message: "line1\u0000\u0001\u000Bline2\tkept\nkept",
      },
    ],
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
  });
  for (const ch of ["\u0000", "\u0001", "\u000B"]) {
    assert.ok(
      !xml.includes(ch),
      "an illegal control character leaked into the XML",
    );
  }
  // The surrounding text and the legal whitespace are preserved.
  assert.match(xml, /line1line2\tkept\nkept/);
});

test("JUnit names and messages survive XML whitespace normalization", () => {
  const message = "A\tB\r\nC\rD\nE &#10;";
  const report = {
    ok: false,
    results: [
      { name: "check\tone", status: "fail", message },
      { name: "check one", status: "error", message },
      { name: "atf-run", status: "warn", message },
    ],
    summary: { pass: 0, warn: 1, fail: 1, error: 1 },
  };
  const xml = formatJUnitSuites([{ name: "dev\r\nteam", report }]);
  assert.ok(xml.includes('<testsuite name="dev&#13;&#10;team"'));
  assert.ok(xml.includes('<testcase name="check&#9;one"'));
  assert.ok(xml.includes('<testcase name="check one"'));
  const attr = "A&#9;B&#13;&#10;C&#13;D&#10;E &amp;#10;";
  const body = "A\tB&#13;\nC&#13;D\nE &amp;#10;";
  assert.ok(xml.includes(`<failure message="${attr}">${body}</failure>`));
  assert.ok(xml.includes(`<error message="${attr}">${body}</error>`));
  // The skipped message has no element body to recover lost line breaks from.
  assert.ok(xml.includes(`<skipped message="${attr}" />`));
});

test("formatJUnit strips noncharacters and unpaired surrogates", () => {
  // U+FFFE/U+FFFF and lone surrogates are outside XML 1.0's Char production, so
  // a single one makes the whole document unparseable — the CI system reports a
  // broken report instead of the failure the report was written to carry.
  // A lone surrogate arrives by truncating a message mid-astral-character.
  const xml = formatJUnit({
    ok: false,
    results: [
      {
        name: "atfRun\uFFFE",
        status: "fail",
        message: "before\uFFFF\uD83D middle \uDE00\uFFFEafter",
      },
    ],
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
  });
  for (const ch of ["\uFFFE", "\uFFFF", "\uD83D", "\uDE00"]) {
    assert.ok(
      !xml.includes(ch),
      "an XML-illegal character leaked into the XML",
    );
  }
  assert.match(xml, /before middle after/);
  assert.match(xml, /name="atfRun"/);
});

test("formatJUnit keeps a well-formed surrogate pair intact", () => {
  // Only LONE surrogates are illegal: a valid pair is a legal XML character and
  // must survive, or every emoji in a check message would be silently eaten.
  const xml = formatJUnit({
    ok: false,
    results: [
      { name: "atfRun", status: "fail", message: "boom \u{1F600} done" },
    ],
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
  });
  assert.match(xml, /boom \u{1F600} done/u);
});

test("formatJUnit handles an empty report", () => {
  const xml = formatJUnit({
    ok: true,
    results: [],
    summary: { pass: 0, warn: 0, fail: 0, error: 0 },
  });
  assert.match(xml, /<testsuite[^>]*\btests="0"/);
  assert.match(xml, /<testsuite[^>]*\bfailures="0"/);
  const opens = xml.match(/<testcase\b/g) ?? [];
  assert.equal(opens.length, 0);
});

test("formatJUnit derives failures from results, not summary.fail (CC-47)", () => {
  // A caller hands in a report whose summary is stale (fail: 0) but whose
  // results actually contain a failure. The failures= attribute and the
  // <failure> elements must follow the results, never the summary.
  const xml = formatJUnit({
    ok: true,
    results: [
      { name: "a", status: "pass", message: "ok" },
      { name: "b", status: "fail", message: "boom" },
    ],
    summary: { pass: 2, warn: 0, fail: 0, error: 0 },
  });
  assert.match(xml, /<testsuites[^>]*\bfailures="1"/);
  assert.match(xml, /<testsuite[^>]*\bfailures="1"/);
  const failures = xml.match(/<failure\b/g) ?? [];
  assert.equal(
    failures.length,
    1,
    "exactly one <failure> for the failing result",
  );
});

test("formatJUnitSuites emits one document with a testsuite per instance (CC-20)", () => {
  const devReport = {
    ok: true,
    results: [{ name: "a", status: "pass", message: "ok" }],
    summary: { pass: 1, warn: 0, fail: 0, error: 0 },
  };
  const prodReport = {
    ok: false,
    results: [
      { name: "a", status: "pass", message: "ok" },
      { name: "b", status: "fail", message: "boom" },
    ],
    summary: { pass: 1, warn: 0, fail: 1, error: 0 },
  };
  const xml = formatJUnitSuites([
    { name: "dev", report: devReport },
    { name: "prod", report: prodReport },
  ]);
  // Exactly one XML prolog and one <testsuites> root — a single valid document.
  assert.equal((xml.match(/<\?xml/g) ?? []).length, 1);
  assert.equal((xml.match(/<testsuites\b/g) ?? []).length, 1);
  // One <testsuite> per instance, named after it, with its own counts.
  assert.match(xml, /<testsuite name="dev"[^>]*\btests="1"[^>]*\bfailures="0"/);
  assert.match(
    xml,
    /<testsuite name="prod"[^>]*\btests="2"[^>]*\bfailures="1"/,
  );
  // Document-level tests/failures are the sums across every suite.
  assert.match(xml, /<testsuites[^>]*\btests="3"[^>]*\bfailures="1"/);
});
