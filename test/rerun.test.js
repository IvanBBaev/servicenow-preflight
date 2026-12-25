// N-31: `run --rerun-failed <report>`. The report is untrusted: it is
// checked row by row and never echoed; only check names and the instance
// origin are taken from it. A re-run is always partial — in every format —
// its exit 0 says only that the re-run checks pass, its seal is never one
// `verify` accepts, and no control passes on a check it did not run.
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

import { parseFailedRun, RerunReportError } from "../build/rerun.js";
import { parseSealedRun, SealReportError } from "../build/seal-report.js";
import { rowExamines } from "../build/coverage.js";
import { defaultChecks } from "../build/index.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const KNOWN = defaultChecks.map((c) => c.name);
const SCOPE_ID = "0123456789abcdef0123456789abcdef";
const PASS = "pw-xyzzy-81";

const envelope = (runs) =>
  JSON.stringify({
    schemaVersion: 1,
    tool: { name: "holdshort", version: "0.0.0" },
    generatedAt: "2026-12-01T00:00:00.000Z",
    ok: false,
    runs,
  });

const row = (name, status, extra = {}) => ({
  name,
  status,
  message: "m",
  ...extra,
});

const run = (results, extra = {}) => ({
  url: "https://dev12345.service-now.com/some/path",
  report: { ok: false, summary: {}, results },
  ...extra,
});

// --- the report ------------------------------------------------------------

test("parseFailedRun takes the failed and errored checks, once each, and the origin", () => {
  const got = parseFailedRun(
    envelope([
      run([
        row("cors-rules", "fail"),
        row("table-crud-acl", "error"),
        row("cors-rules", "fail"),
        row("ui-page-acl", "warn"),
        row("module-roles", "pass"),
        // A check cut short by the runner is re-run too.
        row("public-pages", "fail", { kind: "runner" }),
        // Run-level rows are not checks.
        row("preflight", "fail", { kind: "runner" }),
        row("preflight:max-requests", "error", { kind: "runner" }),
        row("baseline", "warn", { kind: "baseline" }),
      ]),
    ]),
    undefined,
    KNOWN,
  );
  assert.deepEqual(got, {
    checks: ["cors-rules", "table-crud-acl", "public-pages"],
    url: "https://dev12345.service-now.com",
  });
});

test("a report with nothing to re-run is refused, saying why", () => {
  assert.throws(
    () =>
      parseFailedRun(
        envelope([run([row("cors-rules", "pass"), row("x-y", "warn")])]),
        undefined,
        KNOWN,
      ),
    /no failed or errored check, so there is nothing to re-run/,
  );
  assert.throws(
    () =>
      parseFailedRun(
        envelope([run([row("preflight", "fail", { kind: "runner" })])]),
        undefined,
        KNOWN,
      ),
    /run-level rows \(1\), not checks/,
  );
});

test("an unknown check name is refused; an unprintable one is counted, never shown", () => {
  assert.throws(
    () =>
      parseFailedRun(
        envelope([
          run([row("no-such-check", "fail"), row("test-drift", "fail")]),
        ]),
        undefined,
        KNOWN,
      ),
    (err) => {
      assert.ok(err instanceof RerunReportError);
      assert.match(err.message, /run does not run: no-such-check, test-drift/);
      return true;
    },
  );
  assert.throws(
    () =>
      parseFailedRun(
        envelope([run([row("evil\u001b[31m^ORsys_id!=x", "fail")])]),
        undefined,
        KNOWN,
      ),
    (err) => {
      assert.match(err.message, /1 unprintable name\(s\)/);
      assert.doesNotMatch(err.message, /evil|ORsys_id/);
      return true;
    },
  );
});

