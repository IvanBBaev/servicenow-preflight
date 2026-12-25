// RR-25 (SA-2): secret-in-scripts precision — a secret-named key or a
// password argument assigned a plain non-secret literal (a label, a prefix,
// an auth-type name, a placeholder, a test value, a property name) no longer
// fails the blocker; real-looking values and well-known token shapes still do.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isPlaceholderSecret,
  secretInScripts,
} from "../../build/checks/secret-in-scripts.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope } from "../helpers/seed.js";

const SCOPE = "x_acme_app";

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

/** Run the check over one Script Include holding `script`. */
function runScript(script) {
  const tables = {
    sys_script_include: [{ sys_id: "i1", name: "Util", script }],
  };
  const totalCounts = Object.fromEntries(
    TABLES.map((t) => [t, tables[t]?.length ?? 0]),
  );
  return secretInScripts.run({
    instanceUrl: "https://dev12345.service-now.com",
    scope: SCOPE,
    http: createFakeSnClient({
      tables: tablesInScope(tables, SCOPE, { active: "true" }),
      totalCounts,
    }),
  });
}

// Secret-looking fixtures are assembled at run time so this file never
// carries a literal that a secret scanner would flag.
const AWS_KEY = "AKIA" + "ABCDEFGHIJKLMNOP";
const GITHUB_TOKEN = "ghp_" + "a".repeat(36);
const REAL = "Xk9" + "#mP2qL7";
const B64 = "c2VjcmV0" + "cGFzc3dvcmQ=";
const HEX = "9f86d081" + "884c7d65" + "9a2feaa0" + "c55ad015";

for (const [label, script] of [
  ["a UI label", "var labels = { password: 'Enter your password' };"],
  [
    "a label with punctuation",
    'var msg = { token: "Your token has expired." };',
  ],
  [
    "a prefix concatenated with a variable",
    "var hdr = { token: 'Bearer ' + tok };",
  ],
  ["a template prefix", "var token = `Bearer ${tok}`;"],
  ["an auth-type name", "var credential = 'basic_auth';"],
  ["an OAuth type name", 'var api_key = "oauth2";'],
  ["the field type name", "this.password = 'password2';"],
  ["a key-name label", 'var strings = { apiKey: "API key" };'],
  ["a capitalised key-name label", "var pwd = 'Password';"],
  ["changeme", 'var password = "changeme";'],
  ["change_me in a longer value", 'var password = "please_change_me_now";'],
  ["a your_ placeholder", 'var apiToken = "your_api_token_here";'],
  ["an angle-bracket placeholder", 'var secret = "<client secret>";'],
  ["a moustache placeholder", 'var secret = "{{CLIENT_SECRET}}";'],
  [
    "a dollar-brace placeholder in a quoted string",
    "var secret = '${CLIENT_SECRET}';",
  ],
  ["an env-style placeholder", 'var token = "$API_TOKEN";'],
  ["a percent placeholder", 'var token = "%API_TOKEN%";'],
  ["a mask", 'var password = "********";'],
  ["repeated x", "var password = 'xxxxxxxx';"],
  ["a dashed mask", 'var token = "xxxx-xxxx-xxxx";'],
  ["repeated zeros", 'var pin_secret = "00000000";'],
  ["a test value", 'var password = "test";'],
  ["a numbered test value", 'var password = "test123";'],
  ["a fake token", 'var token = "fake-token";'],
  ["an example value", 'var apikey = "example-key-123";'],
  ["a dummy value", 'var secret = "dummy_secret";'],
  ["a redacted value", 'var password = "[REDACTED]";'],
  ["a too-short value", 'var pwd = "abc";'],
  ["a sys_property name", "var credential = 'x_acme.integration.credential';"],
  ["a none value", 'var token = "none";'],
  [
    "setBasicAuth with a placeholder password",
    'r.setBasicAuth("svc_integration", "changeme");',
  ],
  ["setBasicAuth with a masked password", "r.setBasicAuth(user, '********');"],
  ["a quoted key with a label", 'var cfg = {"password": "Enter a password"};'],
  ["a quoted key with a property name", "cfg['api_key'] = 'x_acme.api_key';"],
  ["a setValue of a placeholder", "gr.setValue('password', 'changeme');"],
  ["a commented-out placeholder", '// var password = "changeme";'],
  ["a commented-out label", "/* token: 'Enter your token' */"],
  [
    "a Bearer header with a placeholder",
    'r.setRequestHeader("Authorization", "Bearer your_token_here");',
  ],
  [
    "a placeholder and a label on one line",
    "var password = 'changeme', token = 'Your token';",
  ],
]) {
  test(`passes on ${label} (RR-25)`, async () => {
    const result = await runScript(script);
    assert.equal(result.status, "pass", result.message);
    assert.equal(result.findings, undefined);
  });
}

