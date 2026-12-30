import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runPreflight } from "../build/index.js";
import { defaultChecks } from "../build/checks/index.js";
import {
  BASIC_AUTH_PROPERTIES,
  BASIC_AUTH_ROLE,
  doctorChecks,
  tablesOf,
} from "../build/doctor.js";
import { createFakeSnClient } from "../build/http/fake.js";
import { reportOf } from "./helpers/json-report.js";

const INSTANCE = "https://dev12345.service-now.com";
const BASIC = { kind: "basic", user: "ci.user", pass: "secret" };
const USER_ID = "0123456789abcdef0123456789abcdef";
const ROLE_ROW = "fedcba9876543210fedcba9876543210";
/** Before restrictionOn()'s enforcement date, so the tests do not age. */
const NOW = new Date("2026-06-01T12:00:00Z");

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

/** Restriction properties as an instance with enforcement switched on has them. */
function restrictionOn() {
  return [
    { sys_id: "p1", name: BASIC_AUTH_PROPERTIES.active, value: "true" },
    { sys_id: "p2", name: BASIC_AUTH_PROPERTIES.enforce, value: "false" },
    {
      sys_id: "p3",
      name: BASIC_AUTH_PROPERTIES.enforcementDate,
      value: "2027-01-01",
    },
  ];
}

/**
 * A fake `fail` fixture that makes each named table answer HTTP 403 — the
 * fake raises the same `SnAuthError` the real client does.
 */
function denied(...tables) {
  return {
    table: Object.fromEntries(tables.map((t) => [t, { forbidden: true }])),
  };
}

/** Wrap a client so every call is recorded as "METHOD what". */
function recording(http) {
  const calls = [];
  return {
    calls,
    client: {
      table(name) {
        const inner = http.table(name);
        return new Proxy(inner, {
          get(target, prop) {
            const value = target[prop];
            if (typeof value !== "function") return value;
            return (...args) => {
              const read = ["get", "query", "queryWithMeta"].includes(prop);
              calls.push(`${read ? "GET" : String(prop)} ${name}`);
              return value.apply(target, args);
            };
          },
        });
      },
      get cicd() {
        calls.push("POST cicd");
        return http.cicd;
      },
      request(method, path, opts) {
        calls.push(`${method} ${path}`);
        return http.request(method, path, opts);
      },
    },
  };
}

async function doctor({
  http,
  auth = BASIC,
  instanceUrl = INSTANCE,
  selected = defaultChecks,
  nodeVersion,
  now = NOW,
  lookup = async () => ({ address: "127.0.0.1", family: 4 }),
}) {
  const rec = recording(http);
  const checks = doctorChecks({
    selected,
    version: "9.9.9",
    instanceSource: "flag",
    lookup,
    env: {},
    now: () => now,
    ...(nodeVersion ? { nodeVersion } : {}),
  });
  const report = await runPreflight(
    {
      instanceUrl,
      ...(auth ? { auth } : {}),
      http: rec.client,
    },
    checks,
  );
  const row = (name) => report.results.find((r) => r.name === name);
  return { report, row, calls: rec.calls };
}

function account({ webServiceOnly = false } = {}) {
  return [
    {
      sys_id: USER_ID,
      user_name: "ci.user",
      web_service_access_only: webServiceOnly,
    },
  ];
}

test("doctor warns with remediation when enforcement is on and the basic account lacks the role", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_properties: restrictionOn(),
      sys_user: account(),
      sys_user_has_role: [],
    },
  });
  const { report, row } = await doctor({ http });
  const basic = row("doctor-basic-auth");
  assert.equal(basic.status, "warn");
  assert.match(basic.message, /will be enforced on 2027-01-01/);
  assert.match(
    basic.message,
    new RegExp(`Grant the account the ${BASIC_AUTH_ROLE}`),
  );
  const acct = row("doctor-account");
  assert.equal(acct.status, "warn");
  assert.match(acct.message, /Web Service Access Only/);
  assert.match(acct.message, /Grant/);
  // A warn is not a failure: the doctor still exits 0.
  assert.equal(report.ok, true);
});

test("doctor passes the basic-auth and account rows when the role is present", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_properties: restrictionOn(),
      sys_user: account(),
      sys_user_has_role: [
        { sys_id: ROLE_ROW, user: USER_ID, "role.name": BASIC_AUTH_ROLE },
      ],
    },
  });
  const { row } = await doctor({ http });
  assert.equal(row("doctor-basic-auth").status, "pass");
  assert.match(row("doctor-basic-auth").message, /stays allowed/);
  assert.equal(row("doctor-account").status, "pass");
  assert.match(row("doctor-account").message, new RegExp(BASIC_AUTH_ROLE));
});

