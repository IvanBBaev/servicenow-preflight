// The HTML report: one self-contained document with no script, no external
// resource and no link, in which every report string is escaped text.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  escapeHtml,
  formatHtml,
  formatHtmlAll,
  withHtmlNote,
} from "../../build/report/html.js";
import * as api from "../../build/api/report.js";
import { parseControlMapping } from "../../build/controls.js";

function summarize(results, extra = {}) {
  const summary = { pass: 0, warn: 0, fail: 0, error: 0 };
  for (const r of results) {
    summary[r.status in summary ? r.status : "fail"] += 1;
  }
  return {
    ok: summary.fail === 0 && summary.error === 0,
    results,
    summary,
    ...extra,
  };
}

const pass = (name, message = "ok") => ({ name, status: "pass", message });
const warn = (name, message = "hm") => ({ name, status: "warn", message });
const fail = (name, message = "bad") => ({ name, status: "fail", message });
const error = (name, message = "boom") => ({ name, status: "error", message });

const CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">";

/** Every element the report may contain, with the attributes it may carry. */
const ALLOWED = {
  "!doctype": ["html"],
  html: ["lang"],
  head: [],
  meta: ["charset", "http-equiv", "content", "name"],
  title: [],
  style: [],
  body: [],
  header: ["class"],
  main: [],
  section: ["class"],
  div: ["class"],
  h1: [],
  h2: [],
  p: ["class"],
  ul: ["class"],
  li: [],
  b: [],
  strong: [],
  dl: [],
  dt: [],
  dd: [],
  table: [],
  thead: [],
  tbody: [],
  tr: ["class"],
  th: ["scope"],
  td: ["colspan"],
  span: ["class"],
  code: [],
  details: ["open"],
  summary: [],
};

/**
 * Every tag of the document. Text never holds a raw `<` or `>` (they are
 * escaped), so each match is real markup; the stylesheet holds no `<`.
 */
function tags(html) {
  return [...html.matchAll(/<[^>]*>/g)].map((m) => m[0]);
}

/**
 * The document is safe whatever the report held: only allowlisted elements
 * and attribute names, fixed attribute values, no script, no event handler,
 * no URL-loading attribute, no comment and no control character.
 */
