import { test } from "node:test";
import assert from "node:assert/strict";

import { sourceControlBranch } from "../../build/checks/source-control-branch.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { rowExamines } from "../../build/coverage.js";
import { STATE_TABLES } from "../../build/incremental.js";

const SCOPE = "x_acme_app";
const SCOPE_ID = "a".repeat(32);
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const TABLE = "sys_repo_config";
const FIELDS = "sys_id,sys_app,current_branch";
const OPTIONS = { sourceControl: { branch: "main" } };

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

/** A repository configuration row on `branch`. */
function repo(n, branch) {
  return {
    sys_id: sid(n),
    sys_app: SCOPE_ID,
    current_branch: branch,
    current_ref: SENTINEL,
    // Columns the check never requests: must never reach a message.
    url: `https://${SENTINEL}.example.com/acme/app.git`,
    credential: SENTINEL,
  };
}

/**
 * Fake client with a request log. With `honest` the repository read carries
 * its true pre-trim count; `trim` adds hidden rows; otherwise it is
 * ambiguous (no count).
 */
function makeHttp({ repos = [], fail, honest = true, trim } = {}) {
  const http = createFakeSnClient({
    tables: {
      sys_scope: [{ sys_id: SCOPE_ID, scope: SCOPE }],
      [TABLE]: repos,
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
          query: (params) => {
            calls.push({ table: name, params });
            return t.query(params);
          },
          queryWithMeta: async (params) => {
            calls.push({ table: name, params });
            const meta = await t.queryWithMeta(params);
            if (name !== TABLE) return meta;
            if (trim !== undefined) {
              return {
                ...meta,
                totalCount: meta.rows.length + trim,
                securityTrimmed: true,
              };
            }
            if (honest) {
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
  return sourceControlBranch.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: OPTIONS,
    ...extra,
  });
}

function assertNoSentinel(result) {
  assert.ok(!result.message.includes(SENTINEL), result.message);
  assert.ok(!result.message.includes("example.com"), result.message);
  for (const f of result.findings ?? []) {
    assert.ok(!JSON.stringify(f).includes(SENTINEL));
  }
}

const kinds = (result) => (result.findings ?? []).map((f) => f.kind).sort();
const repoReads = (calls) => calls.filter((c) => c.table === TABLE);

test("source-control-branch is registered as an advisory check without a certification rule", () => {
  assert.equal(sourceControlBranch.name, "source-control-branch");
  assert.ok(defaultChecks.includes(sourceControlBranch));
  const { meta } = sourceControlBranch;
  assert.equal(meta.requires, "scope · sourceControl");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "advisory");
  assert.deepEqual(meta.tables, [TABLE]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.verdicts.fail, /^Never/);
  assert.match(meta.remediation, /Switch Branch/);
  assert.ok(!Object.values(RULE_TITLES).some((t) => /branch/i.test(t)));
  assert.deepEqual(Object.keys(sourceControlBranch.optionsSchema.shape), [
    "sourceControl",
  ]);
  // An incremental run keeps it: a branch switch is no app file change.
  assert.ok(STATE_TABLES.includes(TABLE));
});

test("passes with a note and reads nothing when no branch is configured", async () => {
  const { http, calls } = makeHttp({ repos: [repo(0x10, "feature/x")] });
  const result = await run(http, { options: {} });
  assert.equal(result.status, "warn");
  assert.equal(result.examined, false);
  assert.equal(result.skipReason, "notConfigured");
  assert.match(result.message, /not configured/);
  assert.match(result.message, /options\.sourceControl\.branch/);
  assert.equal(calls.length, 0);
});

test("without options and without a scope it still passes unread", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { options: undefined, scope: "" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, undefined);
  assert.equal(calls.length, 0);
});

for (const [label, value] of [
  ["a string", "main"],
  ["null", null],
  ["an array", ["main"]],
  ["an object without a branch", {}],
  ["an empty branch", { branch: "  " }],
  ["a numeric branch", { branch: 7 }],
]) {
  test(`warns and reads nothing on a malformed option (${label})`, async () => {
    const { http, calls } = makeHttp({ repos: [repo(0x10, "main")] });
    const result = await run(http, { options: { sourceControl: value } });
    assert.equal(result.status, "warn");
    assert.match(result.message, /options\.sourceControl/);
    assert.match(result.message, /not verified/);
    assert.equal(result.skipReason, "invalidOption");
    assert.equal(rowExamines(result), false);
    assert.equal(calls.length, 0);
  });
}

test("warns when a branch is configured but no scope is set", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(calls.length, 0);
});