test("doctor treats a Web Service Access Only account as exempt", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_properties: restrictionOn(),
      sys_user: account({ webServiceOnly: true }),
      sys_user_has_role: [],
    },
  });
  const { row } = await doctor({ http });
  assert.equal(row("doctor-basic-auth").status, "pass");
  assert.equal(row("doctor-account").status, "pass");
});

test("doctor warns on the basic-auth row when sys_properties cannot be read", async () => {
  const http = createFakeSnClient({
    tables: { sys_user: account(), sys_user_has_role: [] },
    fail: denied("sys_properties"),
  });
  const { row, report } = await doctor({ http });
  const basic = row("doctor-basic-auth");
  assert.equal(basic.status, "warn");
  assert.match(basic.message, /Cannot read sys_properties \(HTTP 403\)/);
  assert.match(basic.message, /ask an admin to confirm/);
  // RR-53: a selected check needs sys_properties, so the access row fails.
  assert.equal(row("doctor-table-access").status, "fail");
  assert.equal(report.ok, false);
});

test("doctor warns with 'ask an admin' when the role table cannot be read", async () => {
  const http = createFakeSnClient({
    tables: { sys_properties: restrictionOn(), sys_user: account() },
    fail: denied("sys_user_has_role"),
  });
  const { row } = await doctor({ http });
  assert.equal(row("doctor-account").status, "warn");
  assert.match(row("doctor-account").message, /ask an admin to confirm/);
  assert.equal(row("doctor-basic-auth").status, "warn");
});

test("doctor fails table access and names the checks a refused table affects", async () => {
  const http = createFakeSnClient({
    tables: { sys_user: account() },
    fail: denied("sys_update_set"),
  });
  const readers = tablesOf(defaultChecks).get("sys_update_set");
  assert.ok(readers && readers.length > 0);
  const { row, report } = await doctor({ http });
  const access = row("doctor-table-access");
  assert.equal(access.status, "fail");
  assert.equal(report.ok, false);
  assert.match(access.message, /HTTP 403/);
  assert.ok(
    access.message.includes(`sys_update_set (${readers.join(", ")})`),
    access.message,
  );
  assert.match(access.message, /--skip/);
});

test("doctor passes table access when every selected table reads", async () => {
  const http = createFakeSnClient({ tables: { sys_user: account() } });
  const { row } = await doctor({ http });
  assert.equal(row("doctor-table-access").status, "pass");
});

test("doctor only sends GET requests", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_properties: restrictionOn(),
      sys_user: account(),
      sys_user_has_role: [],
    },
  });
  const { calls } = await doctor({ http });
  assert.ok(calls.length > 0);
  for (const call of calls) assert.match(call, /^GET /);
  // One probe per selected table, plus the sys_properties / account reads.
  assert.ok(calls.includes("GET sys_user_has_role"));
  assert.ok(calls.includes("GET sys_properties"));
});

/** Wrap a client so every filtered sys_user `sysparm_query` is recorded. */
function userQueries(http) {
  const queries = [];
  return {
    queries,
    client: {
      ...http,
      table(name) {
        const inner = http.table(name);
        if (name !== "sys_user") return inner;
        return {
          ...inner,
          query: (params, opts) => {
            // The table-access probe reads sys_user without a filter.
            if (params?.sysparm_query !== undefined) {
              queries.push(params.sysparm_query);
            }
            return inner.query(params, opts);
          },
        };
      },
      request: (...args) => http.request(...args),
    },
  };
}

test("doctor sends an e-mail-style user name as one sys_user term (RR-40)", async () => {
  const user = "ci+bot@acme.com";
  const fake = createFakeSnClient({
    tables: {
      sys_properties: restrictionOn(),
      sys_user: [{ sys_id: USER_ID, user_name: user }],
      sys_user_has_role: [
        { sys_id: ROLE_ROW, user: USER_ID, "role.name": BASIC_AUTH_ROLE },
      ],
    },
  });
  const { queries, client } = userQueries(fake);
  const { row } = await doctor({
    http: client,
    auth: { kind: "basic", user, pass: "secret" },
  });
  assert.deepEqual(queries, [`user_name=${user}`]);
  assert.equal(row("doctor-account").status, "pass");
});

