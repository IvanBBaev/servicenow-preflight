import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SERVER_FAMILY_PATTERNS,
  deprecatedApis,
  deprecatedApisCheck,
} from "../../build/checks/deprecated-apis.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope, tracked } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";

const TABLES = [
  "sys_script",
  "sys_script_include",
  "sys_ui_action",
  "sysauto_script",
  "sys_ws_operation",
  "sys_transform_map",
  "sys_transform_script",
  "sys_script_client",
  "sys_ui_script",
  "sys_ui_policy",
  "sp_widget",
  "sys_script_fix",
  "sysevent_script_action",
  "sysevent_in_email_action",
  "sys_ui_page",
];

/** Fake client; each table's pre-trim count defaults to its seeded rows (`null` omits it). */
function makeHttp({ tables = {}, totalCounts = {}, fail } = {}) {
  const counts = {};
  for (const t of TABLES) {
    const override = totalCounts[t];
    if (override === null) continue;
    counts[t] = override ?? tables[t]?.length ?? 0;
  }
  return createFakeSnClient({
    tables: tablesInScope(tables, SCOPE, { active: "true" }),
    totalCounts: counts,
    fail,
  });
}

function run(http, extra = {}) {
  return deprecatedApis.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

test("deprecated-apis is registered with blocker metadata and rule 4.7", () => {
  assert.ok(defaultChecks.some((c) => c.name === "deprecated-apis"));
  const { meta } = deprecatedApis;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "4.7");
  assert.equal(meta.severity, "blocker");
  assert.ok(meta.tables.includes("sys_script_include"));
  assert.ok(meta.tables.includes("sys_ui_script"));
  assert.equal(new Set(meta.tables).size, meta.tables.length);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /g_user\.hasRole/);
});

test("warns when no scope is set", async () => {
  const result = await deprecatedApis.run({
    instanceUrl: INSTANCE,
    http: makeHttp(),
  });
  assert.equal(result.name, "deprecated-apis");
  assert.equal(result.status, "warn");
  assert.match(result.message, /No scope set/);
});

test("passes when the scope ships no scripts", async () => {
  const result = await run(makeHttp());
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to scan/);
});

test("passes on modern code; async forms, comments and server gs.hasRole are fine", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          {
            sys_id: "c1",
            name: "onChange",
            script:
              "function onChange() {\n  // ga.getXMLWait();\n  /* g_form.getReference('caller')\n  */\n  ga.getXMLAnswer(cb);\n  g_form.getReference('caller_id', function (u) {});\n  g_user.hasRole('admin');\n}",
          },
        ],
        sys_script_include: [
          {
            sys_id: "i1",
            name: "Util",
            script:
              "if (gs.hasRole('admin')) {}\nvar myPackages = 1;\n// Packages.java.lang.System;",
          },
        ],
        sys_ui_action: [
          {
            sys_id: "a1",
            name: "Act",
            // Packages. on the client is not a server pattern; getXMLWait on
            // the server is not a client pattern.
            script: "ga.getXMLWait();",
            client: "false",
            client_script_v2: "Packages.foo;",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass", result.message);
  // sys_ui_action is read once per side, so it counts in both scans.
  assert.match(
    result.message,
    /across 4 script artifact\(s\) in scope "x_acme_app"/,
  );
});

test("warns on client-only synchronous and server-only calls", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          {
            sys_id: "c1",
            name: "Sync",
            script:
              "var ga = new GlideAjax('x');\nga.getXMLWait ();\nvar u = g_form.getReference('caller_id');\nif (gs.hasRole('itil_secret')) {}",
          },
        ],
        sys_ui_policy: [
          {
            sys_id: "p1",
            short_description: "Policy Ref",
            script_true: "",
            script_false: "x();\ng_form.getReference ( 'assigned_to' ) ;",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /^4 deprecated API call\(s\) in 2 artifact\(s\): /,
  );
  assert.doesNotMatch(result.message, /Packages\.\* \(not available/);
  assert.match(result.message, /Sync \(script:2, xml-wait\)/);
  assert.match(result.message, /Sync \(script:3, get-reference-sync\)/);
  assert.match(result.message, /Sync \(script:4, g-user-roles-sync\)/);
  assert.match(
    result.message,
    /Policy Ref \(script_false:2, get-reference-sync\)/,
  );
  assert.doesNotMatch(result.message, /caller_id|itil_secret|assigned_to/);
});

