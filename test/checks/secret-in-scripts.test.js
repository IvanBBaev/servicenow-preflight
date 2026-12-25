import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SECRET_PATTERNS,
  secretInScripts,
} from "../../build/checks/secret-in-scripts.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";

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
const NO_ACTIVE = ["sp_widget", "sys_script_fix", "sys_ui_page"];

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
  return secretInScripts.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

/** Run the check over one Script Include holding `script`. */
function runScript(script) {
  return run(
    makeHttp({
      tables: { sys_script_include: [{ sys_id: "i1", name: "Util", script }] },
    }),
  );
}

// Token-shaped fixtures are assembled at run time so the source file itself
// never carries a literal that a secret scanner would flag.
const AWS_KEY = "AKIA" + "ABCDEFGHIJKLMNOP";
const GITHUB_TOKEN = "ghp_" + "a".repeat(36);
const SLACK_TOKEN = "xoxb-" + "1234567890-abc";
const PEM = "-----BEGIN RSA " + "PRIVATE KEY-----";
const JWT = "eyJ" + "hbGciOiJIUzI1" + "." + "eyJzdWIiOiIx" + ".sig";
const GITHUB_PAT = "github_" + "pat_" + "A1".repeat(15);
const GITLAB_TOKEN = "glpat" + "-" + "x".repeat(20);
const SLACK_APP_TOKEN = "xapp" + "-1-" + "A0123456789";
const GOOGLE_KEY = "AI" + "za" + "b".repeat(35);
const STRIPE_KEY = "sk_" + "live_" + "c".repeat(24);
const AZURE_KEY = "Account" + "Key=" + "d".repeat(30) + "==";
const ALL_SECRETS = [
  SENTINEL,
  AWS_KEY,
  GITHUB_TOKEN,
  SLACK_TOKEN,
  PEM,
  JWT,
  GITHUB_PAT,
  GITLAB_TOKEN,
  SLACK_APP_TOKEN,
  GOOGLE_KEY,
  STRIPE_KEY,
  AZURE_KEY,
];

/** No matched text in the message or any finding message. */
function assertNoEcho(result) {
  for (const text of [
    result.message,
    ...(result.findings ?? []).map((f) => f.message),
  ]) {
    for (const secret of ALL_SECRETS) assert.ok(!text.includes(secret), text);
  }
}

test("secret-in-scripts is registered with blocker metadata and rule 1.7", () => {
  assert.ok(defaultChecks.some((c) => c.name === "secret-in-scripts"));
  const { meta } = secretInScripts;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "1.7");
  assert.ok(RULE_TITLES["1.7"]);
  assert.equal(meta.severity, "blocker");
  for (const t of TABLES) assert.ok(meta.tables.includes(t), t);
  assert.equal(new Set(meta.tables).size, meta.tables.length);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /Connection & Credential/);
  assert.deepEqual(
    SECRET_PATTERNS.map((p) => p.id),
    [
      "key-assign",
      "key-assign",
      "quoted-key-assign",
      "quoted-key-assign",
      "secret-setter",
      "known-token-shape",
      "known-token-shape",
      "basic-auth-header",
      "auth-header-value",
    ],
  );
});

test("warns when no scope is set", async () => {
  const result = await secretInScripts.run({
    instanceUrl: INSTANCE,
    http: makeHttp(),
  });
  assert.equal(result.name, "secret-in-scripts");
  assert.equal(result.status, "warn");
  assert.match(result.message, /No scope set/);
});

test("passes when the scope ships no scripts", async () => {
  const result = await run(makeHttp());
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to scan/);
  assert.equal(result.findings, undefined);
});

test("reads every source with the scope filter, active and inactive rows, and no limit (RR-24)", async () => {
  const { http, calls } = tracked(makeHttp());
  await run(http);
  const tables = calls.map((r) => r.table);
  for (const t of TABLES) assert.ok(tables.includes(t), t);
  for (const r of calls.filter((x) => TABLES.includes(x.table))) {
    assert.doesNotMatch(r.params.sysparm_query, /active/);
    assert.equal(r.params.sysparm_limit, undefined);
    // A table without an `active` column is never asked for it.
    if (NO_ACTIVE.includes(r.table)) {
      assert.doesNotMatch(r.params.sysparm_fields, /active/);
    } else {
      assert.match(r.params.sysparm_fields, /^sys_id,.*,active$/);
    }
  }
  const ui = calls.find((r) => r.table === "sys_ui_action");
  assert.equal(
    ui.params.sysparm_fields,
    "sys_id,name,script,client_script_v2,active",
  );
});

