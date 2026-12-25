import { test } from "node:test";
import assert from "node:assert/strict";

import { rowcountForCount } from "../../build/checks/rowcount-for-count.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import {
  SERVER_SCRIPT_SOURCES,
  sourceTables,
} from "../../build/checks/script-scan.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope, tracked } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";

/** The server script tables, as the shared scanner lists them. */
const TABLES = sourceTables(SERVER_SCRIPT_SOURCES);

/** Fake client; each table's pre-trim count defaults to its seeded rows (`null` omits it). */
function makeHttp({ tables = {}, totalCounts = {}, fail } = {}) {
  const counts = {};
  for (const t of TABLES) {
    const override = totalCounts[t];
    if (override === null) continue;
    counts[t] = override ?? tables[t]?.length ?? 0;
  }
  return createFakeSnClient({
    tables: tablesInScope(tables, SCOPE, { active: "true" }),
    totalCounts: counts,
    fail,
  });
}

function run(http, extra = {}) {
  return rowcountForCount.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

/** One Script Include named Util holding `script`. */
function include(script) {
  return { sys_script_include: [{ sys_id: "i1", name: "Util", script }] };
}

const scan = (script) => run(makeHttp({ tables: include(script) }));

const lines = (result) => (result.findings ?? []).map((f) => f.location.line);

test("rowcount-for-count is registered with advisory rule 3.1 metadata", () => {
  assert.equal(
    defaultChecks.filter((c) => c.name === "rowcount-for-count").length,
    1,
  );
  const { meta } = rowcountForCount;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "3.1");
  assert.equal(meta.severity, "advisory");
  assert.equal(meta.cwe, undefined);
  assert.equal(typeof RULE_TITLES["3.1"], "string");
  assert.deepEqual([...meta.tables], TABLES);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /GlideAggregate/);
  assert.match(meta.remediation, /addAggregate\('COUNT'\)/);
});

test("warns when no scope is set, without reading anything", async () => {
  const { http, calls } = tracked(makeHttp());
  const result = await rowcountForCount.run({
    instanceUrl: INSTANCE,
    http,
    scope: "  ",
  });
  assert.equal(result.name, "rowcount-for-count");
  assert.equal(result.status, "warn");
  assert.match(result.message, /No scope set/);
  assert.equal(calls.length, 0);
});

test("reads only the server script sources, after resolving the scope", async () => {
  const { http, calls } = tracked(makeHttp());
  await run(http);
  assert.deepEqual(
    calls.map((c) => c.table),
    ["sys_scope", ...TABLES],
  );
});

test("passes when the scope ships no scripts", async () => {
  const result = await run(makeHttp());
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to scan/);
  assert.equal(result.findings, undefined);
});