test("fails on a server Packages call, listing it before the client warnings", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          { sys_id: "c1", name: "Sync", script: "ga.getXMLWait();" },
        ],
        sys_script: [
          {
            sys_id: "b1",
            name: "Java BR",
            script: "var a = 1;\nvar f = new Packages.java.io.File('/etc/x');",
          },
        ],
        sys_ws_operation: [
          {
            sys_id: "w1",
            name: "GET items",
            operation_script: "Packages.com.glide.util.Log.info('m');",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^3 deprecated API call\(s\) in 3 artifact\(s\), 2 of them Packages\.\* \(not available in scoped apps\): Java BR \(script:2, packages\), GET items \(operation_script:1, packages\), Sync \(script:1, xml-wait\)\. /,
  );
  assert.doesNotMatch(result.message, /java\.io|\/etc\/x|Log\.info/);
});

test("caps merged hits at 500 with an '… and N more' suffix and keeps the fail", async () => {
  const lines = (n, text) => Array.from({ length: n }, () => text).join("\n");
  const result = await run(
    makeHttp({
      tables: {
        sys_script_include: [
          { sys_id: "i1", name: "Inc", script: lines(450, "Packages.x();") },
        ],
        sys_ui_script: [
          { sys_id: "u1", name: "Lib", script: lines(100, "ga.getXMLWait();") },
        ],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^550 deprecated API call\(s\) in 2 artifact\(s\), 450 of them Packages/,
  );
  assert.match(result.message, /… and 50 more/);
});

test("fails closed on a security-trimmed read, with or without findings", async () => {
  const bare = await run(makeHttp({ totalCounts: { sys_ui_policy: 2 } }));
  assert.equal(bare.status, "fail");
  assert.match(bare.message, /^Cannot fully scan/);
  assert.match(
    bare.message,
    /sys_ui_policy\.script_true\/script_false was security-trimmed/,
  );
  assert.doesNotMatch(bare.message, /Found so far/);

  const withHit = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          { sys_id: "c1", name: "Sync", script: "ga.getXMLWait();" },
        ],
      },
      totalCounts: { sys_script: 9 },
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(
    withHit.message,
    /sys_script\.script was security-trimmed.*Found so far: 1 deprecated API call\(s\) in 1 artifact\(s\): Sync \(script:1, xml-wait\)/,
  );
});

test("warns when a zero-row read is ambiguous, with or without findings", async () => {
  const bare = await run(
    makeHttp({ totalCounts: { sys_transform_script: null } }),
  );
  assert.equal(bare.status, "warn");
  assert.match(
    bare.message,
    /could not be confirmed.*sys_transform_script\.script/,
  );

  const withHit = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          { sys_id: "c1", name: "Sync", script: "ga.getXMLWait();" },
        ],
      },
      totalCounts: { sys_ui_script: null },
    }),
  );
  assert.equal(withHit.status, "warn");
  assert.match(withHit.message, /Sync \(script:1, xml-wait\)/);
  assert.match(withHit.message, /Not confirmed: .*sys_ui_script\.script/);
});

test("maps auth, network and HTTP errors", async () => {
  const auth = await run(makeHttp({ fail: { auth: true } }));
  assert.equal(auth.status, "error");
  assert.match(auth.message, /Authentication failed/);

  const network = await run(
    makeHttp({ fail: { table: { sys_ui_script: { network: true } } } }),
  );
  assert.equal(network.status, "error");
  assert.match(network.message, /Could not reach/);

  const http = await run(
    makeHttp({ fail: { table: { sys_ws_operation: { http: 500 } } } }),
  );
  assert.equal(http.status, "error");
  assert.match(http.message, /HTTP 500/);
});

