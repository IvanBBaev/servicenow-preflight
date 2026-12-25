import { test } from "node:test";
import assert from "node:assert/strict";

import { dynamicEncodedQuery } from "../../build/checks/dynamic-encoded-query.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { CWE_NAMES } from "../../build/cwe.js";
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
  return dynamicEncodedQuery.run({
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

/** `[kind, line]` of every finding, kinds without the `pattern:` prefix. */
const found = (result) =>
  (result.findings ?? []).map((f) => [
    f.kind.replace(/^pattern:/, ""),
    f.location.line,
  ]);

test("dynamic-encoded-query is registered with advisory rule 2.5 metadata", () => {
  assert.equal(
    defaultChecks.filter((c) => c.name === "dynamic-encoded-query").length,
    1,
  );
  const { meta } = dynamicEncodedQuery;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "2.5");
  assert.equal(meta.severity, "advisory");
  assert.deepEqual([...meta.cwe], [943]);
  assert.equal(
    CWE_NAMES[943],
    "Improper Neutralization of Special Elements in Data Query Logic",
  );
  assert.equal(typeof RULE_TITLES["2.5"], "string");
  assert.deepEqual([...meta.tables], TABLES);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /addQuery\(\)/);
  assert.match(meta.remediation, /addOrCondition\(\)/);
  assert.match(meta.remediation, /allow-list/);
});

