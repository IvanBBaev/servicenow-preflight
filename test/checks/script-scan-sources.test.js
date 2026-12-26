// The script sources added after the first ten tables: Service Portal
// widgets, fix scripts, script actions, inbound email actions and UI pages.
// Every pattern check that scans the standard sources reads them, with the
// right side's patterns, without an `active` filter where the table has no
// such column, and without turning a missing Service Portal into an error.
import { test } from "node:test";
import assert from "node:assert/strict";

import { runPreflight } from "../../build/index.js";
import { clientScriptSafety } from "../../build/checks/client-script-safety.js";
import { deprecatedApis } from "../../build/checks/deprecated-apis.js";
import { hardcodedIdentifiers } from "../../build/checks/hardcoded-identifiers.js";
import { logLeftovers } from "../../build/checks/log-leftovers.js";
import { dotwalkSysId } from "../../build/checks/dotwalk-sys-id.js";
import { dynamicEncodedQuery } from "../../build/checks/dynamic-encoded-query.js";
import { getrefrecordGuard } from "../../build/checks/getrefrecord-guard.js";
import { rowcountForCount } from "../../build/checks/rowcount-for-count.js";
import { secretInScripts } from "../../build/checks/secret-in-scripts.js";
import { uncheckedGet } from "../../build/checks/unchecked-get.js";
import {
  ALL_SCRIPT_SOURCES,
  CLIENT_SCRIPT_SOURCES,
  SERVER_SCRIPT_SOURCES,
} from "../../build/checks/script-scan.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope, tracked } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";
const SYS_ID = "0123456789abcdef0123456789abcdef";
const SCOPE_SYS_ID = "a".repeat(32);

/** The script fields of each new table and the side each one runs on. */
const NEW_SOURCES = {
  sp_widget: { script: "server", client_script: "client", link: "client" },
  sys_script_fix: { script: "server" },
  sysevent_script_action: { script: "server" },
  sysevent_in_email_action: { script: "server" },
  sys_ui_page: { processing_script: "server", client_script: "client" },
};
const NEW_TABLES = Object.keys(NEW_SOURCES);
/** The new tables the dictionary gives no `active` column. */
const NO_ACTIVE = ["sp_widget", "sys_script_fix", "sys_ui_page"];
const FIELDS = Object.entries(NEW_SOURCES).flatMap(([table, fields]) =>
  Object.entries(fields).map(([field, side]) => ({ table, field, side })),
);

const TABLES = [
  "sys_script",
  "sys_script_include",
  "sys_ui_action",
  "sysauto_script",
  "sys_ws_operation",
  "sys_transform_map",
  "sys_transform_script",
  "sys_script_client",
  "sys_ui_script",
  "sys_ui_policy",
  ...NEW_TABLES,
];

/**
 * Per check: a line only the server patterns hit, a line only the client
 * patterns hit (the same line for a check that scans both sides alike) and
 * the verdict a hit gives.
 */