test("emits one finding per hit with distinct ids and lines (F-R-2)", async () => {
  const http = makeHttp({
    tables: {
      sys_script: [
        {
          sys_id: "r1",
          name: "Two Hits",
          script:
            "var x = Packages.java.lang.String;\nvar y = Packages.java.io.File;",
        },
      ],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "fail", result.message);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["pattern:packages", "pattern:packages"],
  );
  assert.deepEqual(
    result.findings.map((f) => f.location.line),
    [1, 2],
  );
  for (const f of result.findings) {
    assert.equal(f.location.table, "sys_script");
    assert.equal(f.location.sysId, "r1");
    assert.equal(f.location.recordName, "Two Hits");
    assert.match(f.id, /^f1:[0-9a-f]{16}$/);
  }
  assert.notEqual(result.findings[0].id, result.findings[1].id);
  assert.equal(result.findingsTruncated, undefined);
  // The row message is unchanged: findings ride alongside it.
  assert.doesNotMatch(result.message, /pattern:/);
});

test("a clean scan carries no findings (F-R-2)", async () => {
  const result = await run(makeHttp());
  assert.equal(result.status, "pass");
  assert.equal(result.findings, undefined);
});

test("Packages. and getXMLWait( inside string literals are not findings (F-C-1)", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script: [
          {
            sys_id: "b1",
            name: "Doc",
            script: "var note = 'Packages.java is gone';",
          },
        ],
        sys_script_client: [
          {
            sys_id: "c1",
            name: "Doc",
            script: 'var hint = "avoid ga.getXMLWait()";',
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("warns instead of passing when a script field is not returned (RR-67)", async () => {
  const result = await run(
    makeHttp({
      tables: { sys_script_include: [{ sys_id: "i1", name: "Util" }] },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /Not confirmed: script not fully scanned in Util \(sys_script_include\.script: not returned\)/,
  );
});

test("bracket access to Packages is a server Packages call (DEL-15)", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script: [
          {
            sys_id: "b1",
            name: "Java BR",
            script: "var s = new Packages['java'].lang.String('x');",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "fail", result.message);
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["pattern:packages"],
  );
});

// F-C-20: findings keyed to the instance's release family.

const SENTINEL = "SENTINEL_9f3a";

/**
 * A fake whose sys_properties holds `glide.buildname` (`undefined` seeds no
 * row; `propsCount` overrides its pre-trim count, `null` omits it).
 */
function familyHttp({ buildName, propsCount, tables = {}, fail } = {}) {
  const props =
    buildName === undefined
      ? []
      : [{ sys_id: "p1", name: "glide.buildname", value: buildName }];
  const counts = {};
  for (const t of TABLES) counts[t] = tables[t]?.length ?? 0;
  if (propsCount !== null) counts.sys_properties = propsCount ?? props.length;
  return createFakeSnClient({
    tables: {
      ...tablesInScope(tables, SCOPE, { active: "true" }),
      sys_properties: props,
    },
    totalCounts: counts,
    fail,
  });
}

/** One in-scope Script Include whose body is `script`. */
function include(script, name = "Crypto") {
  return { sys_script_include: [{ sys_id: "i1", name, script }] };
}

async function runFamily(opts, check = deprecatedApis) {
  const result = await check.run({
    instanceUrl: INSTANCE,
    http: familyHttp(opts),
    scope: SCOPE,
  });
  assert.equal(result.name, "deprecated-apis");
  assert.ok(!result.message.includes(SENTINEL), result.message);
  return result;
}

const REMOVED = `var e = current.u_attrs; if (e instanceof GlideElementDynamicAttribute) { gs.info("${SENTINEL}"); }`;
const DEPRECATED = `var enc = new GlideEncrypter();\nvar v = enc.decrypt(current.u_${SENTINEL});`;

test("every family-keyed entry names a known family and a distinct id", () => {
  const ids = SERVER_FAMILY_PATTERNS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of SERVER_FAMILY_PATTERNS) {
    assert.ok(p.deprecatedIn || p.removedIn, p.id);
  }
  assert.ok(deprecatedApis.meta.tables.includes("sys_properties"));
});

test("reads the release family through the shared build reader", async () => {
  const { http, calls } = tracked(familyHttp({ buildName: "Australia" }));
  await deprecatedApis.run({ instanceUrl: INSTANCE, http, scope: SCOPE });
  const props = calls.filter((c) => c.table === "sys_properties");
  assert.equal(props.length, 1);
  assert.equal(
    props[0].params.sysparm_query,
    "nameINglide.buildname,glide.war",
  );
  assert.equal(props[0].params.sysparm_fields, "name,value");
});

test("an API removed in the running family fails", async () => {
  const result = await runFamily({
    buildName: "Australia",
    tables: include(REMOVED),
  });
  assert.equal(result.status, "fail", result.message);
  assert.match(
    result.message,
    /^1 deprecated API call\(s\) in 1 artifact\(s\), 1 of them removed in the instance's release family: Crypto \(script:1, glide-element-dynamic-attribute@Australia\)\./,
  );
  assert.match(
    result.message,
    /Release notes: glide-element-dynamic-attribute removed in Australia \(the instance runs Australia\)\./,
  );
  assert.equal(
    result.findings[0].kind,
    "pattern:glide-element-dynamic-attribute@Australia",
  );
  const later = await runFamily({
    buildName: "Brazil Patch 1",
    tables: include(REMOVED),
  });
  assert.equal(later.status, "fail");
});

test("an API deprecated in or before the running family warns", async () => {
  for (const buildName of ["Zurich", "Australia", "Brazil"]) {
    const result = await runFamily({ buildName, tables: include(DEPRECATED) });
    assert.equal(result.status, "warn", result.message);
    assert.match(result.message, /Crypto \(script:1, glide-encrypter@Zurich\)/);
    assert.match(result.message, /glide-encrypter deprecated in Zurich/);
    assert.doesNotMatch(result.message, /of them removed/);
  }
});

test("an API removed in the next family warns", async () => {
  const result = await runFamily({
    buildName: "Zurich",
    tables: include(REMOVED),
  });
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /glide-element-dynamic-attribute removed in Australia, the release after Zurich/,
  );
});

test("family-keyed patterns not yet due are not reported", async () => {
  const result = await runFamily({
    buildName: "Xanadu",
    tables: include(`${REMOVED}\n${DEPRECATED}`),
  });
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /^No Packages\.\* calls in server scripts/);

  const relationship = "DiscoveryFunctions.findOrCreateRelationshipType(t);";
  const before = await runFamily({
    buildName: "Yokohama",
    tables: include(relationship),
  });
  assert.equal(before.status, "pass", before.message);
  // Deprecated from Zurich Patch 10 and an Australia patch on, not only Brazil.
  for (const buildName of ["Zurich", "Australia", "Brazil"]) {
    const at = await runFamily({ buildName, tables: include(relationship) });
    assert.equal(at.status, "warn", at.message);
    assert.match(at.message, /find-or-create-relationship-type@Zurich/);
  }
});

test("comments, strings and longer names do not match", async () => {
  const result = await runFamily({
    buildName: "Brazil",
    tables: include(
      '// new GlideEncrypter()\nvar s = "GlideElementDynamicAttribute";\nvar st = new GlideElementDynamicAttributeStore();\nfindCIRelationshipType(t);',
    ),
  });
  assert.equal(result.status, "pass", result.message);
});

test("without a build property the family patterns only warn", async () => {
  for (const opts of [{}, { propsCount: null }, { buildName: "Nowhere" }]) {
    const result = await runFamily({ ...opts, tables: include(REMOVED) });
    assert.equal(result.status, "warn", result.message);
    assert.match(result.message, /glide-element-dynamic-attribute@Australia/);
    assert.match(
      result.message,
      /release family unknown: .*so these only warn/,
    );
  }
});

test("a trimmed or failed property read warns without blocking the scan verdicts", async () => {
  const trimmed = await runFamily({
    propsCount: 2,
    tables: include(REMOVED),
  });
  assert.equal(trimmed.status, "warn", trimmed.message);
  assert.match(
    trimmed.message,
    /release family unknown: the sys_properties read was security-trimmed/,
  );

  const packages = await runFamily({
    propsCount: 2,
    tables: include(`${REMOVED}\nPackages.java.lang.System.exit(0);`),
  });
  assert.equal(packages.status, "fail", packages.message);
  assert.match(packages.message, /1 of them Packages\.\*/);

  const clean = await runFamily({
    propsCount: 2,
    tables: include("var x = 1;"),
  });
  assert.equal(clean.status, "pass", clean.message);

  const failed = await runFamily({
    buildName: "Australia",
    fail: { table: { sys_properties: { network: true } } },
    tables: include(REMOVED),
  });
  assert.equal(failed.status, "warn", failed.message);
  assert.match(failed.message, /the sys_properties read failed/);
});

test("injected client patterns are judged against the family too", async () => {
  const check = deprecatedApisCheck({
    client: [
      { id: "old-client", regex: /\boldClient\(/, removedIn: "Yokohama" },
      { id: "soon-client", regex: /\bsoonClient\(/, deprecatedIn: "Brazil" },
    ],
  });
  const tables = {
    sys_ui_script: [
      { sys_id: "u1", name: "Lib", script: "oldClient();\nsoonClient();" },
    ],
  };
  const zurich = await runFamily({ buildName: "Zurich", tables }, check);
  assert.equal(zurich.status, "fail", zurich.message);
  assert.match(zurich.message, /Lib \(script:1, old-client@Yokohama\)/);
  assert.doesNotMatch(zurich.message, /soon-client/);
  const brazil = await runFamily({ buildName: "Brazil", tables }, check);
  assert.match(brazil.message, /soon-client@Brazil/);
  // The registered patterns are not part of an injected check.
  const none = await runFamily(
    { buildName: "Brazil", tables: include(DEPRECATED) },
    check,
  );
  assert.equal(none.status, "pass", none.message);
});

test("a family-keyed pattern naming an unknown family is rejected", () => {
  assert.throws(
    () =>
      deprecatedApisCheck({
        server: [{ id: "x", regex: /x/, removedIn: "Atlantis" }],
      }),
    /unknown release family/,
  );
});

test("dropped hits past the cap keep their family verdict", async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    sys_id: `i${i}`,
    name: `Enc${i}`,
    script: "var e = new GlideEncrypter();",
  }));
  const warn = await runFamily({
    buildName: "Australia",
    tables: { sys_script_include: many },
  });
  assert.equal(warn.status, "warn", warn.message);
  const removed = Array.from({ length: 60 }, (_, i) => ({
    sys_id: `r${i}`,
    name: `Dyn${i}`,
    script: i < 55 ? "var e = new GlideEncrypter();" : REMOVED,
  }));
  const fail = await runFamily({
    buildName: "Australia",
    tables: { sys_script_include: removed },
  });
  assert.equal(fail.status, "fail", fail.message);
  assert.match(fail.message, /5 of them removed/);
});

