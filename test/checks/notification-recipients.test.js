import { test } from "node:test";
import assert from "node:assert/strict";

import { notificationRecipients } from "../../build/checks/notification-recipients.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";

const SCOPE = "x_acme_app";
const SCOPE_ID = "a".repeat(32);
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const EMAIL = `${SENTINEL}@example.com`;
const NOTIF = "sysevent_email_action";
const USER = "sys_user";
const GROUP = "sys_user_group";
const NOTIF_FIELDS = "sys_id,name,recipient_users,recipient_groups";

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

/** An active Notification row with the given recipient lists. */
function notification(n, name, { users = [], groups = [] } = {}) {
  return {
    sys_id: sid(n),
    name,
    recipient_users: users.join(","),
    recipient_groups: groups.join(","),
    active: "true",
    sys_scope: SCOPE_ID,
    // Columns the check never requests: must never reach a message.
    subject: SENTINEL,
    message_html: SENTINEL,
  };
}

/** A user or group row whose identifying fields carry the sentinel. */
function person(n) {
  return {
    sys_id: sid(n),
    name: `${SENTINEL} name`,
    user_name: `${SENTINEL}.user`,
    email: EMAIL,
  };
}

/**
 * Fake client with a request log. Reads of the tables in `honest` (default:
 * all three) carry the true pre-trim count; `trim` adds hidden rows to a
 * table's count; a table in neither reads ambiguous.
 */
function makeHttp({
  notifications = [],
  users = [],
  groups = [],
  fail,
  honest = [NOTIF, USER, GROUP],
  trim = {},
} = {}) {
  const http = createFakeSnClient({
    tables: {
      sys_scope: [{ sys_id: SCOPE_ID, scope: SCOPE }],
      [NOTIF]: notifications,
      [USER]: users,
      [GROUP]: groups,
    },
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
          queryWithMeta: async (params) => {
            calls.push({ table: name, params });
            const meta = await t.queryWithMeta(params);
            if (trim[name] !== undefined) {
              return {
                ...meta,
                totalCount: meta.rows.length + trim[name],
                securityTrimmed: true,
              };
            }
            if (honest.includes(name)) {
              return {
                ...meta,
                totalCount: meta.rows.length,
                securityTrimmed: false,
              };
            }
            return { ...meta, totalCount: undefined, securityTrimmed: false };
          },
        };
      },
    },
  };
}

function run(http, extra = {}) {
  return notificationRecipients.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

function assertNoSentinel(result) {
  assert.ok(!result.message.includes(SENTINEL), result.message);
  for (const f of result.findings ?? []) {
    assert.ok(!JSON.stringify(f).includes(SENTINEL));
  }
}

const kinds = (result) => (result.findings ?? []).map((f) => f.kind).sort();

test("notification-recipients is registered as an advisory check without a certification rule", () => {
  assert.equal(notificationRecipients.name, "notification-recipients");
  assert.ok(defaultChecks.includes(notificationRecipients));
  const { meta } = notificationRecipients;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "advisory");
  assert.deepEqual(meta.tables, [NOTIF, USER, GROUP]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.verdicts.fail, /^Never/);
  assert.match(meta.remediation, /group or a recipient field/);
  assert.ok(!Object.values(RULE_TITLES).some((t) => /recipient/i.test(t)));
});

test("warns when no scope is set", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(calls.length, 0);
});

test("reads active Notifications in scope, then resolves sys_ids with IN clauses and no limit", async () => {
  const { http, calls } = makeHttp({
    notifications: [
      notification(0x10, "Approved", {
        users: [sid(0x21)],
        groups: [sid(0x31)],
      }),
    ],
    users: [person(0x21)],
    groups: [person(0x31)],
  });
  await run(http);
  const reads = calls.filter((c) => c.table !== "sys_scope");
  assert.deepEqual(reads, [
    {
      table: NOTIF,
      params: {
        sysparm_query: `sys_scope=${SCOPE_ID}^active=true`,
        sysparm_fields: NOTIF_FIELDS,
      },
    },
    {
      table: USER,
      params: {
        sysparm_query: `sys_idIN${sid(0x21)}`,
        sysparm_fields: "sys_id",
      },
    },
    {
      table: GROUP,
      params: {
        sysparm_query: `sys_idIN${sid(0x31)}`,
        sysparm_fields: "sys_id",
      },
    },
  ]);
  for (const c of calls) assert.equal(c.params.sysparm_limit, undefined);
});

