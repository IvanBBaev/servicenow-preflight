// What the advisory body-rule and markup checks share: registration, the reads,
// the verdict wording and the fail-closed paths. What each one detects is in
// its own test file.
import { test } from "node:test";
import assert from "node:assert/strict";

import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import {
  constructedNames,
  escapeRegex,
  lineAt,
} from "../../build/checks/advisory-scan.js";
import { dotwalkSysId } from "../../build/checks/dotwalk-sys-id.js";
import { externalSri } from "../../build/checks/external-sri.js";
import { getrefrecordGuard } from "../../build/checks/getrefrecord-guard.js";
import { gliderecordSecure } from "../../build/checks/gliderecord-secure.js";
import { jellyEscaping } from "../../build/checks/jelly-escaping.js";
import { jellyEvaluate } from "../../build/checks/jelly-evaluate.js";
import { syncOutboundRest } from "../../build/checks/sync-outbound-rest.js";
import { tabnabbing } from "../../build/checks/tabnabbing.js";
import { uncheckedGet } from "../../build/checks/unchecked-get.js";
import {
  SERVER_SCRIPT_SOURCES,
  sourceTables,
} from "../../build/checks/script-scan.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope, tracked } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";
const SERVER_TABLES = sourceTables(SERVER_SCRIPT_SOURCES);