test("a call split over lines is still found, on its first line", async () => {
  const server = await runFamily({
    buildName: "Brazil",
    tables: include(
      "var a = 1;\nvar s = Packages\n  .java.lang.System;\nrel.findOrCreateRelationshipType\n  ('x');",
    ),
  });
  assert.equal(server.status, "fail", server.message);
  assert.deepEqual(
    server.findings.map((f) => [f.kind, f.location.line]),
    [
      ["pattern:packages", 2],
      ["pattern:find-or-create-relationship-type@Zurich", 4],
    ],
  );

  const client = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          {
            sys_id: "c1",
            name: "Sync",
            script:
              "var u = g_form.getReference(\n  'caller_id'\n);\nga.getXMLWait\n();\ngs\n  .hasRole('x');\ng_form.getReference(\n  'caller_id',\n  function (r) { use(r); }\n);",
          },
        ],
      },
    }),
  );
  assert.equal(client.status, "warn", client.message);
  assert.deepEqual(
    client.findings.map((f) => [f.kind, f.location.line]).sort(),
    [
      ["pattern:g-user-roles-sync", 6],
      ["pattern:get-reference-sync", 1],
      ["pattern:xml-wait", 4],
    ],
  );
});

test("getReference is judged on its own arguments, not on a nested call's", async () => {
  const scan = (script) =>
    run(
      makeHttp({
        tables: { sys_script_client: [{ sys_id: "c1", name: "Ref", script }] },
      }),
    );
  for (const script of [
    "g_form.getReference(fieldName(), onRef);",
    "g_form.getReference(names[0], function (r) { use(r.name, 1); });",
  ]) {
    const result = await scan(script);
    assert.equal(result.status, "pass", `${script}: ${result.message}`);
  }
  for (const script of [
    "var r = g_form.getReference(pick('a', 'b'));",
    "var r = g_form.getReference(fieldName());",
  ]) {
    const result = await scan(script);
    assert.equal(result.status, "warn", `${script}: ${result.message}`);
  }
});

test("a Packages property of another object is not the Java bridge", async () => {
  const property = await runFamily({
    buildName: "Zurich",
    tables: include("var n = body.Packages.length;\nuse(body.Packages[0]);"),
  });
  assert.equal(property.status, "pass", property.message);
  for (const script of [
    "global.Packages.java.lang.System.gc();",
    "x = a.b + Packages.java.lang.Math.PI;",
  ]) {
    const result = await runFamily({
      buildName: "Zurich",
      tables: include(script),
    });
    assert.equal(result.status, "fail", `${script}: ${result.message}`);
  }
});

test("in a failing row, the findings that only warn say so", async () => {
  const tables = {
    ...include("Packages.java.x();\nnew GlideEncrypter();"),
    sys_script_client: [
      { sys_id: "c1", name: "Sync", script: "ga.getXMLWait();" },
    ],
  };
  const result = await runFamily({ buildName: "Zurich", tables });
  assert.equal(result.status, "fail", result.message);
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status ?? result.status]),
    [
      ["pattern:packages", "fail"],
      ["pattern:glide-encrypter@Zurich", "warn"],
      ["pattern:xml-wait", "warn"],
    ],
  );
});
