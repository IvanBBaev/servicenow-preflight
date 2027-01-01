import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatGitLabCodeQuality,
  formatSarif,
  formatSonarIssues,
} from "../../build/api/report.js";
import { summarizeResults } from "../../build/summary.js";
import {
  inspectOnChange,
  onchangeIsloading,
} from "../../build/checks/onchange-isloading.js";
import { lexLines } from "../../build/checks/script-scan.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { inScope, tracked } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const HEADER =
  "function onChange(control, oldValue, newValue, isLoading, isTemplate) {";

/** An onChange client script in scope; `row` overrides any column. */
function cs(row) {
  return { type: "onChange", ...row };
}

/** A handler with the standard header and `lines` as its body. */
function handler(...lines) {
  return [HEADER, ...lines, "}"].join("\n");
}

/** Fake client over `rows` of sys_script_client; the pre-trim count defaults to the rows the query selects. */
function makeHttp({ rows = [], totalCount, fail, queryFilter } = {}) {
  const seeded = inScope(rows, SCOPE, { active: "true" });
  const selected = seeded.filter(
    (r) => r.type === "onChange" && r.active === "true",
  ).length;
  const counts =
    totalCount === null ? {} : { sys_script_client: totalCount ?? selected };
  return createFakeSnClient({
    tables: { sys_script_client: seeded },
    totalCounts: counts,
    fail,
    queryFilter,
  });
}

function run(http, extra = {}) {
  return onchangeIsloading.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

/** The inspection of one script, as `[line, patternId]` hits or the unverified reason. */
function judge(script) {
  const out = inspectOnChange(lexLines(script));
  return out.unverified ?? (out.hits ?? []).map((h) => [h.line, h.patternId]);
}

test("onchange-isloading is registered with advisory rule 4.6 metadata", () => {
  assert.ok(defaultChecks.some((c) => c.name === "onchange-isloading"));
  const { meta } = onchangeIsloading;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "4.6");
  assert.equal(meta.severity, "advisory");
  assert.equal(typeof RULE_TITLES["4.6"], "string");
  assert.deepEqual(meta.tables, ["sys_script_client"]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /isLoading/);
});

test("warns when no scope is set", async () => {
  const result = await onchangeIsloading.run({
    instanceUrl: INSTANCE,
    http: makeHttp(),
    scope: "  ",
  });
  assert.equal(result.name, "onchange-isloading");
  assert.equal(result.status, "warn");
  assert.match(result.message, /No scope set/);
});

test("reads only active onChange client scripts in scope, asking for the type column", async () => {
  const { http, calls } = tracked(makeHttp());
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /nothing to check/);
  const reads = calls.filter((c) => c.table === "sys_script_client");
  assert.equal(reads.length, 1);
  const { sysparm_query: query, sysparm_fields: fields } = reads[0].params;
  assert.match(query, /\^active=true\^type=onChange$/);
  assert.match(query, /x_acme_app/);
  assert.deepEqual(fields.split(",").sort(), [
    "name",
    "script",
    "sys_id",
    "type",
  ]);
  assert.equal(reads[0].params.sysparm_limit, undefined);
});

