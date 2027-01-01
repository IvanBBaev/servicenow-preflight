import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatGitLabCodeQuality,
  formatSarif,
  formatSonarIssues,
} from "../../build/api/report.js";
import { summarizeResults } from "../../build/summary.js";
import { logLeftovers } from "../../build/checks/log-leftovers.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope } from "../helpers/seed.js";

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
  return logLeftovers.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

test("log-leftovers is registered with advisory rule 4.3 metadata", () => {
  assert.ok(defaultChecks.some((c) => c.name === "log-leftovers"));
  const { meta } = logLeftovers;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "4.3");
  assert.equal(meta.severity, "advisory");
  assert.equal(typeof RULE_TITLES["4.3"], "string");
  assert.ok(meta.tables.includes("sys_script_client"));
  assert.ok(meta.tables.includes("sys_script"));
  assert.equal(new Set(meta.tables).size, meta.tables.length);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /jslog\(\)/);
  assert.match(meta.remediation, /gs\.info/);
});

test("warns when no scope is set", async () => {
  const result = await logLeftovers.run({
    instanceUrl: INSTANCE,
    http: makeHttp(),
    scope: "  ",
  });
  assert.equal(result.name, "log-leftovers");
  assert.equal(result.status, "warn");
  assert.match(result.message, /No scope set/);
});

test("passes when the scope ships no scripts", async () => {
  const result = await run(makeHttp());
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to scan/);
});

test("passes on clean scripts; commented logs, gs.info and console on the server are fine", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          {
            sys_id: "c1",
            name: "onLoad",
            script:
              "function onLoad() {\n  // console.log(x);\n  /* alert('a')\n  */\n  jslog('ok');\n  showAlert(1);\n  console.error(e);\n}",
          },
        ],
        sys_script: [
          {
            sys_id: "b1",
            name: "BR",
            script: "gs.info('a');\ngs.warn('b');\n// gs.print(y);",
          },
        ],
        sys_ui_action: [
          {
            sys_id: "a1",
            name: "Act",
            // gs.log in the client script is not a server pattern, console.log
            // in the server script is not a client pattern.
            script: "console.log(current);",
            client: "false",
            client_script_v2: "gs.logError(x);",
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

test("warns on client console/alert and server gs.print/gs.log, never echoing the text", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          {
            sys_id: "c1",
            name: "Debug",
            script:
              "var a = 1;\nconsole.log('secretToken', a);\nconsole.debug (a);\nconsole.dir(a);",
          },
        ],
        sys_ui_policy: [
          {
            sys_id: "p1",
            short_description: "Policy Alert",
            script_true: "alert ('hello world');",
            script_false: "",
          },
        ],
        sys_ui_action: [
          {
            sys_id: "a1",
            name: "Btn",
            script: "x();\ngs.log('payload here');",
            client: "false",
            client_script_v2: "window.alert('x');",
          },
        ],
        sysauto_script: [
          { sys_id: "j1", name: "Nightly", script: "gs.print ( 'done' );" },
        ],
      },
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /^7 log leftover\(s\) in 4 artifact\(s\): /);
  assert.match(result.message, /Debug \(script:2, console\)/);
  assert.match(result.message, /Debug \(script:3, console\)/);
  assert.match(result.message, /Debug \(script:4, console\)/);
  assert.match(result.message, /Policy Alert \(script_true:1, alert\)/);
  assert.match(result.message, /Btn \(client_script_v2:1, alert\)/);
  assert.match(result.message, /Btn \(script:2, gs-log\)/);
  assert.match(result.message, /Nightly \(script:1, gs-log\)/);
  assert.match(result.message, /Use jslog\(\) on the client/);
  assert.doesNotMatch(result.message, /secretToken|hello world|payload|done/);
});

test("caps merged client and server hits at 500 with an '… and N more' suffix", async () => {
  const lines = (n, text) => Array.from({ length: n }, () => text).join("\n");
  const result = await run(
    makeHttp({
      tables: {
        sys_ui_script: [
          { sys_id: "u1", name: "Lib", script: lines(400, "console.log(a);") },
        ],
        sys_script_include: [
          { sys_id: "i1", name: "Inc", script: lines(150, "gs.log(a);") },
        ],
      },
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /^550 log leftover\(s\) in 2 artifact\(s\)/);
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
          { sys_id: "c1", name: "Dbg", script: "console.log(x)" },
        ],
      },
      totalCounts: { sys_script: 9 },
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(
    withHit.message,
    /sys_script\.script was security-trimmed.*Found so far: 1 log leftover\(s\) in 1 artifact\(s\): Dbg \(script:1, console\)/,
  );
});

