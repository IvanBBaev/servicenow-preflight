import { test } from "node:test";
import assert from "node:assert/strict";

import {
  codeLines,
  describeHits,
  hitsToFindings,
  missingNote,
  optionalSourceTables,
  scanScripts,
  MAX_SCAN_HITS,
} from "../../build/checks/script-scan.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope, tracked } from "../helpers/seed.js";
import { findingId } from "../../build/findings.js";

const SCOPE_SYS_ID = "0123456789abcdef0123456789abcdef";
const CLAUSE = `sys_scope=${SCOPE_SYS_ID}`;
const EVAL = { id: "eval", regex: /\beval\s*\(/ };
const SOURCE = {
  table: "sys_script",
  nameField: "name",
  scriptFields: ["script"],
};

function ctxFor({ tables, ...fixtures }) {
  return {
    http: createFakeSnClient({
      ...fixtures,
      tables: tablesInScope(tables, "x_app", {
        sys_scope: SCOPE_SYS_ID,
        active: "true",
      }),
    }),
  };
}

test("codeLines keeps line count and drops // comment lines", () => {
  const lines = codeLines("a();\n  // eval(x)\nb();");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "a();");
  assert.equal(lines[1].trim(), "");
  assert.equal(lines[2], "b();");
});

test("codeLines skips a block comment spanning lines, keeps code after it", () => {
  const lines = codeLines("x(); /* start\n eval(a)\n end */ eval(b);\nz();");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^x\(\);/);
  assert.doesNotMatch(lines[1], /eval/);
  assert.match(lines[2], /eval\(b\)/);
  assert.doesNotMatch(lines[2], /end/);
  assert.equal(lines[3], "z();");
});

test("codeLines treats comment markers inside strings as text", () => {
  const [line] = codeLines(
    "var u = 'https://x.example.com/*'; var v = \"//\";",
  );
  assert.match(line, /https:\/\/x\.example\.com\/\*/);
  assert.match(line, /var v = "\/\/";/);
  // Escaped quote stays inside the string; a trailing // comment is dropped.
  const [esc] = codeLines("var s = 'it\\'s // here'; // gone");
  assert.match(esc, /here'/);
  assert.doesNotMatch(esc, /gone/);
});

test("codeLines: backslash in code escapes, strings end at newline, templates span", () => {
  assert.doesNotMatch(codeLines("var r = /\\/\\//; eval(1);")[0], /^$/);
  assert.match(codeLines("var r = /\\/\\//; eval(1);")[0], /eval/);
  const unterminated = codeLines("var a = 'open\n// comment\neval(2)");
  assert.equal(unterminated[1].trim(), "");
  assert.match(unterminated[2], /eval/);
  const tpl = codeLines("var t = `a\n// not a comment\n`; c();");
  assert.match(tpl[1], /not a comment/);
  assert.match(tpl[2], /c\(\)/);
  assert.deepEqual(codeLines("a\r\nb"), ["a", "b"]);
});

test("scanScripts reports artifact, field and line — never the matched text", async () => {
  const ctx = ctxFor({
    tables: {
      sys_script: [
        {
          sys_id: "s1",
          name: "BR One",
          script: "a();\n/* eval(x)\n*/\n  eval(y);",
        },
        { sys_id: "s2", name: "", script: "ok();" },
        { sys_id: "s3", name: "Empty", script: "   " },
      ],
    },
    totalCounts: { sys_script: 3 },
  });
  const res = await scanScripts(ctx, CLAUSE, [SOURCE], [EVAL]);
  assert.equal(res.scanned, 3);
  assert.deepEqual(res.trimmed, []);
  assert.deepEqual(res.ambiguous, []);
  assert.equal(res.dropped, 0);
  assert.deepEqual(res.hits, [
    {
      table: "sys_script",
      sysId: "s1",
      name: "BR One",
      field: "script",
      line: 4,
      patternId: "eval",
    },
  ]);
  assert.deepEqual(res.artifacts, ["sys_script:s1"]);
  assert.equal(describeHits(res.hits), "BR One (script:4, eval)");
});

test("scanScripts builds a scoped, active-only query with the source fields", async () => {
  const { http, calls: seen } = tracked(
    ctxFor({
      tables: { sys_ui_policy: [] },
      totalCounts: { sys_ui_policy: 0 },
    }).http,
  );
  const res = await scanScripts(
    { http },
    CLAUSE,
    [
      {
        table: "sys_ui_policy",
        nameField: "short_description",
        scriptFields: ["script_true", "script_false"],
        extraQuery: "run_scripts=true",
      },
    ],
    [EVAL],
  );
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0].params.sysparm_query,
    `${CLAUSE}^active=true^run_scripts=true`,
  );
  assert.equal(
    seen[0].params.sysparm_fields,
    "sys_id,short_description,script_true,script_false",
  );
  assert.equal(res.scanned, 0);
  assert.deepEqual(res.ambiguous, []);
});

