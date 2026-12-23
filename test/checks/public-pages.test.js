import { test } from "node:test";
import assert from "node:assert/strict";

import { publicPages } from "../../build/checks/public-pages.js";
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
const TABLE = "sys_public";

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

let seq = 0;
function pub(page, active = "true", scope = SCOPE_ID) {
  seq += 1;
  return {
    sys_id: sid(seq),
    page,
    active,
    sys_scope: scope,
    // A column the check never requests: must never reach a message.
    sys_created_by: SENTINEL,
  };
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
    totalCounts,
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
  return publicPages.run({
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

test("public-pages is registered as a blocker without a certification rule", () => {
  assert.equal(publicPages.name, "public-pages");
  assert.ok(defaultChecks.includes(publicPages));
  assert.equal(defaultChecks.at(-1), publicPages);
  const { meta } = publicPages;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "blocker");
  assert.deepEqual(meta.tables, [TABLE]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /options\.publicPages\.allow/);
  // No rule is claimed, so the catalogue needs no new title.
  assert.ok(!Object.values(RULE_TITLES).some((t) => /public page/i.test(t)));
});

test("config validation knows options.publicPages.allow", () => {
  const problems = (config) =>
    validateConfig(config, defaultChecks).map(describeIssue);
  assert.deepEqual(
    problems({
      options: { publicPages: { allow: ["x_acme_app_status.do"] } },
      checks: { "public-pages": { publicPages: { allow: [] } } },
    }),
    [],
  );
  const bad = problems({
    options: { publicPages: { alow: ["x"] } },
    checks: { "public-pages": { publicPages: { allow: [""] } } },
  });
  assert.equal(bad.length, 2, bad.join("\n"));
  assert.match(bad.join("\n"), /options\.publicPages\.alow: unknown key/);
  assert.match(bad.join("\n"), /checks\.public-pages\.publicPages\.allow/);
});

test("warns when no scope is set", async () => {
  const { http, calls } = makeHttp();
  const result = await run(http, { scope: "" });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(calls.length, 0);
});

test("queries sys_public by the scope clause with the card's fields and no limit", async () => {
  const { http, calls } = makeHttp({
    rows: [pub("x_acme_app_page.do", "false")],
    totalCounts: { [TABLE]: 1 },
  });
  await run(http);
  const read = calls.find((c) => c.table === TABLE);
  assert.ok(read);
  assert.equal(read.params.sysparm_query, `sys_scope=${SCOPE_ID}`);
  assert.equal(read.params.sysparm_fields, "sys_id,page,active");
  assert.equal(read.params.sysparm_limit, undefined);
});

test("passes when the instance reports no public pages in scope", async () => {
  const { http } = makeHttp({ totalCounts: { [TABLE]: 0 } });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to check/);
  assert.equal(result.findings, undefined);
});

test("passes when every public page is inactive", async () => {
  const { http } = makeHttp({
    rows: [pub("x_acme_app_a.do", "false"), pub("x_acme_app_b.do", false)],
    totalCounts: { [TABLE]: 2 },
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    result.message,
    `No active public page in scope "${SCOPE}" is outside the allow-list (2 checked, 2 inactive).`,
  );
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("fails on an active public page and lists it with its location", async () => {
  const row = pub("x_acme_app_status.do");
  const { http } = makeHttp({
    rows: [row, pub("x_acme_app_off.do", "false")],
    totalCounts: { [TABLE]: 2 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.equal(
    result.message,
    `1 active public page is reachable without login in scope "${SCOPE}": x_acme_app_status.do.`,
  );
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.kind, "public-page");
  assert.deepEqual(finding.location, {
    table: TABLE,
    sysId: row.sys_id,
    recordName: "x_acme_app_status.do",
  });
  assertNoSentinel(result);
});

test("passes an allow-listed active page and names it", async () => {
  const { http } = makeHttp({
    rows: [pub("x_acme_app_status.do"), pub("x_acme_app_off.do", "false")],
    totalCounts: { [TABLE]: 2 },
  });
  const result = await run(http, {
    options: { publicPages: { allow: [" x_acme_app_status.do "] } },
  });
  assert.equal(result.status, "pass");
  assert.match(
    result.message,
    /1 active public page is allow-listed: x_acme_app_status\.do\./,
  );
  assert.equal(result.findings, undefined);
});

test("the allow-list matches the exact page name only", async () => {
  const { http } = makeHttp({
    rows: [pub("X_ACME_APP_STATUS.do"), pub("x_acme_app_status.do.bak")],
    totalCounts: { [TABLE]: 2 },
  });
  const result = await run(http, {
    options: { publicPages: { allow: ["x_acme_app_status.do"] } },
  });
  assert.equal(result.status, "fail");
  assert.equal(result.findings.length, 2);
});

test("fails with the allow-listed pages noted when another page is exposed", async () => {
  const { http } = makeHttp({
    rows: [pub("x_acme_app_status.do"), pub("x_acme_app_admin.do")],
    totalCounts: { [TABLE]: 2 },
  });
  const result = await run(http, {
    options: { publicPages: { allow: ["x_acme_app_status.do"] } },
  });
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /reachable without login.*x_acme_app_admin\.do\./,
  );
  assert.match(result.message, /allow-listed: x_acme_app_status\.do\./);
  assert.deepEqual(
    result.findings.map((f) => f.location.recordName),
    ["x_acme_app_admin.do"],
  );
});

test("an active value other than an explicit false counts as active", async () => {
  const { http } = makeHttp({
    rows: [pub("x_acme_app_a.do", ""), pub("x_acme_app_b.do", SENTINEL)],
    totalCounts: { [TABLE]: 2 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.equal(result.findings.length, 2);
  assertNoSentinel(result);
});

test("a row with no page fails by sys_id and cannot be allow-listed", async () => {
  const row = pub("");
  const { http } = makeHttp({ rows: [row], totalCounts: { [TABLE]: 1 } });
  const result = await run(http, {
    options: { publicPages: { allow: [""] } },
  });
  assert.equal(result.status, "fail");
  assert.ok(result.message.includes(row.sys_id));
  assert.equal(result.findings[0].kind, "public-page:no-page");
});

test("a malformed options.publicPages allows nothing and is noted", async () => {
  for (const publicPagesOption of [
    "x_acme_app_status.do",
    ["x_acme_app_status.do"],
    null,
    { allow: "x_acme_app_status.do" },
  ]) {
    const { http } = makeHttp({
      rows: [pub("x_acme_app_status.do")],
      totalCounts: { [TABLE]: 1 },
    });
    const result = await run(http, {
      options: { publicPages: publicPagesOption },
    });
    assert.equal(result.status, "fail", JSON.stringify(publicPagesOption));
    assert.match(result.message, /malformed/);
  }
});

test("invalid allow-list entries are dropped and noted as a warn on a clean scope", async () => {
  const { http } = makeHttp({
    rows: [pub("x_acme_app_status.do")],
    totalCounts: { [TABLE]: 1 },
  });
  const result = await run(http, {
    options: { publicPages: { allow: ["x_acme_app_status.do", 42, " "] } },
  });
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 options\.publicPages\.allow entries are not a page name and were ignored/,
  );
});

test("a malformed option on an empty scope warns instead of passing", async () => {
  const { http } = makeHttp({ totalCounts: { [TABLE]: 0 } });
  const result = await run(http, { options: { publicPages: [] } });
  assert.equal(result.status, "warn");
  assert.match(result.message, /nothing to check.*malformed/);
});

test("fails when the zero-row read was security-trimmed", async () => {
  const { http } = makeHttp({ totalCounts: { [TABLE]: 3 } });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /security-trimmed/);
});

test("fails when a non-zero read was security-trimmed, even if clean", async () => {
  const { http } = makeHttp({
    rows: [pub("x_acme_app_a.do", "false")],
    totalCounts: { [TABLE]: 4 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /security-trimmed/);
});

test("a trimmed read with an exposed page notes the list may be incomplete", async () => {
  const { http } = makeHttp({
    rows: [pub("x_acme_app_a.do")],
    totalCounts: { [TABLE]: 4 },
  });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /x_acme_app_a\.do\..*may be incomplete/);
});

test("warns when a zero-row read is ambiguous", async () => {
  const { http } = makeHttp();
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count arrived/);
});

test("an unresolved scope filters by name and still reads nothing wider", async () => {
  const { http, calls } = makeHttp({
    scopes: [],
    totalCounts: { [TABLE]: 0 },
  });
  const result = await run(http);
  const read = calls.find((c) => c.table === TABLE);
  assert.equal(read.params.sysparm_query, `sys_scope.scope=${SCOPE}`);
  assert.equal(result.status, "pass");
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