test("passes on scripts that count with GlideAggregate or do not count", async () => {
  const result = await scan(
    [
      "var ga = new GlideAggregate('incident');",
      "ga.addAggregate('COUNT');",
      "ga.query();",
      "var n = ga.next() ? ga.getAggregate('COUNT') : 0;",
      "var gr = new GlideRecord('incident');",
      "gr.query();",
      "if (gr.hasNext()) gs.info(n);",
    ].join("\n"),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(
    result.message,
    /No getRowCount\(\) call across 1 server script artifact\(s\) in scope "x_acme_app"/,
  );
  assert.equal(result.findings, undefined);
});

test("warns on a getRowCount() call and never fails on it", async () => {
  const result = await scan(
    "var gr = new GlideRecord('incident');\ngr.query();\nvar total = gr.getRowCount();",
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /^1 getRowCount\(\) call\(s\) in 1 artifact\(s\): Util \(script:3, get-row-count\)\. /,
  );
  assert.match(result.message, /GlideAggregate/);
  assert.match(result.message, /addAggregate\('COUNT'\)/);
  assert.doesNotMatch(result.message, /incident|total/);
});

test("the finding carries table, sys_id, record name, field and line", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_ws_operation: [
          {
            sys_id: "op1",
            name: "List",
            operation_script: "var a = 1;\n\nreturn gr.getRowCount();",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "pattern:get-row-count");
  assert.deepEqual(finding.location, {
    table: "sys_ws_operation",
    field: "operation_script",
    sysId: "op1",
    recordName: "List",
    line: 3,
  });
  assert.match(finding.id, /^f1:[0-9a-f]{16}$/);
  assert.equal(finding.status, undefined);
});

test("spacing, optional chaining and bracket access are still the call", async () => {
  const result = await scan(
    [
      "a = gr . getRowCount ( );",
      "b = gr?.getRowCount();",
      'c = gr["getRowCount"]();',
      "d = gr['getRowCount'] ();",
      "e = this._gr().getRowCount();",
    ].join("\n"),
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(lines(result), [1, 2, 3, 4, 5]);
});

test("comments, strings and other names are not the call", async () => {
  const result = await scan(
    [
      "// var n = gr.getRowCount();",
      "/* gr.getRowCount()",
      "   gr.getRowCount() */",
      "var help = 'do not call gr.getRowCount() here';",
      'var more = "x.getRowCount(" + `y.getRowCount()`;',
      "var key = 'gr[\"getRowCount\"]()';",
      "var fn = gr.getRowCount;",
      "gr.getRowCountEstimate();",
      "gr.myGetRowCount();",
      "getRowCount();",
      "var o = { getRowCount: function () { return 0; } };",
      "var re = /\\.getRowCount\\(/;",
    ].join("\n"),
  );
  assert.equal(result.status, "pass", result.message);
  assert.equal(result.findings, undefined);
});

test("a call split over lines is found on the line that names the method", async () => {
  const result = await scan(
    "var n = gr\n  .getRowCount();\nvar m = gr.\n  getRowCount\n  ();\nvar k = gr // note\n  .getRowCount();",
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(lines(result), [2, 4, 7]);
});

test("several calls on one line are each a finding, with distinct ids", async () => {
  const result = await scan(
    "var same = a.getRowCount() === b.getRowCount();\nif (c.getRowCount() > 0) {}",
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /^3 getRowCount\(\) call\(s\) in 1 artifact\(s\)/,
  );
  assert.deepEqual(lines(result), [1, 1, 2]);
  assert.equal(new Set(result.findings.map((f) => f.id)).size, 3);
});

test("a client=true UI action script is not scanned", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_ui_action: [
          {
            sys_id: "a1",
            name: "Client Btn",
            client: "true",
            script: "var n = gr.getRowCount();",
          },
          {
            sys_id: "a2",
            name: "Server Btn",
            client: "false",
            script: "var n = gr.getRowCount();",
          },
        ],
      },
      // The server read skips the client=true row; a per-table count would
      // read as trimming.
      totalCounts: { sys_ui_action: null },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(
    result.findings.map((f) => f.location.recordName),
    ["Server Btn"],
  );
});

test("caps the hits at 500 with an '… and N more' suffix", async () => {
  const body = Array.from({ length: 520 }, () => "n += gr.getRowCount();");
  const result = await scan(body.join("\n"));
  assert.equal(result.status, "warn");
  assert.match(result.message, /^520 getRowCount\(\) call\(s\) in 1 artifact/);
  assert.match(result.message, /… and 20 more/);
  assert.equal(result.findings.length, 500);
  assert.equal(result.findingsTruncated, 20);
});

test("fails closed on a security-trimmed read, with or without findings", async () => {
  const bare = await run(makeHttp({ totalCounts: { sysauto_script: 2 } }));
  assert.equal(bare.status, "fail");
  assert.match(bare.message, /^Cannot fully scan/);
  assert.match(bare.message, /sysauto_script\.script was security-trimmed/);
  assert.doesNotMatch(bare.message, /Found so far/);

  const withHit = await run(
    makeHttp({
      tables: include("var n = gr.getRowCount();"),
      totalCounts: { sys_script: 9 },
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(
    withHit.message,
    /sys_script\.script was security-trimmed.*Found so far: 1 getRowCount\(\) call\(s\) in 1 artifact\(s\): Util \(script:1, get-row-count\)/,
  );
  // The finding itself is advisory even on the failing row.
  assert.deepEqual(
    withHit.findings.map((f) => f.status),
    ["warn"],
  );
});

test("warns when a zero-row read is ambiguous, with or without findings", async () => {
  const bare = await run(
    makeHttp({ totalCounts: { sys_transform_script: null } }),
  );
  assert.equal(bare.status, "warn");
  assert.match(
    bare.message,
    /could not be confirmed.*sys_transform_script\.script/,
  );

  const withHit = await run(
    makeHttp({
      tables: include("var n = gr.getRowCount();"),
      totalCounts: { sys_script: null },
    }),
  );
  assert.equal(withHit.status, "warn");
  assert.match(withHit.message, /Util \(script:1, get-row-count\)/);
  assert.match(withHit.message, /Not confirmed: .*sys_script\.script/);
});

test("warns instead of passing when a script cannot be fully scanned", async () => {
  const missing = await run(
    makeHttp({
      tables: { sys_script_include: [{ sys_id: "i1", name: "Util" }] },
    }),
  );
  assert.equal(missing.status, "warn", missing.message);
  assert.match(
    missing.message,
    /Not confirmed: script not fully scanned in Util \(sys_script_include\.script: not returned\)/,
  );

  const open = await scan("var s = `never closed\nvar n = gr.getRowCount();");
  assert.equal(open.status, "warn", open.message);
  assert.match(open.message, /^No getRowCount\(\) call/);
  assert.match(open.message, /script:1: unterminated literal/);
});

test("maps auth, network and HTTP errors", async () => {
  const auth = await run(makeHttp({ fail: { auth: true } }));
  assert.equal(auth.status, "error");
  assert.match(auth.message, /Authentication failed/);

  const network = await run(
    makeHttp({ fail: { table: { sys_script_include: { network: true } } } }),
  );
  assert.equal(network.status, "error");
  assert.match(network.message, /Could not reach/);

  const http = await run(
    makeHttp({ fail: { table: { sys_ws_operation: { http: 500 } } } }),
  );
  assert.equal(http.status, "error");
  assert.match(http.message, /HTTP 500/);
});
