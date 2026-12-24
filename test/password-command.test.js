// N-30: SNPF_PASSWORD_CMD, the credential helper. The helpers are small node
// scripts run as `"<node>" "<script>" <mode>`, so the suite runs the same on
// Windows: no shell, no .cmd shims, no POSIX tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, UsageError } from "../build/config.js";
import { programProblem, splitCommandLine } from "../build/password-command.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const REPLAY = fileURLToPath(
  new URL("./fixtures/replay-sample", import.meta.url),
);

const HELPERS = mkdtempSync(join(tmpdir(), "snpf-n30-helpers-"));
const HELPER = join(HELPERS, "helper.mjs");
writeFileSync(
  HELPER,
  `import { writeFileSync } from "node:fs";
const [mode, arg] = process.argv.slice(2);
switch (mode) {
  case "ok":
    process.stdout.write(" fake pass value\\r\\n");
    break;
  case "fail":
    process.stdout.write("LEAKED-STDOUT");
    process.stderr.write("LEAKED-STDERR");
    process.exit(3);
    break;
  case "sleep":
    setTimeout(() => {}, 120000);
    break;
  case "empty":
    process.stdout.write("\\n");
    break;
  case "lines":
    process.stdout.write("fake-pass\\nlogin: someone\\n");
    break;
  case "marker":
    writeFileSync(arg, "ran");
    process.stdout.write("marker-pass\\n");
    break;
}
`,
);
test.after(() => rmSync(HELPERS, { recursive: true, force: true }));

/** The command line that runs the helper in `mode`. */
function cmd(mode, arg) {
  const parts = [process.execPath, HELPER, mode, ...(arg ? [arg] : [])];
  return parts.map((p) => `"${p}"`).join(" ");
}

/** A fresh project directory; `files` maps names to contents. */
function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-n30-"));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