test("accepts the common guard forms", () => {
  for (const [label, script] of [
    [
      "the platform template",
      handler(
        "  if (isLoading || newValue === '') {",
        "    return;",
        "  }",
        "  //Type appropriate comment here, and begin script below",
        "  g_form.setValue('a', newValue);",
      ),
    ],
    ["if (isLoading) return;", handler("  if (isLoading) return;", "  x();")],
    [
      "== true, no semicolons",
      handler("  if (isLoading == true) return", "  x()"),
    ],
    ["=== true", handler("  if (isLoading === true) { return; }", "  x();")],
    [
      "isLoading last in the test",
      handler("  if (newValue == '' || isLoading)", "    return;", "  x();"),
    ],
    [
      "parenthesised terms",
      handler("  if ((isLoading) || (newValue == '')) { return false; }"),
    ],
    [
      "load-time work and a nested condition before the return",
      handler(
        "  if (isLoading) {",
        "    if (newValue == '') { x(); }",
        "    y()",
        "    return;",
        "  }",
        "  z();",
      ),
    ],
    [
      "if (!isLoading) wraps the body",
      handler("  if (!isLoading) {", "    x();", "  }"),
    ],
    [
      "if (!isLoading && …) wraps the body",
      handler("  if (!isLoading && newValue != '') {", "    x();", "  }"),
    ],
    [
      "== false wraps the body",
      handler("  if (isLoading == false) {", "    x();", "  }"),
    ],
    [
      "a directive and a call-free declaration first",
      handler(
        "  'use strict';",
        "  var field = 'a';",
        "  if (isLoading) return;",
      ),
    ],
    [
      "a declaration over several lines first",
      handler(
        "  var a = 1,",
        "      b = 2;",
        "  if (isLoading) return;",
        "  x();",
      ),
    ],
    [
      "a declaration with leading commas first",
      handler(
        "  var a = 1",
        "    , b =",
        "      2;",
        "  if (isLoading) return;",
      ),
    ],
    [
      "a renamed fourth parameter",
      "function onChange(c, o, n, loading) {\n  if (loading) { return; }\n  x();\n}",
    ],
    ["an empty handler", handler("  // nothing yet")],
    [
      "an empty three-parameter handler",
      "function onChange(control, oldValue, newValue) {}",
    ],
    ["comments only", "// placeholder"],
  ]) {
    assert.deepEqual(judge(script), [], label);
  }
});

test("flags missing, late, partial or commented guards and three-parameter handlers", () => {
  const unguarded = [[1, "no-isloading-guard"]];
  for (const [label, script, expected] of [
    ["no guard", handler("  g_form.setValue('a', newValue);"), unguarded],
    [
      "guard after work",
      handler("  x();", "  if (isLoading) return;"),
      unguarded,
    ],
    [
      "a declaration that calls first",
      handler("  var v = g_form.getValue('a');", "  if (isLoading) return;"),
      unguarded,
    ],
    [
      "&& guard only returns sometimes",
      handler("  if (isLoading && newValue == '') return;", "  x();"),
      unguarded,
    ],
    [
      "guard without return",
      handler("  if (isLoading) { x(); }", "  y();"),
      unguarded,
    ],
    [
      "a return that only runs under a nested condition",
      handler(
        "  if (isLoading) {",
        "    if (newValue == '') { return; }",
        "    x();",
        "  }",
        "  y();",
      ),
      unguarded,
    ],
    [
      "nested conditions without braces",
      handler(
        "  if (isLoading) {",
        "    if (newValue == '') x();",
        "    else if (oldValue == '')",
        "      return;",
        "  }",
        "  y();",
      ),
      unguarded,
    ],
    [
      "a return that belongs to a callback",
      handler("  if (isLoading) { x(function () { return 1; }); }", "  y();"),
      unguarded,
    ],
    [
      "work after the wrapping if",
      handler("  if (!isLoading) {", "    x();", "  }", "  y();"),
      unguarded,
    ],
    [
      "an else that runs on load",
      handler("  if (!isLoading) { x(); } else { y(); }"),
      unguarded,
    ],
    [
      "|| in a wrapping test",
      handler("  if (!isLoading || newValue) { x(); }"),
      unguarded,
    ],
    [
      "the guard names another identifier",
      "function onChange(c, o, n, loading) {\n  if (isLoading) { return; }\n  x();\n}",
      unguarded,
    ],
    [
      "a commented guard",
      handler("  // if (isLoading) return;", "  x();"),
      unguarded,
    ],
    [
      "a string compare",
      handler("  if (isLoading == 'true') return;", "  x();"),
      unguarded,
    ],
    [
      "three parameters",
      "// header comment\nfunction onChange(control, oldValue, newValue) {\n  x();\n}",
      [[2, "three-param-onchange"]],
    ],
  ]) {
    assert.deepEqual(judge(script), expected, label);
  }
});

test("a script without a readable onChange function is unverified, not passed", () => {
  assert.equal(judge("g_form.setValue('a', 1);"), "no onChange function");
  assert.equal(
    judge("var onChange = function (a, b, c, d) { x(); };"),
    "no onChange function",
  );
  assert.equal(
    judge("function onChange({ control }, o, n, isLoading) {\n  x();\n}"),
    "onChange function not readable",
  );
  assert.equal(
    judge("function onChange(a, b, c, isLoading) x();"),
    "onChange function not readable",
  );
});

