import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatMarkdown,
  formatMarkdownAll,
} from "../../build/report/markdown.js";
import * as api from "../../build/api/report.js";

function summarize(results) {
  const summary = { pass: 0, warn: 0, fail: 0, error: 0 };
  for (const r of results) {
    if (r.status === "pass") summary.pass += 1;
    else if (r.status === "warn") summary.warn += 1;
    else summary.fail += 1;
  }
  return { ok: summary.fail === 0, results, summary };
}

const pass = (name, message = "ok") => ({ name, status: "pass", message });
const warn = (name, message = "hm") => ({ name, status: "warn", message });
const fail = (name, message = "bad") => ({ name, status: "fail", message });

/** The table rows (lines starting with `| ` after the header separator). */
function rows(md) {
  return md
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("| | Check"));
}

test("formatMarkdown renders heading, bold summary and a table", () => {
  const md = formatMarkdown(
    summarize([pass("a"), warn("b"), fail("c", "broken")]),
    "dev",
  );
  const lines = md.split("\n");
  assert.equal(lines[0], "### holdshort — dev — ❌ failed");
  assert.equal(lines[2], "**1 passed, 1 warning, 1 failed**");
  assert.ok(md.includes("| | Check | Result |\n|---|---|---|\n"));
  assert.ok(md.includes("| ❌ | `c` | broken |"));
  assert.ok(md.endsWith("|\n"));
});