test("scanScripts never filters or projects by active on a noActiveFlag source", async () => {
  const widgets = {
    table: "sp_widget",
    nameField: "name",
    scriptFields: ["script", "client_script", "link"],
    noActiveFlag: true,
  };
  for (const options of [{}, { includeInactive: true }]) {
    const { http, calls: seen } = tracked(
      ctxFor({
        tables: {
          sp_widget: [
            {
              sys_id: "w1",
              name: "Widget",
              script: "eval(a);",
              client_script: "",
              link: "ok();\neval(b);",
            },
          ],
          sys_script: [],
        },
        totalCounts: { sp_widget: 1, sys_script: 0 },
      }).http,
    );
    const res = await scanScripts(
      { http },
      CLAUSE,
      [widgets, SOURCE],
      [EVAL],
      options,
    );
    assert.equal(seen[0].params.sysparm_query, CLAUSE);
    assert.equal(
      seen[0].params.sysparm_fields,
      "sys_id,name,script,client_script,link",
    );
    // A source with the column keeps its filter (or its projection).
    assert.equal(
      seen[1].params.sysparm_query,
      options.includeInactive ? CLAUSE : `${CLAUSE}^active=true`,
    );
    assert.equal(
      seen[1].params.sysparm_fields,
      options.includeInactive
        ? "sys_id,name,script,active"
        : "sys_id,name,script",
    );
    assert.equal(res.scanned, 1);
    assert.deepEqual(
      res.hits.map((h) => [h.table, h.sysId, h.field, h.line, h.inactive]),
      [
        ["sp_widget", "w1", "script", 1, undefined],
        ["sp_widget", "w1", "link", 2, undefined],
      ],
    );
  }
});

test("scanScripts skips a missing optional table and still throws for any other failure", async () => {
  const optional = {
    table: "sp_widget",
    nameField: "name",
    scriptFields: ["script"],
    noActiveFlag: true,
    optional: true,
  };
  const seeded = {
    tables: { sys_script: [{ sys_id: "s1", name: "BR", script: "eval(x)" }] },
    totalCounts: { sys_script: 1 },
  };
  const missing = await scanScripts(
    ctxFor({ ...seeded, fail: { table: { sp_widget: { http: 404 } } } }),
    CLAUSE,
    [optional, SOURCE],
    [EVAL],
  );
  assert.deepEqual(missing.missing, ["sp_widget"]);
  assert.deepEqual(missing.trimmed, []);
  assert.deepEqual(missing.ambiguous, []);
  assert.equal(missing.scanned, 1);
  assert.equal(missing.hits.length, 1);
  assert.equal(
    missingNote(missing.missing),
    " (Skipped sp_widget: table not found — the plugin that provides it is not installed.)",
  );
  assert.equal(missingNote([]), "");

  const present = await scanScripts(ctxFor(seeded), CLAUSE, [SOURCE], [EVAL]);
  assert.deepEqual(present.missing, []);

  // Not ServiceNow's own "no such table" answer: the read failed.
  for (const failure of [
    { http: 404, body: { raw: "<html>404</html>" } },
    { http: 500 },
    { forbidden: true },
    { network: true },
  ]) {
    await assert.rejects(
      scanScripts(
        ctxFor({ ...seeded, fail: { table: { sp_widget: failure } } }),
        CLAUSE,
        [optional, SOURCE],
        [EVAL],
      ),
      JSON.stringify(failure),
    );
  }
  // A source that is not optional never swallows a missing table.
  await assert.rejects(
    scanScripts(
      ctxFor({ ...seeded, fail: { table: { sys_script: { http: 404 } } } }),
      CLAUSE,
      [optional, SOURCE],
      [EVAL],
    ),
    (err) => err.status === 404,
  );
});

test("optionalSourceTables lists the distinct tables of the optional sources", () => {
  assert.deepEqual(
    optionalSourceTables([
      SOURCE,
      { ...SOURCE, table: "sp_widget", optional: true },
      { ...SOURCE, table: "sp_widget", optional: true },
    ]),
    ["sp_widget"],
  );
  assert.deepEqual(optionalSourceTables([SOURCE]), []);
});

test("scanScripts collects trimmed and ambiguous sources", async () => {
  const ctx = ctxFor({
    tables: {
      sys_script: [],
      sys_script_include: [],
      sys_ui_script: [{ sys_id: "u1", name: "U", script: "x" }],
    },
    totalCounts: { sys_script: 4, sys_ui_script: 2 },
  });
  const res = await scanScripts(
    ctx,
    CLAUSE,
    [
      SOURCE,
      {
        table: "sys_script_include",
        nameField: "name",
        scriptFields: ["script"],
      },
      { table: "sys_ui_script", nameField: "name", scriptFields: ["script"] },
    ],
    [EVAL],
  );
  assert.deepEqual(res.trimmed, ["sys_script.script", "sys_ui_script.script"]);
  assert.deepEqual(res.ambiguous, ["sys_script_include.script"]);
  assert.equal(res.scanned, 1);
});