test("a malformed or ambiguous report is refused without echoing it", () => {
  const cases = [
    ["{not json", /not valid JSON/],
    [JSON.stringify({ schemaVersion: 2, runs: [] }), /not a holdshort JSON/],
    [envelope([]), /holds 0 runs/],
    [envelope([{ url: "https://x.example.com" }]), /no report object/],
    [
      envelope([run([{ name: "cors-rules", status: "boom" }])]),
      /not a holdshort result/,
    ],
    [envelope([run([{ status: "fail" }])]), /not a holdshort result/],
    [envelope([run([row("x".repeat(201), "fail")])]), /not a holdshort result/],
    [
      envelope([
        run([row("cors-rules", "fail")], { instance: "dev" }),
        run([], { instance: "prod" }),
      ]),
      /holds 2 runs \(dev, prod\); name the instance to re-run/,
    ],
  ];
  for (const [text, message] of cases) {
    assert.throws(
      () => parseFailedRun(text, undefined, KNOWN),
      (err) => {
        assert.ok(err instanceof RerunReportError, String(message));
        assert.match(err.message, message);
        return true;
      },
    );
  }
  // A multi-instance report re-runs the named instance's failures.
  const two = envelope([
    run([row("cors-rules", "fail")], { instance: "dev" }),
    run([row("ui-page-acl", "error")], { instance: "prod" }),
  ]);
  assert.deepEqual(parseFailedRun(two, "prod", KNOWN).checks, ["ui-page-acl"]);
  assert.throws(
    () => parseFailedRun(two, "test", KNOWN),
    /no run for instance "test"/,
  );
  // The report's URL is kept only as an origin, never with a path.
  assert.equal(
    parseFailedRun(
      envelope([
        run([row("cors-rules", "fail")], { url: "file:///etc/passwd" }),
      ]),
      undefined,
      KNOWN,
    ).url,
    undefined,
  );
});

test("verify refuses the report of a partial run, whatever its seal says", () => {
  const seal = {
    algorithm: "holdshort-seal-v1",
    source: "update set",
    target: SCOPE_ID,
    complete: true,
    digest: "a".repeat(64),
    records: 1,
  };
  for (const reasons of [["rerun-failed"], ["max-requests"]]) {
    const text = envelope([
      {
        url: "https://dev12345.service-now.com",
        report: {
          ok: true,
          results: [],
          summary: {},
          seal,
          partial: true,
          partialReasons: reasons,
        },
      },
    ]);
    assert.throws(
      () => parseSealedRun(text, undefined),
      (err) =>
        err instanceof SealReportError && /partial run/.test(err.message),
    );
  }
});

test("no row that read nothing counts as examined", () => {
  for (const r of [
    row("preflight:max-requests", "error", { kind: "runner" }),
    row("cors-rules", "fail", {
      kind: "runner",
      message: "Run aborted before this check started.",
    }),
    row("cors-rules", "error", {
      message:
        "Request refused: the run's request budget (--max-requests 1) is spent.",
    }),
  ]) {
    assert.equal(rowExamines(r), false, r.message);
  }
});

// --- CLI ----------------------------------------------------------------------