function assertInert(html) {
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<!--/);
  for (const tag of tags(html)) {
    const m = /^<\/?([!a-z0-9]+)((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*>$/.exec(
      tag,
    );
    assert.ok(m, `unexpected markup: ${tag}`);
    const [, name, attrs] = m;
    assert.ok(name in ALLOWED, `unexpected element: ${tag}`);
    for (const a of attrs.matchAll(/\s+([a-z-]+)(?:="([^"]*)")?/g)) {
      assert.ok(ALLOWED[name].includes(a[1]), `unexpected attribute: ${tag}`);
      assert.doesNotMatch(a[1], /^on|^(?:href|src|srcset|action|style|data)$/);
      if (a[1] === "class") assert.match(a[2], /^[a-z -]+$/, tag);
      if (a[1] === "colspan") assert.equal(a[2], "3");
      if (a[1] === "scope") assert.equal(a[2], "col");
    }
  }
  // No attribute anywhere loads or links anything.
  for (const tag of tags(html)) {
    assert.doesNotMatch(tag, /\b(?:href|src|srcset|action|on\w+)\s*=/i, tag);
    assert.doesNotMatch(tag, /https?:|javascript:/i, tag);
  }
  // The stylesheet is fixed and fetches nothing.
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  assert.doesNotMatch(css, /url\(|@import|expression|</i);
  assert.equal(html.split("<style>").length, 2, "one stylesheet");
  // eslint-disable-next-line no-control-regex -- asserting none survive.
  assert.doesNotMatch(html, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.doesNotMatch(html, /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
}

/** The text of the first element matching `open`, tags removed. */
function banner(html) {
  const m = /<header class="banner [a-z-]+">([\s\S]*?)<\/header>/.exec(html);
  assert.ok(m, "the document has a banner");
  return m[1].replace(/<[^>]*>/g, "").trim();
}

// --- escaper -----------------------------------------------------------------

test("escapeHtml escapes the five characters and nothing else", () => {
  assert.equal(escapeHtml(`&<>"'`), "&amp;&lt;&gt;&quot;&#39;");
  assert.equal(escapeHtml("a & b < c > d"), "a &amp; b &lt; c &gt; d");
  assert.equal(escapeHtml("&amp;"), "&amp;amp;");
  assert.equal(
    escapeHtml("plain — text ✓ `x` / = ;"),
    "plain — text ✓ `x` / = ;",
  );
  assert.equal(escapeHtml(""), "");
  assert.equal(
    escapeHtml(`"><img src=x onerror=alert(1)>`),
    "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;",
  );
});

// --- document ----------------------------------------------------------------

test("formatHtml renders one self-contained document", () => {
  const html = formatHtml(summarize([pass("a"), warn("b"), fail("c")]), {
    instance: "dev",
    url: "https://dev12345.service-now.com/nav?x=1",
    version: "1.2.3",
    generatedAt: "2026-01-02T03:04:05.000Z",
  });
  assert.ok(html.startsWith('<!doctype html>\n<html lang="en">\n<head>\n'));
  assert.ok(html.includes('<meta charset="utf-8">'));
  assert.ok(html.includes(CSP), "the CSP meta is present");
  assert.ok(
    html.includes(
      "<title>holdshort — dev12345.service-now.com — Failed</title>",
    ),
  );
  assert.ok(html.endsWith("</body>\n</html>\n"));
  assertInert(html);
  // The URL is shown as text, origin only, and never linked.
  assert.ok(html.includes("<dd>https://dev12345.service-now.com</dd>"));
  assert.ok(!html.includes("nav?x=1"));
  assert.doesNotMatch(html, /<a\b/);
  // Printable and themed without script.
  assert.match(html, /@media print\{/);
  assert.match(html, /@media \(prefers-color-scheme:dark\)/);
});

test("formatHtml is deterministic and carries no time of its own", () => {
  const report = summarize([pass("a"), fail("b")]);
  assert.equal(formatHtml(report), formatHtml(report));
  assert.doesNotMatch(formatHtml(report), /Generated|\d{4}-\d{2}-\d{2}T/);
  assert.match(
    formatHtml(report),
    /<title>holdshort — preflight — Failed<\/title>/,
  );
});

test("formatHtml is exported from the report entry point", () => {
  assert.equal(api.formatHtml, formatHtml);
  assert.equal(api.formatHtmlAll, formatHtmlAll);
});

test("formatHtml snapshot of a small report", () => {
  const report = summarize([
    pass("connectivity-auth", "Authenticated."),
    warn("update-set-state", "The update set is still in progress."),
    {
      ...fail("acl-coverage", "1 table has gaps."),
      findings: [
        {
          id: "f1:0000000000000001",
          kind: "acl-missing:create",
          message: "No create ACL on x_demo_task.",
          location: {
            table: "sys_db_object",
            sysId: "a".repeat(32),
            recordName: "x_demo_task",
            field: "script",
            line: 3,
          },
        },
      ],
    },
  ]);
  const html = formatHtml(report, {
    instance: "dev",
    url: "https://dev12345.service-now.com",
    version: "1.2.3",
    generatedAt: "2026-01-02T03:04:05.000Z",
  });
  const head = '<th scope="col">';
  assert.equal(
    html.slice(html.indexOf("<body>")),
    `<body>
<header class="banner s-fail">
<h1>holdshort — dev</h1>
<p class="verdict">✗ Failed</p>
</header>
<main>
<h2>Summary</h2>
<ul class="counts"><li><b>1</b> passed</li><li><b>1</b> warnings</li><li><b>1</b> failed</li><li><b>0</b> errors</li></ul>
<h2>Run</h2>
<dl>
<dt>Instance</dt><dd>dev</dd>
<dt>Instance URL</dt><dd>https://dev12345.service-now.com</dd>
<dt>Tool</dt><dd>holdshort 1.2.3</dd>
<dt>Generated</dt><dd>2026-01-02T03:04:05.000Z</dd>
</dl>
<h2>Checks</h2>
<table>
<thead><tr>${head}Status</th>${head}Check</th>${head}Result</th></tr></thead>
<tbody>
<tr><td><span class="badge s-fail">✗ Fail</span></td><td><code>acl-coverage</code></td><td>1 table has gaps.</td></tr>
<tr class="sub"><td colspan="3"><details open><summary>1 finding of acl-coverage</summary>
<table>
<thead><tr>${head}Status</th>${head}Kind</th>${head}Message</th>${head}Table</th>${head}Record</th>${head}Field</th>${head}Line</th></tr></thead>
<tbody>
<tr><td><span class="badge s-fail">✗ Fail</span></td><td><code>acl-missing:create</code></td><td>No create ACL on x_demo_task.</td><td>sys_db_object</td><td>x_demo_task (${"a".repeat(32)})</td><td>script</td><td>3</td></tr>
</tbody>
</table>
</details></td></tr>
<tr><td><span class="badge s-warn">! Warning</span></td><td><code>update-set-state</code></td><td>The update set is still in progress.</td></tr>
<tr><td><span class="badge s-pass">✓ Pass</span></td><td><code>connectivity-auth</code></td><td>Authenticated.</td></tr>
</tbody>
</table>
</main>
</body>
</html>
`,
  );
});

// --- verdict -----------------------------------------------------------------

test("the banner states the verdict: pass, fail and error", () => {
  const passed = formatHtml(summarize([pass("a"), warn("b")]));
  assert.match(passed, /<header class="banner s-pass">/);
  assert.match(banner(passed), /✓ Passed$/);

  const failed = formatHtml(summarize([pass("a"), fail("b")]));
  assert.match(failed, /<header class="banner s-fail">/);
  assert.match(banner(failed), /✗ Failed$/);

  const errored = formatHtml(summarize([pass("a"), error("b")]));
  assert.match(errored, /<header class="banner s-fail">/);
  assert.match(banner(errored), /✗ Failed$/);
  assert.ok(errored.includes('<span class="badge s-error">✗ Error</span>'));
  assert.ok(errored.includes("<li><b>1</b> errors</li>"));
});

test("--fail-on warn: a warn-only run fails and its warn row is a failure", () => {
  // What applyFailOn leaves under --fail-on warn: ok false, no fail row.
  const report = { ...summarize([pass("a"), warn("b", "soft")]), ok: false };
  const html = formatHtml(report, { failOn: "warn" });
  assert.match(banner(html), /✗ Failed$/);
  assert.ok(
    html.includes(
      '<span class="badge s-fail">✗ Fail (warning, --fail-on warn)</span></td><td><code>b</code>',
    ),
  );
  assert.ok(
    html.includes("<dt>Fails on</dt><dd>warnings (--fail-on warn)</dd>"),
  );
  // Without the threshold the same rows stay a warning and a pass.
  const plain = formatHtml(summarize([pass("a"), warn("b", "soft")]));
  assert.match(banner(plain), /✓ Passed$/);
  assert.ok(plain.includes('<span class="badge s-warn">! Warning</span>'));
  // A baseline row never gates.
  const accepted = formatHtml(
    { ...summarize([{ ...warn("b"), kind: "baseline" }]), ok: true },
    { failOn: "warn" },
  );
  assert.ok(accepted.includes('<span class="badge s-warn">! Warning</span>'));
});

test("a partial run is never shown as passed", () => {
  const ok = formatHtml(
    summarize([pass("a")], { partial: true, partialReasons: ["rerun-failed"] }),
    { instance: "dev" },
  );
  assert.match(ok, /<header class="banner s-warn">/);
  assert.doesNotMatch(banner(ok), /passed/i);
  assert.match(banner(ok), /! Partial run\n/);
  assert.ok(
    ok.includes(
      api
        .partialNote({ partial: true, partialReasons: ["rerun-failed"] })
        .replace(/'/g, "&#39;"),
    ),
  );
  assert.ok(ok.includes("<title>holdshort — dev — Partial run</title>"));

  const bad = formatHtml(
    summarize([fail("a")], { partial: true, partialReasons: ["max-requests"] }),
  );
  assert.match(bad, /<header class="banner s-fail">/);
  assert.match(banner(bad), /✗ Failed \(partial run\)\n/);
  assert.match(banner(bad), /--max-requests/);
});

// --- rows --------------------------------------------------------------------

test("rows are ordered fail, error, warn, pass, in run order within a group", () => {
  const html = formatHtml(
    summarize([
      pass("p1"),
      warn("w1"),
      error("e1"),
      fail("f1"),
      { name: "odd", status: "weird", message: "?" },
      pass("p2"),
      fail("f2"),
    ]),
  );
  const names = [
    ...html.matchAll(/<\/span><\/td><td><code>([^<]*)<\/code>/g),
  ].map((m) => m[1]);
  assert.deepEqual(names, ["f1", "odd", "f2", "e1", "w1", "p1", "p2"]);
  // An unknown status renders as a failure, as the summary counts it.
  assert.ok(
    html.includes(
      '<span class="badge s-fail">✗ Fail</span></td><td><code>odd</code>',
    ),
  );
});

test("a row that examined nothing is 'not examined', not a plain pass", () => {
  const html = formatHtml(
    summarize([
      { ...pass("na"), examined: false, skipReason: "notApplicable" },
      { ...warn("skipped"), examined: false, skipReason: "missingInput" },
      pass("real"),
    ]),
  );
  assert.ok(
    html.includes(
      '<span class="badge s-skip">– Not examined</span></td><td><code>na</code>',
    ),
  );
  assert.ok(
    html.includes(
      '<span class="badge s-warn">! Warning, not examined</span></td><td><code>skipped</code>',
    ),
  );
  assert.ok(
    html.includes(
      '<span class="badge s-pass">✓ Pass</span></td><td><code>real</code>',
    ),
  );
});

test("an empty report says no checks ran and a hand-built one still renders", () => {
  const html = formatHtml({ ok: true, results: [], summary: {} });
  assert.ok(html.includes("<p>No checks ran.</p>"));
  assert.ok(html.includes("<li><b>0</b> passed</li>"));
  const odd = formatHtml({
    ok: false,
    results: [
      { name: 7, status: "fail" },
      { name: "x", status: "fail", message: { a: 1 } },
    ],
    summary: { pass: "<b>", warn: -1, fail: 2.9, error: null },
  });
  assertInert(odd);
  assert.ok(odd.includes("<li><b>0</b> passed</li>"));
  assert.ok(odd.includes("<li><b>2</b> failed</li>"));
  assert.ok(odd.includes("{&quot;a&quot;:1}"));
});

test("remediation hints follow fail and warn rows only", () => {
  const checks = ["a", "b", "c", "d"].map((name) => ({
    name,
    run: () => pass(name),
    meta: { remediation: `Fix <${name}> & retry` },
  }));
  const html = formatHtml(
    summarize([pass("a"), warn("b"), fail("c"), error("d")]),
    { checks },
  );
  assert.ok(html.includes('<p class="fix">Fix: Fix &lt;b&gt; &amp; retry</p>'));
  assert.ok(html.includes('<p class="fix">Fix: Fix &lt;c&gt; &amp; retry</p>'));
  assert.ok(!html.includes("Fix &lt;a&gt;"));
  assert.ok(!html.includes("Fix &lt;d&gt;"));
});

// --- findings ----------------------------------------------------------------

const FINDINGS = {
  ...fail("acl", "2 gaps."),
  findings: [
    {
      id: "f1:0000000000000001",
      kind: "acl-missing:create",
      message: "No create ACL.",
      status: "fail",
      location: {
        table: "sys_db_object",
        sysId: "a".repeat(32),
        recordName: "x_task",
      },
    },
    {
      id: "f1:0000000000000002",
      kind: "acl-public:read",
      message: "Read ACL has no role.",
      status: "warn",
      location: {
        table: "sys_security_acl",
        sysId: "b".repeat(32),
        field: "script",
        line: 3,
      },
    },
    {
      id: "f1:0000000000000003",
      kind: "namespace",
      message: "Outside the scope.",
      location: { logicalId: "x_demo/x_other" },
    },
  ],
};

test("findings are listed per check in a details element", () => {
  const html = formatHtml(
    summarize([
      FINDINGS,
      { ...pass("quiet"), findings: [FINDINGS.findings[0]] },
    ]),
  );
  assert.ok(
    html.includes("<details open><summary>3 findings of acl</summary>"),
  );
  // A passing row's findings stay folded.
  assert.ok(html.includes("<details><summary>1 finding of quiet</summary>"));
  assert.ok(
    html.includes(
      `<tr><td><span class="badge s-fail">✗ Fail</span></td><td><code>acl-missing:create</code></td><td>No create ACL.</td><td>sys_db_object</td><td>x_task (${"a".repeat(32)})</td><td></td><td></td></tr>`,
    ),
  );
  assert.ok(
    html.includes(
      `<tr><td><span class="badge s-warn">! Warning</span></td><td><code>acl-public:read</code></td><td>Read ACL has no role.</td><td>sys_security_acl</td><td>${"b".repeat(32)}</td><td>script</td><td>3</td></tr>`,
    ),
  );
  // No status of its own: the row's. No record: the logical id.
  assert.ok(
    html.includes(
      '<tr><td><span class="badge s-fail">✗ Fail</span></td><td><code>namespace</code></td><td>Outside the scope.</td><td></td><td>x_demo/x_other</td><td></td><td></td></tr>',
    ),
  );
  assertInert(html);
});

test("truncated findings are noted with the count that was dropped", () => {
  const html = formatHtml(summarize([{ ...FINDINGS, findingsTruncated: 12 }]));
  assert.ok(html.includes("<summary>15 findings of acl</summary>"));
  assert.ok(html.includes('<p class="note">! 12 more findings not listed:'));
  // A row whose list was dropped whole still says so.
  const bare = formatHtml(summarize([{ ...fail("x"), findingsTruncated: 1 }]));
  assert.ok(bare.includes("<summary>1 finding of x</summary>"));
  assert.ok(bare.includes('<p class="note">! 1 more finding not listed:'));
  assert.ok(!formatHtml(summarize([FINDINGS])).includes("not listed"));
});

test("baselined findings are shown as accepted", () => {
  const html = formatHtml(
    summarize([
      {
        ...warn("acl", "1 finding accepted by the baseline."),
        kind: "baseline",
        findings: [
          { ...FINDINGS.findings[0], baselined: true },
          FINDINGS.findings[1],
        ],
      },
    ]),
  );
  assert.ok(
    html.includes(
      '<tr><td><span class="badge s-skip">– Accepted (baseline)</span></td><td><code>acl-missing:create</code>',
    ),
  );
  assert.ok(
    html.includes(
      '<tr><td><span class="badge s-warn">! Warning</span></td><td><code>acl-public:read</code>',
    ),
  );
});

// --- controls, coverage, seal ---------------------------------------------------

test("a control mapping adds the control table with the markdown statuses", () => {
  const controls = parseControlMapping(
    JSON.stringify({
      "Access <control>": ["a", "c"],
      Readiness: ["a"],
      Missing: ["zzz"],
    }),
    ["a", "b", "c", "zzz"],
  );
  const report = summarize([pass("a"), warn("b"), fail("c")]);
  const html = formatHtml(report, { controls });
  assert.ok(
    html.includes(
      "<p><strong>! Controls: 1 of 3 passed (1 failed, 1 not run)</strong></p>",
    ),
  );
  assert.ok(
    html.includes(
      '<tr><td>Access &lt;control&gt;</td><td><span class="badge s-fail">✗ failed</span></td><td><div><span class="badge s-pass">✓ passed</span> <code>a</code></div><div><span class="badge s-fail">✗ failed</span> <code>c</code></div></td></tr>',
    ),
  );
  assert.ok(
    html.includes(
      '<tr><td>Missing</td><td><span class="badge s-skip">– not run</span></td>',
    ),
  );
  // The same states the library reports.
  const states = api.controlStates(report, controls).map((s) => s.status);
  assert.deepEqual(states, ["fail", "pass", "not run"]);
  // After the checks, and absent without a mapping.
  assert.ok(
    html.indexOf("<h2>Controls</h2>") > html.indexOf("<h2>Checks</h2>"),
  );
  assert.ok(!formatHtml(report).includes("Controls"));
  assertInert(html);
});

const COVERAGE = {
  source: "update set",
  complete: true,
  records: 5,
  examinedRecords: 3,
  notExaminedRecords: 1,
  notExaminedTypes: 1,
  unclassified: 1,
  types: [
    { table: "sys_script", records: 3, examined: true },
    { table: "x_<odd>", records: 1, examined: false },
  ],
};

test("the coverage summary and the release seal are shown when present", () => {
  const seal = {
    algorithm: "holdshort-seal-v1",
    source: "update set",
    target: "c".repeat(32),
    complete: true,
    digest: "d".repeat(64),
    records: 5,
    sets: 2,
  };
  const html = formatHtml(summarize([pass("a")], { coverage: COVERAGE, seal }));
  assert.ok(
    html.includes(
      `<p><strong>${escapeHtml(api.coverageLine(COVERAGE))}</strong></p>`,
    ),
  );
  assert.ok(html.includes("<details><summary>2 record types</summary>"));
  assert.ok(
    html.includes(
      "<tr><td><code>sys_script</code></td><td>3</td><td>yes</td></tr>",
    ),
  );
  assert.ok(
    html.includes(
      "<tr><td><code>x_&lt;odd&gt;</code></td><td>1</td><td>no</td></tr>",
    ),
  );
  assert.ok(
    html.includes("<tr><td>unclassified</td><td>1</td><td>no</td></tr>"),
  );
  assert.ok(
    html.includes(`<dt>Release</dt><dd>update set ${"c".repeat(32)}</dd>`),
  );
  assert.ok(
    html.includes(`<dt>Digest</dt><dd><code>${"d".repeat(64)}</code></dd>`),
  );
  assert.ok(
    html.includes("<dt>Records</dt><dd>5 records in 2 update sets</dd>"),
  );
  assert.ok(html.includes("<dt>Algorithm</dt><dd>holdshort-seal-v1</dd>"));
  // Order: checks, coverage, seal.
  const at = (s) => html.indexOf(s);
  assert.ok(at("<h2>Checks</h2>") < at("<h2>Coverage</h2>"));
  assert.ok(at("<h2>Coverage</h2>") < at("<h2>Release seal</h2>"));

  const partial = formatHtml(
    summarize([pass("a")], {
      coverage: {
        ...COVERAGE,
        complete: false,
        note: "the read was <trimmed>",
      },
      seal: {
        ...seal,
        complete: false,
        digest: undefined,
        note: "the read was <trimmed>",
      },
    }),
  );
  assert.ok(
    partial.includes(
      "<p><strong>! Coverage (update set): incomplete, the read was &lt;trimmed&gt;;",
    ),
  );
  assert.ok(
    partial.includes(
      "<dt>Digest</dt><dd>! Not sealed: the read was &lt;trimmed&gt;.</dd>",
    ),
  );
  assertInert(partial);

  const none = formatHtml(summarize([pass("a")]));
  assert.ok(!none.includes("Coverage") && !none.includes("Release seal"));
});

// --- hostile text ---------------------------------------------------------------

const HOSTILE = [
  [
    "script",
    "<script>alert(1)</script>",
    "&lt;script&gt;alert(1)&lt;/script&gt;",
  ],
  [
    "attribute breakout",
    '"><img src=x onerror=alert(1)>',
    "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;",
  ],
  ["style breakout", "</style><script>", "&lt;/style&gt;&lt;script&gt;"],
  ["javascript url", "javascript:alert(1)", "javascript:alert(1)"],
  ["single-quote handler", "' onmouseover='x", "&#39; onmouseover=&#39;x"],
  ["comment end", "x --> <!-- y", "x --&gt; &lt;!-- y"],
  [
    "title breakout",
    "</title><base href=//evil>",
    "&lt;/title&gt;&lt;base href=//evil&gt;",
  ],
  ["entity", "&lt;b&gt; &#x3c;", "&amp;lt;b&amp;gt; &amp;#x3c;"],
  [
    "control and bidi",
    "a\u0000b\u001b[31mc\u202ed\u2066e\u0007f\r\ng\u2028h",
    "abcdef g h",
  ],
];

/** A report and options with `s` in every position that takes text. */
function hostileRun(s) {
  const finding = {
    id: s,
    kind: s,
    message: s,
    status: "fail",
    location: {
      table: s,
      sysId: s,
      recordName: `${s}!`,
      field: s,
      logicalId: s,
      line: 1,
    },
  };
  const report = {
    ok: false,
    results: [
      {
        name: s,
        status: "fail",
        message: s,
        findings: [finding],
        findingsTruncated: 2,
      },
      {
        name: `${s}2`,
        status: "warn",
        message: s,
        examined: false,
        skipReason: s,
      },
      { name: `${s}3`, status: s, message: s, kind: s },
      {
        name: `${s}4`,
        status: "pass",
        message: s,
        findings: [{ ...finding, baselined: true, location: { line: s } }],
      },
    ],
    summary: { pass: 1, warn: 1, fail: 2, error: 0 },
    partial: true,
    partialReasons: [s],
    coverage: {
      source: s,
      complete: false,
      records: 2,
      examinedRecords: 1,
      notExaminedRecords: 1,
      notExaminedTypes: 1,
      unclassified: 1,
      types: [{ table: s, records: 2, examined: false }],
      note: s,
    },
    seal: {
      algorithm: s,
      source: s,
      target: s,
      complete: false,
      records: 1,
      note: s,
    },
  };
  const opts = {
    title: s,
    instance: s,
    url: s,
    version: s,
    generatedAt: s,
    checks: [{ name: s, run: () => undefined, meta: { remediation: s } }],
    controls: [{ name: s, checks: [s, `${s}2`, "absent"] }],
  };
  return { report, opts };
}

for (const [label, text, escaped] of HOSTILE) {
  test(`hostile text is inert in every position: ${label}`, () => {
    const { report, opts } = hostileRun(text);
    const html = formatHtml(report, opts);
    assertInert(html);
    assert.ok(html.includes(CSP));
    // Every position shows the text, escaped.
    const positions = [
      `<title>${escaped} — `,
      `<h1>${escaped} — ${escaped}</h1>`,
      `<dt>Instance</dt><dd>${escaped}</dd>`,
      `<dt>Tool</dt><dd>holdshort ${escaped}</dd>`,
      `<dt>Generated</dt><dd>${escaped}</dd>`,
      `<td><code>${escaped}</code></td><td>${escaped}<p class="fix">Fix: ${escaped}</p></td>`,
      `<summary>3 findings of ${escaped}</summary>`,
      `<td><code>${escaped}</code></td><td>${escaped}</td><td>${escaped}</td><td>${escaped}! (${escaped})</td><td>${escaped}</td><td>1</td>`,
      `<tr><td>${escaped}</td><td><span class="badge s-fail">✗ failed</span></td>`,
      `</span> <code>${escaped}2</code></div>`,
      `Coverage (${escaped}): incomplete, ${escaped};`,
      `<tr><td><code>${escaped}</code></td><td>2</td><td>no</td></tr>`,
      `<dt>Sealed</dt><dd>${escaped} ${escaped}</dd>`,
      `<dt>Algorithm</dt><dd>${escaped}</dd>`,
      `Not sealed: ${escaped}.</dd>`,
    ];
    for (const p of positions) assert.ok(html.includes(p), `${label}: ${p}`);
    // A URL that is not one is not shown at all, and never becomes a link.
    assert.ok(!html.includes("Instance URL"));
    // A line that is not a number is dropped.
    assert.ok(html.includes("<td></td><td></td><td></td><td></td></tr>"));

    // The same holds in a multi-instance document and for an added note.
    const all = withHtmlNote(
      formatHtmlAll(
        [
          { name: text, report, url: text },
          { name: "b", report },
        ],
        opts,
      ),
      text,
    );
    assertInert(all);
    assert.ok(all.includes(`<li><strong>${escaped}</strong> `));
    assert.ok(all.includes(`<p class="note">${escaped}</p>`));
    assert.ok(all.includes(`<h2>${escaped} — ${escaped}</h2>`));
  });
}

test("a hostile but parseable URL is reduced to its origin, as text", () => {
  const html = formatHtml(summarize([pass("a")]), {
    url: 'https://user:secret@dev.example.com/a"onload="x?<script>=1#\'',
  });
  assertInert(html);
  assert.ok(
    html.includes("<dt>Instance URL</dt><dd>https://dev.example.com</dd>"),
  );
  assert.ok(
    html.includes("<title>holdshort — dev.example.com — Passed</title>"),
  );
  assert.ok(!html.includes("secret"));
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,<script>",
    "not a url",
  ]) {
    const none = formatHtml(summarize([pass("a")]), { url });
    assertInert(none);
    assert.ok(!none.includes("Instance URL"), url);
  }
});

test("a normal report has no script, no link and loads nothing", () => {
  const html = formatHtml(
    summarize([pass("a"), FINDINGS, warn("w")], { coverage: COVERAGE }),
    { instance: "dev", url: "https://dev.example.com", version: "1.0.0" },
  );
  assertInert(html);
  assert.doesNotMatch(
    html,
    /<(?:script|a|img|link|iframe|object|embed|form|base)\b/i,
  );
  assert.doesNotMatch(html, /\son\w+\s*=/i);
  assert.equal(
    html.match(/https?:\/\//g).length,
    1,
    "only the instance URL, as text",
  );
});

// --- several instances ----------------------------------------------------------

test("formatHtmlAll renders an overall verdict and a section per instance", () => {
  const dev = summarize([pass("a")]);
  const prod = summarize([pass("a"), fail("b")]);
  const html = formatHtmlAll(
    [
      { name: "dev", report: dev, url: "https://dev.example.com" },
      {
        name: "prod",
        report: prod,
        url: "https://prod.example.com",
        failOn: "warn",
      },
    ],
    { version: "1.2.3", generatedAt: "2026-01-02T03:04:05.000Z" },
  );
  assertInert(html);
  assert.ok(html.includes("<title>holdshort — 2 instances — Failed</title>"));
  assert.match(banner(html), /holdshort — 2 instances\n✗ Failed/);
  assert.ok(
    html.includes(
      '<li><strong>dev</strong> <span class="badge s-pass">✓ Passed</span></li>',
    ),
  );
  assert.ok(
    html.includes(
      '<li><strong>prod</strong> <span class="badge s-fail">✗ Failed</span></li>',
    ),
  );
  assert.equal(html.split('<section class="run">').length, 3);
  assert.ok(
    html.includes('<div class="banner s-pass">\n<h2>holdshort — dev</h2>'),
  );
  assert.ok(html.includes("<dd>https://prod.example.com</dd>"));
  // Shared identity is stated once; a threshold belongs to its instance.
  assert.equal(html.split("<dt>Tool</dt>").length, 2);
  assert.equal(html.split("<dt>Fails on</dt>").length, 2);

  const allOk = formatHtmlAll([{ name: "dev", report: dev }]);
  assert.ok(allOk.includes("<title>holdshort — 1 instance — Passed</title>"));
  const partial = formatHtmlAll([
    { name: "dev", report: dev },
    {
      name: "test",
      report: { ...dev, partial: true, partialReasons: ["rerun-failed"] },
    },
  ]);
  assert.doesNotMatch(banner(partial).split("\n")[1], /passed/i);
  assert.ok(
    partial.includes("<title>holdshort — 2 instances — Partial run</title>"),
  );
});

test("withHtmlNote adds one escaped paragraph after the banner", () => {
  const html = withHtmlNote(
    formatHtml(summarize([pass("a")])),
    "Replayed from <dir> $& $1",
  );
  assert.ok(
    html.includes(
      '</header>\n<p class="note">Replayed from &lt;dir&gt; $&amp; $1</p>\n<main>',
    ),
  );
  assert.equal(html.split('<p class="note">').length, 2);
  assertInert(html);
});
