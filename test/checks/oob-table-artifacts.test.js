import { test } from "node:test";
import assert from "node:assert/strict";

import { oobTableArtifacts } from "../../build/checks/oob-table-artifacts.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import {
  describeIssue,
  validateConfig,
} from "../../build/options/config-schema.js";

const SCOPE = "x_acme_app";
const SCOPE_ID = "a".repeat(32);
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const TABLES = [
  "sys_script",
  "sys_script_client",
  "sys_ui_action",
  "sys_ui_policy",
];
const EMPTY = Object.fromEntries(TABLES.map((t) => [t, 0]));

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

let seq = 0;
function row(extra) {
  seq += 1;
  return {
    sys_id: sid(seq),
    active: "true",
    sys_scope: SCOPE_ID,
    // Columns the check never requests: must never reach a message.
    script: SENTINEL,
    sys_created_by: SENTINEL,
    ...extra,
  };
}
const br = (name, collection) => row({ name, collection });
const cs = (name, table) => row({ name, table });
const ua = (name, table) => row({ name, table });
const pol = (short_description, table) => row({ short_description, table });

/** Fake client with the scope resolvable and a request log. */
function makeHttp({
  tables = {},
  scopes = [{ sys_id: SCOPE_ID, scope: SCOPE }],
  fail,
  totalCounts,
} = {}) {
  const seeded = Object.fromEntries(TABLES.map((t) => [t, tables[t] ?? []]));
  const counts =
    totalCounts === undefined
      ? Object.fromEntries(TABLES.map((t) => [t, seeded[t].length]))
      : totalCounts;
  const http = createFakeSnClient({
    tables: { sys_scope: scopes, ...seeded },
    totalCounts: counts,
    fail,
  });
  const calls = [];
  return {
    calls,
    http: {
      ...http,
      table(name) {
        const t = http.table(name);
        return {
          ...t,
          get: (id, params) => t.get(id, params),
          query: (params) => t.query(params),
          queryWithMeta: (params) => {
            calls.push({ table: name, params });
            return t.queryWithMeta(params);
          },
        };
      },
    },
  };
}

function run(http, extra = {}) {
  return oobTableArtifacts.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

function assertNoSentinel(result) {
  assert.ok(!result.message.includes(SENTINEL));
  for (const f of result.findings ?? []) {
    assert.ok(!JSON.stringify(f).includes(SENTINEL));
  }
}

test("oob-table-artifacts is registered as a blocker for rule 4.9", () => {
  assert.equal(oobTableArtifacts.name, "oob-table-artifacts");
  assert.ok(defaultChecks.includes(oobTableArtifacts));
  const { meta } = oobTableArtifacts;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "4.9");
  assert.equal(meta.severity, "blocker");
  assert.deepEqual(meta.tables, TABLES);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /options\.oobTableArtifacts\.allow/);
  assert.equal(RULE_TITLES["4.9"], "Don't create artifacts on OOB tables");
});

test("config validation knows options.oobTableArtifacts.allow", () => {
  const problems = (config) =>
    validateConfig(config, defaultChecks).map(describeIssue);
  assert.deepEqual(
    problems({
      options: { oobTableArtifacts: { allow: ["task"] } },
      checks: { "oob-table-artifacts": { oobTableArtifacts: { allow: [] } } },
    }),
    [],
  );
  const bad = problems({
    options: { oobTableArtifacts: { alow: ["task"] } },
    checks: { "oob-table-artifacts": { oobTableArtifacts: { allow: [""] } } },
  });
  assert.equal(bad.length, 2, bad.join("\n"));
  assert.match(bad.join("\n"), /options\.oobTableArtifacts\.alow: unknown key/);
  assert.match(
    bad.join("\n"),
    /checks\.oob-table-artifacts\.oobTableArtifacts\.allow/,
  );
});

test("warns when no scope is set", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(calls.length, 0);
});

