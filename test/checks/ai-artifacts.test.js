import { test } from "node:test";
import assert from "node:assert/strict";

import { aiArtifacts } from "../../build/checks/ai-artifacts.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { rowExamines } from "../../build/coverage.js";
import { counted, tracked } from "../helpers/seed.js";

const INSTANCE = "https://dev12345.service-now.com";
const SCOPE = "x_acme_app";
const SENTINEL = "SENTINEL_9f3a";
const AGENT = "sn_aia_agent";
const CONFIG = "sn_aia_agent_config";
const LINK = "sn_aia_agent_tool_m2m";
const ACL = "sys_security_acl";
const AGENT_ACL_TYPE = "fc55e9f79f8222109570e67e8a0a1c34";

function sysId(n) {
  return n.toString(16).padStart(32, "0");
}

/** Drop `undefined` columns, as an ACL-stripped field is absent. */
function seeded(row) {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== undefined),
  );
}

function internalName(name) {
  return `global.${SCOPE}.${name}`;
}

/** An agent in scope. */
function agentRow(n, name, extra = {}) {
  return seeded({
    sys_id: sysId(0x100 + n),
    name,
    internal_name: internalName(name),
    "sys_scope.scope": SCOPE,
    ...extra,
  });
}

/** The agent's configuration: active, runs as the caller, made by hand. */
function configRow(n, extra = {}) {
  return seeded({
    sys_id: sysId(0x200 + n),
    agent: sysId(0x100 + n),
    active: "true",
    run_as_user: "",
    agent_descriptor: "",
    ...extra,
  });
}

/** A tool link of the agent, to a tool of `type`. */
function linkRow(n, i, type, extra = {}) {
  return seeded({
    sys_id: sysId(0x300 + n * 16 + i),
    agent: sysId(0x100 + n),
    active: "true",
    tool: sysId(0x400 + n * 16 + i),
    "tool.type": type,
    ...extra,
  });
}

/** The agent's invocation ACL, shipped in scope. */
function aclRow(n, name, extra = {}) {
  return seeded({
    sys_id: sysId(0x500 + n),
    name: internalName(name),
    type: AGENT_ACL_TYPE,
    operation: "execute",
    active: "true",
    sys_scope: sysId(0x1),
    "sys_scope.scope": SCOPE,
    ...extra,
  });
}

/**
 * A fake instance. `count` (default true) reports an honest pre-trim count on
 * every read, so a zero-row read is a real zero.
 */
function makeHttp(
  { agents = [], configs = [], links = [], acls = [] } = {},
  { count = true, ...opts } = {},
) {
  const http = createFakeSnClient({
    tables: {
      [AGENT]: agents,
      [CONFIG]: configs,
      [LINK]: links,
      [ACL]: acls,
    },
    ...opts,
  });
  return count ? counted(http) : http;
}

function run(http, extra = {}) {
  return aiArtifacts.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

function clean() {
  return {
    agents: [agentRow(1, "Triage helper"), agentRow(2, "Request summary")],
    configs: [configRow(1), configRow(2)],
    links: [linkRow(1, 0, "action"), linkRow(2, 0, "crud")],
    acls: [aclRow(1, "Triage helper"), aclRow(2, "Request summary")],
  };
}

test("ai-artifacts is registered in the default suite", () => {
  assert.ok(defaultChecks.includes(aiArtifacts));
  assert.equal(aiArtifacts.name, "ai-artifacts");
});

test("meta declares advisory severity, the sn_aia tables as optional, no rule", () => {
  const meta = aiArtifacts.meta;
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "advisory");
  assert.equal(meta.requires, "scope");
  assert.deepEqual(meta.tables, [AGENT, CONFIG, LINK, ACL]);
  assert.deepEqual(meta.optionalTables, [AGENT, CONFIG, LINK]);
  for (const v of ["pass", "warn", "fail"]) {
    assert.ok(meta.verdicts[v].length > 0);
  }
});

test("no scope: warns as a skip that examines nothing", async () => {
  const result = await aiArtifacts.run({
    instanceUrl: INSTANCE,
    http: makeHttp(clean()),
  });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(rowExamines(result), false);
});

