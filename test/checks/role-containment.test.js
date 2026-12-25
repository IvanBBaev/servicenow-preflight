import { test } from "node:test";
import assert from "node:assert/strict";

import { roleContainment } from "../../build/checks/role-containment.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";

const SCOPE = "x_acme_app";
const SCOPE_ID = "a".repeat(32);
const OTHER_SCOPE_ID = "b".repeat(32);
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const ROLE = "sys_user_role";
const CONTAINS = "sys_user_role_contains";
const ROLE_FIELDS = "sys_id,name,elevated_privilege,sys_scope,sys_scope.scope";

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

/** A role row; `scope` is "app", "global", "other" or "none". */
function role(n, name, { scope = "app", elevated = "false" } = {}) {
  const scopes = {
    app: { sys_scope: SCOPE_ID, "sys_scope.scope": SCOPE },
    global: { sys_scope: "global", "sys_scope.scope": "global" },
    other: { sys_scope: OTHER_SCOPE_ID, "sys_scope.scope": "x_other_app" },
    none: { sys_scope: "", "sys_scope.scope": "" },
  };
  return {
    sys_id: sid(n),
    name,
    elevated_privilege: elevated,
    ...scopes[scope],
    // A column the check never requests: must never reach a message.
    description: SENTINEL,
  };
}

let edgeSeq = 0x900;
function edge(from, to) {
  edgeSeq += 1;
  return { sys_id: sid(edgeSeq), role: sid(from), contains: sid(to) };
}

const ADMIN = role(1, "admin", { scope: "global" });
const SECURITY_ADMIN = role(2, "security_admin", {
  scope: "global",
  elevated: "true",
});
const ITIL = role(3, "itil", { scope: "global" });
const ELEVATED = role(4, "x_other_app.elevated", {
  scope: "other",
  elevated: "true",
});
const GLOBAL_PLAIN = role(5, "snc_internal", { scope: "global" });

/**
 * Fake client with a request log. Reads of the tables in `honest` (default:
 * both) carry the true pre-trim count; `trim` adds hidden rows to a table's
 * count; a table in neither reads ambiguous.
 */
function makeHttp({
  roles = [],
  edges = [],
  scopes = [{ sys_id: SCOPE_ID, scope: SCOPE }],
  fail,
  honest = [ROLE, CONTAINS],
  trim = {},
  queryFilter,
} = {}) {
  const http = createFakeSnClient({
    tables: { sys_scope: scopes, [ROLE]: roles, [CONTAINS]: edges },
    fail,
    queryFilter,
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
              return { ...meta, totalCount: meta.rows.length };
            }
            return meta;
          },
        };
      },
    },
  };
}