test("reads only sys_id, sys_app and current_branch for the app, with no limit", async () => {
  const { http, calls } = makeHttp({ repos: [repo(0x10, "main")] });
  await run(http);
  assert.deepEqual(repoReads(calls), [
    {
      table: TABLE,
      params: { sysparm_query: `sys_app=${SCOPE_ID}`, sysparm_fields: FIELDS },
    },
  ]);
  for (const c of calls) assert.equal(c.params.sysparm_limit, undefined);
});

test("an unresolved scope name dot-walks sys_app.scope", async () => {
  const { http, calls } = makeHttp();
  await run(http, { scope: "x_other_app" });
  assert.equal(
    repoReads(calls)[0].params.sysparm_query,
    "sys_app.scope=x_other_app",
  );
});

test("passes when the app is on the configured branch", async () => {
  const { http } = makeHttp({ repos: [repo(0x10, " main ")] });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /on the expected branch "main"/);
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("warns when the app is on another branch", async () => {
  const { http } = makeHttp({ repos: [repo(0x10, "feature/new-form")] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /is on "feature\/new-form"/);
  assert.match(result.message, /expects "main"/);
  assert.deepEqual(kinds(result), ["branch-mismatch"]);
  assert.equal(result.findings[0].location.table, TABLE);
  assert.equal(result.findings[0].location.sysId, sid(0x10));
  assertNoSentinel(result);
});

test("the comparison is exact and case-sensitive", async () => {
  const { http } = makeHttp({ repos: [repo(0x10, "Main")] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.deepEqual(kinds(result), ["branch-mismatch"]);
});

test("an empty current_branch warns, never passes", async () => {
  const { http } = makeHttp({ repos: [repo(0x10, "")] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no current branch/);
  assert.deepEqual(kinds(result), ["branch-unknown"]);
});

test("a branch name outside the usual characters is never shown", async () => {
  const { http } = makeHttp({
    repos: [repo(0x10, `${SENTINEL} <b>"x"</b>`)],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /a branch whose name is not shown/);
  assertNoSentinel(result);
});

test("one matching and one other configuration still warns", async () => {
  const { http } = makeHttp({
    repos: [repo(0x10, "main"), repo(0x11, "release/2.0")],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.deepEqual(kinds(result), ["branch-mismatch"]);
  assert.equal(result.findings[0].location.sysId, sid(0x11));
});

test("a missing repository configuration warns when a branch is configured", async () => {
  const { http } = makeHttp();
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /No source control repository is linked/);
  assert.deepEqual(kinds(result), ["no-repository"]);
  assert.equal(result.findings[0].location.logicalId, `app:${SCOPE}`);
});

test("warns when the zero-row read was security-trimmed", async () => {
  const { http } = makeHttp({ trim: 1 });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /security-trimmed/);
});

test("a trimmed non-zero read is never a pass", async () => {
  const { http } = makeHttp({ repos: [repo(0x10, "main")], trim: 1 });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /security-trimmed/);
});

test("warns when the zero-row read is ambiguous", async () => {
  const { http } = makeHttp({ honest: false });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count/);
});

test("an uncounted read that returns the configuration still judges it", async () => {
  const { http } = makeHttp({ repos: [repo(0x10, "main")], honest: false });
  const result = await run(http);
  assert.equal(result.status, "pass");
});

test("fails closed on a scope with encoded-query operators", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "x_acme^ORactive=true" });
  assert.equal(result.status, "fail");
  assert.equal(repoReads(calls).length, 0);
});

for (const [label, mode] of [
  ["auth", { auth: true }],
  ["network", { network: true }],
  ["HTTP", { http: 500 }],
]) {
  test(`reports error on an ${label} error`, async () => {
    const { http } = makeHttp({
      repos: [repo(0x10, "main")],
      fail: { table: { [TABLE]: mode } },
    });
    const result = await run(http);
    assert.equal(result.status, "error");
    assertNoSentinel(result);
  });
}