test("formatMarkdown defaults the target to 'preflight' and shows a pass verdict", () => {
  const md = formatMarkdown(summarize([pass("a"), warn("b"), warn("c")]));
  assert.match(md, /^### holdshort — preflight — ✅ passed\n/);
  assert.match(md, /\*\*1 passed, 2 warnings, 0 failed\*\*/);
});

test("formatMarkdown honours a custom title", () => {
  const md = formatMarkdown(summarize([pass("a")]), "test", {
    title: "Gate | prod",
  });
  assert.match(md, /^### Gate \\\| prod — test — ✅ passed/);
});

const ESCAPES = [
  ["pipe", "a|b", "a\\|b"],
  ["LF", "a\nb", "a b"],
  ["CRLF", "a\r\nb", "a b"],
  ["CR", "a\rb", "a b"],
  ["angle brackets", "<script>", "&lt;script&gt;"],
  ["backtick", "use `x`", "use 'x'"],
  ["acceptance case", "a|b\nc", "a\\|b c"],
];

for (const [label, input, expected] of ESCAPES) {
  test(`formatMarkdown escapes ${label} in a message`, () => {
    const md = formatMarkdown(summarize([fail("chk", input)]));
    const body = rows(md);
    assert.equal(body.length, 1, md);
    assert.equal(body[0], `| ❌ | \`chk\` | ${expected} |`);
  });
}

test("formatMarkdown escapes the check name inside its code span", () => {
  const md = formatMarkdown(summarize([fail("we`ird|name", "x")]));
  assert.equal(rows(md)[0], "| ❌ | `we'ird\\|name` | x |");
});

test("formatMarkdown orders fail → warn → pass, stable within a group", () => {
  const md = formatMarkdown(
    summarize([
      pass("p1"),
      warn("w1"),
      fail("f1"),
      pass("p2"),
      fail("f2"),
      warn("w2"),
    ]),
  );
  const names = rows(md).map((l) => l.split("`")[1]);
  assert.deepEqual(names, ["f1", "f2", "w1", "w2", "p1", "p2"]);
});

test("formatMarkdown renders an unknown status as a failure row, first", () => {
  const md = formatMarkdown(
    summarize([pass("p"), { name: "odd", status: "weird", message: "?" }]),
  );
  assert.deepEqual(rows(md), ["| ❌ | `odd` | ? |", "| ✅ | `p` | ok |"]);
});

test("formatMarkdown keeps up to five pass rows in the main table", () => {
  const results = [fail("f"), ...[1, 2, 3, 4, 5].map((n) => pass(`p${n}`))];
  const md = formatMarkdown(summarize(results));
  assert.ok(!md.includes("<details>"));
  assert.equal(rows(md).length, 6);
});

test("formatMarkdown folds more than five pass rows into <details>", () => {
  const results = [warn("w"), ...[1, 2, 3, 4, 5, 6].map((n) => pass(`p${n}`))];
  const md = formatMarkdown(summarize(results));
  const [main, folded] = md.split("<details>");
  assert.equal(rows(main).length, 1);
  assert.match(main, /`w`/);
  assert.match(folded, /^<summary>6 passed<\/summary>\n\n\| \| Check/);
  assert.equal(rows(folded).length, 6);
  assert.match(md, /<\/details>\n$/);
});

test("Markdown keeps an unexamined ATF pass outside the folded results", () => {
  const atf = {
    ...pass("atf-run", "No applicable tests"),
    examined: false,
    skipReason: "notApplicable",
  };
  const results = [...[1, 2, 3, 4, 5, 6].map((n) => pass(`p${n}`)), atf];
  const report = summarize(results);
  const [main, folded] = formatMarkdown(report).split("<details>");
  assert.match(main, /✅ passed/);
  assert.match(main, /⚠️ ATF pass unconfirmed/);
  assert.deepEqual(rows(main), ["| ⏸️ | `atf-run` | No applicable tests |"]);
  assert.match(folded, /^<summary>6 passed<\/summary>/);
  assert.doesNotMatch(folded, /atf-run/);
  assert.equal(report.summary.pass, 7);
  assert.equal(atf.status, "pass");
});

test("Markdown keeps ATF notices separate from partial runs", () => {
  const unavailable = {
    ok: false,
    partial: true,
    results: [
      warn("atf-run", "Pending"),
      { name: "atf-run", status: "error", message: "Read failed" },
    ],
    summary: { pass: 0, warn: 1, fail: 0, error: 1 },
  };
  const verified = summarize([
    pass("atf-run"),
    { ...pass("other"), examined: false },
  ]);
  const md = formatMarkdownAll([
    { name: "dev", report: unavailable },
    { name: "test", report: verified },
  ]);
  assert.equal(
    md.split("\n")[0],
    "**dev** ❌ (partial) (ATF pass unconfirmed) · **test** ✅",
  );
  assert.match(md, /⚠️ Partial run/);
  assert.equal(md.match(/⚠️ ATF pass unconfirmed/g).length, 1);
  assert.deepEqual(rows(md), [
    "| 🛑 | `atf-run` | Read failed |",
    "| ⚠️ | `atf-run` | Pending |",
    "| ✅ | `atf-run` | ok |",
    "| ✅ | `other` | ok |",
  ]);
  const pending = formatMarkdown(summarize([warn("atf-run", "Pending")]));
  assert.match(pending, /ATF pass unconfirmed/);
  assert.deepEqual(rows(pending), ["| ⚠️ | `atf-run` | Pending |"]);
  assert.doesNotMatch(
    formatMarkdown(summarize([fail("atf-run")])),
    /ATF pass unconfirmed/,
  );
});

test("formatMarkdown with only passes over the threshold emits just <details>", () => {
  const results = [1, 2, 3, 4, 5, 6, 7].map((n) => pass(`p${n}`));
  const md = formatMarkdown(summarize(results));
  const [head] = md.split("<details>");
  assert.equal(rows(head).length, 0);
  assert.ok(!head.includes("| | Check"));
  assert.match(md, /<summary>7 passed<\/summary>/);
});

test("formatMarkdown handles an empty result list", () => {
  const md = formatMarkdown(summarize([]), "dev");
  assert.match(md, /\*\*0 passed, 0 warnings, 0 failed\*\*/);
  assert.match(md, /_No checks ran\._\n$/);
  assert.ok(!md.includes("| | Check"));
});

test("formatMarkdownAll leads with a roll-up and adds one block per instance", () => {
  const md = formatMarkdownAll([
    { name: "dev", report: summarize([pass("a")]) },
    { name: "test", report: summarize([fail("a")]) },
  ]);
  const lines = md.split("\n");
  assert.equal(lines[0], "**dev** ✅ · **test** ❌");
  const headings = lines.filter((l) => l.startsWith("### "));
  assert.deepEqual(headings, [
    "### holdshort — dev — ✅ passed",
    "### holdshort — test — ❌ failed",
  ]);
});

test("formatMarkdownAll passes the title option through", () => {
  const md = formatMarkdownAll(
    [{ name: "dev", report: summarize([pass("a")]) }],
    { title: "Gate" },
  );
  assert.match(md, /^### Gate — dev — ✅ passed$/m);
});

/** Minimal check stubs; only `name` and `meta` matter to the reporter. */
const check = (name, remediation) => ({
  name,
  ...(remediation === undefined ? {} : { meta: { remediation } }),
  run: () => ({ name, status: "pass", message: "ok" }),
});

test("formatMarkdown without checks renders no Fix lines", () => {
  const md = formatMarkdown(summarize([fail("f"), warn("w")]));
  assert.ok(!md.includes("Fix:"));
  assert.ok(!md.includes("<sub>"));
});

test("formatMarkdown with checks adds a Fix line to fail and warn rows", () => {
  const md = formatMarkdown(
    summarize([fail("f", "broken"), warn("w")]),
    "dev",
    {
      checks: [check("f", "Repair the ACL."), check("w", "Rotate the job.")],
    },
  );
  assert.deepEqual(rows(md), [
    "| ❌ | `f` | broken<br><sub>Fix: Repair the ACL.</sub> |",
    "| ⚠️ | `w` | hm<br><sub>Fix: Rotate the job.</sub> |",
  ]);
});

test("formatMarkdown gives a pass row no Fix line, even with remediation", () => {
  const md = formatMarkdown(summarize([pass("p"), fail("f")]), undefined, {
    checks: [check("p", "Never shown."), check("f", "Shown.")],
  });
  assert.deepEqual(rows(md), [
    "| ❌ | `f` | bad<br><sub>Fix: Shown.</sub> |",
    "| ✅ | `p` | ok |",
  ]);
  assert.ok(!md.includes("Never shown."));
});

test("formatMarkdown skips the Fix line for a check without meta.remediation or not in the list", () => {
  const md = formatMarkdown(
    summarize([fail("bare"), fail("absent")]),
    undefined,
    {
      checks: [check("bare"), { name: "other", meta: {}, run: () => null }],
    },
  );
  assert.deepEqual(rows(md), [
    "| ❌ | `bare` | bad |",
    "| ❌ | `absent` | bad |",
  ]);
});

test("formatMarkdown adds the Fix line to folded-layout warn rows too", () => {
  const results = [warn("w"), ...[1, 2, 3, 4, 5, 6].map((n) => pass(`p${n}`))];
  const md = formatMarkdown(summarize(results), undefined, {
    checks: [check("w", "Do it."), check("p1", "Hidden.")],
  });
  const [main, folded] = md.split("<details>");
  assert.deepEqual(rows(main), ["| ⚠️ | `w` | hm<br><sub>Fix: Do it.</sub> |"]);
  assert.ok(!folded.includes("Fix:"));
});

for (const [label, input, expected] of ESCAPES) {
  test(`formatMarkdown escapes ${label} in remediation text`, () => {
    const md = formatMarkdown(summarize([fail("chk", "m")]), undefined, {
      checks: [check("chk", input)],
    });
    const body = rows(md);
    assert.equal(body.length, 1, md);
    assert.equal(
      body[0],
      `| ❌ | \`chk\` | m<br><sub>Fix: ${expected}</sub> |`,
    );
  });
}

test("formatMarkdownAll applies remediation hints in every instance block", () => {
  const md = formatMarkdownAll(
    [
      { name: "dev", report: summarize([pass("a"), warn("b")]) },
      { name: "prod", report: summarize([fail("a", "gone")]) },
    ],
    { checks: [check("a", "Fix a."), check("b", "Fix b.")] },
  );
  const [, dev, prod] = md.split("### ");
  assert.deepEqual(rows(dev), [
    "| ⚠️ | `b` | hm<br><sub>Fix: Fix b.</sub> |",
    "| ✅ | `a` | ok |",
  ]);
  assert.deepEqual(rows(prod), [
    "| ❌ | `a` | gone<br><sub>Fix: Fix a.</sub> |",
  ]);
  assert.match(md, /^\*\*dev\*\* ✅ · \*\*prod\*\* ❌\n/);
});

test("formatMarkdownAll without checks renders no Fix lines", () => {
  const md = formatMarkdownAll([
    { name: "dev", report: summarize([fail("a")]) },
    { name: "prod", report: summarize([warn("b")]) },
  ]);
  assert.ok(!md.includes("Fix:"));
});

test("the Markdown formatters are part of the public API", () => {
  assert.equal(api.formatMarkdown, formatMarkdown);
  assert.equal(api.formatMarkdownAll, formatMarkdownAll);
});

// --- N-27: control table ----------------------------------------------------

const errored = (name) => ({ name, status: "error", message: "read failed" });

/** The control table's lines (header excluded), from the control header on. */
function controlRows(md) {
  const lines = md.split("\n");
  const start = lines.indexOf("| | Control | Status | Checks |");
  assert.ok(start >= 0, "the control table is rendered");
  const out = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("| ")) break;
    out.push(line);
  }
  return out;
}

test("formatMarkdown renders a control table with honest statuses (N-27)", () => {
  const report = summarize([
    pass("a"),
    pass("b"),
    warn("c", "Skipped: no scope set"),
    fail("d"),
    errored("e"),
  ]);
  const controls = api.parseControlMapping(
    JSON.stringify({
      "All green": ["a", "b"],
      "Has a skip": ["a", "c"],
      "Has a failure": ["d", "c"],
      "Has an error": ["e", "d"],
      "Partly not run": ["a", "z"],
    }),
    ["a", "b", "c", "d", "e", "z"],
  );
  const md = formatMarkdown(report, "dev", { controls });
  assert.ok(
    md.includes(
      "⚠️ **Controls: 1 of 5 passed (1 failed, 1 error, 1 not run, 1 warning)**",
    ),
  );
  assert.deepEqual(controlRows(md), [
    "| ✅ | All green | passed | ✅ `a` passed<br>✅ `b` passed |",
    "| ⚠️ | Has a skip | warning | ✅ `a` passed<br>⚠️ `c` warning |",
    "| ❌ | Has a failure | failed | ❌ `d` failed<br>⚠️ `c` warning |",
    "| 🛑 | Has an error | error | 🛑 `e` error<br>❌ `d` failed |",
    "| ⏸️ | Partly not run | not run | ✅ `a` passed<br>⏸️ `z` not run |",
  ]);
  // The table comes after the check results.
  assert.ok(md.indexOf("| | Check | Result |") < md.indexOf("| | Control |"));
});

test("formatMarkdown counts a control passed only when all its checks passed (N-27)", () => {
  const controls = api.parseControlMapping('{"C1":["a"],"C2":["b"]}', [
    "a",
    "b",
  ]);
  const md = formatMarkdown(summarize([pass("a"), pass("b")]), "dev", {
    controls,
  });
  assert.ok(md.includes("\n**Controls: 2 of 2 passed**\n"));
  // A partial run (b deselected) never reads as a pass.
  const partial = formatMarkdown(summarize([pass("a")]), "dev", { controls });
  assert.ok(partial.includes("⚠️ **Controls: 1 of 2 passed (1 not run)**"));
  // No checks ran at all: every control is not run.
  const none = formatMarkdown(summarize([]), "dev", { controls });
  assert.ok(none.includes("_No checks ran._"));
  assert.ok(none.includes("⚠️ **Controls: 0 of 2 passed (2 not run)**"));
});

test("formatMarkdown takes the worst row of a repeated name and fails an unknown status (N-27)", () => {
  const controls = api.parseControlMapping('{"C":["a"]}', ["a"]);
  const twice = formatMarkdown(summarize([pass("a"), warn("a")]), "dev", {
    controls,
  });
  assert.deepEqual(controlRows(twice), [
    "| ⚠️ | C | warning | ⚠️ `a` warning |",
  ]);
  const odd = formatMarkdown(
    summarize([{ name: "a", status: "bogus", message: "?" }]),
    "dev",
    { controls },
  );
  assert.deepEqual(controlRows(odd), ["| ❌ | C | failed | ❌ `a` failed |"]);
  // A baselined row is a warn, never a pass.
  const baselined = formatMarkdown(
    summarize([
      { name: "a", status: "warn", kind: "baseline", message: "Baselined" },
    ]),
    "dev",
    { controls },
  );
  assert.deepEqual(controlRows(baselined), [
    "| ⚠️ | C | warning | ⚠️ `a` warning |",
  ]);
});

test("formatMarkdown neutralises control names (N-27)", () => {
  const name =
    "SOX | [click](https://x.test) ![i](y) @org/team <b>&</b> `c` *e*\u001b[31m\u202e\nnext";
  const controls = api.parseControlMapping(JSON.stringify({ [name]: ["a"] }), [
    "a",
  ]);
  const [row] = controlRows(
    formatMarkdown(summarize([pass("a")]), "dev", { controls }),
  );
  assert.equal(
    row,
    "| ✅ | SOX \\| \\[click\\]\\(https:<!-- -->//x.test\\) \\!\\[i\\]\\(y\\) @<!-- -->org/team &lt;b&gt;&amp;&lt;/b&gt; 'c' \\*e\\* next | passed | ✅ `a` passed |",
  );
});

test("formatMarkdownAll renders a control table per instance (N-27)", () => {
  const controls = api.parseControlMapping('{"C":["a"]}', ["a"]);
  const md = formatMarkdownAll(
    [
      { name: "dev", report: summarize([pass("a")]) },
      { name: "prod", report: summarize([fail("a")]) },
    ],
    { controls },
  );
  assert.ok(md.includes("**Controls: 1 of 1 passed**"));
  assert.ok(md.includes("⚠️ **Controls: 0 of 1 passed (1 failed)**"));
});

test("formatMarkdown without controls renders no control table (N-27)", () => {
  const md = formatMarkdown(summarize([pass("a")]), "dev");
  assert.ok(!md.includes("Controls:"));
  assert.ok(!md.includes("| Control |"));
});

test("a bare URL in instance text never becomes a link", () => {
  // GitHub autolinks http://, https:// and www. without any link syntax.
  const out = formatMarkdown({
    ok: false,
    summary: { pass: 0, warn: 0, fail: 1, error: 0 },
    results: [
      {
        name: "a",
        status: "fail",
        message: "see https://evil.example/x or WWW.evil.example",
      },
    ],
  });
  assert.match(
    out,
    /see https:<!-- -->\/\/evil\.example\/x or WWW<!-- -->\.evil\.example/,
  );
});