test("passes when the scope ships no active Notifications", async () => {
  const { http } = makeHttp();
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to check/);
});

test("passes without further reads when no Notification hard-codes a recipient", async () => {
  const { http, calls } = makeHttp({
    notifications: [notification(0x10, "Approved")],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    calls.filter((c) => c.table === USER || c.table === GROUP).length,
    0,
  );
  assert.match(result.message, /0 group references checked/);
});

test("passes when every hard-coded group resolves", async () => {
  const { http } = makeHttp({
    notifications: [
      notification(0x10, "Approved", { groups: [sid(0x31), sid(0x32)] }),
      notification(0x11, "Rejected", { groups: [sid(0x31)] }),
    ],
    groups: [person(0x31), person(0x32)],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    result.message,
    `No active Notification in scope "${SCOPE}" names a user, and every hard-coded group resolves (2 Notifications, 3 group references checked).`,
  );
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("warns per unresolved group sys_id", async () => {
  const { http } = makeHttp({
    notifications: [
      notification(0x10, "Approved", {
        groups: [sid(0x31), sid(0x32), sid(0x33)],
      }),
    ],
    groups: [person(0x31)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    new RegExp(
      `2 recipient sys_ids of active Notifications in scope "${SCOPE}" do not resolve on the instance, so that mail goes to nobody: Approved: group ${sid(0x32)}, group ${sid(0x33)}\\.`,
    ),
  );
  assert.deepEqual(kinds(result), [
    `unresolved-group:${sid(0x32)}`,
    `unresolved-group:${sid(0x33)}`,
  ]);
  const [f] = result.findings;
  assert.deepEqual(f.location, {
    table: NOTIF,
    sysId: sid(0x10),
    recordName: "Approved",
  });
  assertNoSentinel(result);
});

test("a resolved hard-coded user is still the advisory", async () => {
  const { http } = makeHttp({
    notifications: [
      notification(0x10, "Approved", { users: [sid(0x21), sid(0x22)] }),
    ],
    users: [person(0x21), person(0x22)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    "1 Notification hard-codes users — address a group or a recipient field instead: Approved: 2 users.",
  );
  assert.deepEqual(kinds(result), ["hard-coded-user"]);
  assertNoSentinel(result);
});

test("an unresolved user warns as unresolved and as hard-coded", async () => {
  const { http } = makeHttp({
    notifications: [notification(0x10, "Approved", { users: [sid(0x21)] })],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    new RegExp(`does not resolve.*Approved: user ${sid(0x21)}\\.`),
  );
  assert.match(result.message, /1 Notification hard-codes users/);
  assert.deepEqual(kinds(result), [
    "hard-coded-user",
    `unresolved-user:${sid(0x21)}`,
  ]);
});

test("counts non-sys_id entries and never prints them", async () => {
  const { http, calls } = makeHttp({
    notifications: [
      notification(0x10, "Approved", {
        users: [EMAIL, `other.${EMAIL}`],
        groups: [sid(0x31), `${SENTINEL} group`],
      }),
    ],
    groups: [person(0x31)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /3 recipient entries are not a sys_id \(for example an email address\) and could not be resolved: Approved: 2 in recipient_users, 1 in recipient_groups\./,
  );
  assert.match(result.message, /Approved: 2 users\./);
  assert.deepEqual(kinds(result), [
    "hard-coded-user",
    "non-sys-id-group",
    "non-sys-id-user",
  ]);
  // Only real sys_ids are ever sent to the instance.
  assert.equal(calls.filter((c) => c.table === USER).length, 0);
  assert.equal(
    calls.find((c) => c.table === GROUP).params.sysparm_query,
    `sys_idIN${sid(0x31)}`,
  );
  for (const c of calls) {
    assert.ok(!JSON.stringify(c.params).includes(SENTINEL));
  }
  assertNoSentinel(result);
});

test("an id hidden by a trimmed group read is unverifiable, not missing", async () => {
  const { http } = makeHttp({
    notifications: [
      notification(0x10, "Approved", { groups: [sid(0x31), sid(0x32)] }),
    ],
    groups: [person(0x31)],
    trim: { [GROUP]: 1 },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.doesNotMatch(result.message, /do(es)? not resolve/);
  assert.match(
    result.message,
    new RegExp(
      `1 recipient sys_id could not be verified — the sys_user_group read was security-trimmed or carried no pre-trim count, so a missing record cannot be told from a hidden one: Approved: group ${sid(0x32)}\\.`,
    ),
  );
  assert.deepEqual(kinds(result), [`unverifiable-group:${sid(0x32)}`]);
});

test("a fully trimmed user read leaves every user unverifiable", async () => {
  const { http } = makeHttp({
    notifications: [notification(0x10, "Approved", { users: [sid(0x21)] })],
    trim: { [USER]: 1 },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /the sys_user read was security-trimmed/);
  assert.deepEqual(kinds(result), [
    "hard-coded-user",
    `unverifiable-user:${sid(0x21)}`,
  ]);
});

test("an uncounted resolution read is unverifiable, never a pass", async () => {
  const { http } = makeHttp({
    notifications: [notification(0x10, "Approved", { groups: [sid(0x31)] })],
    honest: [NOTIF],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /could not be verified/);
  assert.deepEqual(kinds(result), [`unverifiable-group:${sid(0x31)}`]);
});

test("an uncounted resolution read that returns every id still passes", async () => {
  const { http } = makeHttp({
    notifications: [notification(0x10, "Approved", { groups: [sid(0x31)] })],
    groups: [person(0x31)],
    honest: [NOTIF],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
});

test("warns when the zero-row Notification read was security-trimmed", async () => {
  const { http } = makeHttp({ trim: { [NOTIF]: 2 } });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 match but 0 are visible — the account is security-trimmed/,
  );
});

test("a trimmed non-zero Notification read is never a pass", async () => {
  const { http } = makeHttp({
    notifications: [notification(0x10, "Approved", { groups: [sid(0x31)] })],
    groups: [person(0x31)],
    trim: { [NOTIF]: 1 },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    "The sysevent_email_action read was security-trimmed — the Notifications this account cannot see were not checked.",
  );
});

test("warns when the zero-row Notification read is ambiguous", async () => {
  const { http } = makeHttp({ honest: [] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count arrived/);
});

test("deduplicates ids and batches a large list into IN chunks", async () => {
  const ids = [];
  for (let i = 0; i < 150; i++) ids.push(sid(0x1000 + i));
  const { http, calls } = makeHttp({
    notifications: [
      notification(0x10, "Approved", { groups: ids }),
      notification(0x11, "Rejected", { groups: [...ids, ids[0]] }),
    ],
    groups: ids.map((_, i) => person(0x1000 + i)),
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  const reads = calls.filter((c) => c.table === GROUP);
  assert.equal(reads.length, 2);
  assert.equal(reads[0].params.sysparm_query.split(",").length, 100);
  assert.equal(reads[1].params.sysparm_query.split(",").length, 50);
  assert.match(result.message, /300 group references checked/);
});

test("fails closed on a scope with encoded-query operators", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "x_acme^ORactive=true" });
  assert.equal(result.status, "fail");
  assert.equal(calls.filter((c) => c.table === NOTIF).length, 0);
});

for (const [label, mode, table] of [
  ["auth", { auth: true }, NOTIF],
  ["network", { network: true }, NOTIF],
  ["HTTP", { http: 500 }, NOTIF],
  ["auth on the user read", { auth: true }, USER],
  ["HTTP on the group read", { http: 500 }, GROUP],
]) {
  test(`reports error on an ${label} error`, async () => {
    const { http } = makeHttp({
      notifications: [
        notification(0x10, "Approved", {
          users: [sid(0x21)],
          groups: [sid(0x31)],
        }),
      ],
      fail: { table: { [table]: mode } },
    });
    const result = await run(http);
    assert.equal(result.status, "error");
    assertNoSentinel(result);
  });
}

for (const field of ["recipient_users", "recipient_groups"]) {
  test(`warns when a Notification came back without ${field}`, async () => {
    // A field-level ACL drops the field from the row: that is not proof of an
    // empty recipient list.
    const row = notification(0x10, "Approved");
    delete row[field];
    const { http } = makeHttp({ notifications: [row] });
    const result = await run(http);
    assert.equal(result.status, "warn", result.message);
    assert.match(result.message, /1 recipient list was not returned/);
    assert.ok(result.message.includes(`Approved: ${field}`), result.message);
    assert.deepEqual(kinds(result), [`unreadable-${field}`]);
  });
}

test("counts Notifications that share a name separately", async () => {
  const { http } = makeHttp({
    notifications: [
      notification(0x10, "Approved", { users: [sid(0x21)] }),
      notification(0x11, "Approved", { users: [sid(0x21)] }),
    ],
    users: [person(0x21)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /2 Notifications hard-code users/);
});