test("issue reports separate client and server log advice from a failed read", async () => {
  const tables = {
    sys_script_client: [
      {
        sys_id: "c1",
        name: "Client",
        script: "console.log('PRIVATE_MARKER');\nalert(1);",
      },
    ],
    sys_script: [{ sys_id: "b1", name: "Rule", script: "gs.print(1);" }],
  };
  const complete = await run(makeHttp({ tables }));
  const partial = await run(
    makeHttp({ tables, totalCounts: { sys_script: 2 } }),
  );
  assert.equal(complete.status, "warn");
  assert.equal(partial.status, "fail");
  assert.doesNotMatch(complete.findings[0].message, /security-trimmed/i);
  assert.match(
    partial.findings[0].message,
    /Security-trimmed read of sys_script/,
  );
  assert.deepEqual(
    partial.findings.map((f) => f.id),
    complete.findings.map((f) => f.id),
  );
  assert.ok(partial.findings.every((f) => f.status === "warn"));
  const report = summarizeResults([partial]);
  const gitlab = JSON.parse(formatGitLabCodeQuality(report));
  const sonar = JSON.parse(formatSonarIssues(report)).issues;
  const sarif = JSON.parse(formatSarif(report)).runs[0].results;
  assert.deepEqual(
    gitlab.map((f) => f.severity),
    ["minor", "minor", "minor", "blocker"],
  );
  assert.deepEqual(
    sonar.map((f) => f.ruleId),
    [
      "log-leftovers.warn",
      "log-leftovers.warn",
      "log-leftovers.warn",
      "log-leftovers.fail",
    ],
  );
  assert.deepEqual(
    sarif.map((f) => f.level),
    ["warning", "warning", "warning", "error"],
  );
  for (const messages of [
    gitlab.map((f) => f.description),
    sonar.map((f) => f.primaryLocation.message),
    sarif.map((f) => f.message.text),
  ]) {
    assert.match(messages[0], /jslog\(\)/);
    assert.match(messages[1], /Remove the debug alert/);
    assert.match(messages[2], /gs\.info/);
    assert.match(messages[3], /sys_script\.script was security-trimmed/);
    assert.doesNotMatch(messages.join(" "), /PRIVATE_MARKER/);
  }
  const strict = JSON.parse(
    formatGitLabCodeQuality(report, undefined, { failOn: "warn" }),
  );
  assert.equal(strict.length, 4);
  assert.ok(strict.every((issue) => issue.severity === "blocker"));
  assert.match(strict[3].description, /Grant the account read access/);
});

test("a server log warning keeps incomplete client reads before long names", async () => {
  const tables = {
    sys_script_client: [{ sys_id: "c1", name: "Hidden script" }],
    sys_script: [
      { sys_id: "b1", name: "L".repeat(1100), script: "gs.log(1);" },
    ],
  };
  const result = await run(
    makeHttp({ tables, totalCounts: { sys_ui_script: null } }),
  );
  const report = summarizeResults([result]);
  const issues = JSON.parse(formatGitLabCodeQuality(report));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, "minor");
  assert.match(issues[0].description, /gs\.info/);
  assert.match(issues[0].description, /no pre-trim count for sys_ui_script/);
  assert.match(issues[0].description, /not fully scanned/);
  assert.doesNotMatch(issues[0].description, /security-trimmed/i);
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
        sys_script: [{ sys_id: "b1", name: "BR", script: "gs.print(1);" }],
      },
      totalCounts: { sys_ui_script: null },
    }),
  );
  assert.equal(withHit.status, "warn");
  assert.match(withHit.message, /BR \(script:1, gs-log\)/);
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
      sys_script_client: [
        {
          sys_id: "r1",
          name: "Two Hits",
          script: "console.log(a);\nb();\nalert(1);",
        },
      ],
    },
  });
  const result = await run(http);
  assert.equal(result.status, "warn", result.message);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["pattern:console", "pattern:alert"],
  );
  assert.deepEqual(
    result.findings.map((f) => f.location.line),
    [1, 3],
  );
  for (const f of result.findings) {
    assert.equal(f.location.table, "sys_script_client");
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

test("console.log( inside a string literal is not a finding (F-C-1)", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          {
            sys_id: "c1",
            name: "Help",
            script: 'var tip = "Remove console.log( calls";',
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("catches more console methods and bracket or spaced access (DEL-15)", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script_client: [
          {
            sys_id: "c1",
            name: "Noisy",
            script:
              "console.warn('a');\nconsole.info(a);\nconsole[\"log\"](a);\nconsole.error(e);",
          },
        ],
        sysauto_script: [
          {
            sys_id: "j1",
            name: "Job",
            script:
              "gs[\"log\"]('x');\ngs .log('y');\nvar s = 'gs.log(z)';\nvar t = 'gs[\"log\"](z)';",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(
    result.findings.map((f) => [
      f.location.recordName,
      f.location.line,
      f.kind,
    ]),
    [
      ["Noisy", 1, "pattern:console"],
      ["Noisy", 2, "pattern:console"],
      ["Noisy", 3, "pattern:console"],
      ["Job", 1, "pattern:gs-log"],
      ["Job", 2, "pattern:gs-log"],
    ],
  );
});

test("gs.log in a client=true UI action script is not a server leftover (RR-22)", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_ui_action: [
          {
            sys_id: "a1",
            name: "Client Btn",
            client: "true",
            script: "gs.log('x');\nconsole.log(y);",
            client_script_v2: "",
          },
          {
            sys_id: "a2",
            name: "Server Btn",
            client: "false",
            script: "current.update();",
            client_script_v2: "",
          },
        ],
      },
      // The server read skips the client=true row; a per-table count would
      // read as trimming.
      totalCounts: { sys_ui_action: null },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /^1 log leftover\(s\) in 1 artifact\(s\): /);
  assert.match(result.message, /Client Btn \(script:2, console\)/);
  assert.doesNotMatch(result.message, /gs-log/);
});