function runCli(args, { cwd = tmpdir(), env = {} } = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_") || key.startsWith("GITHUB_")) delete clean[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...clean, SNPF_USER: "ci.user", SNPF_PASS: PASS, ...env },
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

/** A local instance: `sys_scope` holds the app, every other table is empty. */
async function startInstance() {
  const state = { requests: 0, tables: [] };
  const server = createHttpServer((req, res) => {
    state.requests += 1;
    const table = new URL(req.url, "http://127.0.0.1").pathname
      .replace("/api/now/table/", "")
      .split("/")[0];
    state.tables.push(table);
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

async function withInstance(fn) {
  const instance = await startInstance();
  const dir = mkdtempSync(join(tmpdir(), "snpf-n31-"));
  try {
    await fn(instance, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
}

/** An earlier report of `url` where connectivity-auth failed and cors-rules passed. */
function writeReport(dir, url, results) {
  const path = join(dir, "gate.json");
  writeFileSync(
    path,
    envelope([
      run(
        results ?? [
          row("connectivity-auth", "fail"),
          row("cors-rules", "pass"),
          row("preflight", "fail", { kind: "runner" }),
        ],
        { url },
      ),
    ]),
  );
  return path;
}

test("CLI: a green re-run exits 0 and is marked partial in every format", async () => {
  await withInstance(async (instance, dir) => {
    const report = writeReport(dir, instance.url);
    const out = (f) => join(dir, "out", f);
    const res = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--update-set",
        SCOPE_ID,
        "--rerun-failed",
        report,
        "--output",
        `json=${out("r.json")}`,
        "--output",
        `junit=${out("r.xml")}`,
        "--output",
        `sarif=${out("r.sarif")}`,
        "--output",
        `markdown=${out("r.md")}`,
        "--output",
        `github=${out("r.gh")}`,
        "--output",
        `azure=${out("r.az")}`,
        "--output",
        `gitlab=${out("r.gl.json")}`,
        "--output",
        `sonar=${out("r.sonar.json")}`,
        "--output",
        `release=${out("r.release.md")}`,
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    // pretty
    assert.match(
      res.stdout,
      /^! Partial run \(--rerun-failed\): only the checks that failed/,
    );
    assert.match(res.stdout, /✓ connectivity-auth: /);
    assert.doesNotMatch(res.stdout, /cors-rules/);
    assert.match(
      res.stdout,
      /1 passed, 0 warnings, 0 failed \(partial run, not the gate's verdict\)/,
    );
    // json
    const doc = JSON.parse(readFileSync(out("r.json"), "utf8"));
    assert.equal(doc.ok, true);
    assert.equal(doc.partial, true);
    const rep = doc.runs[0].report;
    assert.equal(rep.partial, true);
    assert.deepEqual(rep.partialReasons, ["rerun-failed"]);
    assert.deepEqual(
      rep.results.map((r) => r.name),
      ["connectivity-auth"],
    );
    // The seal says why it is no seal; verify could never accept it.
    assert.equal(rep.seal.complete, false);
    assert.match(rep.seal.note, /--rerun-failed/);
    // junit / sarif
    assert.match(
      readFileSync(out("r.xml"), "utf8"),
      /<property name="partialReasons" value="rerun-failed" \/>/,
    );
    const sarif = JSON.parse(readFileSync(out("r.sarif"), "utf8")).runs[0];
    assert.deepEqual(sarif.properties.partialReasons, ["rerun-failed"]);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    // markdown / release
    assert.match(
      readFileSync(out("r.md"), "utf8"),
      /✅ passed \(partial run\)/,
    );
    const release = readFileSync(out("r.release.md"), "utf8");
    assert.doesNotMatch(release, /Gate verdict/);
    assert.match(release, /Partial run, not the gate verdict/);
    // github / azure
    assert.match(
      readFileSync(out("r.gh"), "utf8"),
      /^::warning title=holdshort partial run::Partial run \(--rerun-failed\)/,
    );
    assert.match(
      readFileSync(out("r.az"), "utf8"),
      /^##vso\[task\.logissue type=warning;code=holdshort\]holdshort: Partial run/,
    );
    // gitlab / sonar: the run is green, so the note is the only issue
    const gl = JSON.parse(readFileSync(out("r.gl.json"), "utf8"));
    assert.equal(gl.length, 1);
    assert.match(gl[0].description, /^Partial run \(--rerun-failed\)/);
    const sonar = JSON.parse(readFileSync(out("r.sonar.json"), "utf8"));
    assert.equal(sonar.issues.length, 1);
    assert.match(sonar.issues[0].primaryLocation.message, /^Partial run/);
    assert.doesNotMatch(res.stdout + res.stderr, /ci\.user|pw-xyzzy-81/);

    // verify refuses this report (exit 2) before any request.
    const before = instance.state.requests;
    const verify = await runCli(
      ["verify", "-i", instance.url, "--report", out("r.json")],
      { cwd: dir },
    );
    assert.equal(verify.status, 2, verify.stderr);
    assert.match(verify.stderr, /partial run/);
    assert.equal(instance.state.requests, before);
  });
});

test("CLI: a re-run that still fails exits 1; with a spent budget it exits 3", async () => {
  await withInstance(async (instance, dir) => {
    // update-set-state fails: the update set is not found on the instance.
    const report = writeReport(dir, instance.url, [
      row("update-set-state", "fail"),
    ]);
    const res = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--update-set",
        SCOPE_ID,
        "--rerun-failed",
        report,
        "--json",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 1, res.stderr);
    assert.equal(JSON.parse(res.stdout).runs[0].report.partial, true);

    const spent = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--update-set",
        SCOPE_ID,
        "--rerun-failed",
        report,
        "--max-requests",
        "1",
        "--json",
      ],
      { cwd: dir },
    );
    assert.equal(spent.status, 3, spent.stderr);
    assert.deepEqual(JSON.parse(spent.stdout).runs[0].report.partialReasons, [
      "max-requests",
      "rerun-failed",
    ]);
  });
});

test("CLI: --controls never passes a control whose checks the re-run did not run", async () => {
  await withInstance(async (instance, dir) => {
    const report = writeReport(dir, instance.url);
    const mapping = join(dir, "controls.json");
    writeFileSync(
      mapping,
      JSON.stringify({
        "AC-1": ["connectivity-auth"],
        "AC-2": ["connectivity-auth", "cors-rules"],
      }),
    );
    const res = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--rerun-failed",
        report,
        "--controls",
        mapping,
        "--format",
        "markdown",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    const line = (name) => res.stdout.split("\n").find((l) => l.includes(name));
    assert.ok(line("AC-2"), res.stdout);
    // The row's own state; its detail cell still shows what each check said.
    assert.match(line("AC-1"), /^\| ✅ \| AC-1 \| passed \|/);
    assert.match(
      line("AC-2"),
      /^\| ⏸️ \| AC-2 \| not run \| .*`cors-rules` not run/,
    );
  });
});

test("CLI: --plan --rerun-failed plans only the failed checks, with no request", async () => {
  await withInstance(async (instance, dir) => {
    const report = writeReport(dir, instance.url);
    const res = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--scope",
        "x_acme_app",
        "--rerun-failed",
        report,
        "--plan",
        "--json",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(instance.state.requests, 0);
    const [plan] = JSON.parse(res.stdout).plans;
    const runs = plan.checks
      .filter((c) => c.state === "runs")
      .map((c) => c.name);
    assert.deepEqual(runs, ["connectivity-auth"]);
    const cors = plan.checks.find((c) => c.name === "cors-rules");
    assert.equal(cors.state, "not selected");
    assert.match(cors.reason, /--rerun-failed/);
  });
});

test("CLI: unusable reports and combinations that make no sense exit 2 before any request", async () => {
  await withInstance(async (instance, dir) => {
    const report = writeReport(dir, instance.url);
    const none = join(dir, "green.json");
    writeFileSync(
      none,
      envelope([run([row("cors-rules", "pass")], { url: instance.url })]),
    );
    const other = join(dir, "other.json");
    writeFileSync(
      other,
      envelope([
        run([row("cors-rules", "fail")], {
          url: "https://dev12345.service-now.com",
        }),
      ]),
    );
    const nourl = join(dir, "nourl.json");
    writeFileSync(
      nourl,
      envelope([
        {
          report: {
            ok: false,
            summary: {},
            results: [row("cors-rules", "fail")],
          },
        },
      ]),
    );
    mkdirSync(join(dir, "adir"));
    const base = ["run", "-i", instance.url];
    for (const [extra, message] of [
      [["--rerun-failed", none], /nothing to re-run/],
      [["--rerun-failed", other], /another instance than the configured one/],
      [["--rerun-failed", nourl], /names no instance URL/],
      [
        ["--rerun-failed", join(dir, "missing.json")],
        /Cannot read the report .*ENOENT/,
      ],
      [["--rerun-failed", join(dir, "adir")], /not a regular file/],
      [
        ["--rerun-failed", report, "--only", "cors-rules"],
        /--only \/ --skip cannot be combined with --rerun-failed/,
      ],
      [
        ["--rerun-failed", report, "--skip", "cors-rules"],
        /cannot be combined with --rerun-failed/,
      ],
      [
        [
          "--rerun-failed",
          report,
          "--changed-since",
          "7d",
          "--scope",
          "x_acme_app",
        ],
        /--changed-since cannot be combined/,
      ],
      [
        ["--rerun-failed", report, "--write-baseline"],
        /--write-baseline cannot be combined/,
      ],
      [["--rerun-failed="], /requires a non-empty value/],
    ]) {
      const res = await runCli([...base, ...extra], { cwd: dir });
      assert.equal(res.status, 2, `${extra.join(" ")}: ${res.stderr}`);
      assert.match(res.stderr, message, extra.join(" "));
    }
    // --plan validates the report's instance as the run does.
    for (const path of [other, nourl]) {
      const res = await runCli([...base, "--rerun-failed", path, "--plan"], {
        cwd: dir,
      });
      assert.equal(res.status, 2, `--plan ${path}: ${res.stdout}`);
      assert.match(res.stderr, /another instance|names no instance URL/);
    }
    const all = await runCli(["run", "--all", "--rerun-failed", report], {
      cwd: dir,
    });
    assert.equal(all.status, 2);
    assert.match(all.stderr, /--all cannot be combined with --rerun-failed/);
    const doctor = await runCli(
      ["doctor", "-i", instance.url, "--rerun-failed", report],
      { cwd: dir },
    );
    assert.equal(doctor.status, 2);
    assert.match(doctor.stderr, /apply to run only/);
    assert.equal(instance.state.requests, 0);
  });
});