for (const [label, script] of [
  ['password = ""', 'var password = "";'],
  ["password = gs.getProperty(...)", "var password = gs.getProperty('x.pw');"],
  ["var tokenCount = 1", "var tokenCount = 1;"],
  ['"token=" + x in a URL builder', 'var url = base + "?token=" + x;'],
  ["a template built only from expressions", "var token = `${a}${b}`;"],
  ["a comparison", 'if (password == "abc") {}'],
  ["setBasicAuth with variables", "r.setBasicAuth(user, pass);"],
  [
    "setBasicAuth with a literal user and a property password (RR-24)",
    'r.setBasicAuth("svc", gs.getProperty("x"));',
  ],
  [
    "setBasicAuth with property arguments (RR-24)",
    'r.setBasicAuth(gs.getProperty("u"), gs.getProperty("p"));',
  ],
  ["setBasicAuth with an empty password (RR-24)", 'r.setBasicAuth("svc", "");'],
  ["a token shape outside a literal", `var ${AWS_KEY} = 1;`],
  [
    "a comment that names a secret without a literal (RR-24)",
    "// the password comes from the credential alias",
  ],
  ["a comment with an empty secret literal (RR-24)", '// var token = "";'],
  [
    "a setValue of a secret field from a variable (RR-24)",
    "gr.setValue('password', pw);",
  ],
  ["a setValue of a plain field (RR-24)", 'gr.setValue("name", "x");'],
  [
    "a setValue call quoted inside a string (RR-24)",
    `var s = "gr.setValue('password', 'x')";`,
  ],
  [
    "prose about Basic authentication",
    'var m = "Basic authentication required";',
  ],
  ["a Basic prefix concatenated with a variable", 'var h = "Basic " + enc;'],
  ["a quoted key with an empty value", 'var cfg = {"password": ""};'],
  [
    "a quoted key with an expression template",
    'var cfg = { "token": `${x}` };',
  ],
  [
    "a quoted key that only starts with a secret name",
    'var cfg = {"tokenUrl": "https://x"};',
  ],
  [
    "an identifier that only starts with a secret name",
    'var credentialAlias = "x_acme.alias";',
  ],
]) {
  test(`passes on ${label}`, async () => {
    const result = await runScript(script);
    assert.equal(result.status, "pass", result.message);
    assert.match(
      result.message,
      /No hard-coded secret pattern in any in-scope script/,
    );
    assert.equal(result.findings, undefined);
  });
}

for (const [id, script] of [
  ["key-assign", `var password = "${SENTINEL}";`],
  ["key-assign", `var cfg = { api_key: '${SENTINEL}' };`],
  ["key-assign", `client_secret = \`${SENTINEL}\`;`],
  ["key-assign", `var Token = " ${SENTINEL}";`],
  ["key-assign", `var db_password = "${SENTINEL}";`],
  ["key-assign", `var apiToken = "${SENTINEL}";`],
  ["key-assign", `this.clientSecret = '${SENTINEL}';`],
  ["key-assign", `var password2 = "${SENTINEL}";`],
  ["quoted-key-assign", `var cfg = {"password": "${SENTINEL}"};`],
  ["quoted-key-assign", `cfg['api_key'] = '${SENTINEL}';`],
  ["quoted-key-assign", `var o = { "db.password" : \`${SENTINEL}\` };`],
  ["known-token-shape", `var k = "${AWS_KEY}";`],
  ["known-token-shape", `var k = '${GITHUB_TOKEN}';`],
  ["known-token-shape", `var k = "${SLACK_TOKEN}";`],
  ["known-token-shape", `var k = "${PEM}\\nMIIE${SENTINEL}";`],
  ["known-token-shape", `var k = \`${JWT}\`;`],
  ["known-token-shape", `var k = "${GITHUB_PAT}";`],
  ["known-token-shape", `var k = "${GITLAB_TOKEN}";`],
  ["known-token-shape", `var k = "${SLACK_APP_TOKEN}";`],
  ["known-token-shape", `var k = "${GOOGLE_KEY}";`],
  ["known-token-shape", `var k = "${STRIPE_KEY}";`],
  ["known-token-shape", `var c = "Endpoint=x;${AZURE_KEY};";`],
  ["basic-auth-header", `r.setBasicAuth("admin", "${SENTINEL}");`],
  ["basic-auth-header", `r.setBasicAuth(user, '${SENTINEL}');`],
  [
    "basic-auth-header",
    `r.setBasicAuth(gs.getProperty("u"), \`${SENTINEL}\`);`,
  ],
  ["secret-setter", `gr.setValue('password', '${SENTINEL}');`],
  ["secret-setter", `gs.setProperty("x_acme.api_key", "${SENTINEL}");`],
  [
    "auth-header-value",
    `r.setRequestHeader("Authorization", "Basic ${SENTINEL}");`,
  ],
  ["auth-header-value", `var h = { Authorization: 'Bearer ${SENTINEL}' };`],
]) {
  test(`fails on ${id}: ${script.slice(0, 24)}…`, async () => {
    const result = await runScript(script);
    assert.equal(result.status, "fail", result.message);
    assert.match(
      result.message,
      new RegExp(
        `^\\d+ possible hard-coded secret\\(s\\) in in-scope scripts: .*Util \\(script:1, ${id}\\)`,
      ),
    );
    assert.ok(result.findings.some((f) => f.kind === `pattern:${id}`));
    assertNoEcho(result);
  });
}

