// N-29 end to end against local 127.0.0.1 instances: `run --plan` makes no
// request at all (the instance fails the test on any), and a spent
// `--max-requests` budget exits 3 with a partial report in every case —
// a check that swallowed the refusal, `--all`, a baseline, `--output`
// files, `--fail-on` and a severity policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { planRun } from "../build/plan.js";
import { defaultChecks } from "../build/index.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const SCOPE_ID = "0123456789abcdef0123456789abcdef";

function runCli(args, { cwd = tmpdir(), env = {} } = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_") || key.startsWith("GITHUB_")) delete clean[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...clean, SNPF_USER: "ci.user", SNPF_PASS: "pw-xyzzy-81", ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * A local instance. `strict`: any request is a test failure (and answers
 * 500). Otherwise every table answers with its seeded rows; `sys_scope`
 * holds the scoped app.
 */
async function startInstance({ strict = false } = {}) {
  const state = { requests: 0, paths: [] };
  const server = createHttpServer((req, res) => {
    state.requests += 1;
    state.paths.push(req.url);
    if (strict) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "no request expected" } }));
      return;
    }
    const table = new URL(req.url, "http://127.0.0.1").pathname
      .replace("/api/now/table/", "")
      .split("/")[0];
    const rows =
      table === "sys_scope"
        ? [{ sys_id: SCOPE_ID, scope: "x_acme_app", version: "1.0.0" }]
        : [];
    res.writeHead(200, {
      "content-type": "application/json",
      "x-total-count": String(rows.length),
    });
    res.end(JSON.stringify({ result: rows }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-n29-"));
  return Promise.resolve(fn(dir)).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

function writeRegistry(dir, instances) {
  mkdirSync(join(dir, ".preflight"), { recursive: true });
  writeFileSync(
    join(dir, ".preflight", "instances.json"),
    JSON.stringify({ version: 1, instances }),
  );
}

// --- --plan -----------------------------------------------------------------

test("planRun is pure: the context it gets has no client to call", () => {
  const plan = planRun({
    checks: defaultChecks,
    ctx: {
      instanceUrl: "https://dev12345.service-now.com",
      scope: "x_acme_app",
      options: { requiredApps: [{ id: "x_dep" }] },
      // A client that fails the test if planRun ever touches it.
      http: new Proxy(
        {},
        {
          get() {
            throw new Error("planRun must not touch the client");
          },
        },
      ),
    },
    // As run builds it: the policy's off checks are in the skip list too.
    select: { skip: ["platform-release", "cors-rules"] },
    offByPolicy: ["cors-rules"],
    source: { skip: "--skip" },
  });
  const byName = new Map(plan.checks.map((c) => [c.name, c]));
  assert.equal(byName.get("acl-role-sanity").state, "runs");
  assert.ok(byName.get("acl-role-sanity").tables.includes("sys_scope"));
  assert.equal(byName.get("update-set-state").state, "skips");
  assert.match(byName.get("update-set-state").reason, /an update set/);
  assert.equal(byName.get("scoped-app-deps").state, "runs");
  assert.equal(byName.get("i18n-completeness").state, "skips");
  assert.equal(byName.get("platform-release").state, "not selected");
  assert.equal(byName.get("platform-release").reason, "in --skip");
  assert.equal(byName.get("cors-rules").state, "not selected");
  assert.match(byName.get("cors-rules").reason, /severity policy/);
  assert.equal(byName.get("atf-run").state, "skips");
  // The run's own seal and coverage reads in scope mode.
  assert.deepEqual(plan.runReads, ["sys_metadata", "sys_scope"]);
  const scope = plan.tables.find((t) => t.table === "sys_scope");
  assert.ok(scope.readers.includes("holdshort"));
  assert.ok(plan.unknown.some((u) => /doctor/.test(u)));
  assert.ok(plan.unknown.some((u) => /How many requests/.test(u)));
});

test("planRun: atf-run with suites runs and also needs the CI/CD role", () => {
  const plan = planRun({
    checks: defaultChecks,
    ctx: {
      instanceUrl: "https://dev12345.service-now.com",
      checkOptions: { "atf-run": { atfSuites: ["a".repeat(32)] } },
    },
    select: { only: ["atf-run"] },
    offByPolicy: [],
    source: { only: "--only" },
  });
  const atf = plan.checks.find((c) => c.name === "atf-run");
  assert.equal(atf.state, "runs");
  assert.deepEqual(atf.roles, ["sn_cicd.sys_ci_automation"]);
  const other = plan.checks.find((c) => c.name === "cors-rules");
  assert.equal(other.state, "not selected");
  assert.equal(other.reason, "not in --only");
});

test("CLI: --plan makes no request, exits 0 and names what it cannot know", async () => {
  const instance = await startInstance({ strict: true });
  try {
    const res = await runCli([
      "run",
      "-i",
      instance.url,
      "--scope",
      "x_acme_app",
      "--skip",
      "cors-rules",
      "--max-requests",
      "10",
      "--plan",
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(instance.state.requests, 0, instance.state.paths.join(" "));
    assert.match(
      res.stdout,
      /^Plan: no request was made and nothing was checked\./,
    );
    assert.match(res.stdout, /Request budget: 10 \(--max-requests\)/);
    assert.match(res.stdout, /\n {2}not selected +cors-rules +in --skip\./);
    assert.match(
      res.stdout,
      /\n {2}skips +update-set-state +needs an update set, which is not set/,
    );
    assert.match(
      res.stdout,
      /\n {2}runs +acl-role-sanity .*Reads sys_security_acl/,
    );
    assert.match(res.stdout, /\nTables and roles: /);
    assert.match(
      res.stdout,
      /sys_security_acl \(.*\): access_control_read_admin/,
    );
    assert.match(
      res.stdout,
      /Not known offline:\n {2}- Whether the account can read/,
    );
    assert.match(res.stdout, /- Whether the scope resolves to an app/);
    assert.doesNotMatch(res.stdout, /127\.0\.0\.1|ci\.user|pw-xyzzy-81/);
  } finally {
    await instance.stop();
  }
});

test("CLI: --plan --format json prints a plan document, never a report", async () => {
  const instance = await startInstance({ strict: true });
  try {
    const res = await runCli([
      "run",
      "-i",
      instance.url,
      "--update-set",
      SCOPE_ID,
      "--only",
      "update-set-state,cors-rules",
      "--severity",
      "cors-rules=off",
      "--plan",
      "--json",
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(instance.state.requests, 0);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.kind, "holdshort-plan");
    assert.equal(doc.requests, 0);
    assert.equal("ok" in doc, false);
    assert.equal("runs" in doc, false);
    const [plan] = doc.plans;
    assert.equal(plan.instanceConfigured, true);
    assert.equal(plan.credentials, true);
    assert.equal(plan.updateSet, SCOPE_ID);
    const byName = new Map(plan.checks.map((c) => [c.name, c]));
    assert.equal(byName.get("update-set-state").state, "runs");
    assert.equal(byName.get("cors-rules").state, "not selected");
    assert.match(byName.get("cors-rules").reason, /severity policy/);
    assert.equal(byName.get("acl-role-sanity").reason, "not in --only");
    assert.deepEqual(plan.runReads, [
      "sys_db_object",
      "sys_update_set",
      "sys_update_xml",
    ]);
  } finally {
    await instance.stop();
  }
});

test("CLI: --plan --all plans every registry instance without a request", async () => {
  const dev = await startInstance({ strict: true });
  const prod = await startInstance({ strict: true });
  try {
    await withDir(async (dir) => {
      writeRegistry(dir, {
        dev: {
          url: dev.url,
          stage: "dev",
          promotesTo: "prod",
          scope: "x_acme_app",
        },
        prod: { url: prod.url, stage: "prod", promotesTo: null },
      });
      const res = await runCli(["run", "--all", "--plan"], { cwd: dir });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /^Plan for dev: /);
      assert.match(res.stdout, /\n\nPlan for prod: /);
      assert.equal(dev.state.requests + prod.state.requests, 0);
    });
  } finally {
    await dev.stop();
    await prod.stop();
  }
});

test("CLI: --plan refuses what makes no sense with it (exit 2), and validates as run does", async () => {
  const instance = await startInstance({ strict: true });
  try {
    await withDir(async (dir) => {
      const base = ["run", "-i", instance.url, "--plan"];
      for (const [extra, message] of [
        [["--format", "junit"], /--plan prints a plan, not a report/],
        [
          ["--output", `json=${join(dir, "r.json")}`],
          /--output cannot be combined with --plan/,
        ],
        [
          ["--record", join(dir, "rec")],
          /--record cannot be combined with --plan/,
        ],
        [
          ["--replay", join(dir, "rec")],
          /--replay cannot be combined with --plan/,
        ],
        [["--trace", join(dir, "t.ndjson")], /--trace cannot be combined/],
        [["--timings"], /--timings cannot be combined/],
        [["--write-baseline"], /cannot be combined/],
        [["--only", "no-such-check"], /unknown check/],
        [["--changed-since", "7d"], /--changed-since needs an update set or/],
      ]) {
        const res = await runCli([...base, ...extra], { cwd: dir });
        assert.equal(res.status, 2, `${extra.join(" ")}: ${res.stderr}`);
        assert.match(res.stderr, message, extra.join(" "));
      }
      for (const cmd of [["doctor"], ["verify", "--report", "x.json"]]) {
        const res = await runCli([...cmd, "-i", instance.url, "--plan"], {
          cwd: dir,
        });
        assert.equal(res.status, 2, res.stderr);
        assert.match(
          res.stderr,
          /--plan \/ --max-requests \/ --rerun-failed apply to run only/,
        );
      }
    });
    assert.equal(instance.state.requests, 0);
  } finally {
    await instance.stop();
  }
});

// --- --max-requests -----------------------------------------------------------

/** The gate used below: no check reads, so only the run's own reads count. */
const NO_READ = ["--scope", "x_acme_app", "--only", "instance-url-configured"];

test("CLI: --max-requests rejects a malformed value and --write-baseline (exit 2)", async () => {
  for (const value of ["0", "-1", "1.5", "abc", "1000001", ""]) {
    const res = await runCli([
      "run",
      "-i",
      "https://dev12345.service-now.com",
      `--max-requests=${value}`,
    ]);
    assert.equal(res.status, 2, `${value}: ${res.stderr}`);
  }
  const res = await runCli([
    "run",
    "-i",
    "https://dev12345.service-now.com",
    "--max-requests",
    "5",
    "--write-baseline",
  ]);
  assert.equal(res.status, 2);
  assert.match(
    res.stderr,
    /--max-requests and --write-baseline cannot be combined/,
  );
});

test("CLI: a budget spent where the refusal was swallowed still exits 3, partial", async () => {
  // The seal reads sys_scope and sys_metadata (2 requests); the one check
  // reads nothing and passes; the coverage read after it is refused and
  // swallowed into an incomplete summary. Every check row is green.
  const instance = await startInstance();
  try {
    const res = await runCli([
      "run",
      "-i",
      instance.url,
      ...NO_READ,
      "--max-requests",
      "2",
      "--json",
    ]);
    assert.equal(res.status, 3, res.stderr);
    assert.equal(instance.state.requests, 2);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.ok, false);
    assert.equal(doc.partial, true);
    const { report } = doc.runs[0];
    assert.equal(report.partial, true);
    assert.deepEqual(report.partialReasons, ["max-requests"]);
    const check = report.results.find(
      (r) => r.name === "instance-url-configured",
    );
    assert.notEqual(check.status, "fail");
    const row = report.results.find((r) => r.name === "preflight:max-requests");
    assert.equal(row.status, "error");
    assert.equal(row.kind, "runner");
    assert.match(row.message, /sent 2 requests, 1 more request was refused/);
    // The seal is incomplete, so verify could never accept this report.
    assert.equal(report.seal.complete, false);
    assert.equal(report.seal.digest, undefined);
    assert.match(report.seal.note, /--max-requests/);
    assert.doesNotMatch(res.stdout + res.stderr, /ci\.user|pw-xyzzy-81/);

    // The same gate with room to spare passes: the budget is what failed it.
    const ok = await runCli([
      "run",
      "-i",
      instance.url,
      ...NO_READ,
      "--max-requests",
      "50",
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stdout, /partial/i);
  } finally {
    await instance.stop();
  }
});

test("CLI: a spent budget stops the run before the waiting checks start", async () => {
  const instance = await startInstance();
  try {
    const res = await runCli([
      "run",
      "-i",
      instance.url,
      "--scope",
      "x_acme_app",
      "--max-requests",
      "1",
      "--concurrency",
      "1",
    ]);
    assert.equal(res.status, 3, res.stderr);
    assert.equal(instance.state.requests, 1);
    assert.match(res.stdout, /^! Partial run \(--max-requests\): /);
    assert.match(res.stdout, /before this check started/);
    assert.match(res.stdout, /E preflight:max-requests: /);
    assert.match(res.stdout, /\(partial run, not the gate's verdict\)\n/);
  } finally {
    await instance.stop();
  }
});

test("CLI: no baseline, policy, --fail-on or --output turns a spent budget into a pass", async () => {
  const instance = await startInstance();
  try {
    await withDir(async (dir) => {
      // A baseline recorded from a full run of the same gate.
      const baseline = join(dir, "baseline.json");
      const rec = await runCli(
        ["run", "-i", instance.url, ...NO_READ, `--write-baseline=${baseline}`],
        { cwd: dir },
      );
      assert.equal(rec.status, 0, rec.stderr);
      const json = join(dir, "out", "gate.json");
      const junit = join(dir, "out", "gate.xml");
      const sarif = join(dir, "out", "gate.sarif");
      const md = join(dir, "out", "gate.md");
      const ghOutput = join(dir, "gh-output");
      writeFileSync(ghOutput, "");
      const res = await runCli(
        [
          "run",
          "-i",
          instance.url,
          ...NO_READ,
          "--max-requests",
          "2",
          `--baseline=${baseline}`,
          "--severity",
          "instance-url-configured=warn",
          "--fail-on",
          "fail",
          "--format",
          "github",
          "--output",
          `json=${json}`,
          "--output",
          `junit=${junit}`,
          "--output",
          `sarif=${sarif}`,
          "--output",
          `markdown=${md}`,
        ],
        { cwd: dir, env: { GITHUB_OUTPUT: ghOutput } },
      );
      assert.equal(res.status, 3, res.stderr);
      assert.match(res.stdout, /^::warning title=holdshort partial run::/);
      assert.match(res.stdout, /::error title=preflight%3Amax-requests::/);
      const doc = JSON.parse(readFileSync(json, "utf8"));
      assert.equal(doc.ok, false);
      assert.equal(doc.runs[0].report.partial, true);
      assert.match(
        readFileSync(junit, "utf8"),
        /<property name="partial" value="true" \/>/,
      );
      const log = JSON.parse(readFileSync(sarif, "utf8"));
      assert.equal(log.runs[0].properties.partial, true);
      assert.equal(log.runs[0].invocations[0].executionSuccessful, false);
      assert.match(readFileSync(md, "utf8"), /❌ failed \(partial run\)/);
      const outputs = readFileSync(ghOutput, "utf8");
      assert.match(outputs, /^ok=false\n/);
      assert.match(outputs, /\npartial=true\n$/);
    });
  } finally {
    await instance.stop();
  }
});

test("CLI: --all exits 3 when one instance spends its budget", async () => {
  const dev = await startInstance();
  const prod = await startInstance();
  try {
    await withDir(async (dir) => {
      writeRegistry(dir, {
        // dev targets no scope: no own reads, the budget is never touched.
        dev: { url: dev.url, stage: "dev", promotesTo: "prod" },
        prod: {
          url: prod.url,
          stage: "prod",
          promotesTo: null,
          scope: "x_acme_app",
        },
      });
      const res = await runCli(
        [
          "run",
          "--all",
          "--only",
          "instance-url-configured",
          "--max-requests",
          "2",
        ],
        { cwd: dir },
      );
      assert.equal(res.status, 3, res.stderr);
      assert.match(res.stdout, /== prod ==\n! Partial run/);
      assert.match(res.stdout, /Failed on: prod\. Partial run on: prod/);
      assert.doesNotMatch(res.stdout, /All 2 instance\(s\) passed/);
      assert.equal(dev.state.requests, 0);
      assert.equal(prod.state.requests, 2);
    });
  } finally {
    await dev.stop();
    await prod.stop();
  }
});

test("CLI: with --controls, a spent budget never shows a control as passed; --plan refuses --controls", async () => {
  const instance = await startInstance();
  try {
    await withDir(async (dir) => {
      const mapping = join(dir, "controls.json");
      writeFileSync(mapping, JSON.stringify({ "AC-1": ["connectivity-auth"] }));
      const gate = [
        "run",
        "-i",
        instance.url,
        "--scope",
        "x_acme_app",
        "--only",
        "connectivity-auth",
        "--controls",
        mapping,
        "--format",
        "markdown",
      ];
      // A full run: the check passes, so does the control.
      const full = await runCli(gate, { cwd: dir });
      assert.equal(full.status, 0, full.stderr);
      assert.match(full.stdout, /AC-1/);
      assert.doesNotMatch(full.stdout, /not run/);
      // Seal (2) and the check (1) fit; the coverage read is refused.
      const res = await runCli([...gate, "--max-requests", "3"], { cwd: dir });
      assert.equal(res.status, 3, res.stderr);
      const line = res.stdout.split("\n").find((l) => l.includes("AC-1"));
      assert.ok(line, res.stdout);
      assert.match(line, /not run/);
      assert.doesNotMatch(line, /✅/);

      const plan = await runCli(
        ["run", "-i", instance.url, "--plan", "--controls", mapping],
        { cwd: dir },
      );
      assert.equal(plan.status, 2, plan.stderr);
      assert.match(plan.stderr, /--controls cannot be combined with --plan/);
    });
  } finally {
    await instance.stop();
  }
});