async function load(env, { files, ...opts } = {}) {
  const dir = project(files);
  const warnings = [];
  try {
    const loaded = await loadConfig(dir, {
      env,
      onWarning: (m) => warnings.push(m),
      ...opts,
    });
    return { loaded, warnings };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function refusal(env, opts) {
  try {
    await load(env, opts);
  } catch (err) {
    assert.ok(err instanceof UsageError, String(err));
    return err.message;
  }
  assert.fail("expected a UsageError");
}

/** A marker path the helper writes when it runs, and a check it did not. */
function marker() {
  const path = join(HELPERS, `marker-${Math.random().toString(36).slice(2)}`);
  return {
    path,
    assertNotRun(label) {
      assert.ok(!existsSync(path), `${label}: the password command ran`);
    },
  };
}

// --- argv splitting and the program rule --------------------------------------

test("splitCommandLine: whitespace, quotes, no expansion", () => {
  assert.deepEqual(splitCommandLine("op read  op://v/i/p", "X"), [
    "op",
    "read",
    "op://v/i/p",
  ]);
  assert.deepEqual(
    splitCommandLine(`security find-generic-password -s 'my svc' -w`, "X"),
    ["security", "find-generic-password", "-s", "my svc", "-w"],
  );
  assert.deepEqual(
    splitCommandLine(`"C:\\Tools\\get pass.exe" --item="a \\"b\\""`, "X"),
    ["C:\\Tools\\get pass.exe", '--item=a "b"'],
  );
  assert.deepEqual(splitCommandLine("echo $HOME ~ *.txt | x", "X"), [
    "echo",
    "$HOME",
    "~",
    "*.txt",
    "|",
    "x",
  ]);
  assert.deepEqual(splitCommandLine(`a '' b`, "X"), ["a", "", "b"]);
  assert.throws(
    () => splitCommandLine(`op "read`, "SNPF_PASSWORD_CMD"),
    /SNPF_PASSWORD_CMD has an unterminated " quote/,
  );
  assert.throws(
    () => splitCommandLine("   ", "SNPF_PASSWORD_CMD"),
    /names no program/,
  );
});

test("programProblem: absolute path or bare name; no .cmd on Windows", () => {
  assert.equal(programProblem("/usr/bin/security", "darwin"), undefined);
  assert.equal(programProblem("op", "linux"), undefined);
  assert.match(programProblem("./get-pass", "linux"), /relative path/);
  assert.match(programProblem("bin/get-pass", "linux"), /relative path/);
  assert.equal(programProblem("C:\\Tools\\op.exe", "win32"), undefined);
  assert.match(programProblem("tools\\op.exe", "win32"), /relative path/);
  assert.match(
    programProblem("C:\\Tools\\pass.cmd", "win32"),
    /\.cmd or \.bat/,
  );
  assert.match(programProblem("get-pass.BAT", "win32"), /\.cmd or \.bat/);
});

// --- running it -------------------------------------------------------------

test("the command's output is the basic-auth password, trailing newline cut", async () => {
  const { loaded } = await load({
    SNPF_USER: "someone",
    SNPF_PASSWORD_CMD: cmd("ok"),
  });
  assert.equal(loaded.auth.kind, "basic");
  // Leading and inner spaces are part of a password; CRLF is not.
  assert.equal(loaded.auth.pass, " fake pass value");
  // The password is not written into the returned environment.
  assert.equal(loaded.env.SNPF_PASS, undefined);
});

test("oauth-password takes its password from the command too", async () => {
  const { loaded } = await load({
    SNPF_OAUTH_CLIENT_ID: "client",
    SNPF_OAUTH_CLIENT_SECRET: "client-secret-placeholder",
    SNPF_USER: "someone",
    SNPF_PASSWORD_CMD: cmd("ok"),
  });
  assert.equal(loaded.auth.kind, "oauth-password");
  assert.equal(loaded.auth.pass, " fake pass value");
});

test("a non-zero exit is exit 2 naming the variable and status, never the output", async () => {
  const message = await refusal({
    SNPF_USER: "someone",
    SNPF_PASSWORD_CMD: cmd("fail"),
  });
  assert.equal(
    message,
    "SNPF_PASSWORD_CMD exited with status 3; its output is not shown.",
  );
});

test("a command that runs past the timeout is stopped: exit 2", async () => {
  const started = Date.now();
  const message = await refusal(
    { SNPF_USER: "someone", SNPF_PASSWORD_CMD: cmd("sleep") },
    { passwordCommandTimeoutMs: 1000 },
  );
  assert.equal(
    message,
    "SNPF_PASSWORD_CMD did not finish within 1 s and was stopped.",
  );
  // Stopped, not waited for: far less than the helper's two minutes.
  assert.ok(Date.now() - started < 60_000);
});

test("empty output, several lines, a missing or relative program: exit 2", async () => {
  const user = { SNPF_USER: "someone" };
  assert.equal(
    await refusal({ ...user, SNPF_PASSWORD_CMD: cmd("empty") }),
    "SNPF_PASSWORD_CMD printed no password.",
  );
  assert.equal(
    await refusal({ ...user, SNPF_PASSWORD_CMD: cmd("lines") }),
    "SNPF_PASSWORD_CMD printed more than one line; it must print the password only.",
  );
  const missing = join(HELPERS, "no-such-program");
  const notFound = await refusal({
    ...user,
    SNPF_PASSWORD_CMD: `"${missing}" x`,
  });
  assert.equal(
    notFound,
    "SNPF_PASSWORD_CMD could not be started: the program was not found (ENOENT).",
  );
  assert.ok(!notFound.includes(HELPERS));
  assert.match(
    await refusal({ ...user, SNPF_PASSWORD_CMD: "bin/get-pass" }),
    /^SNPF_PASSWORD_CMD must name the program by absolute path or by a bare name on PATH/,
  );
});

// --- where it may come from -------------------------------------------------

test("a .env password command is refused with exit 2 and never run", async () => {
  for (const key of ["SNPF_PASSWORD_CMD", "SNPF_DEV_PASSWORD_CMD"]) {
    const m = marker();
    const message = await refusal(
      { SNPF_USER: "someone" },
      // Backticks: a literal .env value that may hold the double quotes.
      { files: { ".env": `${key}=\`${cmd("marker", m.path)}\`\n` } },
    );
    assert.match(
      message,
      new RegExp(
        `^${key} in \\.env is refused: a repository file cannot choose a program`,
      ),
    );
    m.assertNotRun(key);
  }
  // Even next to a real-environment command, the .env one is refused.
  const m = marker();
  await refusal(
    { SNPF_USER: "someone", SNPF_PASSWORD_CMD: cmd("marker", m.path) },
    { files: { ".env": "SNPF_PASSWORD_CMD=/bin/true\n" } },
  );
  m.assertNotRun("env + .env");
});

test("a config-file password command is refused with exit 2 and nothing runs", async () => {
  for (const config of [
    { passwordCmd: "op read x" },
    { options: { SNPF_PASSWORD_CMD: "op read x" } },
    { checks: { "connectivity-auth": { password_command: "x" } } },
  ]) {
    const m = marker();
    const message = await refusal(
      { SNPF_USER: "someone", SNPF_PASSWORD_CMD: cmd("marker", m.path) },
      { files: { "preflight.config.json": JSON.stringify(config) } },
    );
    assert.match(
      message,
      /looks like a password command\. SNPF_PASSWORD_CMD is read only from the real environment/,
    );
    m.assertNotRun(JSON.stringify(config));
  }
});

// --- precedence against SNPF_PASS -------------------------------------------

test("SNPF_PASS and SNPF_PASSWORD_CMD together are refused, from env or .env", async () => {
  const m = marker();
  const both = {
    SNPF_USER: "someone",
    SNPF_PASSWORD_CMD: cmd("marker", m.path),
  };
  assert.match(
    await refusal({ ...both, SNPF_PASS: "fake-pass" }),
    /^Both SNPF_PASS and SNPF_PASSWORD_CMD are set/,
  );
  assert.match(
    await refusal(both, { files: { ".env": "SNPF_PASS=fake-pass\n" } }),
    /^Both SNPF_PASS and SNPF_PASSWORD_CMD are set/,
  );
  m.assertNotRun("both");
});

test("per instance, the instance-specific variable wins; same level is refused", async () => {
  const user = { SNPF_USER: "someone" };
  // SNPF_DEV_PASSWORD_CMD beats a shared SNPF_PASS.
  const own = await load(
    { ...user, SNPF_PASS: "shared-fake", SNPF_DEV_PASSWORD_CMD: cmd("ok") },
    { envPrefix: "dev" },
  );
  assert.equal(own.loaded.auth.pass, " fake pass value");
  // SNPF_DEV_PASS beats a shared SNPF_PASSWORD_CMD, which is not run.
  const m = marker();
  const shared = await load(
    {
      ...user,
      SNPF_DEV_PASS: "dev-fake",
      SNPF_PASSWORD_CMD: cmd("marker", m.path),
    },
    { envPrefix: "dev" },
  );
  assert.equal(shared.loaded.auth.pass, "dev-fake");
  assert.ok(
    shared.warnings.some((w) =>
      /SNPF_PASSWORD_CMD was not run: SNPF_DEV_PASS is set/.test(w),
    ),
  );
  m.assertNotRun("SNPF_DEV_PASS");
  // Both instance-specific: refused.
  assert.match(
    await refusal(
      {
        ...user,
        SNPF_DEV_PASS: "dev-fake",
        SNPF_DEV_PASSWORD_CMD: cmd("marker", m.path),
      },
      { envPrefix: "dev" },
    ),
    /^Both SNPF_DEV_PASS and SNPF_DEV_PASSWORD_CMD are set/,
  );
  m.assertNotRun("both DEV");
});

test("the command is not run when the auth method needs no password", async () => {
  const m = marker();
  const { loaded, warnings } = await load({
    SNPF_TOKEN: "fake-token",
    SNPF_USER: "someone",
    SNPF_PASSWORD_CMD: cmd("marker", m.path),
  });
  assert.equal(loaded.auth.kind, "oauth");
  assert.ok(
    warnings.some((w) =>
      /was not run: the auth method in use \(oauth\) needs no password/.test(w),
    ),
  );
  m.assertNotRun("token");
  // Without SNPF_USER the gap is named, and nothing runs.
  assert.match(
    await refusal({ SNPF_PASSWORD_CMD: cmd("marker", m.path) }),
    /SNPF_PASS is set but SNPF_USER is not\. \(SNPF_PASSWORD_CMD stands in for SNPF_PASS\.\)/,
  );
  // A load without credentials (replay, config validate) never runs it.
  const offline = await load(
    { SNPF_USER: "someone", SNPF_PASSWORD_CMD: cmd("marker", m.path) },
    { credentials: false },
  );
  assert.equal(offline.loaded.auth, undefined);
  m.assertNotRun("credentials: false");
});

// --- the CLI ----------------------------------------------------------------

function cli(args, env, cwd) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_")) delete clean[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...clean, ...env },
    encoding: "utf8",
    timeout: 120_000,
  });
}