/** Per check: its rule and tables, and one row that is exactly one hit. */
const CASES = [
  {
    check: uncheckedGet,
    rule: "4.2",
    tables: SERVER_TABLES,
    optional: ["sp_widget"],
    hit: {
      table: "sys_script_include",
      field: "script",
      script: "var gr = new GlideRecord('t');\ngr.get(id);",
      line: 2,
      id: "unchecked-get",
    },
    clean: "if (gr.get(id)) { gr.update(); }",
    found:
      /^1 get\(\) call\(s\) whose result is not tested in 1 artifact\(s\): Thing \(script:2, unchecked-get\)\. /,
    none: /^No get\(\) call with a dropped result across 1 server script artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /GlideRecord|\bid\b/,
  },
  {
    check: getrefrecordGuard,
    rule: "4.1",
    tables: SERVER_TABLES,
    optional: ["sp_widget"],
    hit: {
      table: "sys_script_include",
      field: "script",
      script: "var rec = current.caller_id.getRefRecord();\nrec.getValue('a');",
      line: 1,
      id: "unguarded-ref-record",
    },
    clean:
      "var rec = current.caller_id.getRefRecord();\nif (rec.isValidRecord()) {}",
    found:
      /^1 getRefRecord\(\) call\(s\) with no isValidRecord\(\) test in 1 artifact\(s\): Thing \(script:1, unguarded-ref-record\)\. /,
    none: /^No getRefRecord\(\) call without an isValidRecord\(\) test across 1 server script artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /caller_id|\brec\b/,
  },
  {
    check: dotwalkSysId,
    rule: "3.2",
    tables: SERVER_TABLES,
    optional: ["sp_widget"],
    hit: {
      table: "sys_script_include",
      field: "script",
      script: "\n\nvar id = current.caller_id.sys_id;",
      line: 3,
      id: "dotwalk-sys-id",
    },
    clean: "var id = current.getValue('caller_id');",
    found:
      /^1 dot-walk\(s\) to \.sys_id in 1 artifact\(s\): Thing \(script:3, dotwalk-sys-id\)\. /,
    none: /^No dot-walk to \.sys_id across 1 server script artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /caller_id/,
  },
  {
    check: syncOutboundRest,
    rule: "3.3",
    tables: ["sys_script", "sys_ui_action"],
    optional: [],
    hit: {
      table: "sys_script",
      field: "script",
      extra: { when: "after" },
      script:
        "var r = new sn_ws.RESTMessageV2('Orders', 'get');\nvar resp = r.execute();",
      line: 2,
      id: "sync-execute",
    },
    clean:
      "var r = new sn_ws.RESTMessageV2('Orders', 'get');\nr.executeAsync();",
    found:
      /^1 synchronous execute\(\) call\(s\) on an outbound REST or SOAP message in 1 artifact\(s\): Thing \(script:2, sync-execute\)\. /,
    none: /^No synchronous execute\(\) call on an outbound REST or SOAP message across 1 business rule and UI action script artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /Orders|resp/,
  },
  {
    check: gliderecordSecure,
    rule: "2.3",
    tables: ["sys_ws_operation", "sp_widget", "sys_ui_page"],
    optional: ["sp_widget"],
    hit: {
      table: "sys_ws_operation",
      field: "operation_script",
      script: "var gr = new GlideRecord('x_acme_asset');",
      line: 1,
      id: "plain-glide-record",
    },
    clean: "var gr = new GlideRecordSecure('x_acme_asset');",
    found:
      /^1 plain GlideRecord\(s\) in user-facing server code in 1 artifact\(s\): Thing \(operation_script:1, plain-glide-record\)\. /,
    none: /^No plain GlideRecord across 1 user-facing server script artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /x_acme_asset/,
  },
  {
    check: jellyEscaping,
    rule: "2.4",
    tables: ["sys_ui_page"],
    optional: [],
    markup: true,
    hit: {
      table: "sys_ui_page",
      field: "html",
      script: "<div>\n  $[jvar_secret_name]\n</div>",
      line: 2,
      id: "unescaped-expression",
    },
    clean: "<div>$[HTML:jvar_secret_name]</div>",
    found:
      /^1 \$\[…\] expression\(s\) printed without HTML: or JS: escaping in 1 artifact\(s\): Thing \(html:2, unescaped-expression\)\. /,
    none: /^No unescaped \$\[…\] output across 1 UI Page artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /jvar_secret_name/,
  },
  {
    check: jellyEvaluate,
    rule: "3.5",
    tables: ["sys_ui_page"],
    optional: [],
    markup: true,
    hit: {
      table: "sys_ui_page",
      field: "html",
      script: "<g:evaluate>var t = '${jvar_secret_name}';</g:evaluate>",
      line: 1,
      id: "interpolated-evaluate",
    },
    clean: '<g:evaluate jelly="true">var t = jelly.jvar_t;</g:evaluate>',
    found:
      /^1 <g:evaluate> tag\(s\) with a Jelly expression in the script in 1 artifact\(s\): Thing \(html:1, interpolated-evaluate\)\. /,
    none: /^No <g:evaluate> with a Jelly expression in its script across 1 UI Page artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /jvar_secret_name/,
  },
  {
    check: externalSri,
    rule: "2.9",
    tables: ["sys_ui_page", "sp_widget"],
    optional: ["sp_widget"],
    markup: true,
    hit: {
      table: "sp_widget",
      field: "template",
      script:
        '<div></div>\n<script src="https://cdn.example.com/lib.js"></script>',
      line: 2,
      id: "missing-integrity",
    },
    clean:
      '<script src="https://cdn.example.com/lib.js" integrity="sha384-abc"></script>',
    found:
      /^1 external script or stylesheet tag\(s\) without an integrity hash in 1 artifact\(s\): Thing \(template:2, missing-integrity\)\. /,
    none: /^No external script or stylesheet without an integrity hash across 1 UI Page and widget template artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /cdn\.example/,
  },
  {
    check: tabnabbing,
    rule: "7.4",
    tables: ["sys_ui_page", "sp_widget"],
    optional: ["sp_widget"],
    markup: true,
    hit: {
      table: "sys_ui_page",
      field: "html",
      script: '<a href="https://partner.example.com" target="_blank">Open</a>',
      line: 1,
      id: "blank-target-without-noopener",
    },
    clean:
      '<a href="https://partner.example.com" target="_blank" rel="noopener noreferrer nofollow">Open</a>',
    found:
      /^1 target="_blank" link\(s\) without rel="noopener" in 1 artifact\(s\): Thing \(html:1, blank-target-without-noopener\)\. /,
    none: /^No target="_blank" link without rel="noopener" across 1 UI Page and widget template artifact\(s\) in scope "x_acme_app"\.$/,
    leak: /partner\.example/,
  },
];

