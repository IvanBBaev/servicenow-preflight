import { test } from "node:test";
import assert from "node:assert/strict";

import { authReadiness } from "../../build/checks/auth-readiness.js";
import { defaultChecks } from "../../build/checks/index.js";
import { BASIC_AUTH_PROPERTIES, BASIC_AUTH_ROLE } from "../../build/doctor.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { rowExamines } from "../../build/coverage.js";
import { tracked } from "../helpers/seed.js";

const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const USER = "ci.integration";
const PASS = `pw-${SENTINEL}`;
const AUTH = { kind: "basic", user: USER, pass: PASS };
const USER_ID = "a".repeat(32);
const PAST = "2000-01-01 00:00:00";
const FUTURE = "2099-07-29 20:31:17";

/** sys_properties rows for the restriction (undefined omits a property). */
function props({ active, enforce, date } = {}) {
  const rows = [];
  const add = (name, value) => {
    if (value !== undefined)
      rows.push({ sys_id: `p${rows.length}`, name, value });
  };
  add(BASIC_AUTH_PROPERTIES.active, active);
  add(BASIC_AUTH_PROPERTIES.enforce, enforce);
  add(BASIC_AUTH_PROPERTIES.enforcementDate, date);
  return rows;
}

const ENFORCING = props({ active: "true", enforce: "true", date: PAST });

function userRow(fields = {}) {
  return {
    sys_id: USER_ID,
    user_name: USER,
    web_service_access_only: "false",
    internal_integration_user: "true",
    ...fields,
  };
}

const ROLE_ROW = {
  sys_id: "b".repeat(32),
  user: USER_ID,
  "role.name": BASIC_AUTH_ROLE,
};

/**
 * Run the check. Each table reports its own filtered row count as the
 * pre-trim count unless `counts` overrides it (`null` omits the count, so a
 * zero-row read is ambiguous).
 */
async function run({
  properties = ENFORCING,
  users = [userRow()],
  roles = [],
  counts = {},
  fail,
  auth = AUTH,
  ctx = {},
} = {}) {
  const fake = createFakeSnClient({
    tables: {
      sys_properties: properties,
      sys_user: users,
      sys_user_has_role: roles,
    },
    fail,
  });
  const honest = {
    ...fake,
    table(name) {
      const t = fake.table(name);
      return {
        ...t,
        queryWithMeta: async (params) => {
          const page = await t.queryWithMeta(params);
          if (counts[name] === null) return page;
          const totalCount = counts[name] ?? page.rows.length;
          return {
            ...page,
            totalCount,
            securityTrimmed: totalCount > page.rows.length,
          };
        },
      };
    },
  };
  const { http, calls } = tracked(honest);
  const result = await authReadiness.run({
    instanceUrl: INSTANCE,
    ...(auth ? { auth } : {}),
    http,
    ...ctx,
  });
  assert.equal(result.name, "auth-readiness");
  assert.ok(!result.message.includes(SENTINEL), result.message);
  assert.ok(!result.message.includes(USER), result.message);
  assert.ok(!JSON.stringify(calls).includes(SENTINEL), "password requested");
  for (const call of calls) {
    assert.equal(call.params.sysparm_limit, undefined);
    assert.ok(!/pass/i.test(call.params.sysparm_fields ?? ""));
  }
  return { result, calls };
}

test("auth-readiness is registered as an advisory check with no scope", () => {
  assert.ok(defaultChecks.includes(authReadiness));
  const { meta } = authReadiness;
  assert.equal(meta.requires, "ALWAYS");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "advisory");
  assert.deepEqual(meta.tables, [
    "sys_properties",
    "sys_user",
    "sys_user_has_role",
  ]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.ok(meta.remediation);
  assert.equal(authReadiness.optionsSchema, undefined);
});

test("another auth kind passes and reads nothing", async () => {
  for (const auth of [
    { kind: "oauth", token: SENTINEL },
    { kind: "apikey", apiKey: SENTINEL },
    { kind: "oauth-client", clientId: "c", clientSecret: SENTINEL },
  ]) {
    const { result, calls } = await run({ auth });
    assert.equal(result.status, "pass");
    assert.equal(
      result.message,
      `Run authenticates with ${auth.kind}; the basic-auth restriction does not apply — nothing was read.`,
    );
    assert.deepEqual(calls, []);
    assert.equal(rowExamines(result), false, "read nothing, examined nothing");
    assert.equal(result.examined, false);
    assert.equal(result.skipReason, "notApplicable");
  }
  const mtls = await run({ auth: null, ctx: { tls: { cert: "c", key: "k" } } });
  assert.equal(mtls.result.status, "pass");
  assert.match(mtls.result.message, /mutual TLS/);
  assert.deepEqual(mtls.calls, []);
});

