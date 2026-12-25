import { test } from "node:test";
import assert from "node:assert/strict";

import { corsRules } from "../../build/checks/cors-rules.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { inScope } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";

/** Assemble a fake client from CORS rule fixtures plus options. */
function makeHttp({
  rules = [],
  foreignRules = [],
  apis = [],
  fail,
  totalCounts,
} = {}) {
  return createFakeSnClient({
    tables: {
      sys_cors_rule: [
        ...inScope(rules, SCOPE, { active: "true" }),
        ...foreignRules.map((row) => ({ active: "true", ...row })),
      ],
      sys_ws_definition: [
        ...inScope(apis, SCOPE),
        ...inScope([{ sys_id: "api-other" }], "x_other_app"),
      ],
    },
    totalCounts,
    fail,
  });
}

/** Wrap a fake client so every `queryWithMeta` call is recorded. */
function tracked(http) {
  const calls = [];
  return {
    http: {
      ...http,
      table(name) {
        const t = http.table(name);
        return {
          get: (id, params) => t.get(id, params),
          query: (params) => t.query(params),
          queryWithMeta: (params) => {
            calls.push({ table: name, params });
            return t.queryWithMeta(params);
          },
        };
      },
    },
    calls,
  };
}

function run(http, extra = {}) {
  return corsRules.run({ instanceUrl: INSTANCE, http, scope: SCOPE, ...extra });
}

function rule(name, domain) {
  return { sys_id: `id-${name}`, name, domain, active: "true" };
}

test("cors-rules is registered in the default suite", () => {
  assert.ok(defaultChecks.includes(corsRules));
  assert.equal(corsRules.name, "cors-rules");
});

test("meta declares rule 2.7, blocker severity, table and verdicts", () => {
  const meta = corsRules.meta;
  assert.equal(meta.rule, "2.7");
  assert.equal(meta.severity, "blocker");
  assert.deepEqual(meta.tables, ["sys_cors_rule", "sys_ws_definition"]);
  for (const v of ["pass", "warn", "fail"]) {
    assert.ok(meta.verdicts[v].length > 0);
  }
  assert.equal(
    RULE_TITLES["2.7"],
    "CORS rules name an exact origin (no wildcard)",
  );
});

test("warns when no scope is set", async () => {
  const result = await corsRules.run({
    instanceUrl: INSTANCE,
    http: makeHttp(),
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /No scope set/);
});

test("reads active in-scope rules and rules on the app's APIs with the card's fields and no limit", async () => {
  const { http, calls } = tracked(
    makeHttp({
      rules: [rule("Partner", "https://a.example.com")],
      apis: [{ sys_id: "api-1" }, { sys_id: "api-2" }],
    }),
  );
  await run(http);
  const reads = calls.filter((c) => c.table === "sys_cors_rule");
  assert.equal(reads.length, 2);
  for (const { params } of reads) {
    assert.match(params.sysparm_query, /\^active=true$/);
    assert.equal(
      params.sysparm_fields,
      "sys_id,name,domain,rest_api,max_age,active",
    );
    assert.equal(params.sysparm_limit, undefined);
  }
  assert.match(reads[0].params.sysparm_query, /x_acme_app/);
  assert.equal(
    reads[1].params.sysparm_query,
    "rest_apiINapi-1,api-2^active=true",
  );
});

test("never dot-walks rest_api, which is a string and not a reference (GA-2)", async () => {
  const { http, calls } = tracked(makeHttp({ apis: [{ sys_id: "api-1" }] }));
  await run(http);
  for (const { params } of calls) {
    assert.doesNotMatch(params.sysparm_query, /rest_api\./);
  }
});

test("reads no rules by API when the app has no REST API (GA-2)", async () => {
  const { http, calls } = tracked(
    makeHttp({
      totalCounts: { sys_ws_definition: 0 },
      rules: [rule("Partner", "https://a.example.com")],
    }),
  );
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.equal(calls.filter((c) => c.table === "sys_cors_rule").length, 1);
});

test("matches the app's REST APIs in batches of 100 (GA-2)", async () => {
  const apis = Array.from({ length: 101 }, (_, i) => ({ sys_id: `api-${i}` }));
  const { http, calls } = tracked(
    makeHttp({
      apis,
      foreignRules: [
        {
          ...rule("Last API", "*"),
          "sys_scope.scope": "global",
          rest_api: "api-100",
        },
      ],
    }),
  );
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /Last API/);
  assert.equal(calls.filter((c) => c.table === "sys_cors_rule").length, 3);
});