/** Fake client; each table's pre-trim count defaults to its seeded rows (`null` omits it). */
function makeHttp(c, { tables = {}, totalCounts = {}, fail } = {}) {
  const counts = {};
  for (const t of c.tables) {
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

function run(c, http) {
  return c.check.run({ instanceUrl: INSTANCE, http, scope: SCOPE });
}

/** One row named Thing in the case's table holding `script`. */
function rowWith(c, script) {
  const row = { sys_id: "r1", name: "Thing", ...(c.hit.extra ?? {}) };
  if (script !== undefined) row[c.hit.field] = script;
  return { [c.hit.table]: [row] };
}

for (const c of CASES) {
  const name = c.check.name;

  test(`${name}: registered once with advisory rule ${c.rule} metadata`, () => {
    assert.equal(defaultChecks.filter((d) => d.name === name).length, 1);
    const { meta } = c.check;
    assert.equal(meta.requires, "scope");
    assert.equal(meta.rule, c.rule);
    assert.equal(meta.severity, "advisory");
    assert.equal(meta.cwe, undefined);
    assert.equal(typeof RULE_TITLES[c.rule], "string");
    assert.deepEqual([...meta.tables], c.tables);
    assert.deepEqual([...meta.optionalTables], c.optional);
    for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
    assert.ok(meta.remediation.length > 40);
    assert.match(c.check.description, /Advisory\.$/);
  });

  test(`${name}: warns when no scope is set, without reading anything`, async () => {
    const { http, calls } = tracked(makeHttp(c));
    const result = await c.check.run({
      instanceUrl: INSTANCE,
      http,
      scope: "  ",
    });
    assert.equal(result.name, name);
    assert.equal(result.status, "warn");
    assert.match(result.message, /^No scope set, so the scan for /);
    assert.equal(result.needs, "scope");
    assert.equal(calls.length, 0);
  });

  test(`${name}: reads only its sources, after resolving the scope`, async () => {
    const { http, calls } = tracked(makeHttp(c));
    await run(c, http);
    assert.deepEqual(
      calls.map((call) => call.table),
      ["sys_scope", ...c.tables],
    );
  });

  test(`${name}: passes when there is nothing to scan and on clean code`, async () => {
    const empty = await run(c, makeHttp(c));
    assert.equal(empty.status, "pass", empty.message);
    assert.match(empty.message, /^No .* to scan in scope "x_acme_app"\.$/);
    assert.equal(empty.findings, undefined);

    const clean = await run(c, makeHttp(c, { tables: rowWith(c, c.clean) }));
    assert.equal(clean.status, "pass", clean.message);
    assert.match(clean.message, c.none);
    assert.equal(clean.findings, undefined);
  });

  test(`${name}: warns on a hit, names where it is and never what it matched`, async () => {
    const result = await run(
      c,
      makeHttp(c, { tables: rowWith(c, c.hit.script) }),
    );
    assert.equal(result.status, "warn", result.message);
    assert.match(result.message, c.found);
    assert.doesNotMatch(result.message, c.leak);
    assert.equal(result.findings.length, 1);
    const [finding] = result.findings;
    assert.equal(finding.kind, `pattern:${c.hit.id}`);
    assert.deepEqual(finding.location, {
      table: c.hit.table,
      field: c.hit.field,
      sysId: "r1",
      recordName: "Thing",
      line: c.hit.line,
    });
    assert.match(finding.id, /^f1:[0-9a-f]{16}$/);
    assert.equal(finding.status, undefined);
  });

  test(`${name}: fails closed on a security-trimmed read, the hit stays advisory`, async () => {
    const bare = await run(
      c,
      makeHttp(c, { totalCounts: { [c.hit.table]: 2 } }),
    );
    assert.equal(bare.status, "fail");
    assert.match(bare.message, /^Cannot fully scan the .*s in scope/);
    assert.match(bare.message, /was security-trimmed/);
    assert.doesNotMatch(bare.message, /Found so far/);

    const withHit = await run(
      c,
      makeHttp(c, {
        tables: rowWith(c, c.hit.script),
        totalCounts: { [c.hit.table]: 9 },
      }),
    );
    assert.equal(withHit.status, "fail");
    assert.match(withHit.message, /Found so far: 1 /);
    assert.deepEqual(
      withHit.findings.map((f) => f.status),
      ["warn"],
    );
  });

  test(`${name}: warns when a zero-row read is ambiguous`, async () => {
    const result = await run(
      c,
      makeHttp(c, { totalCounts: { [c.hit.table]: null } }),
    );
    assert.equal(result.status, "warn");
    assert.match(result.message, /could not be confirmed/);
    assert.match(result.message, new RegExp(`${c.hit.table}\\.`));
  });

  test(`${name}: warns instead of passing when a script cannot be fully scanned`, async () => {
    const missing = await run(c, makeHttp(c, { tables: rowWith(c) }));
    assert.equal(missing.status, "warn", missing.message);
    assert.match(
      missing.message,
      new RegExp(
        `Not confirmed: script not fully scanned in Thing \\(${c.hit.table}\\.${c.hit.field}: not returned\\)`,
      ),
    );

    // A script with a literal that never closes, markup with a tag that
    // never closes: what follows was not read, so the field is not cleared.
    const open = await run(
      c,
      makeHttp(c, {
        tables: rowWith(
          c,
          c.markup
            ? `${c.clean}\n<span title="x`
            : "var s = `never closed\n" + c.clean,
        ),
      }),
    );
    assert.equal(open.status, "warn", open.message);
    assert.match(
      open.message,
      c.markup ? /: a tag never closes\)/ : /unterminated literal/,
    );
  });

  test(`${name}: maps auth, network and HTTP errors`, async () => {
    const auth = await run(c, makeHttp(c, { fail: { auth: true } }));
    assert.equal(auth.status, "error");
    assert.match(auth.message, /Authentication failed/);

    const network = await run(
      c,
      makeHttp(c, { fail: { table: { [c.hit.table]: { network: true } } } }),
    );
    assert.equal(network.status, "error");
    assert.match(network.message, /Could not reach/);

    const http = await run(
      c,
      makeHttp(c, { fail: { table: { [c.hit.table]: { http: 500 } } } }),
    );
    assert.equal(http.status, "error");
    assert.match(http.message, /HTTP 500/);
  });
}

test("lineAt counts the line breaks before an offset", () => {
  assert.equal(lineAt("ab\ncd\nef", 0), 1);
  assert.equal(lineAt("ab\ncd\nef", 2), 1);
  assert.equal(lineAt("ab\ncd\nef", 3), 2);
  assert.equal(lineAt("ab\ncd\nef", 99), 3);
});

test("escapeRegex makes a name with $ match itself only", () => {
  assert.ok(new RegExp(`^${escapeRegex("$a.b")}$`).test("$a.b"));
  assert.ok(!new RegExp(`^${escapeRegex("$a.b")}$`).test("$axb"));
});

test("constructedNames collects plain variables, once each, never properties", () => {
  const code =
    "var a = new GlideRecord();\nb = new  GlideRecordSecure ();\nthis.c = new GlideRecord();\na = new GlideRecord();\nvar d = new GlideRecordish();\nvar e = renew GlideRecord();";
  assert.deepEqual(constructedNames(code, "GlideRecord(?:Secure)?"), [
    "a",
    "b",
  ]);
});