test("reads agents, configs, tool links and invocation ACLs, with no limit", async () => {
  const { http, calls } = tracked(makeHttp(clean()));
  await run(http);
  const ids = `${sysId(0x101)},${sysId(0x102)}`;
  assert.deepEqual(
    calls
      .filter((c) => c.table !== "sys_scope")
      .map((c) => [c.table, c.params.sysparm_query, c.params.sysparm_fields]),
    [
      [AGENT, `sys_scope.scope=${SCOPE}`, "sys_id,name,internal_name"],
      [
        CONFIG,
        `agentIN${ids}`,
        "sys_id,agent,active,run_as_user,agent_descriptor",
      ],
      [LINK, `agentIN${ids}`, "sys_id,agent,active,tool,tool.type"],
      [
        ACL,
        `sys_scope.scope=${SCOPE}^type=${AGENT_ACL_TYPE}`,
        "sys_id,name,operation,operation.name,active,sys_scope,sys_scope.scope",
      ],
    ],
  );
  for (const { params } of calls) assert.equal(params.sysparm_limit, undefined);
});

test("agents with ACLs, no fixed user, no script tool and no build agent pass", async () => {
  const result = await run(makeHttp(clean()));
  assert.equal(result.status, "pass", result.message);
  assert.equal(
    result.message,
    `2 AI agents in scope "${SCOPE}" checked: no governance gap — each has an invocation ACL, runs as the caller, uses no script tool and is not build-agent output.`,
  );
  assert.equal(rowExamines(result), true);
});

test("the AI Agents plugin not installed (HTTP 404): passes as a skip", async () => {
  const { http, calls } = tracked(
    makeHttp(clean(), { fail: { table: { [AGENT]: { http: 404 } } } }),
  );
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.equal(
    result.message,
    "AI Agent tables not installed on the instance (sn_aia_agent not found) — skipped; nothing was read.",
  );
  assert.equal(result.examined, false);
  assert.equal(result.skipReason, "notApplicable");
  assert.equal(rowExamines(result), false);
  assert.ok(!calls.some((c) => [CONFIG, LINK, ACL].includes(c.table)));
});

test("a 400 Invalid table answer is absence too", async () => {
  const result = await run(
    makeHttp(clean(), {
      fail: {
        table: {
          [AGENT]: { http: 400, message: "Invalid table sn_aia_agent" },
        },
      },
    }),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /not installed/);
});

test("auth or permission errors on the first read are errors, not absence", async () => {
  for (const fail of [
    { auth: true },
    { table: { [AGENT]: { auth: true } } },
    { table: { [AGENT]: { forbidden: true } } },
  ]) {
    const result = await run(makeHttp(clean(), { fail }));
    assert.equal(result.status, "error", JSON.stringify(fail));
    assert.doesNotMatch(result.message, /not installed/);
    assert.equal(rowExamines(result), false);
  }
});

test("a 404 that is not ServiceNow's own answer is an error, not absence", async () => {
  const result = await run(
    makeHttp(clean(), {
      fail: { table: { [AGENT]: { http: 404, body: { raw: "<html>" } } } },
    }),
  );
  assert.equal(result.status, "error");
});

test("network and HTTP failures are error rows", async () => {
  for (const fail of [
    { network: true },
    { table: { [CONFIG]: { http: 500 } } },
    { table: { [ACL]: { http: 500 } } },
  ]) {
    const result = await run(makeHttp(clean(), { fail }));
    assert.equal(result.status, "error", JSON.stringify(fail));
  }
});

test("a scope with no agents (a real zero) passes and reads nothing more", async () => {
  const { http, calls } = tracked(makeHttp());
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.equal(
    result.message,
    `No AI agents in scope "${SCOPE}" — nothing to check.`,
  );
  assert.ok(!calls.some((c) => [CONFIG, LINK, ACL].includes(c.table)));
});

test("an active agent with no invocation ACL warns", async () => {
  const fixture = clean();
  fixture.acls = [
    aclRow(1, "Triage helper"),
    // Not an invocation ACL: another operation, inactive, or another scope.
    aclRow(2, "Request summary", { operation: "read" }),
    aclRow(3, "Request summary", { active: "false" }),
    aclRow(4, "Request summary", {
      sys_scope: sysId(0x9),
      "sys_scope.scope": "x_other",
    }),
  ];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    "1 AI agent has no active invocation ACL (gen_ai_agent, execute) in scope: Request summary.",
  );
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status, f.location.table]),
    [["no-invocation-acl", "warn", AGENT]],
  );
});

test("the ACL name is matched case-insensitively", async () => {
  const fixture = clean();
  fixture.acls = [aclRow(1, "TRIAGE HELPER"), aclRow(2, "request summary")];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "pass", result.message);
});

test("an inactive agent needs no ACL", async () => {
  const fixture = clean();
  fixture.configs[1] = configRow(2, { active: "false" });
  fixture.acls = [aclRow(1, "Triage helper")];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /\(1 inactive agent not checked for an ACL\)/);
});