test("doctor never puts a user name with ^ or = into sys_user's query (RR-40)", async () => {
  const fake = createFakeSnClient({
    tables: {
      sys_properties: restrictionOn(),
      sys_user: account(),
      sys_user_has_role: [],
    },
  });
  const { queries, client } = userQueries(fake);
  const { row } = await doctor({
    http: client,
    auth: { kind: "basic", user: "ci^ORuser_name=admin", pass: "secret" },
  });
  assert.deepEqual(queries, []);
  const acct = row("doctor-account");
  assert.equal(acct.status, "warn");
  assert.match(acct.message, /holds characters the lookup does not query with/);
});

test("doctor on the fake carries a remediation on every row warning", async () => {
  // E-1: no elapsed-time assert here; a wall-clock budget flakes on a loaded
  // runner and the fake client has no latency to measure.
  const http = createFakeSnClient({
    tables: { sys_properties: restrictionOn(), sys_user: account() },
    fail: denied("sys_user_has_role", "sys_update_set"),
  });
  const { report } = await doctor({
    http,
    nodeVersion: "18.19.0",
  });
  const warns = report.results.filter((r) => r.status === "warn");
  assert.ok(warns.length >= 3);
  for (const w of warns) {
    assert.match(
      w.message,
      /\b(Grant|ask an admin|Activate|Upgrade|Use https|Pass --instance|skip)\b/,
      `${w.name}: ${w.message}`,
    );
  }
});

test("doctor reports the runtime and passes non-basic auth rows as not applicable", async () => {
  const http = createFakeSnClient({ tables: { sys_user: account() } });
  const { row } = await doctor({
    http,
    auth: { kind: "oauth", token: "t" },
    nodeVersion: "22.12.0",
  });
  assert.equal(row("doctor-runtime").status, "pass");
  assert.match(
    row("doctor-runtime").message,
    /Node 22\.12\.0; holdshort 9\.9\.9/,
  );
  assert.equal(row("doctor-basic-auth").status, "pass");
  assert.equal(row("doctor-account").status, "pass");
  assert.match(row("doctor-account").message, /Not applicable/);
});

test("RR-18: doctor warns on a Node below the 22.12 floor, including 22.x", async () => {
  for (const nodeVersion of ["20.19.0", "22.11.0", "not-a-version"]) {
    const http = createFakeSnClient({ tables: { sys_user: account() } });
    const { row } = await doctor({ http, nodeVersion });
    assert.equal(row("doctor-runtime").status, "warn", nodeVersion);
    assert.match(row("doctor-runtime").message, /needs Node 22\.12 or newer/);
  }
  for (const nodeVersion of ["22.12.0", "23.0.0", "24.1.0"]) {
    const http = createFakeSnClient({ tables: { sys_user: account() } });
    const { row } = await doctor({ http, nodeVersion });
    assert.equal(row("doctor-runtime").status, "pass", nodeVersion);
  }
});

test("doctor without an instance fails the config row and skips the network rows", async () => {
  const http = createFakeSnClient();
  const { report, row, calls } = await doctor({ http, instanceUrl: "" });
  assert.equal(report.ok, false);
  assert.equal(row("doctor-config").status, "fail");
  for (const name of [
    "doctor-reachability",
    "connectivity-auth",
    "doctor-basic-auth",
    "doctor-account",
    "doctor-table-access",
  ]) {
    assert.equal(row(name).status, "warn", name);
    assert.match(row(name).message, /Skipped: no instance URL/);
  }
  assert.deepEqual(calls, []);
});

/** The rows that need an authenticated request. */
const BEHIND_AUTH = [
  "doctor-basic-auth",
  "doctor-account",
  "doctor-table-access",
  "doctor-cicd",
];

test("DX-9: doctor sends one request when the credentials are refused", async () => {
  const http = createFakeSnClient({ fail: { auth: true } });
  const { report, row, calls } = await doctor({ http });
  assert.equal(report.ok, false);
  assert.equal(row("connectivity-auth").status, "fail");
  assert.match(row("connectivity-auth").message, /HTTP 401/);
  for (const name of BEHIND_AUTH) {
    assert.equal(row(name).status, "warn", name);
    assert.match(row(name).message, /^Skipped: connectivity-auth failed/, name);
  }
  // One refused login, not one per table the checks read.
  assert.deepEqual(calls, ["GET sys_user"]);
});