test("CLI: a failing command is exit 2 and its output and command line never show", () => {
  const dir = project();
  try {
    const res = cli(
      ["run", "--instance", "https://127.0.0.1:1"],
      { SNPF_USER: "someone", SNPF_PASSWORD_CMD: cmd("fail") },
      dir,
    );
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /SNPF_PASSWORD_CMD exited with status 3/);
    const out = res.stdout + res.stderr;
    for (const leak of [
      "LEAKED-STDOUT",
      "LEAKED-STDERR",
      HELPER,
      "helper.mjs",
    ]) {
      assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: offline commands never run the password command", () => {
  const dir = project({ "preflight.config.json": "{}" });
  const m = marker();
  const env = {
    SNPF_USER: "someone",
    SNPF_PASSWORD_CMD: cmd("marker", m.path),
  };
  try {
    for (const args of [
      ["list"],
      ["explain", "connectivity-auth"],
      ["--help"],
      ["run", "--help"],
      ["help", "auth"],
      ["config", "validate"],
      ["demo"],
      ["run", "--replay", REPLAY],
      ["run", "--plan", "--instance", "https://127.0.0.1:1"],
    ]) {
      const res = cli(args, env, dir);
      assert.notEqual(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
      m.assertNotRun(args.join(" "));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: --plan reports credentials from the command and still refuses a bad one", () => {
  const dir = project();
  const m = marker();
  const plan = (command) =>
    cli(
      ["run", "--plan", "--instance", "https://127.0.0.1:1"],
      { SNPF_USER: "someone", SNPF_PASSWORD_CMD: command },
      dir,
    );
  try {
    const good = plan(cmd("marker", m.path));
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /Credentials: resolved\./);
    assert.ok(!(good.stdout + good.stderr).includes("password-command"));
    m.assertNotRun("run --plan");

    const bad = plan("./get-pass");
    assert.equal(bad.status, 2, bad.stdout);
    assert.match(bad.stderr, /SNPF_PASSWORD_CMD must name the program by/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: the command's password is what the instance receives", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = project();
  try {
    const clean = { ...process.env };
    for (const key of Object.keys(clean)) {
      if (key.startsWith("SNPF_")) delete clean[key];
    }
    const child = spawn(
      process.execPath,
      [
        BIN,
        "run",
        "--instance",
        `http://127.0.0.1:${server.address().port}`,
        "--only",
        "connectivity-auth",
        "--json",
      ],
      {
        cwd: dir,
        env: { ...clean, SNPF_USER: "someone", SNPF_PASSWORD_CMD: cmd("ok") },
      },
    );
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const [status] = await once(child, "close");
    assert.notEqual(status, 2, out);
    assert.ok(seen.length > 0, out);
    const expected = `Basic ${Buffer.from("someone: fake pass value").toString("base64")}`;
    assert.ok(
      seen.every((h) => h === expected),
      JSON.stringify(seen),
    );
    assert.ok(!out.includes("fake pass value"));
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