test("a replay warns as a skip: the recording does not keep the auth kind", async () => {
  const replay = await run({
    auth: null,
    ctx: { replay: { dir: "d", recordedAt: "2026-01-01T00:00:00Z" } },
  });
  assert.equal(replay.result.status, "warn");
  assert.match(replay.result.message, /^Skipped: a recording does not keep/);
  assert.deepEqual(replay.calls, []);
  assert.equal(rowExamines(replay.result), false);
  assert.equal(replay.result.skipReason, "noCredentials");
});

test("no credentials at all warns as a skip", async () => {
  const { result, calls } = await run({ auth: null });
  assert.equal(result.status, "warn");
  assert.match(result.message, /^No credentials configured/);
  assert.deepEqual(calls, []);
  assert.equal(rowExamines(result), false);
});

test("reads the restriction properties, the user and its role grant", async () => {
  const { calls } = await run();
  assert.deepEqual(
    calls.map((c) => c.table),
    ["sys_properties", "sys_user", "sys_user_has_role"],
  );
  assert.equal(
    calls[0].params.sysparm_query,
    `nameIN${Object.values(BASIC_AUTH_PROPERTIES).join(",")}`,
  );
  assert.equal(calls[0].params.sysparm_fields, "name,value");
  assert.equal(calls[1].params.sysparm_query, `user_name=${USER}`);
  assert.equal(
    calls[1].params.sysparm_fields,
    "sys_id,web_service_access_only",
  );
  assert.equal(
    calls[2].params.sysparm_query,
    `user=${USER_ID}^role.name=${BASIC_AUTH_ROLE}`,
  );
  assert.equal(calls[2].params.sysparm_fields, "sys_id");
});

test("an inactive restriction passes on the property read alone", async () => {
  for (const properties of [
    props({ active: "false", enforce: "true", date: PAST }),
    props({ active: "false", enforce: "false" }),
  ]) {
    const { result, calls } = await run({ properties });
    assert.equal(result.status, "pass");
    assert.equal(
      result.message,
      "The basic-auth API restriction is not active on this instance.",
    );
    assert.equal(calls.length, 1);
    assert.equal(rowExamines(result), true);
  }
});

test("enforcing with a plain user warns without naming the user", async () => {
  const { result } = await run();
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /^Basic-auth restriction is enforcing and the integration user is neither web-service-only nor granted snc_basic_auth_api_access\. Grant/,
  );
});

test("a passed enforcement date counts as enforcing", async () => {
  const { result } = await run({
    properties: props({ active: "true", enforce: "false", date: PAST }),
  });
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /^Basic-auth restriction is enforcing \(its enforcement date has passed\)/,
  );
});

test("enforcing and Web Service Access Only passes without the role read", async () => {
  const { result, calls } = await run({
    users: [userRow({ web_service_access_only: "true" })],
  });
  assert.equal(result.status, "pass");
  assert.match(
    result.message,
    /is enforcing; the integration user is Web Service Access Only/,
  );
  assert.equal(calls.length, 2);
});

test("enforcing with the role passes", async () => {
  const { result } = await run({ roles: [ROLE_ROW] });
  assert.equal(result.status, "pass");
  assert.match(
    result.message,
    /the integration user holds snc_basic_auth_api_access/,
  );
});

test("a role grant for another role or user does not count", async () => {
  const { result } = await run({
    roles: [
      { ...ROLE_ROW, "role.name": "admin" },
      { ...ROLE_ROW, user: "c".repeat(32) },
    ],
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /neither web-service-only nor granted/);
});

test("tracking mode with a future date warns naming the day only", async () => {
  const { result } = await run({
    properties: props({ active: "true", enforce: "false", date: FUTURE }),
  });
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /tracking mode, with enforcement from 2099-07-29; the integration user is neither web-service-only nor granted snc_basic_auth_api_access, so its basic-auth API calls will be blocked from 2099-07-29\./,
  );
  assert.ok(!result.message.includes("20:31:17"));
});