test("DX-9: doctor sends no request when the host does not resolve", async () => {
  const http = createFakeSnClient({ tables: { sys_user: account() } });
  const { report, row, calls } = await doctor({
    http,
    lookup: async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    },
  });
  assert.equal(report.ok, false);
  assert.equal(row("doctor-reachability").status, "fail");
  for (const name of ["connectivity-auth", ...BEHIND_AUTH]) {
    assert.equal(row(name).status, "warn", name);
    assert.match(
      row(name).message,
      /^Skipped: the instance is unreachable \(see doctor-reachability\)/,
      name,
    );
  }
  assert.deepEqual(calls, []);
});

test("DX-9: no authentication row passes when no credentials are configured", async () => {
  const http = createFakeSnClient({ tables: { sys_user: account() } });
  const { row, calls } = await doctor({ http, auth: null });
  assert.equal(row("connectivity-auth").status, "warn");
  assert.match(row("connectivity-auth").message, /No credentials configured/);
  for (const name of BEHIND_AUTH) {
    assert.equal(row(name).status, "warn", name);
    assert.match(
      row(name).message,
      /^Skipped: no credentials are configured/,
      name,
    );
  }
  assert.deepEqual(calls, []);
});

test("DX-9: doctor-cicd stays 'not needed' without atf-run when authentication fails", async () => {
  const http = createFakeSnClient({ fail: { auth: true } });
  const selected = defaultChecks.filter((c) => c.name !== "atf-run");
  const { row } = await doctor({ http, selected });
  assert.equal(row("doctor-cicd").status, "pass");
  assert.match(row("doctor-cicd").message, /Not needed/);
});

test("DX-9: a 403 on sys_user does not stop the table probe", async () => {
  const http = createFakeSnClient({ fail: denied("sys_user") });
  const { row } = await doctor({ http });
  // Authenticated but degraded: the probe is what names the refused tables.
  assert.equal(row("connectivity-auth").status, "warn");
  assert.equal(row("doctor-table-access").status, "fail");
  assert.match(row("doctor-table-access").message, /HTTP 403.*sys_user/);
});

test("DX-9: tables that cannot be probed for one reason share one sentence", async () => {
  const http = createFakeSnClient({
    fail: {
      table: {
        sys_properties: { http: 500, message: "HTTP 500" },
        sys_update_set: { http: 500, message: "HTTP 500" },
        sys_user_has_role: { http: 502, message: "HTTP 502" },
      },
    },
  });
  const { row } = await doctor({ http });
  const { status, message } = row("doctor-table-access");
  assert.equal(status, "warn");
  assert.equal(message.match(/Could not probe/g).length, 2, message);
  assert.equal(message.match(/HTTP 500/g).length, 1, message);
  assert.equal(message.match(/HTTP 502/g).length, 1, message);
  assert.match(message, /sys_properties [^:]*; sys_update_set [^:]*: /);
});

test("doctor fails reachability when the host does not resolve", async () => {
  const checks = doctorChecks({
    selected: [],
    version: "1",
    env: {},
    lookup: async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    },
  });
  const reach = checks.find((c) => c.name === "doctor-reachability");
  const result = await reach.run({
    instanceUrl: INSTANCE,
    http: createFakeSnClient(),
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /Cannot resolve dev12345\.service-now\.com/);
});

test("doctor probes the CI/CD API only when atf-run is selected", async () => {
  const atf = defaultChecks.filter((c) => c.name === "atf-run");
  assert.equal(atf.length, 1);
  const probe = "GET /api/sn_cicd/progress/00000000000000000000000000000000";

  const off = await doctor({
    http: createFakeSnClient({ tables: { sys_user: account() } }),
    selected: defaultChecks.filter((c) => c.name !== "atf-run"),
  });
  assert.equal(off.row("doctor-cicd").status, "pass");
  assert.ok(!off.calls.includes(probe));

  const missing = await doctor({
    http: createFakeSnClient({ tables: { sys_user: account() } }),
    selected: atf,
  });
  assert.equal(missing.row("doctor-cicd").status, "warn");
  assert.match(
    missing.row("doctor-cicd").message,
    /com\.glide\.continuousdelivery/,
  );
  assert.ok(missing.calls.includes(probe));

  const answers = await doctor({
    http: createFakeSnClient({
      tables: { sys_user: account() },
      requests: {
        [probe]: {
          status: 404,
          body: { error: { message: "No record found" } },
        },
      },
    }),
    selected: atf,
  });
  assert.equal(answers.row("doctor-cicd").status, "pass");

  const refused = await doctor({
    http: createFakeSnClient({
      tables: { sys_user: account() },
      requests: { [probe]: { status: 403, body: null } },
    }),
    selected: atf,
  });
  assert.equal(refused.row("doctor-cicd").status, "warn");
  assert.match(
    refused.row("doctor-cicd").message,
    /sn_cicd\.sys_ci_automation/,
  );
});