// RR-24 (SN-17, SA-1): commented-out secrets still ship with the application.
for (const [id, script, line] of [
  ["key-assign", `// var password = "${SENTINEL}";`, 1],
  ["key-assign", `var a = 1;\n/* old:\n   apiToken: '${SENTINEL}' */`, 3],
  ["quoted-key-assign", `// cfg = {"db.password": "${SENTINEL}"}`, 1],
  ["known-token-shape", `/* ${AWS_KEY} */`, 1],
  ["known-token-shape", `x(); // ${GITHUB_PAT}`, 1],
]) {
  test(`fails on ${id} in a comment: ${script.slice(0, 20)}… (RR-24)`, async () => {
    const result = await runScript(script);
    assert.equal(result.status, "fail", result.message);
    assert.match(
      result.message,
      new RegExp(`Util \\(script:${line}, ${id}, in a comment\\)`),
    );
    const finding = result.findings.find((f) => f.kind === `pattern:${id}`);
    assert.match(
      finding.message,
      new RegExp(`\\(line ${line}, in a comment\\)$`),
    );
    assertNoEcho(result);
  });
}

test("a line with a live and a commented-out secret reports the live one (RR-24)", async () => {
  const result = await runScript(
    `var password = "${SENTINEL}"; // password = "${SENTINEL}"`,
  );
  assert.equal(result.status, "fail", result.message);
  assert.match(result.message, /Util \(script:1, key-assign\)\./);
  assert.equal(result.findings.length, 1);
  assertNoEcho(result);
});

test("fails on a secret in an inactive record and labels it (RR-24)", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script: [
          {
            sys_id: "b1",
            name: "Disabled",
            active: "false",
            script: `var pwd = "${SENTINEL}";\n// token = '${SENTINEL}'`,
          },
          { sys_id: "b2", name: "Live", script: `var k = "${AWS_KEY}";` },
        ],
        sysauto_script: [
          {
            sys_id: "j1",
            name: "Old job",
            active: "false",
            script: "gs.info('x');",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "fail", result.message);
  assert.match(
    result.message,
    /^3 possible hard-coded secret\(s\) in in-scope scripts: Disabled \(script:1, key-assign, inactive record\), Disabled \(script:2, key-assign, inactive record, in a comment\), Live \(script:1, known-token-shape\)\. /,
  );
  assert.deepEqual(
    result.findings.map((f) => f.message),
    [
      "key-assign in sys_script.script of Disabled (line 1, inactive record)",
      "key-assign in sys_script.script of Disabled (line 2, inactive record, in a comment)",
      "known-token-shape in sys_script.script of Live (line 1)",
    ],
  );
  assertNoEcho(result);
});

test("a clean scan counts inactive records (RR-24)", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script: [
          { sys_id: "b1", name: "Off", active: "false", script: "x();" },
          { sys_id: "b2", name: "On", script: "y();" },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(
    result.message,
    /\(2 script artifact\(s\) in scope "x_acme_app", inactive records and comments included\)/,
  );
});