test("reads the four tables by scope and active=true with the card's fields and no limit", async () => {
  const { http, calls } = makeHttp();
  await run(http);
  const fields = {
    sys_script: "sys_id,name,collection",
    sys_script_client: "sys_id,name,table,sys_class_name",
    sys_ui_action: "sys_id,name,table",
    sys_ui_policy: "sys_id,short_description,table,sys_class_name",
  };
  assert.deepEqual(
    calls.map((c) => c.table),
    TABLES,
  );
  for (const call of calls) {
    assert.equal(
      call.params.sysparm_query,
      `sys_scope=${SCOPE_ID}^active=true`,
    );
    assert.equal(call.params.sysparm_fields, fields[call.table]);
    assert.equal(call.params.sysparm_limit, undefined);
  }
});

test("passes when the instance reports no artifacts in scope", async () => {
  const { http } = makeHttp({ totalCounts: EMPTY });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to check/);
  assert.equal(result.findings, undefined);
});

test("passes when every artifact targets an app table", async () => {
  const { http } = makeHttp({
    tables: {
      sys_script: [br("Set number", "x_acme_app_task")],
      sys_script_client: [cs("Highlight", "X_ACME_APP_TASK")],
      sys_ui_action: [ua("Approve", "x_acme_app_request")],
      sys_ui_policy: [pol("Lock fields", "x_acme_app_request")],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    result.message,
    `Every in-scope artifact targets an app-owned table (4 checked in scope "${SCOPE}").`,
  );
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("fails on a business rule on incident and lists it with its location", async () => {
  const rule = br("Stamp incident", "incident");
  const { http } = makeHttp({ tables: { sys_script: [rule] } });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.equal(
    result.message,
    `In scope "${SCOPE}": 1 business rule runs on tables outside the app scope: Stamp incident (incident).`,
  );
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "oob-table");
  assert.equal(finding.status, "fail");
  assert.deepEqual(finding.location, {
    table: "sys_script",
    sysId: rule.sys_id,
    recordName: "Stamp incident",
  });
  assertNoSentinel(result);
});

test("a global business rule is outside the app", async () => {
  const { http } = makeHttp({
    tables: { sys_script: [br("Everywhere", "global")] },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /Everywhere \(global\)/);
});

test("warns on a client script on incident", async () => {
  const { http } = makeHttp({
    tables: { sys_script_client: [cs("Hide field", "incident")] },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    `In scope "${SCOPE}": 1 client script runs on tables outside the app scope: Hide field (incident).`,
  );
  assert.equal(result.findings[0].status, "warn");
});

test("warns on a UI policy and a UI action outside the app, naming each", async () => {
  const { http } = makeHttp({
    tables: {
      sys_ui_action: [ua("Escalate", "task"), ua("Close", "change_request")],
      sys_ui_policy: [pol("Make mandatory", "problem")],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 UI actions run on tables outside the app scope: Escalate \(task\), Close \(change_request\)\./,
  );
  assert.match(
    result.message,
    /1 UI policy runs on tables outside the app scope: Make mandatory \(problem\)\./,
  );
  assert.equal(result.findings.length, 3);
});

test("an empty UI action table is a global action and warns", async () => {
  const action = ua("Everywhere", "");
  const { http } = makeHttp({ tables: { sys_ui_action: [action] } });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /Everywhere \(global\)/);
  assert.equal(result.findings[0].kind, "oob-table");
});

test("a fail on a business rule still reports the warn-level artifacts", async () => {
  const { http } = makeHttp({
    tables: {
      sys_script: [br("Stamp incident", "incident")],
      sys_script_client: [cs("Hide field", "incident")],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /business rule.*client script/);
  assert.deepEqual(
    result.findings.map((f) => f.status),
    ["fail", "warn"],
  );
});

test("the namespace is matched with its trailing underscore", async () => {
  const { http } = makeHttp({
    tables: {
      sys_script: [
        br("Sibling app", "x_acme_app2_task"),
        br("Prefix only", "x_acme_apptask"),
        br("Own", "x_acme_app_task"),
      ],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /2 business rules run on tables outside the app scope: Sibling app \(x_acme_app2_task\), Prefix only \(x_acme_apptask\)\./,
  );
});

test("an allow-listed table suppresses its hits, case-insensitively", async () => {
  const { http } = makeHttp({
    tables: {
      sys_script: [br("Task hook", "task")],
      sys_ui_action: [ua("Escalate", "Task")],
    },
  });
  const result = await run(http, {
    options: { oobTableArtifacts: { allow: [" TASK "] } },
  });
  assert.equal(result.status, "pass");
  assert.match(result.message, /2 artifacts target allow-listed tables\./);
  assert.equal(result.findings, undefined);
});

test("the allow-list names exact tables, not prefixes", async () => {
  const { http } = makeHttp({
    tables: { sys_script: [br("Incident hook", "incident_task")] },
  });
  const result = await run(http, {
    options: { oobTableArtifacts: { allow: ["incident"] } },
  });
  assert.equal(result.status, "fail");
});

test("a malformed options.oobTableArtifacts allows nothing and is noted", async () => {
  for (const option of ["task", ["task"], null, { allow: "task" }]) {
    const { http } = makeHttp({
      tables: { sys_ui_action: [ua("Escalate", "task")] },
    });
    const result = await run(http, { options: { oobTableArtifacts: option } });
    assert.equal(result.status, "warn", JSON.stringify(option));
    assert.match(result.message, /options\.oobTableArtifacts.*malformed/);
    assert.equal(result.findings.length, 1);
  }
});

test("a malformed option on a clean scope warns instead of passing", async () => {
  const { http } = makeHttp({ totalCounts: EMPTY });
  const result = await run(http, { options: { oobTableArtifacts: [] } });
  assert.equal(result.status, "warn");
  assert.match(result.message, /nothing to check.*malformed/);
});

test("invalid allow-list entries are dropped and counted", async () => {
  const { http } = makeHttp({
    tables: { sys_script: [br("Own", "x_acme_app_task")] },
  });
  const result = await run(http, {
    options: {
      oobTableArtifacts: { allow: ["task", 42, " ", "task^ORactive=true"] },
    },
  });
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /3 options\.oobTableArtifacts\.allow entries are not a table name and were ignored/,
  );
});

test("an unreadable business rule table fails and is not counted as checked", async () => {
  const { http } = makeHttp({
    tables: {
      // One row lacks `collection` (the fake returns it as "", as it does
      // for a real but empty column), the other has it empty.
      sys_script: [row({ name: "No column" }), br("Empty", "")],
      sys_ui_policy: [pol("Own", "x_acme_app_task")],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /2 business rules returned no readable collection, so their table could not be checked: No column, Empty\./,
  );
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status]),
    [
      ["table-unreadable", "fail"],
      ["table-unreadable", "fail"],
    ],
  );
});

test("a business rule whose collection is not returned fails", async () => {
  // No row carries the column, so the fake leaves it out of the result.
  const { http } = makeHttp({
    tables: { sys_script: [row({ name: "Stripped" })] },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /1 business rule returned no readable collection/,
  );
  assert.equal(result.findings[0].kind, "table-unreadable");
});

test("an unreadable client script, UI action or UI policy table warns, never passes", async () => {
  const { http } = makeHttp({
    tables: {
      sys_script_client: [row({ name: "No table" }), cs("Empty", "")],
      sys_ui_action: [row({ name: "No column" })],
      sys_ui_policy: [row({ short_description: "No column" })],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /2 client scripts returned no readable table/);
  assert.match(result.message, /1 UI action returned no readable table/);
  assert.match(result.message, /1 UI policy returned no readable table/);
  assert.equal(result.findings.length, 4);
});

test("catalog client scripts and catalog UI policies carry no table and are not flagged", async () => {
  const { http } = makeHttp({
    tables: {
      sys_script_client: [
        row({
          name: "Catalog",
          table: "",
          sys_class_name: "catalog_script_client",
        }),
      ],
      sys_ui_policy: [
        row({
          short_description: "Catalog policy",
          table: "",
          sys_class_name: "catalog_ui_policy",
        }),
      ],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.equal(result.findings, undefined);
});

test("a catalog client script whose table is not returned or is foreign still warns", async () => {
  for (const extra of [{}, { table: "incident" }]) {
    const { http } = makeHttp({
      tables: {
        sys_script_client: [
          row({
            name: "Catalog",
            sys_class_name: "catalog_script_client",
            ...extra,
          }),
        ],
      },
    });
    const result = await run(http);
    assert.equal(result.status, "warn", result.message);
    assert.equal(result.findings.length, 1);
  }
});

test("an unresolved scope name warns and reads nothing", async () => {
  const { http, calls } = makeHttp({ scopes: [], totalCounts: EMPTY });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /did not resolve to a scope name.*was skipped/);
  assert.equal(calls.length, 0);
});

test("a scope given by sys_id uses the resolved scope name", async () => {
  const { http } = makeHttp({
    tables: { sys_script: [br("Own", "x_acme_app_task")] },
  });
  const result = await run(http, { scope: SCOPE_ID });
  assert.equal(result.status, "pass");
});

test("a scope sys_id that resolves without a name warns and reads nothing", async () => {
  const { http, calls } = makeHttp({ scopes: [{ sys_id: SCOPE_ID }] });
  const result = await run(http, { scope: SCOPE_ID });
  assert.equal(result.status, "warn");
  assert.match(result.message, /namespace is unknown/);
  assert.equal(calls.length, 0);
});

test("the global scope warns and reads nothing", async () => {
  const { http, calls } = makeHttp({
    scopes: [{ sys_id: "b".repeat(32), scope: "global" }],
  });
  const result = await run(http, { scope: "global" });
  assert.equal(result.status, "warn");
  assert.match(result.message, /global scope/);
  assert.equal(calls.length, 0);
});

test("fails when a zero-row read was security-trimmed", async () => {
  const { http } = makeHttp({ totalCounts: { ...EMPTY, sys_ui_policy: 3 } });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /sys_ui_policy read was security-trimmed/);
});

test("fails when a non-zero read was security-trimmed, even if clean", async () => {
  const { http } = makeHttp({
    tables: { sys_script_client: [cs("Own", "x_acme_app_task")] },
    totalCounts: { ...EMPTY, sys_script_client: 4 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /sys_script_client read was security-trimmed/);
});

test("warns when a zero-row read is ambiguous", async () => {
  const { http } = makeHttp({
    tables: { sys_script: [br("Own", "x_acme_app_task")] },
    totalCounts: { sys_script: 1, sys_script_client: 0, sys_ui_action: 0 },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /No UI policies visible in scope and no pre-trim count arrived/,
  );
});

test("fails closed on a scope with encoded-query operators", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "x_acme^ORactive=true" });
  assert.equal(result.status, "fail");
  assert.equal(calls.length, 0);
});

test("reports error on an auth error", async () => {
  const { http } = makeHttp({
    fail: { table: { sys_script: { auth: true } } },
  });
  const result = await run(http);
  assert.equal(result.status, "error");
});

test("reports error on a network error", async () => {
  const { http } = makeHttp({
    fail: { table: { sys_ui_action: { network: true } } },
  });
  const result = await run(http);
  assert.equal(result.status, "error");
});

test("reports error on an HTTP error", async () => {
  const { http } = makeHttp({
    fail: { table: { sys_ui_policy: { http: 500 } } },
  });
  const result = await run(http);
  assert.equal(result.status, "error");
});