const CASES = [
  {
    check: logLeftovers,
    server: { code: "gs.log(1);", id: "gs-log" },
    client: { code: "console.log(1);", id: "console" },
    onHit: "warn",
    sided: true,
  },
  {
    check: clientScriptSafety,
    server: {
      code: "new GlideScopedEvaluator().evaluateScript(gr, 'f');",
      id: "scoped-evaluator",
    },
    client: { code: "eval(x);", id: "eval" },
    onHit: "fail",
    sided: true,
  },
  {
    check: deprecatedApis,
    server: { code: "Packages.java.lang.System.gc();", id: "packages" },
    client: { code: "ga.getXMLWait();", id: "xml-wait" },
    onHit: { server: "fail", client: "warn" },
    sided: true,
  },
  {
    check: hardcodedIdentifiers,
    server: { code: `var id = "${SYS_ID}";`, id: "sys-id" },
    client: { code: `var id = "${SYS_ID}";`, id: "sys-id" },
    onHit: "warn",
    sided: false,
  },
  {
    check: secretInScripts,
    server: { code: 'var password = "SENTINEL_9f3a";', id: "key-assign" },
    client: { code: 'var password = "SENTINEL_9f3a";', id: "key-assign" },
    onHit: "fail",
    sided: false,
  },
  // Server code only: the client fields of the new tables are not read.
  {
    check: rowcountForCount,
    server: { code: "var n = gr.getRowCount();", id: "get-row-count" },
    client: { code: "console.log(1);", id: "none" },
    onHit: "warn",
    sided: true,
    serverOnly: true,
  },
  {
    check: dynamicEncodedQuery,
    server: { code: "gr.addEncodedQuery(q);", id: "dynamic-argument" },
    client: { code: "console.log(1);", id: "none" },
    onHit: "warn",
    sided: true,
    serverOnly: true,
  },
  {
    check: uncheckedGet,
    server: { code: "gr.get(id);", id: "unchecked-get" },
    client: { code: "console.log(1);", id: "none" },
    onHit: "warn",
    sided: true,
    serverOnly: true,
  },
  {
    check: getrefrecordGuard,
    server: {
      code: "var r = current.a.getRefRecord();",
      id: "unguarded-ref-record",
    },
    client: { code: "console.log(1);", id: "none" },
    onHit: "warn",
    sided: true,
    serverOnly: true,
  },
  {
    check: dotwalkSysId,
    server: { code: "var i = current.a.sys_id;", id: "dotwalk-sys-id" },
    client: { code: "console.log(1);", id: "none" },
    onHit: "warn",
    sided: true,
    serverOnly: true,
  },
];

/** One row of `table` with every script field seeded; `scripts` fills some. */
function row(table, scripts = {}, extra = {}) {
  const blank = Object.fromEntries(
    Object.keys(NEW_SOURCES[table]).map((field) => [field, ""]),
  );
  return {
    sys_id: `${table}-1`,
    name: `Row of ${table}`,
    ...blank,
    ...scripts,
    ...extra,
  };
}

/** Fake client; each table's pre-trim count defaults to its seeded rows (`null` omits it). */
function makeHttp({ tables = {}, totalCounts = {}, fail } = {}) {
  const counts = {};
  for (const t of TABLES) {
    const override = totalCounts[t];
    if (override === null) continue;
    counts[t] = override ?? tables[t]?.length ?? 0;
  }
  return createFakeSnClient({
    tables: {
      ...tablesInScope(tables, SCOPE, {
        active: "true",
        sys_scope: SCOPE_SYS_ID,
      }),
      // The scope resolves, so a run through the runner is not a blind one.
      sys_scope: [{ sys_id: SCOPE_SYS_ID, scope: SCOPE }],
    },
    totalCounts: counts,
    fail,
  });
}

function run(check, http) {
  return check.run({ instanceUrl: INSTANCE, http, scope: SCOPE });
}

const hitStatus = (c, side) =>
  typeof c.onHit === "string" ? c.onHit : c.onHit[side];

const fieldsOf = (sources, table) =>
  sources.filter((s) => s.table === table).flatMap((s) => s.scriptFields);

test("the source lists split each new table's fields by side and read each table once", () => {
  for (const [table, fields] of Object.entries(NEW_SOURCES)) {
    const side = (name) =>
      Object.keys(fields).filter((field) => fields[field] === name);
    assert.deepEqual(fieldsOf(SERVER_SCRIPT_SOURCES, table), side("server"));
    assert.deepEqual(fieldsOf(CLIENT_SCRIPT_SOURCES, table), side("client"));
    assert.deepEqual(fieldsOf(ALL_SCRIPT_SOURCES, table), Object.keys(fields));
    assert.equal(
      ALL_SCRIPT_SOURCES.filter((s) => s.table === table).length,
      1,
      table,
    );
  }
  for (const list of [
    SERVER_SCRIPT_SOURCES,
    CLIENT_SCRIPT_SOURCES,
    ALL_SCRIPT_SOURCES,
  ]) {
    for (const source of list.filter((s) => NEW_TABLES.includes(s.table))) {
      assert.equal(source.nameField, "name");
      assert.equal(
        source.noActiveFlag === true,
        NO_ACTIVE.includes(source.table),
        `${source.table}: noActiveFlag`,
      );
      assert.equal(
        source.optional === true,
        source.table === "sp_widget",
        `${source.table}: optional`,
      );
    }
  }
});

