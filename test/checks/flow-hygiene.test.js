import { test } from "node:test";
import assert from "node:assert/strict";

import { flowHygiene } from "../../build/checks/flow-hygiene.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { rowExamines } from "../../build/coverage.js";
import { counted, tracked } from "../helpers/seed.js";
import { actionRow, flowRow } from "../helpers/flows.js";

const INSTANCE = "https://dev12345.service-now.com";
const SCOPE = "x_acme_app";
const SENTINEL = "SENTINEL_9f3a";
const FLOW = "sys_hub_flow";
const ACTION = "sys_hub_action_type_definition";

/**
 * A fake instance with `flows` and `actions`. `count` (default true) reports
 * an honest pre-trim count on every read, so a zero-row read is a real zero.
 */
function makeHttp(
  { flows = [], actions = [] } = {},
  { count = true, ...opts } = {},
) {
  const http = createFakeSnClient({
    tables: { [FLOW]: flows, [ACTION]: actions },
    ...opts,
  });
  return count ? counted(http) : http;
}

function run(http, extra = {}) {
  return flowHygiene.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

function clean() {
  return {
    flows: [
      flowRow(1, "Route request"),
      flowRow(2, "Notify owner", { type: "subflow" }),
    ],
    actions: [actionRow(1, "Lookup approver")],
  };
}

test("flow-hygiene is registered in the default suite", () => {
  assert.ok(defaultChecks.includes(flowHygiene));
  assert.equal(flowHygiene.name, "flow-hygiene");
});

test("meta declares blocker severity, both tables, no rule and verdicts", () => {
  const meta = flowHygiene.meta;
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "blocker");
  assert.equal(meta.requires, "scope");
  assert.deepEqual(meta.tables, [FLOW, ACTION]);
  for (const v of ["pass", "warn", "fail"]) {
    assert.ok(meta.verdicts[v].length > 0);
  }
});

test("no scope: warns as a skip that examines nothing", async () => {
  const result = await flowHygiene.run({
    instanceUrl: INSTANCE,
    http: makeHttp(clean()),
  });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(rowExamines(result), false);
});

test("reads both tables by scope with the card's fields and no limit", async () => {
  const { http, calls } = tracked(makeHttp(clean()));
  await run(http);
  const flows = calls.filter((c) => c.table === FLOW);
  const actions = calls.filter((c) => c.table === ACTION);
  assert.equal(flows.length, 1);
  assert.equal(actions.length, 1);
  assert.equal(flows[0].params.sysparm_query, `sys_scope.scope=${SCOPE}`);
  assert.equal(
    flows[0].params.sysparm_fields,
    "sys_id,name,status,active,run_as,type,sys_class_name",
  );
  assert.equal(actions[0].params.sysparm_query, `sys_scope.scope=${SCOPE}`);
  assert.equal(
    actions[0].params.sysparm_fields,
    "sys_id,name,state,active,sys_class_name",
  );
  for (const { params } of calls) assert.equal(params.sysparm_limit, undefined);
});

test("published, active flows and actions that run as the user pass", async () => {
  const result = await run(makeHttp(clean()));
  assert.equal(result.status, "pass", result.message);
  assert.equal(
    result.message,
    `2 flows and 1 action in scope "${SCOPE}" are published and active, none runs as System.`,
  );
  assert.equal(rowExamines(result), true);
});

test("a scope with no flows and no actions (a real zero) passes", async () => {
  const result = await run(makeHttp());
  assert.equal(result.status, "pass");
  assert.match(result.message, /No flows or actions in scope/);
});

test("a draft flow or subflow fails, case-insensitively", async () => {
  const result = await run(
    makeHttp({
      flows: [
        flowRow(1, "Route request", { status: "Draft", active: "false" }),
        flowRow(2, "Notify owner", { status: "DRAFT", type: "subflow" }),
        flowRow(3, "Published one"),
      ],
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^2 flows\/subflows are draft \(not published, so what they hold now does not run\): Route request, Notify owner \(subflow\)\./,
  );
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status]),
    [
      ["flow-draft", "fail"],
      ["flow-draft", "fail"],
    ],
  );
});