test("warns when no scope is set, without reading anything", async () => {
  const { http, calls } = tracked(makeHttp());
  const result = await dynamicEncodedQuery.run({ instanceUrl: INSTANCE, http });
  assert.equal(result.name, "dynamic-encoded-query");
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

test("one plain string literal is fine in every quote style", async () => {
  const result = await scan(
    [
      "gr.addEncodedQuery('active=true^priority=1');",
      'gr.addEncodedQuery("active=true^nameLIKEa");',
      "gr.addEncodedQuery(`active=true`);",
      "gr.addEncodedQuery( 'active=true' );",
      "gr.addEncodedQuery('it\\'s^ORa=\"b\"');",
      "gr.addEncodedQuery(`costs $5 {not a part}`);",
      "gr.addEncodedQuery('${not} a template');",
      "gr.addEncodedQuery('active=true' /* open ones */);",
      "gr.addQuery('name', value);",
    ].join("\n"),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(
    result.message,
    /No dynamic addEncodedQuery\(\) argument across 1 server script artifact\(s\) in scope "x_acme_app"/,
  );
  assert.equal(result.findings, undefined);
});

test("warns on a dynamic argument and never fails on it", async () => {
  const result = await scan(
    "var gr = new GlideRecord('incident');\ngr.addEncodedQuery('nameLIKE' + userInput);",
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /^1 dynamic addEncodedQuery\(\) argument\(s\) in 1 artifact\(s\): Util \(script:2, dynamic-argument\)\. /,
  );
  assert.match(result.message, /addQuery\(\)/);
  assert.match(result.message, /allow-list/);
  assert.doesNotMatch(result.message, /nameLIKE|userInput/);
});

test("every argument shape other than one literal is flagged", async () => {
  const shapes = [
    "gr.addEncodedQuery('nameLIKE' + name);",
    "gr.addEncodedQuery(name + '^active=true');",
    "gr.addEncodedQuery('a=1' + '^b=2');",
    "gr.addEncodedQuery(query);",
    "gr.addEncodedQuery(this.query);",
    "gr.addEncodedQuery(`name=${name}`);",
    "gr.addEncodedQuery(`${prefix}^active=true`);",
    "gr.addEncodedQuery(buildQuery());",
    "gr.addEncodedQuery(gs.getProperty('x.query'));",
    "gr.addEncodedQuery(request.queryParams.q[0]);",
    "gr.addEncodedQuery(flag ? 'a=1' : 'b=2');",
    "gr.addEncodedQuery(['a=1', 'b=2'].join('^'));",
    "gr.addEncodedQuery('a=1', extra);",
    "gr.addEncodedQuery(('a=1'));",
    "gr.addEncodedQuery(/a=1/);",
  ];
  for (const script of shapes) {
    const result = await scan(script);
    assert.equal(result.status, "warn", `${script}: ${result.message}`);
    assert.deepEqual(found(result), [["dynamic-argument", 1]], script);
  }
});

test("a call without an argument passes nothing and is not flagged", async () => {
  const result = await scan(
    "gr.addEncodedQuery();\ngr.addEncodedQuery( /* later */ );",
  );
  assert.equal(result.status, "pass", result.message);
});

test("a template literal is judged by its ${} parts", async () => {
  const result = await scan(
    [
      "a.addEncodedQuery(`active=true^state=1`);",
      "b.addEncodedQuery(`active=true^state=${state}`);",
      "c.addEncodedQuery(`line one",
      "  line two`);",
      "d.addEncodedQuery(`line one",
      "  ${two}`);",
    ].join("\n"),
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(found(result), [
    ["dynamic-argument", 2],
    ["dynamic-argument", 5],
  ]);
});

test("parentheses, brackets and quotes inside a string do not end the argument", async () => {
  const clean = await scan(
    [
      "gr.addEncodedQuery('nameIN(a,b)^x=)');",
      'gr.addEncodedQuery("a=)^b=(^c=\'");',
      "gr.addEncodedQuery(`a=)]}^b=([{`);",
      "gr.addEncodedQuery('a=1'); // )",
    ].join("\n"),
  );
  assert.equal(clean.status, "pass", clean.message);

  const dynamic = await scan(
    [
      "gr.addEncodedQuery('a=)' + value);",
      "gr.addEncodedQuery(value + ')');",
      "gr.addEncodedQuery(join(')', ['(']));",
    ].join("\n"),
  );
  assert.equal(dynamic.status, "warn", dynamic.message);
  assert.deepEqual(found(dynamic), [
    ["dynamic-argument", 1],
    ["dynamic-argument", 2],
    ["dynamic-argument", 3],
  ]);
});

test("nested parentheses belong to the argument", async () => {
  const result = await scan(
    "gr.addEncodedQuery(build(a, (b + c), [d(e)], { f: g(h) })); gr.query();\ngr.addEncodedQuery('active=true');",
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(found(result), [["dynamic-argument", 1]]);
});

test("a nested addEncodedQuery call is judged on its own argument", async () => {
  const result = await scan(
    "outer.addEncodedQuery(make(inner.addEncodedQuery('a=1')));\nouter.addEncodedQuery(make(inner.addEncodedQuery(q)));",
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(found(result), [
    ["dynamic-argument", 1],
    ["dynamic-argument", 2],
    ["dynamic-argument", 2],
  ]);
});

test("an argument and a call split over lines are judged whole", async () => {
  const result = await scan(
    [
      "gr.addEncodedQuery(",
      "  'active=true'",
      ");",
      "gr.addEncodedQuery(",
      "  'active=true^nameLIKE' +",
      "    name",
      ");",
      "gr",
      "  .addEncodedQuery",
      "  (query);",
      "gr.",
      "  addEncodedQuery(",
      "    // the literal below is fine",
      "    'active=true'",
      "  );",
    ].join("\n"),
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(found(result), [
    ["dynamic-argument", 4],
    ["dynamic-argument", 9],
  ]);
});

test("several calls on one line are judged one by one", async () => {
  const result = await scan(
    "a.addEncodedQuery('x=1'); b.addEncodedQuery(q); c.addEncodedQuery('y=' + z);\nd.addEncodedQuery(q);",
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /^3 dynamic addEncodedQuery\(\) argument\(s\) in 1 artifact\(s\)/,
  );
  assert.deepEqual(found(result), [
    ["dynamic-argument", 1],
    ["dynamic-argument", 1],
    ["dynamic-argument", 2],
  ]);
  assert.equal(new Set(result.findings.map((f) => f.id)).size, 3);
});

test("spacing, optional chaining and bracket access are still the call", async () => {
  const result = await scan(
    [
      "gr . addEncodedQuery ( q );",
      "gr?.addEncodedQuery(q);",
      'gr["addEncodedQuery"](q);',
      "gr['addEncodedQuery']('a=1');",
    ].join("\n"),
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(found(result), [
    ["dynamic-argument", 1],
    ["dynamic-argument", 2],
    ["dynamic-argument", 3],
  ]);
});

test("comments, strings and other names are not the call", async () => {
  const result = await scan(
    [
      "// gr.addEncodedQuery(q);",
      "/* gr.addEncodedQuery(q)",
      "   gr.addEncodedQuery(q) */",
      "var help = 'never gr.addEncodedQuery(input) directly';",
      'var more = "x.addEncodedQuery(" + q + `.addEncodedQuery(q)`;',
      "var key = 'gr[\"addEncodedQuery\"](q)';",
      "var fn = gr.addEncodedQuery;",
      "gr.addEncodedQueryPart(q);",
      "gr.myaddEncodedQuery(q);",
      "addEncodedQuery(q);",
      "var o = { addEncodedQuery: function (q) { return q; } };",
      "Wrapper.prototype.addEncodedQuery = function (q) {};",
    ].join("\n"),
  );
  assert.equal(result.status, "pass", result.message);
  assert.equal(result.findings, undefined);
});

test("an argument that never closes is flagged, not skipped", async () => {
  const open = await scan("var a = 1;\ngr.addEncodedQuery('active=true'");
  assert.equal(open.status, "warn", open.message);
  assert.deepEqual(found(open), [["unparsed-argument", 2]]);

  const crossed = await scan("gr.addEncodedQuery('active=true'];\nnext();");
  assert.equal(crossed.status, "warn", crossed.message);
  assert.deepEqual(found(crossed), [["unparsed-argument", 1]]);

  const cut = await scan("gr.addEncodedQuery('active=true\n);");
  assert.equal(cut.status, "warn", cut.message);
  assert.deepEqual(found(cut), [["dynamic-argument", 1]]);
  assert.match(cut.message, /script:1: unterminated literal/);
});

test("the finding carries table, sys_id, record name, field and line", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script: [
          {
            sys_id: "br1",
            name: "Filter",
            script:
              "(function () {\n  var q = current.u_filter;\n  gr.addEncodedQuery(q);\n})();",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "pattern:dynamic-argument");
  assert.deepEqual(finding.location, {
    table: "sys_script",
    field: "script",
    sysId: "br1",
    recordName: "Filter",
    line: 3,
  });
  assert.match(finding.id, /^f1:[0-9a-f]{16}$/);
  assert.equal(finding.status, undefined);
  assert.doesNotMatch(finding.message, /u_filter/);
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
            script: "gr.addEncodedQuery(q);",
          },
          {
            sys_id: "a2",
            name: "Server Btn",
            client: "false",
            script: "gr.addEncodedQuery(q);",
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
  const body = Array.from({ length: 510 }, () => "gr.addEncodedQuery(q);");
  const result = await scan(body.join("\n"));
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /^510 dynamic addEncodedQuery\(\) argument\(s\) in 1 artifact/,
  );
  assert.match(result.message, /… and 10 more/);
  assert.equal(result.findings.length, 500);
  assert.equal(result.findingsTruncated, 10);
});

test("fails closed on a security-trimmed read, with or without findings", async () => {
  const bare = await run(makeHttp({ totalCounts: { sysauto_script: 2 } }));
  assert.equal(bare.status, "fail");
  assert.match(bare.message, /^Cannot fully scan/);
  assert.match(bare.message, /sysauto_script\.script was security-trimmed/);
  assert.doesNotMatch(bare.message, /Found so far/);

  const withHit = await run(
    makeHttp({
      tables: include("gr.addEncodedQuery(q);"),
      totalCounts: { sys_script: 9 },
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(
    withHit.message,
    /sys_script\.script was security-trimmed.*Found so far: 1 dynamic addEncodedQuery\(\) argument\(s\) in 1 artifact\(s\): Util \(script:1, dynamic-argument\)/,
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
      tables: include("gr.addEncodedQuery(q);"),
      totalCounts: { sys_script: null },
    }),
  );
  assert.equal(withHit.status, "warn");
  assert.match(withHit.message, /Util \(script:1, dynamic-argument\)/);
  assert.match(withHit.message, /Not confirmed: .*sys_script\.script/);
});

test("warns instead of passing when a script field is not returned", async () => {
  const result = await run(
    makeHttp({
      tables: { sys_script_include: [{ sys_id: "i1", name: "Util" }] },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /Not confirmed: script not fully scanned in Util \(sys_script_include\.script: not returned\)/,
  );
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