// Over-suppression guards: values that look like real secrets keep failing.
for (const [label, script, id] of [
  ["a random password", `var password = "${REAL}";`, "key-assign"],
  ["a short real password", 'var pwd = "hunter2";', "key-assign"],
  ["a seasonal password", 'var password = "Summer2024!";', "key-assign"],
  ["a base64 value", `var secret = "${B64}";`, "key-assign"],
  ["a 32-hex api key", `var api_key = "${HEX}";`, "key-assign"],
  [
    "a passphrase with digits and symbols",
    'var password = "Correct h0rse battery $taple";',
    "key-assign",
  ],
  [
    "a real value after a placeholder on the same line",
    `var password = "changeme", token = "${REAL}";`,
    "key-assign",
  ],
  [
    "a template with a literal head before an expression",
    `var token = \`${REAL}\${suffix}\`;`,
    "key-assign",
  ],
  [
    "setBasicAuth with a real password",
    `r.setBasicAuth("svc", "${REAL}");`,
    "basic-auth-header",
  ],
  [
    "a quoted key with a real value",
    `var cfg = {"password": "${REAL}"};`,
    "quoted-key-assign",
  ],
  [
    "a setValue of a real value",
    `gr.setValue('password', '${REAL}');`,
    "secret-setter",
  ],
  ["a commented-out real value", `// var password = "${REAL}";`, "key-assign"],
  [
    "an AWS key assigned to a placeholder-named variable",
    `var example = "${AWS_KEY}";`,
    "known-token-shape",
  ],
  [
    "a repeated-character GitHub token",
    `var token = "${GITHUB_TOKEN}";`,
    "key-assign",
  ],
  [
    "a token shape in a comment that says example",
    `// example: ${AWS_KEY}`,
    "known-token-shape",
  ],
  [
    "a real Bearer header",
    'r.setRequestHeader("Authorization", "Bearer 4f9aZ.k2Lm8pQ7xV");',
    "auth-header-value",
  ],
]) {
  test(`still fails on ${label} (RR-25)`, async () => {
    const result = await runScript(script);
    assert.equal(result.status, "fail", result.message);
    assert.match(result.message, new RegExp(`Util \\(script:\\d+, ${id}`));
    assert.ok(!result.message.includes(REAL), result.message);
  });
}

test("isPlaceholderSecret judges values without echoing them (RR-25)", () => {
  for (const value of [
    "",
    "   ",
    "abc",
    "Bearer ",
    "Enter your password",
    "basic_auth",
    "OAuth2",
    "Password",
    "API key",
    "changeme",
    "CHANGE-ME",
    "your-key",
    "<token>",
    "${TOKEN}",
    "$(secret)",
    "********",
    "••••••",
    "aaaaaaaa",
    "test",
    "demo_password",
    "x_acme.api_key",
    "glide.oauth.token",
    "TODO",
  ]) {
    assert.equal(isPlaceholderSecret(value), true, JSON.stringify(value));
  }
  for (const value of [
    REAL,
    B64,
    HEX,
    "hunter2",
    "admin1234",
    "Summer2024!",
    "P@ss w0rd!",
    "Tr0ub4dor&3",
    "x_acme.Api9Key",
  ]) {
    assert.equal(isPlaceholderSecret(value), false, JSON.stringify(value));
  }
});

/** Least CPU time (ms) of `reps` scans of one value; the minimum damps host noise. */
async function valueCpuMs(body, reps = 3) {
  let best = Infinity;
  for (let i = 0; i < reps; i++) {
    const started = process.cpuUsage();
    isPlaceholderSecret(body);
    const result = await runScript(`var password = "${body}";`);
    const used = process.cpuUsage(started);
    assert.ok(["pass", "fail"].includes(result.status), result.message);
    best = Math.min(best, (used.user + used.system) / 1000);
  }
  return best;
}

test("the value gate stays linear on adversarial values (DEL-11)", async () => {
  // How the CPU cost scales, not wall time, which flaked on a loaded host: 4x
  // the input costs ~4x when linear, ~16x when quadratic. A scan under 5 ms
  // counts as 5 ms, so noise on a fast scan cannot make the ratio.
  for (const [unit, tail] of [
    ["a ", "1x$"],
    ["<", ""],
    ["{{", ""],
    ["a.", "A"],
    ["xx", "y"],
    ["a-", ""],
  ]) {
    const small = await valueCpuMs(unit.repeat(7500) + tail);
    const large = await valueCpuMs(unit.repeat(30000) + tail);
    const ratio = large / Math.max(small, 5);
    const label = `${unit.trim()}: ${Math.round(small)} ms -> ${Math.round(large)} ms CPU`;
    assert.ok(ratio < 8, label);
    assert.ok(large < 10000, label);
  }
});