function run(http, extra = {}) {
  return roleContainment.run({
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

test("role-containment is registered as a blocker without a certification rule", () => {
  assert.equal(roleContainment.name, "role-containment");
  assert.ok(defaultChecks.includes(roleContainment));
  const { meta } = roleContainment;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "blocker");
  assert.deepEqual(meta.tables, [ROLE, CONTAINS]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /Contains Roles/);
  assert.ok(!Object.values(RULE_TITLES).some((t) => /contain/i.test(t)));
});

test("warns when no scope is set", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(calls.length, 0);
});

test("reads the scope's roles, then batches the walk with IN clauses and no limit", async () => {
  const { http, calls } = makeHttp({
    roles: [role(0x10, "x_acme_app.user"), ITIL],
    edges: [edge(0x10, 3)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  const [first, ...rest] = calls.filter((c) => c.table !== "sys_scope");
  assert.deepEqual(first, {
    table: ROLE,
    params: {
      sysparm_query: `sys_scope=${SCOPE_ID}`,
      sysparm_fields: ROLE_FIELDS,
    },
  });
  assert.deepEqual(
    rest.map((c) => [c.table, c.params.sysparm_query, c.params.sysparm_fields]),
    [
      [CONTAINS, `roleIN${sid(0x10)}`, "sys_id,role,contains"],
      [ROLE, `sys_idIN${sid(3)}`, ROLE_FIELDS],
      [CONTAINS, `roleIN${sid(3)}`, "sys_id,role,contains"],
    ],
  );
  for (const c of calls) assert.equal(c.params.sysparm_limit, undefined);
});

test("passes when the scope ships no roles", async () => {
  const { http } = makeHttp();
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to check/);
});

test("passes when the shipped roles contain only roles of the same scope", async () => {
  const { http } = makeHttp({
    roles: [
      role(0x10, "x_acme_app.user"),
      role(0x11, "x_acme_app.manager"),
      role(0x12, "x_acme_app.admin"),
    ],
    edges: [edge(0x12, 0x11), edge(0x11, 0x10)],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    result.message,
    `No role in scope "${SCOPE}" contains admin, security_admin, an elevated-privilege role or a role from another scope (3 roles, 0 further contained roles checked).`,
  );
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("fails on a role that contains admin directly", async () => {
  const shipped = role(0x10, "x_acme_app.admin");
  const { http } = makeHttp({
    roles: [shipped, ADMIN],
    edges: [edge(0x10, 1)],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.equal(
    result.message,
    `1 role in scope "${SCOPE}" contains a privileged role: x_acme_app.admin → admin.`,
  );
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "privileged:admin");
  assert.equal(finding.status, undefined);
  assert.deepEqual(finding.location, {
    table: ROLE,
    sysId: shipped.sys_id,
    recordName: "x_acme_app.admin",
  });
  assertNoSentinel(result);
});

test("fails on admin reached transitively at depth 3", async () => {
  const { http } = makeHttp({
    roles: [
      role(0x10, "x_acme_app.user"),
      role(0x20, "x_hop.one", { scope: "other" }),
      role(0x21, "x_hop.two", { scope: "other" }),
      ADMIN,
    ],
    edges: [edge(0x10, 0x20), edge(0x20, 0x21), edge(0x21, 1)],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^1 role in scope "x_acme_app" contains a privileged role: x_acme_app\.user → admin\./,
  );
  // The hops are from another scope, so they warn alongside the fail.
  assert.match(
    result.message,
    /Also 1 role in scope "x_acme_app" contains a role from another scope: x_acme_app\.user → x_hop\.one, x_hop\.two\./,
  );
  assert.deepEqual(result.findings.map((f) => [f.kind, f.status]).sort(), [
    ["foreign-scope:x_hop.one", "warn"],
    ["foreign-scope:x_hop.two", "warn"],
    ["privileged:admin", undefined],
  ]);
});

test("fails on security_admin and on an elevated-privilege role", async () => {
  const { http } = makeHttp({
    roles: [
      role(0x10, "x_acme_app.a"),
      role(0x11, "x_acme_app.b"),
      SECURITY_ADMIN,
      ELEVATED,
    ],
    edges: [edge(0x10, 2), edge(0x11, 4)],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /2 roles in scope "x_acme_app" contain a privileged role: x_acme_app\.a → security_admin; x_acme_app\.b → x_other_app\.elevated\./,
  );
});

test("an elevated-privilege role in the same scope fails too", async () => {
  const { http } = makeHttp({
    roles: [
      role(0x10, "x_acme_app.user"),
      role(0x11, "x_acme_app.power", { elevated: true }),
    ],
    edges: [edge(0x10, 0x11)],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /x_acme_app\.user → x_acme_app\.power/);
});

test("a shipped elevated role is still walked", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.power", { elevated: "true" }), ADMIN],
    edges: [edge(0x10, 1)],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /x_acme_app\.power → admin/);
});

test("terminates on cyclic containment and still finds admin", async () => {
  const { http, calls } = makeHttp({
    roles: [
      role(0x10, "x_acme_app.a"),
      role(0x11, "x_acme_app.b"),
      role(0x12, "x_acme_app.c"),
      ADMIN,
    ],
    edges: [
      edge(0x10, 0x11),
      edge(0x11, 0x12),
      edge(0x12, 0x10),
      edge(0x12, 1),
    ],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  // Every shipped role reaches admin through the cycle.
  assert.match(result.message, /^3 roles in scope "x_acme_app" contain/);
  assert.equal(result.findings.length, 3);
  // admin is not expanded, and the cycle is read once.
  assert.equal(calls.filter((c) => c.table === CONTAINS).length, 1);
});

test("a cycle without privileged roles passes", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.a"), role(0x11, "x_acme_app.b")],
    edges: [edge(0x10, 0x11), edge(0x11, 0x10), edge(0x10, 0x10)],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
});

test("warns on a role from another scope", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user"), ITIL, GLOBAL_PLAIN],
    edges: [edge(0x10, 3), edge(3, 5)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    `1 role in scope "${SCOPE}" contains a role from another scope: x_acme_app.user → itil, snc_internal.`,
  );
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status]),
    [
      ["foreign-scope:itil", "warn"],
      ["foreign-scope:snc_internal", "warn"],
    ],
  );
  assertNoSentinel(result);
});

test("a contained role whose scope cannot be read counts as foreign", async () => {
  const { http } = makeHttp({
    roles: [
      role(0x10, "x_acme_app.user"),
      role(0x30, "mystery", { scope: "none" }),
    ],
    edges: [edge(0x10, 0x30)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /x_acme_app\.user → mystery/);
});

test("a contained role that cannot be read fails with its sys_id", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user")],
    edges: [edge(0x10, 0x77)],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    new RegExp(
      `1 contained role could not be read from sys_user_role \\(missing or hidden\\): ${sid(0x77)}`,
    ),
  );
});

test("a malformed containment row fails closed", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user")],
    edges: [{ sys_id: sid(0x901), role: sid(0x10), contains: "" }],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /1 role or containment row has no usable sys_id/,
  );
});

test("a containment row for a role that was not asked about is malformed", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user")],
    edges: [edge(0x10, 0x10)],
    queryFilter: (table, rows) =>
      table === CONTAINS ? [...rows, edge(0x55, 1)] : rows,
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /no usable sys_id/);
});

test("a shipped role row without a usable sys_id fails closed", async () => {
  const { http } = makeHttp({
    roles: [{ ...role(0x10, "x_acme_app.user"), sys_id: "not-a-sys-id" }],
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /no usable sys_id/);
});

test("fails when the zero-row role read was security-trimmed", async () => {
  const { http } = makeHttp({ trim: { [ROLE]: 3 } });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /security-trimmed/);
});

test("fails when a non-zero role read was security-trimmed", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user")],
    trim: { [ROLE]: 2 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /the sys_user_role read was security-trimmed/);
});