test("an agent that runs as a fixed user warns, never naming the user", async () => {
  const fixture = clean();
  fixture.configs[0] = configRow(1, { run_as_user: SENTINEL });
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    "1 AI agent runs as a fixed user (Run as user is set), not as the caller: Triage helper.",
  );
  assert.equal(result.findings[0].kind, "runs-as-fixed-user");
  assert.ok(!result.message.includes(SENTINEL));
  assert.ok(!JSON.stringify(result.findings).includes(SENTINEL));
});

test("an agent generated by a build agent warns", async () => {
  const fixture = clean();
  fixture.configs[1] = configRow(2, {
    agent_descriptor: "created_by_build_agent",
  });
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    "1 AI agent was generated by a build agent — review it: Request summary.",
  );
  assert.equal(result.findings[0].kind, "created-by-build-agent");
});

test("an agent with an active script tool warns; an inactive link does not", async () => {
  const fixture = clean();
  fixture.links = [
    linkRow(1, 0, "action"),
    linkRow(1, 1, "Script"),
    linkRow(2, 0, "script", { active: "false" }),
  ];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.equal(
    result.message,
    "1 AI agent invokes a script tool: Triage helper.",
  );
  assert.equal(result.findings[0].kind, "script-tool");
});

/**
 * Wrap a fake client so `field` is missing from the `table` rows whose
 * sys_id is in `ids`, as a read that returns the column for some rows only.
 */
function stripping(http, table, ids, field) {
  return {
    ...http,
    table(name) {
      const t = http.table(name);
      if (name !== table) return t;
      return {
        ...t,
        queryWithMeta: async (params) => {
          const page = await t.queryWithMeta(params);
          const rows = page.rows.map((row) => {
            if (!ids.includes(row.sys_id)) return row;
            const rest = { ...row };
            delete rest[field];
            return rest;
          });
          return { ...page, rows };
        },
      };
    },
  };
}

test("unreadable internal name, config or tool type is unverified, never a pass", async () => {
  const fixture = clean();
  fixture.agents = [
    agentRow(1, "Triage helper", { internal_name: undefined }),
    agentRow(2, "Request summary"),
    agentRow(3, "No config"),
  ];
  // No row returns run_as_user, and agent 3 has no configuration row.
  fixture.configs = [
    configRow(1, { run_as_user: undefined }),
    configRow(2, { run_as_user: undefined }),
  ];
  fixture.links = [linkRow(1, 0, undefined)];
  fixture.acls.push(aclRow(3, "No config"));
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /1 AI agent returned no internal name, so its invocation ACL could not be verified: Triage helper\./,
  );
  assert.match(
    result.message,
    /3 AI agents returned no readable configuration \(sn_aia_agent_config run_as_user or agent_descriptor\), so they could not be fully verified: Triage helper, Request summary, No config\./,
  );
  assert.match(
    result.message,
    /1 AI agent has a tool whose type was not returned, so script tools could not be ruled out: Triage helper\./,
  );
  assert.doesNotMatch(result.message, /Build-agent origin was not checked/);
  assert.deepEqual(result.findings.map((f) => f.kind).sort(), [
    "acl-unverified",
    "config-unverified",
    "config-unverified",
    "config-unverified",
    "tool-type-unverified",
  ]);
});

test("a release without the agent_descriptor column passes with a not-checked note", async () => {
  const fixture = clean();
  // No configuration row returns the column: this release does not have it.
  fixture.configs = [
    configRow(1, { agent_descriptor: undefined }),
    configRow(2, { agent_descriptor: undefined }),
  ];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "pass", result.message);
  assert.equal(
    result.message,
    `2 AI agents in scope "${SCOPE}" checked: no governance gap — each has an invocation ACL, runs as the caller and uses no script tool. Build-agent origin was not checked: sn_aia_agent_config returned no agent_descriptor column.`,
  );
  assert.doesNotMatch(result.message, /build-agent output/);
  assert.equal(result.findings, undefined);
});

test("without the agent_descriptor column, other gaps still warn and carry the note", async () => {
  const fixture = clean();
  fixture.configs = [
    configRow(1, { agent_descriptor: undefined, run_as_user: sysId(0x999) }),
    configRow(2, { agent_descriptor: undefined }),
  ];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.match(result.message, /^1 AI agent runs as a fixed user/);
  assert.match(
    result.message,
    / Build-agent origin was not checked: sn_aia_agent_config returned no agent_descriptor column\.$/,
  );
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["runs-as-fixed-user"],
  );
});