test("tracking mode without a readable date still warns", async () => {
  const { result } = await run({
    properties: props({ active: "true", enforce: "false", date: SENTINEL }),
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /will be blocked once enforcement begins/);
});

test("a TOTP-backed basic-auth run is exempt; a fixed code is not", async () => {
  const totp = await run({
    auth: { ...AUTH, mfa: { totpSecret: SENTINEL } },
  });
  assert.equal(totp.result.status, "pass");
  assert.match(totp.result.message, /MFA one-time password/);
  assert.equal(totp.calls.length, 1);
  const fixed = await run({ auth: { ...AUTH, mfa: { code: "123456" } } });
  assert.equal(fixed.result.status, "warn");
});

test("an unsafe user name warns and is not queried", async () => {
  const { result, calls } = await run({
    auth: { ...AUTH, user: "ci^ORactive=true" },
  });
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /integration user name cannot be queried safely/,
  );
  assert.equal(calls.length, 1);
  assert.ok(!result.message.includes("ci^OR"));
});

test("an absent or unreadable user row warns, never passes", async () => {
  const none = await run({ users: [] });
  assert.equal(none.result.status, "warn");
  assert.match(none.result.message, /no sys_user record matches/);

  const trimmed = await run({ users: [], counts: { sys_user: 1 } });
  assert.equal(trimmed.result.status, "warn");
  assert.match(trimmed.result.message, /sys_user read was security-trimmed/);

  const ambiguous = await run({ users: [], counts: { sys_user: null } });
  assert.equal(ambiguous.result.status, "warn");
  assert.match(ambiguous.result.message, /no rows and no pre-trim count/);

  const twice = await run({
    users: [userRow(), userRow({ sys_id: "d".repeat(32) })],
  });
  assert.equal(twice.result.status, "warn");
  assert.match(twice.result.message, /more than one sys_user record/);

  const noId = await run({ users: [userRow({ sys_id: "" })] });
  assert.equal(noId.result.status, "warn");
  assert.match(noId.result.message, /no usable sys_id/);
});

test("an unreadable Web Service Access Only flag warns", async () => {
  const stripped = userRow();
  delete stripped.web_service_access_only;
  for (const users of [
    [stripped],
    [userRow({ web_service_access_only: "" })],
    [userRow({ web_service_access_only: SENTINEL })],
  ]) {
    const { result } = await run({ users });
    assert.equal(result.status, "warn");
    assert.match(result.message, /web_service_access_only is not readable/);
  }
});

test("a trimmed or ambiguous role read warns", async () => {
  const trimmed = await run({ counts: { sys_user_has_role: 1 } });
  assert.equal(trimmed.result.status, "warn");
  assert.match(
    trimmed.result.message,
    /sys_user_has_role read was security-trimmed/,
  );
  const ambiguous = await run({ counts: { sys_user_has_role: null } });
  assert.equal(ambiguous.result.status, "warn");
  assert.match(
    ambiguous.result.message,
    /sys_user_has_role read returned no rows/,
  );
});

test("unreadable restriction properties warn, never pass", async () => {
  const cases = [
    [{ properties: [], counts: { sys_properties: 3 } }, /security-trimmed/],
    [{ properties: [], counts: { sys_properties: null } }, /no pre-trim count/],
    [{ properties: [] }, /restriction\.active is not set/],
    [
      { properties: props({ active: "", enforce: "false" }) },
      /restriction\.active is not set/,
    ],
    [
      { properties: props({ active: "true" }) },
      /restriction\.enforce is not set/,
    ],
    [
      { properties: props({ active: "true" }), counts: { sys_properties: 3 } },
      /security-trimmed/,
    ],
  ];
  for (const [opts, why] of cases) {
    const plain = await run(opts);
    assert.equal(plain.result.status, "warn", plain.result.message);
    assert.match(plain.result.message, /restriction state is unreadable/);
    assert.match(plain.result.message, why);
    assert.match(plain.result.message, /neither web-service-only nor granted/);
    // An exempt user still passes: the exemption holds whatever the state.
    const exempt = await run({ ...opts, roles: [ROLE_ROW] });
    assert.equal(exempt.result.status, "pass", exempt.result.message);
  }
});

test("a stripped property value is unreadable, not false", async () => {
  const { result } = await run({
    properties: [
      { sys_id: "p0", name: BASIC_AUTH_PROPERTIES.active },
      { sys_id: "p1", name: BASIC_AUTH_PROPERTIES.enforce, value: "false" },
    ],
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /restriction state is unreadable/);
});

test("read errors map to error rows", async () => {
  for (const fail of [
    { auth: true },
    { network: true },
    { http: 500 },
    { table: { sys_user: { http: 403 } } },
    { table: { sys_user_has_role: { network: true } } },
  ]) {
    const { result } = await run({ fail });
    assert.equal(result.status, "error", JSON.stringify(fail));
    assert.match(result.message, /basic-auth readiness/);
  }
});