// --- CLI ------------------------------------------------------------------

function runCliAsync(args, { cwd, env } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("SNPF_")) delete cleanEnv[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: cwd ?? tmpdir(),
    env: { ...cleanEnv, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** A Table API stub that records every request method. */
async function startInstance(tables) {
  const methods = [];
  const server = createHttpServer((req, res) => {
    methods.push(req.method);
    const url = new URL(req.url, "http://127.0.0.1");
    const table = url.pathname.replace("/api/now/table/", "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: tables[table] ?? [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    methods,
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

test("CLI doctor --json prints a well-formed envelope and makes only GETs", async () => {
  const instance = await startInstance({
    sys_properties: restrictionOn(),
    sys_user: account(),
    sys_user_has_role: [
      { sys_id: ROLE_ROW, user: USER_ID, "role.name": BASIC_AUTH_ROLE },
    ],
  });
  try {
    const res = await runCliAsync(
      ["doctor", "-i", instance.url, "--only", "update-set-state", "--json"],
      { env: { SNPF_USER: "ci.user", SNPF_PASS: "secret" } },
    );
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.deepEqual(
      report.results.map((r) => r.name),
      [
        "doctor-config",
        "doctor-reachability",
        "connectivity-auth",
        "doctor-basic-auth",
        "doctor-account",
        "doctor-table-access",
        "doctor-cicd",
        "doctor-runtime",
      ],
    );
    const byName = Object.fromEntries(report.results.map((r) => [r.name, r]));
    assert.equal(byName["doctor-config"].status, "pass");
    assert.match(byName["doctor-config"].message, /from --instance/);
    assert.equal(byName["connectivity-auth"].status, "pass");
    assert.equal(byName["doctor-account"].status, "pass");
    // Plain http is reachable but flagged.
    assert.equal(byName["doctor-reachability"].status, "warn");
    assert.ok(instance.methods.length > 0);
    assert.ok(
      instance.methods.every((m) => m === "GET"),
      instance.methods,
    );
  } finally {
    await instance.stop();
  }
});

test("CLI doctor exits 1 without an instance URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-doctor-"));
  try {
    const res = await runCliAsync(["doctor", "--json"], { cwd: dir });
    assert.equal(res.status, 1, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(
      report.results.find((r) => r.name === "doctor-config").status,
      "fail",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI doctor describes every sarif and sonar rule (DX-20)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-doctor-rules-"));
  try {
    const [sarif, sonar] = await Promise.all(
      ["sarif", "sonar"].map((format) =>
        runCliAsync(["doctor", "--format", format], { cwd: dir }),
      ),
    );
    assert.equal(sarif.status, 1, sarif.stderr);
    assert.equal(sonar.status, 1, sonar.stderr);

    const { rules } = JSON.parse(sarif.stdout).runs[0].tool.driver;
    assert.ok(rules.some((r) => r.id === "doctor-config"));
    assert.deepEqual(
      rules.filter((r) => !r.shortDescription?.text).map((r) => r.id),
      [],
    );

    const issues = JSON.parse(sonar.stdout);
    assert.ok(issues.rules.some((r) => r.id === "doctor-config.fail"));
    // The generic text of a check the formatter does not know.
    assert.deepEqual(
      issues.rules
        .filter((r) => r.description.startsWith("The holdshort check"))
        .map((r) => r.id),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI doctor rejects init-only flags and --all", async () => {
  const flag = await runCliAsync(["doctor", "--check"]);
  assert.equal(flag.status, 2);
  const all = await runCliAsync(["doctor", "--all"]);
  assert.equal(all.status, 2);
  assert.match(all.stderr, /doctor checks one instance/);
});

test("CLI init --check runs doctor against the scaffolded config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-init-check-"));
  const instance = await startInstance({ sys_user: account() });
  try {
    writeFileSync(join(dir, ".keep"), "");
    const res = await runCliAsync(
      ["init", "--yes", "--instance", instance.url, "--check"],
      { cwd: dir, env: { SNPF_USER: "ci.user", SNPF_PASS: "secret" } },
    );
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /Created preflight\.config\.json/);
    assert.match(res.stdout, /holdshort doctor\n/);
    assert.match(
      res.stdout,
      /✓ doctor-config: Instance http:\/\/127\.0\.0\.1:\d+ from the config file/,
    );
    assert.match(res.stdout, /✓ connectivity-auth/);
  } finally {
    await instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
