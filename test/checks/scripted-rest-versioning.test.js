import { test } from "node:test";
import assert from "node:assert/strict";

import { scriptedRestVersioning } from "../../build/checks/scripted-rest-versioning.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";

const SCOPE = "x_acme_app";
const SCOPE_ID = "a".repeat(32);
const VERSION_ID = "v1";
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const TABLE = "sys_ws_definition";

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

let seq = 0;
/** Leaves a column out of the fixture row. */
const OMIT = Symbol("omit");

/** One API row; pass {@link OMIT} to leave a column out of the fixture. */
function api(name, isVersioned, defaultVersion = "") {
  seq += 1;
  const row = {
    sys_id: sid(seq),
    name,
    active: "true",
    sys_scope: SCOPE_ID,
    // Columns the check never requests: must never reach a message.
    base_uri: `/api/${SENTINEL}`,
    sys_created_by: SENTINEL,
  };
  if (isVersioned !== undefined) row.is_versioned = isVersioned;
  if (defaultVersion !== OMIT) row.default_version = defaultVersion;
  return row;
}

/** Fake client with the scope resolvable and a request log. */
function makeHttp({
  rows = [],
  scopes = [{ sys_id: SCOPE_ID, scope: SCOPE }],
  fail,
  totalCounts,
} = {}) {
  const http = createFakeSnClient({
    tables: { sys_scope: scopes, [TABLE]: rows },
    totalCounts:
      totalCounts === undefined ? { [TABLE]: rows.length } : totalCounts,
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
  return scriptedRestVersioning.run({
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

test("scripted-rest-versioning is registered as an advisory check without a rule", () => {
  assert.equal(scriptedRestVersioning.name, "scripted-rest-versioning");
  assert.ok(defaultChecks.includes(scriptedRestVersioning));
  const { meta } = scriptedRestVersioning;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "advisory");
  assert.deepEqual(meta.tables, [TABLE]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.equal(scriptedRestVersioning.optionsSchema, undefined);
});

test("warns when no scope is set", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(calls.length, 0);
});

test("reads active APIs by the scope clause with the card's fields and no limit", async () => {
  const { http, calls } = makeHttp({ totalCounts: { [TABLE]: 0 } });
  await run(http);
  const reads = calls.filter((c) => c.table === TABLE);
  assert.equal(reads.length, 1);
  assert.equal(
    reads[0].params.sysparm_query,
    `sys_scope=${SCOPE_ID}^active=true`,
  );
  assert.equal(
    reads[0].params.sysparm_fields,
    "sys_id,name,is_versioned,default_version",
  );
  assert.equal(reads[0].params.sysparm_limit, undefined);
});

test("passes when the instance reports no APIs in scope", async () => {
  const { http } = makeHttp({ totalCounts: { [TABLE]: 0 } });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to check/);
});

test("passes when every API is versioned with a default, booleans or strings", async () => {
  const { http } = makeHttp({
    rows: [
      api("Orders", "true", VERSION_ID),
      api("Assets", true, { value: "v2", link: "x" }),
      api("Users", " TRUE ", VERSION_ID),
    ],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    result.message,
    "Every in-scope scripted REST API is versioned (3 APIs).",
  );
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("warns on an API that is not versioned, boolean or string", async () => {
  const first = api("Orders", "false");
  const { http } = makeHttp({
    rows: [first, api("Assets", false), api("Users", "true", VERSION_ID)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    `In scope "${SCOPE}": 2 scripted REST APIs are not versioned: Orders, Assets.`,
  );
  assert.equal(result.findings.length, 2);
  assert.equal(result.findings[0].kind, "not-versioned");
  assert.deepEqual(result.findings[0].location, {
    table: TABLE,
    sysId: first.sys_id,
    recordName: "Orders",
  });
  assertNoSentinel(result);
});

test("an unversioned API needs no default version", async () => {
  const { http } = makeHttp({ rows: [api("Orders", "false", OMIT)] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].kind, "not-versioned");
});

test("warns on a versioned API without a default version", async () => {
  const { http } = makeHttp({
    rows: [api("Orders", "true", ""), api("Assets", true, { value: "" })],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    `In scope "${SCOPE}": 2 scripted REST APIs are versioned but have no default version: Orders, Assets.`,
  );
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["no-default-version", "no-default-version"],
  );
});

test("the platform's placeholder text is not a default version", async () => {
  // What an instance stores when no version is marked as the default.
  for (const text of ["No active default version", "Keine Standardversion"]) {
    const { http } = makeHttp({ rows: [api("Orders", "true", text)] });
    const result = await run(http);
    assert.equal(result.status, "warn", text);
    assert.equal(result.findings[0].kind, "no-default-version");
    assert.ok(!result.message.includes(text));
  }
});

test("an unreadable is_versioned warns, is never 'not versioned' and is not counted", async () => {
  for (const value of [undefined, "", "yes", null, 1]) {
    const { http } = makeHttp({ rows: [api("Orders", value, VERSION_ID)] });
    const result = await run(http);
    assert.equal(result.status, "warn", String(value));
    assert.match(
      result.message,
      /1 scripted REST API returned no readable is_versioned, so versioning could not be confirmed: Orders\./,
    );
    assert.doesNotMatch(result.message, /not versioned/);
    assert.equal(result.findings[0].kind, "versioning-unknown");
  }
});

test("a versioned API whose default_version is not returned warns", async () => {
  const { http } = makeHttp({
    // The column exists on no row, so the fake (like the Table API for an
    // unknown or stripped column) leaves it out of the result.
    rows: [api("Orders", "true", OMIT), api("Users", "false", OMIT)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /1 scripted REST API returned no readable default_version.*: Orders\./,
  );
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["default-version-unknown", "not-versioned"],
  );
});

test("several findings are reported together", async () => {
  const { http } = makeHttp({
    rows: [api("A", "false"), api("B", "true", ""), api("C", undefined)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /not versioned: A\..*no default version: B\..*is_versioned.*: C\./,
  );
  assert.equal(result.findings.length, 3);
});

test("a security-trimmed zero-row read warns and never passes", async () => {
  const { http } = makeHttp({ totalCounts: { [TABLE]: 3 } });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /security-trimmed/);
});

test("a security-trimmed non-zero read warns even when clean", async () => {
  const { http } = makeHttp({
    rows: [api("Orders", "true", VERSION_ID)],
    totalCounts: { [TABLE]: 4 },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /sys_ws_definition read was security-trimmed/);
});

test("warns when a zero-row read is ambiguous", async () => {
  const { http } = makeHttp({ totalCounts: {} });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count arrived/);
});

test("fails closed on a scope with encoded-query operators", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "x_acme^ORactive=true" });
  assert.equal(result.status, "fail");
  assert.equal(calls.filter((c) => c.table === TABLE).length, 0);
});

test("reports error on an auth error", async () => {
  const { http } = makeHttp({ fail: { table: { [TABLE]: { auth: true } } } });
  const result = await run(http);
  assert.equal(result.status, "error");
});

test("reports error on a network error", async () => {
  const { http } = makeHttp({
    fail: { table: { [TABLE]: { network: true } } },
  });
  const result = await run(http);
  assert.equal(result.status, "error");
});

test("reports error on an HTTP error", async () => {
  const { http } = makeHttp({ fail: { table: { [TABLE]: { http: 500 } } } });
  const result = await run(http);
  assert.equal(result.status, "error");
});
