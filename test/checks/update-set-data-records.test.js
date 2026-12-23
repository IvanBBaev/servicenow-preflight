import { test } from "node:test";
import assert from "node:assert/strict";

import {
  GRANT_CLASSES,
  updateSetDataRecords,
} from "../../build/checks/update-set-data-records.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import {
  describeIssue,
  validateConfig,
} from "../../build/options/config-schema.js";

const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const SET = "5e7".padEnd(32, "0");
const CHILD = "c41".padEnd(32, "0");
const XML = "sys_update_xml";

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

const META_ID = sid(0x100);
const MISSING_PARENT = sid(0x1ff);

/** The table list the resolver reads: metadata, data, and one broken chain. */
const CLASSES = [
  { sys_id: META_ID, name: "sys_metadata", super_class: "" },
  { sys_id: sid(0x101), name: "sys_script_include", super_class: META_ID },
  { sys_id: sid(0x102), name: "sys_dictionary", super_class: META_ID },
  { sys_id: sid(0x103), name: "sys_user", super_class: "" },
  { sys_id: sid(0x104), name: "sys_user_has_role", super_class: "" },
  { sys_id: sid(0x105), name: "sys_user_grmember", super_class: "" },
  { sys_id: sid(0x106), name: "sys_group_has_role", super_class: "" },
  { sys_id: sid(0x107), name: "core_company", super_class: "" },
  {
    sys_id: sid(0x108),
    name: "x_acme_app_orphan",
    super_class: MISSING_PARENT,
  },
];

let seq = 0;
/** One `sys_update_xml` row of `set` for a record of `table`. */
function upd(table, { action = "INSERT_OR_UPDATE", set = SET, name } = {}) {
  seq += 1;
  return {
    sys_id: sid(0x1000 + seq),
    name: name ?? `${table}_${sid(0x5000 + seq)}`,
    action,
    update_set: set,
    type: "Record",
    // Columns the check never requests: must never reach a message.
    payload: `<record><password>${SENTINEL}</password></record>`,
    target_name: SENTINEL,
  };
}

/**
 * Fake client with the set, its records and the table list, plus a request
 * log. Every read reports an honest pre-trim count unless `trim` adds hidden
 * rows to a table or `ambiguous` drops the count for it.
 */
function makeHttp({
  rows = [],
  sets = [{ sys_id: SET, name: "Release 1", parent: "" }],
  classes = CLASSES,
  trim = {},
  ambiguous = [],
  fail,
} = {}) {
  const http = createFakeSnClient({
    tables: { sys_update_set: sets, [XML]: rows, sys_db_object: classes },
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
          get: (id, params) => {
            calls.push({ table: name, get: id, params });
            return t.get(id, params);
          },
          query: (params) => t.query(params),
          queryWithMeta: async (params) => {
            calls.push({ table: name, params });
            const meta = await t.queryWithMeta(params);
            if (ambiguous.includes(name)) {
              return { ...meta, totalCount: undefined, securityTrimmed: false };
            }
            const hidden = trim[name] ?? 0;
            return {
              ...meta,
              totalCount: meta.rows.length + hidden,
              securityTrimmed: hidden > 0,
            };
          },
        };
      },
    },
  };
}

function run(http, extra = {}) {
  return updateSetDataRecords.run({
    instanceUrl: INSTANCE,
    http,
    updateSetId: SET,
    ...extra,
  });
}

function assertNoSentinel(result) {
  assert.ok(!result.message.includes(SENTINEL), result.message);
  for (const f of result.findings ?? []) {
    assert.ok(!JSON.stringify(f).includes(SENTINEL));
  }
}

test("update-set-data-records is registered as a blocker without a certification rule", () => {
  assert.equal(updateSetDataRecords.name, "update-set-data-records");
  assert.ok(defaultChecks.includes(updateSetDataRecords));
  const { meta } = updateSetDataRecords;
  assert.equal(meta.requires, "updateSetId");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "blocker");
  assert.deepEqual(meta.tables, [
    "sys_update_set",
    "sys_update_xml",
    "sys_db_object",
  ]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /options\.updateSetDataRecords\.allow/);
  assert.ok(!Object.values(RULE_TITLES).some((t) => /data record/i.test(t)));
  assert.deepEqual(GRANT_CLASSES, [
    "sys_user_has_role",
    "sys_user_grmember",
    "sys_group_has_role",
  ]);
});