test("a draft action fails", async () => {
  const result = await run(
    makeHttp({
      flows: [flowRow(1, "Route request")],
      actions: [actionRow(1, "Lookup approver", { state: "draft" })],
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /^1 action is draft: Lookup approver\./);
  assert.equal(result.findings[0].location.table, ACTION);
});

test("a published but inactive flow or action warns", async () => {
  const result = await run(
    makeHttp({
      flows: [flowRow(1, "Route request", { active: "false" })],
      actions: [actionRow(1, "Lookup approver", { active: "false" })],
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /1 published flow is inactive: Route request\./);
  assert.match(
    result.message,
    /1 published action is inactive: Lookup approver\./,
  );
});

test("a flow that runs as System warns", async () => {
  const result = await run(
    makeHttp({ flows: [flowRow(1, "Route request", { run_as: "System" })] }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /^1 flow runs as System \(bypasses ACLs\): Route request\./,
  );
  assert.equal(result.findings[0].kind, "flow-runs-as-system");
});

test("an unknown or empty status is unverified, never published", async () => {
  const result = await run(
    makeHttp({
      flows: [
        flowRow(1, "Odd status", { status: "modified" }),
        flowRow(2, "No status", { status: "" }),
      ],
      actions: [actionRow(1, "Odd action", { state: SENTINEL })],
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 flows returned an empty or unknown status \(not draft or published\), so they could not be verified: Odd status, No status\./,
  );
  assert.match(
    result.message,
    /1 action returned an empty or unknown state .*Odd action\./,
  );
  assert.doesNotMatch(result.message, /published and active/);
  assert.ok(!result.message.includes(SENTINEL));
  assert.ok(!result.message.includes("modified"));
});

test("an unreadable status column is unverified, not a pass", async () => {
  const result = await run(
    makeHttp({ flows: [flowRow(1, "Stripped", { status: undefined })] }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /empty or unknown status .*Stripped/);
});

test("an unreadable active flag on a published flow is unverified", async () => {
  const result = await run(
    makeHttp({ flows: [flowRow(1, "Stripped", { active: undefined })] }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /no readable active flag.*Stripped/);
  assert.equal(result.findings[0].kind, "flow-active-unverified");
});

test("an empty or unknown run_as is unverified, its value never shown", async () => {
  const result = await run(
    makeHttp({
      flows: [
        flowRow(1, "No run as", { run_as: "" }),
        flowRow(2, "Odd run as", { run_as: SENTINEL }),
      ],
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 flows returned an empty or unknown run_as \(not system or user\).*No run as, Odd run as\./,
  );
  assert.ok(!result.message.includes(SENTINEL));
});

test("snapshot rows are skipped", async () => {
  const result = await run(
    makeHttp({
      flows: [
        flowRow(1, "Route request"),
        flowRow(9, "Route request copy", {
          sys_class_name: "sys_hub_flow_snapshot",
          status: "draft",
        }),
      ],
    }),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /^1 flow and 0 actions/);
});

test("a security-trimmed read fails, per table", async () => {
  for (const table of [FLOW, ACTION]) {
    const result = await run(
      makeHttp(clean(), {
        count: false,
        totalCounts: { [FLOW]: 2, [ACTION]: 1, [table]: 9 },
      }),
    );
    assert.equal(result.status, "fail", table);
    assert.match(
      result.message,
      new RegExp(`The ${table} read was security-trimmed`),
    );
  }
  const hidden = await run(
    makeHttp({}, { count: false, totalCounts: { [FLOW]: 3, [ACTION]: 0 } }),
  );
  assert.equal(hidden.status, "fail");
  assert.match(hidden.message, /match but 0 are visible/);
});

test("a zero-row read without a pre-trim count warns", async () => {
  const both = await run(makeHttp({}, { count: false }));
  assert.equal(both.status, "warn");
  assert.match(both.message, /no pre-trim count/);
  const actions = await run(
    makeHttp(
      { flows: [flowRow(1, "Route request")] },
      { count: false, totalCounts: { [FLOW]: 1 } },
    ),
  );
  assert.equal(actions.status, "warn");
  assert.match(
    actions.message,
    /The sys_hub_action_type_definition read returned no rows/,
  );
});

test("auth, network and HTTP failures are error rows", async () => {
  for (const fail of [
    { auth: true },
    { network: true },
    { table: { [ACTION]: { http: 500 } } },
  ]) {
    const result = await run(makeHttp(clean(), { fail }));
    assert.equal(result.status, "error", JSON.stringify(fail));
    assert.equal(rowExamines(result), false);
  }
});

test("a draft plus warnings fails and lists every finding", async () => {
  const result = await run(
    makeHttp({
      flows: [
        flowRow(1, "Draft one", { status: "draft" }),
        flowRow(2, "As system", { run_as: "system" }),
      ],
      actions: [actionRow(1, "Off", { active: "false" })],
    }),
  );
  assert.equal(result.status, "fail");
  assert.deepEqual(result.findings.map((f) => [f.kind, f.status]).sort(), [
    ["action-inactive", "warn"],
    ["flow-draft", "fail"],
    ["flow-runs-as-system", "warn"],
  ]);
});