test("a private-key literal fails with the line, across client and server sources", async () => {
  const result = await run(
    makeHttp({
      tables: {
        sys_script: [
          {
            sys_id: "b1",
            name: "Signer",
            script: `function x() {\n  var key = "${PEM}";\n}`,
          },
        ],
        sys_ui_action: [
          {
            sys_id: "a1",
            name: "Act",
            script: "",
            client_script_v2: `ga.addParam('k');\nvar secret = "${SENTINEL}";`,
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^2 possible hard-coded secret\(s\) in in-scope scripts: Signer \(script:2, known-token-shape\), Act \(client_script_v2:2, key-assign\)\. Move secrets/,
  );
  assert.equal(result.findings.length, 2);
  assert.deepEqual(
    result.findings.map((f) => [f.location.table, f.location.line]),
    [
      ["sys_script", 2],
      ["sys_ui_action", 2],
    ],
  );
  assert.ok(!result.message.includes(SENTINEL));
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
          { sys_id: "c1", name: "Leak", script: `var pwd = "${SENTINEL}";` },
        ],
      },
      totalCounts: { sys_script: 9 },
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(
    withHit.message,
    /sys_script\.script was security-trimmed.*Found so far: 1 possible hard-coded secret\(s\) in in-scope scripts: Leak \(script:1, key-assign\)/,
  );
  assert.ok(!withHit.message.includes(SENTINEL));
});

test("warns when a zero-row read is ambiguous; a hit still fails", async () => {
  const bare = await run(
    makeHttp({ totalCounts: { sys_transform_script: null } }),
  );
  assert.equal(bare.status, "warn");
  assert.match(bare.message, /could not be confirmed/);
  assert.match(bare.message, /Not confirmed: .*sys_transform_script\.script/);

  const withHit = await run(
    makeHttp({
      tables: {
        sys_ui_script: [
          { sys_id: "u1", name: "Lib", script: `var k = "${AWS_KEY}";` },
        ],
      },
      totalCounts: { sys_ui_script: 1, sys_script: null },
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(withHit.message, /Lib \(script:1, known-token-shape\)/);
  assert.match(withHit.message, /Not confirmed: .*sys_script\.script/);
});

// RR-67 (DEL-3/DEL-8): constructs that used to desynchronise the lexer and
// blank every later line, hiding the secret below them.
for (const [label, script, line] of [
  ["a regex after an if head", 'if (ok) /`/.test(s);\nvar password = "S";', 2],
  [
    "a regex after a block",
    'function f() {}\n/[`]/.test(s);\nvar password = "S";',
    3,
  ],
  ["a division after a postfix ++", 'n = a++ / 2; var password = "S";', 1],
  ["a division after a postfix --", 'n = a-- / 2; var password = "S";', 1],
  ["a lone CR line terminator", '// note\rvar password = "S";', 2],
  ["a U+2028 line terminator", '// note var password = "S";', 2],
  ["a U+2029 line terminator", '// note var password = "S";', 2],
]) {
  test(`fails on a secret after ${label} (RR-67)`, async () => {
    const result = await runScript(script.replace('"S"', `"${SENTINEL}"`));
    assert.equal(result.status, "fail", result.message);
    assert.match(
      result.message,
      new RegExp(`Util \\(script:${line}, key-assign\\)`),
    );
    assertNoEcho(result);
  });
}

test("warns when a script field is not returned (RR-67)", async () => {
  const result = await run(
    makeHttp({
      tables: { sys_script_include: [{ sys_id: "i1", name: "Util" }] },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /some scripts could not be confirmed\. \(Not confirmed: script not fully scanned in Util \(sys_script_include\.script: not returned\)\.\)/,
  );
});

test("a blank script field is scanned and passes (RR-67)", async () => {
  const result = await runScript("");
  assert.equal(result.status, "pass", result.message);
});

test("warns on an unterminated literal; a hit still fails (RR-67)", async () => {
  const bare = await runScript('var a = 1;\nvar s = "abc');
  assert.equal(bare.status, "warn", bare.message);
  assert.match(
    bare.message,
    /script not fully scanned in Util \(sys_script_include\.script:2: unterminated literal\)/,
  );

  const withHit = await runScript(
    `var password = "${SENTINEL}";\nvar s = \`open \${x`,
  );
  assert.equal(withHit.status, "fail", withHit.message);
  assert.match(withHit.message, /Util \(script:1, key-assign\)/);
  assert.match(withHit.message, /script:2: unterminated literal/);
  assert.ok(!withHit.message.includes(SENTINEL));
});

test("maps auth, network and HTTP errors", async () => {
  const auth = await run(makeHttp({ fail: { auth: true } }));
  assert.equal(auth.status, "error");

  const network = await run(
    makeHttp({ fail: { table: { sys_ui_script: { network: true } } } }),
  );
  assert.equal(network.status, "error");

  const http = await run(
    makeHttp({ fail: { table: { sys_ws_operation: { http: 500 } } } }),
  );
  assert.equal(http.status, "error");
  for (const r of [auth, network, http]) {
    assert.equal(r.name, "secret-in-scripts");
    assert.match(r.message, /hard-coded secrets in scripts/);
  }
});