for (const c of CASES) {
  const { check } = c;
  const name = check.name;

  test(`${name}: declares the new tables, and only sp_widget as optional`, () => {
    for (const table of NEW_TABLES) {
      assert.ok(check.meta.tables.includes(table), table);
    }
    assert.equal(new Set(check.meta.tables).size, check.meta.tables.length);
    assert.deepEqual(check.meta.optionalTables, ["sp_widget"]);
  });

  for (const { table, field, side } of FIELDS) {
    if (c.serverOnly && side === "client") continue;
    test(`${name}: reports a hit in ${table}.${field} (${side} code)`, async () => {
      const result = await run(
        check,
        makeHttp({
          tables: { [table]: [row(table, { [field]: c[side].code })] },
        }),
      );
      assert.equal(result.status, hitStatus(c, side), result.message);
      assert.equal(result.findings?.length, 1, result.message);
      const [finding] = result.findings;
      assert.equal(finding.kind, `pattern:${c[side].id}`);
      assert.equal(finding.location.table, table);
      assert.equal(finding.location.sysId, `${table}-1`);
      assert.equal(finding.location.field, field);
      assert.equal(finding.location.line, 1);
      assert.equal(finding.location.recordName, `Row of ${table}`);
      assert.match(result.message, new RegExp(`\\(${field}:1, ${c[side].id}`));
      assert.doesNotMatch(result.message, /SENTINEL|inactive record/);
    });
  }

  if (c.sided) {
    test(`${name}: server patterns skip the new client fields and client patterns the server fields`, async () => {
      const tables = {};
      for (const [table, fields] of Object.entries(NEW_SOURCES)) {
        tables[table] = [
          row(
            table,
            Object.fromEntries(
              Object.entries(fields).map(([field, side]) => [
                field,
                side === "server" ? c.client.code : c.server.code,
              ]),
            ),
          ),
        ];
      }
      const result = await run(check, makeHttp({ tables }));
      assert.equal(result.status, "pass", result.message);
      assert.equal(result.findings, undefined);
    });
  }

  test(`${name}: never filters or projects by active on a table without the column`, async () => {
    const { http, calls } = tracked(makeHttp());
    const result = await run(check, http);
    assert.equal(result.status, "pass", result.message);
    for (const table of NEW_TABLES) {
      const reads = calls.filter((call) => call.table === table);
      assert.ok(reads.length > 0, `${table} is read`);
      for (const { params } of reads) {
        assert.equal(params.sysparm_limit, undefined);
        if (NO_ACTIVE.includes(table)) {
          assert.doesNotMatch(params.sysparm_query, /active/, table);
          assert.doesNotMatch(params.sysparm_fields, /active/, table);
        } else if (check === secretInScripts) {
          // Inactive rows are read too, and labelled from the column.
          assert.doesNotMatch(params.sysparm_query, /active/, table);
          assert.match(params.sysparm_fields, /,active$/, table);
        } else {
          assert.match(params.sysparm_query, /\^active=true/, table);
        }
      }
    }
  });

  test(`${name}: a missing sp_widget (no Service Portal) is skipped, not an error`, async () => {
    const fail = { table: { sp_widget: { http: 404 } } };
    const clean = await run(check, makeHttp({ fail }));
    assert.equal(clean.status, "pass", clean.message);
    assert.match(clean.message, /Skipped sp_widget: table not found/);

    const viaRunner = await runPreflight(
      { instanceUrl: INSTANCE, http: makeHttp({ fail }), scope: SCOPE },
      [check],
    );
    assert.equal(
      viaRunner.results[0].status,
      "pass",
      viaRunner.results[0].message,
    );
    assert.equal(viaRunner.ok, true);

    // The other sources are still scanned.
    const withHit = await run(
      check,
      makeHttp({
        fail,
        tables: {
          sys_script_fix: [row("sys_script_fix", { script: c.server.code })],
        },
      }),
    );
    assert.equal(withHit.status, hitStatus(c, "server"), withHit.message);
    assert.equal(withHit.findings.length, 1);
    assert.match(withHit.message, /Skipped sp_widget: table not found/);
  });

  test(`${name}: a failed sp_widget read is an error, never a skip`, async () => {
    const failures = [
      // A 404 that is not ServiceNow's own answer says nothing about the table.
      { http: 404, body: { raw: "<html><body>404 Not Found</body></html>" } },
      { http: 404, body: null },
      { http: 500 },
      { forbidden: true },
      { network: true },
    ];
    for (const failure of failures) {
      const result = await run(
        check,
        makeHttp({ fail: { table: { sp_widget: failure } } }),
      );
      assert.equal(result.status, "error", JSON.stringify(failure));
      assert.doesNotMatch(result.message, /Skipped sp_widget/);
    }
  });

  test(`${name}: a missing required table among the new sources is an error row`, async () => {
    for (const table of NEW_TABLES.filter((t) => t !== "sp_widget")) {
      const out = await runPreflight(
        {
          instanceUrl: INSTANCE,
          http: makeHttp({ fail: { table: { [table]: { http: 404 } } } }),
          scope: SCOPE,
        },
        [check],
      );
      assert.equal(out.results[0].status, "error", table);
      assert.match(out.results[0].message, /^Required table not found/);
      assert.equal(out.ok, false);
    }
  });

  test(`${name}: a security-trimmed read of a new table fails closed`, async () => {
    for (const table of NEW_TABLES) {
      const result = await run(
        check,
        makeHttp({ totalCounts: { [table]: 3 } }),
      );
      assert.equal(result.status, "fail", `${table}: ${result.message}`);
      assert.match(
        result.message,
        new RegExp(`${table}\\.[\\w/]+ was security-trimmed`),
      );
    }
  });

  test(`${name}: an unconfirmed read of a new table is a warn, never a pass`, async () => {
    for (const table of NEW_TABLES) {
      // Zero rows and no pre-trim count: empty or unreadable, not known.
      const ambiguous = await run(
        check,
        makeHttp({ totalCounts: { [table]: null } }),
      );
      assert.equal(ambiguous.status, "warn", `${table}: ${ambiguous.message}`);
      assert.match(
        ambiguous.message,
        new RegExp(`Not confirmed: .*${table}\\.`),
      );

      // A script field the instance did not return for the row.
      const [field] = Object.keys(NEW_SOURCES[table]);
      const partial = row(table);
      delete partial[field];
      const unverified = await run(
        check,
        makeHttp({ tables: { [table]: [partial] } }),
      );
      assert.equal(
        unverified.status,
        "warn",
        `${table}: ${unverified.message}`,
      );
      assert.match(
        unverified.message,
        new RegExp(`\\(${table}\\.${field}: not returned\\)`),
      );
    }
  });
}

test("an inactive script action is skipped by the active-only scans and labelled by secret-in-scripts", async () => {
  const tables = () => ({
    sysevent_script_action: [
      row(
        "sysevent_script_action",
        { script: 'gs.log(1);\nvar password = "SENTINEL_9f3a";' },
        { active: "false" },
      ),
    ],
    sp_widget: [
      row("sp_widget", { script: 'var password = "SENTINEL_9f3a";' }),
    ],
  });
  // The pre-trim count is left out: the active filter drops the seeded row.
  const totalCounts = { sysevent_script_action: null };
  const logs = await run(
    logLeftovers,
    makeHttp({ tables: tables(), totalCounts }),
  );
  assert.equal(logs.findings, undefined, logs.message);

  const secrets = await run(secretInScripts, makeHttp({ tables: tables() }));
  assert.equal(secrets.status, "fail", secrets.message);
  assert.deepEqual(secrets.findings.map((f) => f.message).sort(), [
    "key-assign in sp_widget.script of Row of sp_widget (line 1)",
    "key-assign in sysevent_script_action.script of Row of sysevent_script_action (line 2, inactive record)",
  ]);
});
