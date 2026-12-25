// N-27: `run --controls <file>` end to end. Offline runs use
// `--only instance-url-configured`, which makes no request; the fail-closed
// cases point the run at an in-process server that counts requests, to prove
// a bad mapping stops the run before any of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { reportOf } from "./helpers/json-report.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

/** The environment without SNPF_* variables, plus `env`. */
function cleanEnv(env) {
  const out = { ...process.env };
  for (const key of Object.keys(out)) {
    if (key.startsWith("SNPF_") || key.startsWith("GITHUB_")) delete out[key];
  }
  return { ...out, ...env };
}

function runCli(args, { cwd, env } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: cleanEnv(env),
    encoding: "utf8",
  });
}

/** Async spawn, so the in-process server can answer while the CLI runs. */
function runCliAsync(args, { cwd, env } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: cleanEnv(env),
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

/** A loopback server that answers every Table API read with no rows. */
async function countingInstance() {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"result":[]}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests: () => requests,
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

const OFFLINE = [
  "run",
  "--only",
  "instance-url-configured",
  "--instance",
  "https://dev12345.service-now.com",
];

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-controls-cli-"));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const MAPPING = JSON.stringify({
  "Instance is configured": ["instance-url-configured"],
  "Access control": ["instance-url-configured", "table-crud-acl"],
});

test("run --controls adds the control table to markdown", () => {
  const dir = project({ "controls.json": MAPPING });
  try {
    const res = runCli(
      [...OFFLINE, "--format", "markdown", "--controls", "controls.json"],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(
      res.stdout.includes(
        "⚠️ **Controls: 1 of 2 passed (1 not run)**\n\n| | Control | Status | Checks |\n|---|---|---|---|\n" +
          "| ✅ | Instance is configured | passed | ✅ `instance-url-configured` passed |\n" +
          "| ⏸️ | Access control | not run | ✅ `instance-url-configured` passed<br>⏸️ `table-crud-acl` not run |\n",
      ),
      res.stdout,
    );
    // The `=` form works the same; the table never changes the exit code.
    const eq = runCli(
      [...OFFLINE, "--format=markdown", "--controls=controls.json"],
      {
        cwd: dir,
      },
    );
    assert.equal(eq.status, 0, eq.stderr);
    assert.equal(eq.stdout, res.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run --controls reaches --output markdown and the step summary, not other formats", () => {
  const dir = project({ "controls.json": MAPPING });
  try {
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "");
    const res = runCli(
      [
        ...OFFLINE,
        "--format",
        "json",
        "--output",
        "markdown=out.md",
        "--controls",
        "controls.json",
      ],
      { cwd: dir, env: { GITHUB_STEP_SUMMARY: summary } },
    );
    assert.equal(res.status, 0, res.stderr);
    // The json report is unchanged: no control data in it.
    assert.ok(!res.stdout.includes("Controls"));
    assert.equal(reportOf(res.stdout).results.length, 1);
    for (const file of [join(dir, "out.md"), summary]) {
      const md = readFileSync(file, "utf8");
      assert.match(md, /Controls: 1 of 2 passed \(1 not run\)/);
      assert.match(md, /\| ⏸️ \| Access control \| not run \|/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run --controls fails closed with exit 2 before any request", async () => {
  const instance = await countingInstance();
  const dir = project({
    "unknown.json": '{"C":["table-crud-acls"]}',
    "malformed.json": '{"C": [',
    "empty.json": "",
    "array.json": '["table-crud-acl"]',
    "shape.json": '{"C":"table-crud-acl"}',
    "none.json": "{}",
  });
  try {
    const base = [
      "run",
      "--instance",
      instance.url,
      "--allow-insecure-http",
      "--format",
      "markdown",
      "--controls",
    ];
    const cases = [
      [
        "unknown.json",
        /names unknown check\(s\): table-crud-acls\. Run "holdshort list"\. Did you mean: "table-crud-acls" → table-crud-acl\?/,
      ],
      ["malformed.json", /malformed\.json is not valid JSON\./],
      ["empty.json", /empty\.json is empty\./],
      ["array.json", /must be a JSON object/],
      ["shape.json", /control #1 must map to a non-empty list of check names/],
      ["none.json", /maps no controls/],
      [
        "missing.json",
        /Cannot read the control mapping .*missing\.json \(ENOENT\)/,
      ],
    ];
    for (const [file, re] of cases) {
      const res = await runCliAsync([...base, file], { cwd: dir });
      assert.equal(res.status, 2, `${file}: ${res.stderr}`);
      assert.match(res.stderr, re, file);
      assert.equal(res.stdout, "", file);
    }
    // A sanity run with a good file does reach the instance.
    writeFileSync(join(dir, "good.json"), '{"C":["connectivity-auth"]}');
    const good = await runCliAsync([...base, "good.json"], {
      cwd: dir,
      env: { SNPF_USER: "u", SNPF_PASS: "p" },
    });
    assert.notEqual(good.status, 2, good.stderr);
    const before = instance.requests();
    assert.ok(before > 0, "the good run made requests");

    // Not markdown: --controls would be silently ignored, so it is refused.
    writeFileSync(join(dir, "ok.json"), MAPPING);
    for (const format of ["pretty", "json", "sarif", "junit"]) {
      const res = await runCliAsync(
        [
          "run",
          "--instance",
          instance.url,
          "--allow-insecure-http",
          "--format",
          format,
          "--controls",
          "ok.json",
        ],
        { cwd: dir },
      );
      assert.equal(res.status, 2, `${format}: ${res.stderr}`);
      assert.match(
        res.stderr,
        /--controls adds a table to the markdown and html reports; use it with --format markdown or html, or --output markdown=<path> or html=<path>\./,
      );
    }
    assert.equal(instance.requests(), before, "no failed case made a request");
  } finally {
    await instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--controls is refused outside run and needs a value once", () => {
  const dir = project({ "controls.json": MAPPING });
  try {
    for (const [args, re] of [
      [
        ["list", "--controls", "controls.json"],
        /--controls applies to run only, not list\./,
      ],
      [
        ["drift", "a", "b", "--controls", "controls.json"],
        /--controls applies to run only, not drift\./,
      ],
      [["run", "--controls"], /Option --controls requires a value\./],
      [
        ["run", "--controls="],
        /Option --controls requires a non-empty value\./,
      ],
      [
        ["run", "--controls", "controls.json", "--controls", "controls.json"],
        /Option --controls was given more than once\./,
      ],
    ]) {
      const res = runCli(args, { cwd: dir });
      assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
      assert.match(res.stderr, re);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