test("passes when every onChange script guards; an onLoad row that slips through is ignored", async () => {
  const onLoad = inScope(
    [
      {
        sys_id: "l1",
        name: "Load",
        type: "onLoad",
        active: "true",
        script: "function onLoad() { x(); }",
      },
    ],
    SCOPE,
  );
  const result = await run(
    makeHttp({
      rows: [
        cs({
          sys_id: "c1",
          name: "Guarded",
          script: handler("  if (isLoading) return;", "  x();"),
        }),
        cs({
          sys_id: "c2",
          name: "Template",
          script: handler(
            "  if (isLoading || newValue === '') {",
            "    return;",
            "  }",
          ),
        }),
      ],
      totalCount: null,
      queryFilter: (table, rows) =>
        table === "sys_script_client" ? [...rows, ...onLoad] : rows,
    }),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(
    result.message,
    /^Every onChange client script guards isLoading \(2 onChange client script\(s\) in scope "x_acme_app"\)\.$/,
  );
  assert.equal(result.findings, undefined);
});

test("warns on unguarded handlers, never echoing the script", async () => {
  const result = await run(
    makeHttp({
      rows: [
        cs({
          sys_id: "c1",
          name: "Unguarded",
          script: handler(`  g_form.setValue('a', '${SENTINEL}');`),
        }),
        cs({
          sys_id: "c2",
          name: "Three",
          script: `// ${SENTINEL}\nfunction onChange(control, oldValue, newValue) {\n  x();\n}`,
        }),
        cs({
          sys_id: "c3",
          name: "Fine",
          script: handler("  if (isLoading) return;"),
        }),
      ],
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /^2 onChange client script\(s\) do not return early on isLoading: Unguarded \(script:1, no-isloading-guard\), Three \(script:2, three-param-onchange\)\. /,
  );
  assert.doesNotMatch(result.message, new RegExp(SENTINEL));
  assert.deepEqual(
    result.findings.map((f) => [f.location.recordName, f.kind]),
    [
      ["Unguarded", "pattern:no-isloading-guard"],
      ["Three", "pattern:three-param-onchange"],
    ],
  );
  for (const f of result.findings) {
    assert.doesNotMatch(f.message, new RegExp(SENTINEL));
  }
});

test("a row whose type or script is missing or unreadable is never a pass", async () => {
  const noType = await run(
    makeHttp({
      // Seeded without a type, so the column is not returned.
      rows: [{ sys_id: "c1", name: "Hidden kind", script: "x();" }],
      totalCount: null,
      queryFilter: (table, rows) =>
        table === "sys_script_client"
          ? inScope(
              [{ sys_id: "c1", name: "Hidden kind", script: "x();" }],
              SCOPE,
            )
          : rows,
    }),
  );
  assert.equal(noType.status, "warn", noType.message);
  assert.match(
    noType.message,
    /\(0 in scope.*Hidden kind \(sys_script_client\.type: not returned\)/,
  );

  for (const [row, reason] of [
    [
      { sys_id: "c2", name: "No script" },
      /sys_script_client\.script: not returned/,
    ],
    [
      { sys_id: "c3", name: "No handler", script: `x('${SENTINEL}');` },
      /sys_script_client\.script: no onChange function/,
    ],
    [
      {
        sys_id: "c4",
        name: "Broken",
        script: handler("  if (isLoading) return;", "  var a = 'open"),
      },
      /sys_script_client\.script:3: unterminated literal/,
    ],
  ]) {
    const result = await run(makeHttp({ rows: [cs(row)] }));
    assert.equal(result.status, "warn", result.message);
    assert.match(result.message, /could not be confirmed/);
    assert.match(result.message, reason);
    assert.doesNotMatch(result.message, new RegExp(SENTINEL));
  }
});

test("fails closed on a security-trimmed read, with or without findings", async () => {
  const bare = await run(makeHttp({ totalCount: 2 }));
  assert.equal(bare.status, "fail");
  assert.match(bare.message, /^Cannot fully check onChange client scripts/);
  assert.match(bare.message, /sys_script_client\.script was security-trimmed/);
  assert.doesNotMatch(bare.message, /Found so far/);

  const withHit = await run(
    makeHttp({
      rows: [cs({ sys_id: "c1", name: "Loose", script: handler("  x();") })],
      totalCount: 5,
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(
    withHit.message,
    /Found so far: 1 onChange client script\(s\) do not return early on isLoading: Loose \(script:1, no-isloading-guard\)/,
  );
});

test("issue reports separate the failed read from advisory onChange findings", async () => {
  const rows = [
    cs({ sys_id: "c1", name: "Loose", script: handler(`  x('${SENTINEL}');`) }),
    cs({
      sys_id: "c2",
      name: "Short",
      script: "function onChange(c, oldValue, newValue) { x(); }",
    }),
  ];
  const complete = await run(makeHttp({ rows }));
  const trimmed = await run(makeHttp({ rows, totalCount: 3 }));
  const report = summarizeResults([trimmed]);
  assert.equal(complete.status, "warn");
  assert.equal(report.ok, false);
  assert.deepEqual(
    trimmed.findings.map((f) => f.id),
    complete.findings.map((f) => f.id),
  );
  assert.deepEqual(
    trimmed.findings.map((f) => f.status),
    ["warn", "warn"],
  );
  for (const f of complete.findings) {
    assert.doesNotMatch(f.message, /security-trimmed|not fully scanned/);
  }

  const gitlab = JSON.parse(formatGitLabCodeQuality(report));
  const sonar = JSON.parse(formatSonarIssues(report)).issues;
  const sarif = JSON.parse(formatSarif(report)).runs[0].results;
  assert.deepEqual(
    gitlab.map((f) => f.severity),
    ["minor", "minor", "blocker"],
  );
  assert.deepEqual(
    sonar.map((f) => f.ruleId),
    [
      "onchange-isloading.warn",
      "onchange-isloading.warn",
      "onchange-isloading.fail",
    ],
  );
  assert.deepEqual(
    sarif.map((f) => f.level),
    ["warning", "warning", "error"],
  );
  for (const messages of [
    gitlab.map((f) => f.description),
    sonar.map((f) => f.primaryLocation.message),
    sarif.map((f) => f.message.text),
  ]) {
    assert.match(messages[0], /return early.*isLoading/i);
    assert.match(messages[0], /security-trimmed/);
    assert.match(messages[1], /fourth parameter/i);
    assert.match(messages[2], /sys_script_client\.script was security-trimmed/);
    assert.doesNotMatch(messages.join(" "), new RegExp(SENTINEL));
  }
  const strict = JSON.parse(
    formatGitLabCodeQuality(report, undefined, { failOn: "warn" }),
  );
  assert.equal(strict.length, 3);
  assert.ok(strict.every((issue) => issue.severity === "blocker"));
  assert.match(
    strict[2].description,
    /sys_script_client\.script was security-trimmed/,
  );
});

test("an onChange advisory keeps incomplete scan context before a long name", async () => {
  const row = cs({
    sys_id: "c1",
    name: "L".repeat(1100),
    script: handler("x();"),
  });
  const unknown = cs({ sys_id: "c2", name: "No handler", script: "x();" });
  const result = await run(makeHttp({ rows: [row, unknown] }));
  assert.match(result.message, /no onChange function/);
  const report = summarizeResults([result]);
  const issues = JSON.parse(formatGitLabCodeQuality(report));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, "minor");
  assert.match(issues[0].description, /not fully scanned/);
  assert.match(issues[0].description, /return early.*isLoading/i);
  assert.doesNotMatch(issues[0].description, /security-trimmed/);
  const empty = { ...unknown, script: "" };
  const complete = await run(makeHttp({ rows: [row, empty] }));
  assert.doesNotMatch(complete.findings[0].message, /not fully scanned/);
});

test("warns when a zero-row read is ambiguous", async () => {
  const result = await run(makeHttp({ totalCount: null }));
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /could not be confirmed.*sys_script_client\.script/,
  );
});

test("maps auth, network and HTTP errors", async () => {
  const auth = await run(makeHttp({ fail: { auth: true } }));
  assert.equal(auth.status, "error");
  assert.match(auth.message, /Authentication failed/);

  const network = await run(
    makeHttp({ fail: { table: { sys_script_client: { network: true } } } }),
  );
  assert.equal(network.status, "error");
  assert.match(network.message, /Could not reach/);

  const http = await run(
    makeHttp({ fail: { table: { sys_script_client: { http: 500 } } } }),
  );
  assert.equal(http.status, "error");
  assert.match(http.message, /HTTP 500/);
});