test("fails when the containment read was security-trimmed", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user")],
    trim: { [CONTAINS]: 1 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /the sys_user_role_contains read was security-trimmed/,
  );
});

test("a trimmed read with a privileged hit still lists it", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user"), ADMIN],
    edges: [edge(0x10, 1)],
    trim: { [CONTAINS]: 4 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /x_acme_app\.user → admin\..*security-trimmed/);
});

test("warns when the zero-row role read is ambiguous", async () => {
  const { http } = makeHttp({ honest: [] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count arrived/);
});

test("warns when a zero-row containment read is ambiguous", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user")],
    honest: [ROLE],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /Cannot confirm the containment of the 1 role/);
});

test("batches a large frontier into IN chunks", async () => {
  const roles = [];
  for (let i = 0; i < 150; i++)
    roles.push(role(0x1000 + i, `x_acme_app.r${i}`));
  const { http, calls } = makeHttp({ roles });
  const result = await run(http);
  assert.equal(result.status, "pass");
  const reads = calls.filter((c) => c.table === CONTAINS);
  assert.equal(reads.length, 2);
  assert.equal(reads[0].params.sysparm_query.split(",").length, 100);
  assert.equal(reads[1].params.sysparm_query.split(",").length, 50);
});

test("fails closed on a scope with encoded-query operators", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "x_acme^ORactive=true" });
  assert.equal(result.status, "fail");
  assert.equal(calls.filter((c) => c.table === ROLE).length, 0);
});

for (const [label, mode, table] of [
  ["auth", { auth: true }, ROLE],
  ["network", { network: true }, ROLE],
  ["HTTP", { http: 500 }, ROLE],
  ["auth on the walk", { auth: true }, CONTAINS],
  ["HTTP on the walk", { http: 500 }, CONTAINS],
]) {
  test(`reports error on an ${label} error`, async () => {
    const { http } = makeHttp({
      roles: [role(0x10, "x_acme_app.user")],
      fail: { table: { [table]: mode } },
    });
    const result = await run(http);
    assert.equal(result.status, "error");
  });
}

/** `http` whose rows with sys_id `id` come back without `field`. */
function withoutField(http, id, field) {
  return {
    ...http,
    table(name) {
      const t = http.table(name);
      return {
        ...t,
        queryWithMeta: async (params) => {
          const meta = await t.queryWithMeta(params);
          const rows = meta.rows.map((row) => {
            if (row.sys_id !== id) return row;
            const copy = { ...row };
            delete copy[field];
            return copy;
          });
          return { ...meta, rows };
        },
      };
    },
  };
}

for (const field of ["elevated_privilege", "name"]) {
  test(`fails when a contained role came back without its ${field}`, async () => {
    // A field-level ACL drops the field from the row: the role may be the
    // privileged one, whichever scope it is in.
    for (const [scope, id] of [
      ["app", 0x11],
      ["other", 0x12],
    ]) {
      const hidden = role(id, "x_hidden.role", { scope });
      const { http } = makeHttp({
        roles: [role(0x10, "x_acme_app.user"), hidden],
        edges: [edge(0x10, id)],
      });
      const result = await run(withoutField(http, sid(id), field));
      assert.equal(result.status, "fail", `${scope}: ${result.message}`);
      assert.match(result.message, /1 contained role could not be read/);
      assert.ok(result.message.includes(sid(id)), result.message);
    }
  });
}

test("a contained admin still fails as privileged without its elevated_privilege", async () => {
  const { http } = makeHttp({
    roles: [role(0x10, "x_acme_app.user"), ADMIN],
    edges: [edge(0x10, 1)],
  });
  const result = await run(withoutField(http, sid(1), "elevated_privilege"));
  assert.equal(result.status, "fail");
  assert.match(result.message, /x_acme_app\.user → admin/);
  assert.doesNotMatch(result.message, /could not be read/);
});