test("config validation knows options.updateSetDataRecords.allow", () => {
  const problems = (config) =>
    validateConfig(config, defaultChecks).map(describeIssue);
  assert.deepEqual(
    problems({
      options: { updateSetDataRecords: { allow: ["core_company"] } },
      checks: {
        "update-set-data-records": { updateSetDataRecords: { allow: [] } },
      },
    }),
    [],
  );
  const bad = problems({
    options: { updateSetDataRecords: { alow: ["x"] } },
    checks: {
      "update-set-data-records": { updateSetDataRecords: { allow: [""] } },
    },
  });
  assert.equal(bad.length, 2, bad.join("\n"));
  assert.match(
    bad.join("\n"),
    /options\.updateSetDataRecords\.alow: unknown key/,
  );
  assert.match(
    bad.join("\n"),
    /checks\.update-set-data-records\.updateSetDataRecords\.allow/,
  );
});

test("warns when no update set is given", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { updateSetId: "", scope: "x_acme_app" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "updateSet");
  assert.match(result.message, /No update set given/);
  assert.equal(calls.length, 0);
});

test("reads the records by update set with name and action only, never the payload", async () => {
  const { http, calls } = makeHttp({ rows: [upd("sys_script_include")] });
  await run(http);
  const xml = calls.filter((c) => c.table === XML);
  assert.equal(xml.length, 1);
  assert.equal(xml[0].params.sysparm_query, `update_setIN${SET}`);
  assert.equal(xml[0].params.sysparm_fields, "sys_id,name,action");
  assert.equal(xml[0].params.sysparm_limit, undefined);
  const classes = calls.filter((c) => c.table === "sys_db_object");
  assert.equal(classes.length, 1);
  assert.equal(classes[0].params.sysparm_fields, "sys_id,name,super_class");
  assert.equal(classes[0].params.sysparm_query, undefined);
  for (const c of calls) {
    assert.doesNotMatch(c.params?.sysparm_fields ?? "", /payload/);
  }
});