test("agent_descriptor returned for some rows only: the others stay unverified", async () => {
  const fixture = clean();
  fixture.configs = [
    configRow(1, { agent_descriptor: "created_by_build_agent" }),
    configRow(2),
  ];
  const http = stripping(
    makeHttp(fixture),
    CONFIG,
    [sysId(0x202)],
    "agent_descriptor",
  );
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /1 AI agent was generated by a build agent — review it: Triage helper\./,
  );
  assert.match(
    result.message,
    /1 AI agent returned no readable configuration \(sn_aia_agent_config run_as_user or agent_descriptor\), so it could not be fully verified: Request summary\./,
  );
  assert.doesNotMatch(result.message, /Build-agent origin was not checked/);
  assert.deepEqual(result.findings.map((f) => f.kind).sort(), [
    "config-unverified",
    "created-by-build-agent",
  ]);
});

test("a security-trimmed read warns, per table", async () => {
  for (const table of [AGENT, CONFIG, LINK, ACL]) {
    const result = await run(
      makeHttp(clean(), {
        count: false,
        totalCounts: {
          [AGENT]: 2,
          [CONFIG]: 2,
          [LINK]: 2,
          [ACL]: 2,
          [table]: 9,
        },
      }),
    );
    assert.equal(result.status, "warn", table);
    assert.match(
      result.message,
      new RegExp(`The ${table} read was security-trimmed`),
    );
  }
  const hidden = await run(
    makeHttp({}, { count: false, totalCounts: { [AGENT]: 3 } }),
  );
  assert.equal(hidden.status, "warn");
  assert.match(hidden.message, /match but 0 are visible/);
});

test("a zero-row read without a pre-trim count warns", async () => {
  const agents = await run(makeHttp({}, { count: false }));
  assert.equal(agents.status, "warn");
  assert.match(agents.message, /No AI agents visible .*no pre-trim count/);

  const fixture = clean();
  fixture.acls = [];
  const acl = await run(
    makeHttp(fixture, {
      count: false,
      totalCounts: { [AGENT]: 2, [CONFIG]: 2, [LINK]: 2 },
    }),
  );
  assert.equal(acl.status, "warn");
  assert.match(
    acl.message,
    /The sys_security_acl read returned no rows and no pre-trim count/,
  );
});

test("several gaps warn together and list every finding", async () => {
  const fixture = clean();
  fixture.configs[0] = configRow(1, {
    run_as_user: sysId(0x999),
    agent_descriptor: "created_by_build_agent",
  });
  fixture.links.push(linkRow(2, 1, "script"));
  fixture.acls = [aclRow(1, "Triage helper")];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.deepEqual(result.findings.map((f) => f.kind).sort(), [
    "created-by-build-agent",
    "no-invocation-acl",
    "runs-as-fixed-user",
    "script-tool",
  ]);
});

test("messages never echo instructions, scripts, user ids or ACL names", async () => {
  const fixture = clean();
  fixture.agents = [
    agentRow(1, "Triage helper", {
      internal_name: `global.${SCOPE}.${SENTINEL}`,
      instructions: SENTINEL,
    }),
  ];
  fixture.configs = [configRow(1, { run_as_user: SENTINEL })];
  fixture.acls = [aclRow(1, `${SENTINEL}_acl`)];
  const result = await run(makeHttp(fixture));
  assert.equal(result.status, "warn");
  assert.ok(!result.message.includes(SENTINEL));
  assert.ok(!JSON.stringify(result.findings).includes(SENTINEL));
});

test("a tool link whose agent was not returned is unverified, never a pass", async () => {
  // The server matched the link by agent; a field ACL strips the column.
  const http = makeHttp(clean());
  const stripped = {
    ...http,
    table(name) {
      const t = http.table(name);
      if (name !== LINK) return t;
      return {
        ...t,
        queryWithMeta: async () => ({
          rows: [linkRow(1, 0, "script", { agent: undefined })],
          totalCount: 1,
          securityTrimmed: false,
        }),
      };
    },
  };
  const result = await run(stripped);
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /sn_aia_agent_tool_m2m/);
});

test("one ambiguous chunk of tool links warns even when another returned rows", async () => {
  const seed = { agents: [], configs: [], links: [], acls: [] };
  for (let n = 1; n <= 101; n++) {
    seed.agents.push(agentRow(n, `Agent ${n}`));
    seed.configs.push(configRow(n));
    seed.acls.push(aclRow(n, `Agent ${n}`));
  }
  seed.links.push(linkRow(1, 0, "crud"));
  // Rows report a count; the zero-row second chunk carries none.
  const fake = makeHttp(seed, { count: false });
  const result = await run(fake);
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /sn_aia_agent_tool_m2m read/);
});