test("scanScripts caps hits at MAX_SCAN_HITS and counts the rest", async () => {
  const body = Array.from({ length: MAX_SCAN_HITS + 7 }, () => "eval(1);").join(
    "\n",
  );
  const ctx = ctxFor({
    tables: { sys_script: [{ sys_id: "s1", name: "Big", script: body }] },
    totalCounts: { sys_script: 1 },
  });
  const res = await scanScripts(
    ctx,
    CLAUSE,
    [SOURCE],
    [{ id: "eval", regex: /eval/g }],
  );
  assert.equal(res.hits.length, MAX_SCAN_HITS);
  assert.equal(res.dropped, 7);
  assert.deepEqual(res.artifacts, ["sys_script:s1"]);
  assert.match(
    describeHits(res.hits.slice(0, 1), res.dropped),
    /^Big \(script:1, eval\), … and 7 more$/,
  );
});

test("scanScripts unwraps non-string field values and labels by sys_id", async () => {
  const ctx = ctxFor({
    tables: {
      sys_script: [
        { sys_id: "s9", script: { value: "eval(z)" } },
        { script: "eval(q)" },
      ],
    },
    totalCounts: { sys_script: 2 },
  });
  const res = await scanScripts(ctx, CLAUSE, [SOURCE], [EVAL]);
  assert.deepEqual(
    res.hits.map((h) => h.name),
    ["s9", "(unnamed)"],
  );
  assert.deepEqual(res.artifacts, ["sys_script:s9", "sys_script:(unnamed)"]);
});

test("hitsToFindings maps a hit to a finding with kind, location, line and id", async () => {
  const scan = await scanScripts(
    ctxFor({
      tables: {
        sys_script: [
          { sys_id: "s1", name: "Rule", script: "a();\nb();\neval(x);" },
        ],
      },
    }),
    CLAUSE,
    [SOURCE],
    [EVAL],
  );
  const out = hitsToFindings("my-check", scan.hits, scan.dropped);
  assert.equal(out.findingsTruncated, undefined);
  assert.equal(out.findings.length, 1);
  const [f] = out.findings;
  assert.equal(f.kind, "pattern:eval");
  assert.equal(f.message, "eval in sys_script.script of Rule (line 3)");
  assert.deepEqual(f.location, {
    table: "sys_script",
    sysId: "s1",
    field: "script",
    recordName: "Rule",
    line: 3,
  });
  assert.equal(f.status, undefined);
  assert.equal(
    f.id,
    findingId("my-check", "pattern:eval", {
      table: "sys_script",
      sysId: "s1",
      field: "script",
    }),
  );
  assert.deepEqual(hitsToFindings("my-check", []), {});
});

test("hitsToFindings ids ignore the line but stay distinct for repeats in one field", () => {
  const hit = {
    table: "sys_script",
    sysId: "s1",
    name: "Rule",
    field: "script",
    line: 2,
    patternId: "eval",
  };
  const moved = hitsToFindings("c", [{ ...hit, line: 9 }]).findings[0];
  const first = hitsToFindings("c", [hit]).findings[0];
  assert.equal(moved.id, first.id);
  const both = hitsToFindings("c", [hit, { ...hit, line: 5 }]).findings;
  assert.equal(both.length, 2);
  assert.equal(both[0].id, first.id);
  assert.notEqual(both[0].id, both[1].id);
  assert.match(both[1].id, /^f1:[0-9a-f]{16}$/);
  assert.equal(both[1].location.line, 5);
  assert.equal(both[1].location.logicalId, undefined);
  // An empty sys_id is left out of the location.
  const anon = hitsToFindings("c", [{ ...hit, sysId: "" }]).findings[0];
  assert.equal(anon.location.sysId, undefined);
});

test("hitsToFindings never carries the matched source text", async () => {
  const secret = "eval(superSecretToken42)";
  const scan = await scanScripts(
    ctxFor({
      tables: {
        sys_script: [
          { sys_id: "s1", name: "Rule", script: `x();\n${secret};` },
        ],
      },
    }),
    CLAUSE,
    [SOURCE],
    [EVAL],
  );
  const { findings } = hitsToFindings("c", scan.hits, scan.dropped);
  assert.equal(findings.length, 1);
  const text = JSON.stringify(findings);
  assert.doesNotMatch(text, /superSecretToken42/);
  assert.doesNotMatch(text, /eval\(/);
});

test("hitsToFindings reports the dropped count as findingsTruncated", () => {
  const hit = {
    table: "sys_script",
    sysId: "s1",
    name: "Rule",
    field: "script",
    line: 1,
    patternId: "eval",
  };
  const out = hitsToFindings("c", [hit], 7);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findingsTruncated, 7);
  assert.deepEqual(hitsToFindings("c", [], 3), { findingsTruncated: 3 });
});