test("passes when every record is metadata", async () => {
  const { http } = makeHttp({
    rows: [
      upd("sys_script_include"),
      upd("sys_dictionary", { name: "sys_dictionary_x_acme_app_task_state" }),
    ],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    result.message,
    `No data record in update set "${SET}" (2 records checked, 2 metadata).`,
  );
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("passes an empty update set without reading the table list", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /No records in update set .* nothing to check/);
  assert.ok(!calls.some((c) => c.table === "sys_db_object"));
});

test("a sys_user record warns as a data record", async () => {
  const row = upd("sys_user");
  const { http } = makeHttp({ rows: [row, upd("sys_script_include")] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    `1 data record travels in update set "${SET}": sys_user (1): ${row.name}.`,
  );
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "data:sys_user");
  assert.equal(finding.status, "warn");
  assert.deepEqual(finding.location, {
    table: XML,
    sysId: row.sys_id,
    recordName: row.name,
  });
  assertNoSentinel(result);
});

test("every grant class fails, and names its rows", async () => {
  for (const table of GRANT_CLASSES) {
    const row = upd(table);
    const { http } = makeHttp({ rows: [row] });
    const result = await run(http);
    assert.equal(result.status, "fail", table);
    assert.equal(
      result.message,
      `1 record in update set "${SET}" grants a role or group membership: ${table} (1): ${row.name}.`,
    );
    assert.equal(result.findings[0].kind, `grant:${table}`);
    assert.equal(result.findings[0].status, undefined);
    assertNoSentinel(result);
  }
});

test("a grant fails and other data rows are listed with it", async () => {
  const { http } = makeHttp({
    rows: [upd("sys_user_grmember"), upd("sys_user"), upd("core_company")],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /grants a role or group membership/);
  assert.match(
    result.message,
    /2 data records travel in the same set: core_company \(1\): .*; sys_user \(1\)/,
  );
  assert.deepEqual(result.findings.map((f) => f.kind).sort(), [
    "data:core_company",
    "data:sys_user",
    "grant:sys_user_grmember",
  ]);
});

test("the longest prefix picks sys_user_has_role over sys_user", async () => {
  const { http } = makeHttp({ rows: [upd("sys_user_has_role")] });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.equal(result.findings[0].kind, "grant:sys_user_has_role");
});

test("a grant name still fails when the table list lacks the grant table", async () => {
  const classes = CLASSES.filter(
    (c) => c.name !== "sys_user_has_role" && c.name !== "sys_group_has_role",
  );
  const { http } = makeHttp({
    rows: [upd("sys_user_has_role"), upd("sys_group_has_role")],
    classes,
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.deepEqual(result.findings.map((f) => f.kind).sort(), [
    "grant:sys_group_has_role",
    "grant:sys_user_has_role",
  ]);
});

test("a DELETE of a grant row warns as a revocation; any other action fails", async () => {
  const del = makeHttp({
    rows: [
      upd("sys_user_has_role", { action: "DELETE" }),
      upd("sys_user_grmember", { action: "delete" }),
    ],
  });
  const revoked = await run(del.http);
  assert.equal(revoked.status, "warn");
  assert.match(
    revoked.message,
    /^2 grant deletions \(revoking access on the target\): /,
  );
  assert.deepEqual(revoked.findings.map((f) => f.kind).sort(), [
    "grant-delete:sys_user_grmember",
    "grant-delete:sys_user_has_role",
  ]);
  for (const action of ["", "INSERT", SENTINEL]) {
    const { http } = makeHttp({ rows: [upd("sys_user_has_role", { action })] });
    const result = await run(http);
    assert.equal(result.status, "fail", JSON.stringify(action));
    assertNoSentinel(result);
  }
});

test("an unknown prefix is unclassified: a warn note, never data and never a pass", async () => {
  const row = upd("x_other_thing");
  const { http } = makeHttp({ rows: [row, upd("sys_script_include")] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    `1 record could not be classified (no sys_db_object table matches the name): ${row.name}.`,
  );
  assert.doesNotMatch(result.message, /data record/);
  assert.equal(result.findings[0].kind, "unclassified");
  assert.equal(result.findings[0].status, "warn");
});

test("a record with no name is unclassified and named by its sys_id", async () => {
  const row = upd("sys_user", { name: "" });
  const { http } = makeHttp({ rows: [row] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.ok(result.message.includes(row.sys_id));
  assert.equal(result.findings[0].kind, "unclassified");
});

test("a broken super_class chain is not proof of metadata", async () => {
  const row = upd("x_acme_app_orphan");
  const { http } = makeHttp({ rows: [row] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /1 record of a class whose super_class chain could not be traced to sys_metadata: x_acme_app_orphan \(1\)/,
  );
  assert.equal(result.findings[0].kind, "unverified-class:x_acme_app_orphan");
});

test("the allow-list downgrades a class to pass and names it", async () => {
  const { http } = makeHttp({
    rows: [upd("core_company"), upd("core_company"), upd("sys_script_include")],
  });
  const result = await run(http, {
    options: { updateSetDataRecords: { allow: [" Core_Company "] } },
  });
  assert.equal(result.status, "pass");
  assert.match(
    result.message,
    /^No data record in update set .* \(3 records checked, 1 metadata\)\. Allow-listed: 2 records \(core_company \(2\): /,
  );
  assert.equal(result.findings, undefined);
});

test("the allow-list also covers a grant class, and only the classes it lists", async () => {
  const { http } = makeHttp({
    rows: [upd("sys_user_has_role"), upd("sys_user")],
  });
  const result = await run(http, {
    options: { updateSetDataRecords: { allow: ["sys_user_has_role"] } },
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /sys_user \(1\)/);
  assert.match(result.message, /Allow-listed: 1 record \(sys_user_has_role/);
  // The shorter class does not allow the longer one.
  const short = makeHttp({ rows: [upd("sys_user_has_role")] });
  const failed = await run(short.http, {
    options: { updateSetDataRecords: { allow: ["sys_user"] } },
  });
  assert.equal(failed.status, "fail");
});

test("a malformed options.updateSetDataRecords allows nothing and is noted", async () => {
  for (const option of [
    "sys_user",
    ["sys_user"],
    null,
    { allow: "sys_user" },
  ]) {
    const { http } = makeHttp({ rows: [upd("sys_user")] });
    const result = await run(http, {
      options: { updateSetDataRecords: option },
    });
    assert.equal(result.status, "warn", JSON.stringify(option));
    assert.match(result.message, /sys_user \(1\)/);
    assert.match(result.message, /malformed/);
  }
  const grant = makeHttp({ rows: [upd("sys_user_grmember")] });
  const failed = await run(grant.http, {
    options: { updateSetDataRecords: { allow: "sys_user_grmember" } },
  });
  assert.equal(failed.status, "fail");
  assert.match(failed.message, /malformed/);
});

test("invalid allow-list entries are dropped and noted as a warn on a clean set", async () => {
  const { http } = makeHttp({ rows: [upd("sys_script_include")] });
  const result = await run(http, {
    options: {
      updateSetDataRecords: { allow: ["core_company", 42, " ", "a^b"] },
    },
  });
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /3 options\.updateSetDataRecords\.allow entries are not a table name and were ignored/,
  );
});

test("a malformed option on an empty set warns instead of passing", async () => {
  const { http } = makeHttp();
  const result = await run(http, { options: { updateSetDataRecords: [] } });
  assert.equal(result.status, "warn");
  assert.match(result.message, /nothing to check.*malformed/);
});

test("reads the records of batched child sets too", async () => {
  const row = upd("sys_user_has_role", { set: CHILD });
  const { http, calls } = makeHttp({
    sets: [
      { sys_id: SET, name: "Release 1", parent: "" },
      { sys_id: CHILD, name: "Release 1 part", parent: SET },
    ],
    rows: [upd("sys_script_include"), row],
  });
  const result = await run(http);
  const xml = calls.find((c) => c.table === XML);
  assert.equal(xml.params.sysparm_query, `update_setIN${SET},${CHILD}`);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    new RegExp(`update set "${SET}" and its 1 batched child set grants`),
  );
});

test("lists at most five names per class", async () => {
  const rows = Array.from({ length: 7 }, () => upd("sys_user"));
  const { http } = makeHttp({ rows });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /sys_user \(7\): .*, \+2 more\./);
  assert.equal(result.findings.length, 7);
});

test("an update name that is not a plain identifier is shown by sys_id", async () => {
  const row = upd("sys_user", { name: `sys_user ${SENTINEL} value` });
  const { http } = makeHttp({ rows: [row] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.ok(result.message.includes(row.sys_id));
  assertNoSentinel(result);
});

test("fails when the update set does not exist", async () => {
  const { http, calls } = makeHttp({ sets: [] });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /was not found/);
  assert.equal(result.findings[0].kind, "not-found");
  assert.ok(!calls.some((c) => c.table === XML));
});

test("fails when the zero-row record read was security-trimmed", async () => {
  const { http } = makeHttp({ trim: { [XML]: 3 } });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /3 match but 0 are visible.*security-trimmed/);
});

test("fails when a non-zero record read was security-trimmed, even if clean", async () => {
  const { http } = makeHttp({
    rows: [upd("sys_script_include")],
    trim: { [XML]: 2 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /sys_update_xml read was security-trimmed/);
});

test("fails when the table list was security-trimmed", async () => {
  const { http } = makeHttp({
    rows: [upd("sys_user")],
    trim: { sys_db_object: 5 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /sys_user \(1\)/);
  assert.match(result.message, /sys_db_object read was security-trimmed/);
});

test("fails when a child-set read was security-trimmed", async () => {
  const { http } = makeHttp({ trim: { sys_update_set: 1 } });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /sys_update_set read was security-trimmed/);
});

test("warns when the zero-row record read is ambiguous", async () => {
  const { http } = makeHttp({ ambiguous: [XML] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count arrived/);
});

test("warns on a clean set when a child-set read is ambiguous", async () => {
  const { http } = makeHttp({
    rows: [upd("sys_script_include")],
    ambiguous: ["sys_update_set"],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /child-set read returned no rows/);
});

test("fails closed on an update set id with encoded-query operators", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { updateSetId: "abc^ORactive=true" });
  assert.equal(result.status, "fail");
  assert.equal(calls.length, 0);
});

test("reports error on an auth error", async () => {
  const { http } = makeHttp({ fail: { table: { [XML]: { auth: true } } } });
  const result = await run(http);
  assert.equal(result.status, "error");
});

test("reports error on a network error", async () => {
  const { http } = makeHttp({ fail: { table: { [XML]: { network: true } } } });
  const result = await run(http);
  assert.equal(result.status, "error");
});

test("reports error on an HTTP error", async () => {
  const { http } = makeHttp({ fail: { table: { [XML]: { http: 500 } } } });
  const result = await run(http);
  assert.equal(result.status, "error");
});