for (const rules of [[], [rule("Partner", "a.example.com")]]) {
  test(`hidden REST APIs never clear the gate, ${rules.length} rule(s) visible (GA-2)`, async () => {
    const result = await run(
      makeHttp({
        rules,
        apis: [{ sys_id: "api-1" }],
        totalCounts: { sys_ws_definition: 3 },
      }),
    );
    assert.equal(result.status, "fail", result.message);
    assert.match(result.message, /sys_ws_definition/);
    assert.match(result.message, /security-trimmed/);
  });
}

test("fails a global-scope wildcard rule that points at the app's REST API (ACL-19)", async () => {
  const result = await run(
    makeHttp({
      rules: [rule("Partner", "https://a.example.com")],
      apis: [{ sys_id: "api-1" }],
      foreignRules: [
        {
          ...rule("Global Open", "*"),
          "sys_scope.scope": "global",
          rest_api: "api-1",
        },
        {
          ...rule("Other App", "*"),
          "sys_scope.scope": "global",
          rest_api: "api-other",
        },
      ],
    }),
  );
  assert.equal(result.status, "fail", result.message);
  assert.match(result.message, /Global Open/);
  assert.doesNotMatch(result.message, /Other App/);
});

test("a rule both shipped by the app and on its API is reported once (ACL-19)", async () => {
  const result = await run(
    makeHttp({
      rules: [{ ...rule("Open Door", "*"), rest_api: "api-1" }],
      apis: [{ sys_id: "api-1" }],
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /^1 CORS rule\(s\)/);
  assert.equal(result.findings?.length, 1);
});

for (const domain of [
  "*.co.uk",
  "https://*.github.io",
  "*.com.au",
  "*.herokuapp.com",
]) {
  test(`a wildcard over the public suffix ${domain} fails, not warns (ACL-19)`, async () => {
    const result = await run(makeHttp({ rules: [rule("Shared", domain)] }));
    assert.equal(result.status, "fail", result.message);
  });
}

test("a wildcard over one owner's domain under a public suffix only warns (ACL-19)", async () => {
  const result = await run(makeHttp({ rules: [rule("Acme", "*.acme.co.uk")] }));
  assert.equal(result.status, "warn", result.message);
});

test("passes when every rule names an exact origin", async () => {
  const result = await run(
    makeHttp({
      rules: [
        rule("Partner", "https://app.customer.example.com"),
        rule("Portal", "portal.example.com"),
      ],
      totalCounts: { sys_ws_definition: 0 },
    }),
  );
  assert.equal(result.status, "pass");
  assert.match(result.message, /exact origin \(2 rule\(s\)\)/);
});

test("passes when the instance proves the scope ships no CORS rules", async () => {
  const result = await run(
    makeHttp({
      rules: [],
      totalCounts: { sys_cors_rule: 0, sys_ws_definition: 0 },
    }),
  );
  assert.equal(result.status, "pass");
  assert.match(result.message, /ships no CORS rules/);
});

for (const [label, domain] of [
  ["a bare *", "*"],
  ["a padded *", "  *  "],
  ["an empty domain", ""],
  ["a missing domain", undefined],
  ["*.com", "*.com"],
  ["*com", "*com"],
  ["https://*", "https://*"],
  ["https://*.com/", "https://*.com/"],
]) {
  test(`fails on ${label}`, async () => {
    const rules = [rule("Open Door", domain), rule("Partner", "a.example.com")];
    const result = await run(makeHttp({ rules }));
    assert.equal(result.status, "fail");
    assert.match(
      result.message,
      /^1 CORS rule\(s\) allow a wildcard origin: Open Door\./,
    );
    assert.doesNotMatch(result.message, /Partner/);
  });
}

test("warns on a wildcard sub-domain", async () => {
  const rules = [
    rule("Tenants", "*.example.com"),
    rule("Partner", "https://a.example.com"),
  ];
  const result = await run(makeHttp({ rules }));
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /^1 CORS rule\(s\) use a wildcard sub-domain: Tenants\./,
  );
});

test("a wildcard origin outranks a wildcard sub-domain", async () => {
  const rules = [rule("Tenants", "*.example.com"), rule("Open", "*")];
  const result = await run(makeHttp({ rules }));
  assert.equal(result.status, "fail");
  assert.match(result.message, /Open/);
});

test("falls back to sys_id when a rule has no name", async () => {
  const result = await run(
    makeHttp({ rules: [{ sys_id: "abc123", domain: "*" }] }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /abc123/);
});

test("never echoes the domain value", async () => {
  for (const domain of [
    `*.${SENTINEL}`,
    `https://*.${SENTINEL}.example.com`,
    `https://${SENTINEL}.example.com`,
  ]) {
    const result = await run(makeHttp({ rules: [rule("Rule", domain)] }));
    assert.doesNotMatch(result.message, new RegExp(SENTINEL), domain);
  }
});

test("fails on a security-trimmed zero-row read", async () => {
  const result = await run(
    makeHttp({ rules: [], totalCounts: { sys_cors_rule: 3 } }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /security-trimmed/);
  assert.match(result.message, /\b3\b/);
});

test("a clean-looking but trimmed read fails", async () => {
  const result = await run(
    makeHttp({
      rules: [rule("Partner", "a.example.com")],
      totalCounts: { sys_cors_rule: 4 },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /security-trimmed/);
});

test("a wildcard on a trimmed read fails with the incomplete note", async () => {
  const result = await run(
    makeHttp({ rules: [rule("Open", "*")], totalCounts: { sys_cors_rule: 4 } }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /Open/);
  assert.match(result.message, /may be incomplete/);
});

test("warns on an ambiguous zero-row read", async () => {
  const result = await run(makeHttp({ rules: [] }));
  assert.equal(result.status, "warn");
  assert.match(result.message, /Cannot confirm/);
});

test("reports error when authentication is rejected", async () => {
  const result = await run(makeHttp({ fail: { auth: true } }));
  assert.equal(result.status, "error");
  assert.match(result.message, /authentication failed/i);
});

test("reports error when the instance is unreachable", async () => {
  const result = await run(makeHttp({ fail: { network: true } }));
  assert.equal(result.status, "error");
  assert.match(result.message, /could not reach/i);
});

test("reports error on an HTTP error from the table read", async () => {
  const result = await run(
    makeHttp({ fail: { table: { sys_cors_rule: { http: 500 } } } }),
  );
  assert.equal(result.status, "error");
  assert.match(result.message, /500/);
});

test("one finding per offending rule; a pass carries none", async () => {
  const rules = [
    rule("Open", "*"),
    rule("Tenants", `*.${SENTINEL}.example.com`),
    rule("Partner", "a.example.com"),
  ];
  const result = await run(makeHttp({ rules }));
  assert.equal(result.status, "fail");
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.location.sysId, f.status]),
    [
      ["wildcard-origin", "id-Open", undefined],
      ["wildcard-subdomain", "id-Tenants", "warn"],
    ],
  );
  for (const f of result.findings) {
    assert.equal(f.location.table, "sys_cors_rule");
    assert.doesNotMatch(JSON.stringify(f), new RegExp(SENTINEL));
  }

  const clean = await run(
    makeHttp({
      rules: [rule("Partner", "a.example.com")],
      totalCounts: { sys_ws_definition: 0 },
    }),
  );
  assert.equal(clean.status, "pass");
  assert.equal(clean.findings, undefined);
});

test("a count-less empty read is not hidden by another read with rows", async () => {
  const exact = [rule("Partner", "https://a.example.com")];
  // The app's own rule is visible; the REST API read is empty without a count.
  const noApis = await run(makeHttp({ rules: exact }));
  assert.equal(noApis.status, "warn", noApis.message);
  assert.match(noApis.message, /sys_ws_definition/);
  assert.match(noApis.message, /Cannot confirm/);
  // The APIs are visible; the read of the rules on them is the unproven one.
  const noRules = await run(
    makeHttp({ rules: exact, apis: [{ sys_id: "api-1" }] }),
  );
  assert.equal(noRules.status, "warn", noRules.message);
  assert.match(noRules.message, /sys_cors_rule/);
});
