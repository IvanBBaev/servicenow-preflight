// N-30: the credential commands. Every `SNPF_*_CMD` variable names a command
// that prints one secret; the rules are the same for all of them, so each test
// here runs over the whole list (the password command included).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { reportOf } from "./helpers/json-report.js";
import {
  BIN,
  HELPER,
  HELPERS,
  cleanEnv,
  cli,
  cmd,
  load,
  marker,
  project,
  refusal,
  removeHelpers,
} from "./helpers/secret-command.js";

test.after(removeHelpers);

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .trim();
const PEM_FILE = join(HELPERS, "jwt-key.pem");
writeFileSync(PEM_FILE, `${PEM}\n`);

const CLIENT = { SNPF_OAUTH_CLIENT_ID: "client" };
const CLIENT_PAIR = {
  ...CLIENT,
  SNPF_OAUTH_CLIENT_SECRET: "client-secret-placeholder",
};

/**
 * One row per secret: its `_CMD` variable, the variable it stands in for, the
 * noun messages use, the other variables its auth method needs (`env`), the
 * `kind` that method resolves to, where the value lands (`read`), a fake
 * `value` and how it reads back (`expected`: the same rule as the plain
 * variable), and a config-file key that must be refused (`configKey`).
 */
const SECRETS = [
  {
    command: "SNPF_PASSWORD_CMD",
    plain: "SNPF_PASS",
    noun: "password",
    env: { SNPF_USER: "someone" },
    kind: "basic",
    read: (l) => l.auth.pass,
    value: "fake pass value",
    // A password keeps its spaces; only the line break is cut.
    expected: "  fake pass value  ",
    configKey: "passwordCmd",
  },
  {
    command: "SNPF_TOKEN_CMD",
    plain: "SNPF_TOKEN",
    noun: "token",
    env: {},
    kind: "oauth",
    read: (l) => l.auth.token,
    value: "fake-bearer-value",
    expected: "fake-bearer-value",
    configKey: "tokenCmd",
  },
  {
    command: "SNPF_API_KEY_CMD",
    plain: "SNPF_API_KEY",
    noun: "API key",
    env: {},
    kind: "apikey",
    read: (l) => l.auth.apiKey,
    value: "fake-api-key-value",
    expected: "fake-api-key-value",
    configKey: "api_key_command",
  },
  {
    command: "SNPF_OAUTH_CLIENT_SECRET_CMD",
    plain: "SNPF_OAUTH_CLIENT_SECRET",
    noun: "client secret",
    env: CLIENT,
    kind: "oauth-client",
    read: (l) => l.auth.clientSecret,
    value: "fake-client-secret-value",
    expected: "fake-client-secret-value",
    configKey: "oauthClientSecretCmd",
    gap: /^SNPF_OAUTH_CLIENT_SECRET is set but SNPF_OAUTH_CLIENT_ID is not\. \(SNPF_OAUTH_CLIENT_SECRET_CMD stands in for SNPF_OAUTH_CLIENT_SECRET\.\)$/,
  },
  {
    command: "SNPF_OAUTH_REFRESH_TOKEN_CMD",
    plain: "SNPF_OAUTH_REFRESH_TOKEN",
    noun: "refresh token",
    env: CLIENT_PAIR,
    kind: "oauth-refresh",
    read: (l) => l.auth.refreshToken,
    value: "fake-refresh-value",
    expected: "fake-refresh-value",
    configKey: "refreshTokenCommand",
    gap: /^SNPF_OAUTH_REFRESH_TOKEN is set but SNPF_OAUTH_CLIENT_ID and SNPF_OAUTH_CLIENT_SECRET are not\. \(SNPF_OAUTH_REFRESH_TOKEN_CMD stands in for SNPF_OAUTH_REFRESH_TOKEN\.\)$/,
  },
  {
    command: "SNPF_OAUTH_JWT_KEY_CMD",
    plain: "SNPF_OAUTH_JWT_KEY",
    noun: "private key",
    env: CLIENT,
    kind: "oauth-jwt",
    read: (l) => l.auth.privateKey,
    // A PEM key is the one secret of several lines.
    print: () => cmd("cat", PEM_FILE),
    value: PEM,
    expected: PEM,
    multiline: true,
    configKey: "jwtKeyCmd",
    gap: /^SNPF_OAUTH_JWT_KEY is set but .*SNPF_OAUTH_CLIENT_ID.* not\. \(SNPF_OAUTH_JWT_KEY_CMD stands in for SNPF_OAUTH_JWT_KEY\.\)$/,
  },
  {
    command: "SNPF_OAUTH_JWT_ASSERTION_CMD",
    plain: "SNPF_OAUTH_JWT_ASSERTION",
    noun: "assertion",
    env: CLIENT,
    kind: "oauth-jwt",
    read: (l) => l.auth.assertion,
    value: "fake.assertion.value",
    expected: "fake.assertion.value",
    configKey: "jwt_assertion_cmd",
  },
  {
    command: "SNPF_MTLS_PASSPHRASE_CMD",
    plain: "SNPF_MTLS_PASSPHRASE",
    noun: "passphrase",
    env: { SNPF_MTLS_CERT: "fake-cert-pem", SNPF_MTLS_KEY: "fake-key-pem" },
    kind: undefined,
    read: (l) => l.tls.passphrase,
    value: "fake key passphrase",
    expected: "  fake key passphrase  ",
    configKey: "mtlsPassphraseCmd",
    // No certificate: there is nothing to unlock.
    unused: {},
    unusedWarning:
      /^SNPF_MTLS_PASSPHRASE_CMD was not run: no client certificate is set \(SNPF_MTLS_CERT and SNPF_MTLS_KEY\)\.$/,
  },
  {
    command: "SNPF_MFA_TOTP_SECRET_CMD",
    plain: "SNPF_MFA_TOTP_SECRET",
    noun: "TOTP secret",
    env: { SNPF_USER: "someone", SNPF_PASS: "fake-pass" },
    kind: "basic",
    read: (l) => l.auth.mfa.totpSecret,
    value: "JBSWY3DPEHPK3PXP",
    expected: "JBSWY3DPEHPK3PXP",
    configKey: "totpSecretCommand",
  },
];

/** The command that prints `s.value` (padded, CRLF-ended). */
const printing = (s) => (s.print ? s.print() : cmd("print", s.value));
/** `SNPF_X` as `SNPF_DEV_X`. */
const dev = (name) => name.replace(/^SNPF_/, "SNPF_DEV_");
/** An environment whose auth method takes none of `s`'s secret. */
const elsewhere = (s) =>
  s.unused ??
  (s.kind === "apikey"
    ? { SNPF_AUTH: "token", SNPF_TOKEN: "fake-token" }
    : { SNPF_AUTH: "apikey", SNPF_API_KEY: "fake-api-key" });

for (const s of SECRETS) {
  const { command, plain, noun } = s;

  test(`${command}: the command's output is the ${noun}`, async () => {
    const { loaded, warnings } = await load({
      ...s.env,
      [command]: printing(s),
    });
    assert.equal(loaded.auth?.kind, s.kind);
    assert.equal(s.read(loaded), s.expected);
    // The value is not written into the returned environment.
    assert.equal(loaded.env[plain], undefined);
    assert.deepEqual(loaded.credentialCommands, [command]);
    assert.deepEqual(warnings, []);
  });

  test(`${command}: a failure is exit 2 naming the variable, never the output`, async () => {
    assert.equal(
      await refusal({ ...s.env, [command]: cmd("fail") }),
      `${command} exited with status 3; its output is not shown.`,
    );
    const started = Date.now();
    assert.equal(
      await refusal(
        { ...s.env, [command]: cmd("sleep") },
        { passwordCommandTimeoutMs: 1000 },
      ),
      `${command} did not finish within 1 s and was stopped.`,
    );
    assert.ok(Date.now() - started < 60_000);
    assert.equal(
      await refusal({ ...s.env, [command]: cmd("empty") }),
      `${command} printed no ${noun}.`,
    );
    if (!s.multiline) {
      assert.equal(
        await refusal({ ...s.env, [command]: cmd("lines") }),
        `${command} printed more than one line; it must print the ${noun} only.`,
      );
    }
    const missing = join(HELPERS, "no-such-program");
    const notFound = await refusal({ ...s.env, [command]: `"${missing}" x` });
    assert.equal(
      notFound,
      `${command} could not be started: the program was not found (ENOENT).`,
    );
    assert.ok(!notFound.includes(HELPERS));
    // No shell: a relative path is refused, and shell syntax is only argv.
    assert.match(
      await refusal({ ...s.env, [command]: "bin/get-secret" }),
      new RegExp(
        `^${command} must name the program by absolute path or by a bare name on PATH`,
      ),
    );
    const m = marker();
    assert.match(
      await refusal({
        ...s.env,
        [command]: `${cmd("fail")} ; ${cmd("marker", m.path)}`,
      }),
      /exited with status 3/,
    );
    m.assertNotRun("a second command after ;");
  });

  test(`${command}: refused in .env and in the config file, never run`, async () => {
    for (const key of [command, dev(command)]) {
      const m = marker();
      const message = await refusal(s.env, {
        // Backticks: a literal .env value that may hold the double quotes.
        files: { ".env": `${key}=\`${cmd("marker", m.path)}\`\n` },
      });
      assert.match(
        message,
        new RegExp(
          `^${key} in \\.env is refused: a repository file cannot choose a program`,
        ),
      );
      m.assertNotRun(`${key} in .env`);
    }
    const m = marker();
    for (const config of [
      { [s.configKey]: "op read x" },
      { options: { [command]: "op read x" } },
    ]) {
      const message = await refusal(
        { ...s.env, [command]: cmd("marker", m.path) },
        { files: { "preflight.config.json": JSON.stringify(config) } },
      );
      assert.ok(
        message.includes(
          `looks like a ${noun} command. ${command} is read only from the real environment`,
        ),
        message,
      );
      m.assertNotRun(JSON.stringify(config));
    }
  });

  test(`${command}: with ${plain} at the same level it is refused; the instance-specific one wins`, async () => {
    const m = marker();
    const both = { ...s.env, [command]: cmd("marker", m.path) };
    const refused = new RegExp(
      `^Both ${plain} and ${command} are set: set only one of them, holdshort does not guess which ${noun} to use\\.$`,
    );
    assert.match(await refusal({ ...both, [plain]: s.value }), refused);
    assert.match(
      await refusal(both, {
        files: { ".env": `${plain}="${s.value.replace(/\n/g, "\\n")}"\n` },
      }),
      refused,
    );
    // SNPF_DEV_X_CMD beats a shared SNPF_X.
    const own = await load(
      { ...s.env, [plain]: s.value, [dev(command)]: printing(s) },
      { envPrefix: "dev" },
    );
    assert.equal(s.read(own.loaded), s.expected);
    assert.deepEqual(own.loaded.credentialCommands, [dev(command)]);
    // SNPF_DEV_X beats a shared SNPF_X_CMD, which is not run.
    const shared = await load(
      { ...both, [dev(plain)]: s.value },
      { envPrefix: "dev" },
    );
    assert.equal(s.read(shared.loaded).trim(), s.value);
    assert.deepEqual(shared.warnings, [
      `${command} was not run: ${dev(plain)} is set, and the instance-specific variable wins.`,
    ]);
    assert.equal(shared.loaded.credentialCommands, undefined);
    // Both instance-specific: refused.
    assert.match(
      await refusal(
        {
          ...s.env,
          [dev(plain)]: s.value,
          [dev(command)]: cmd("marker", m.path),
        },
        { envPrefix: "dev" },
      ),
      new RegExp(`^Both ${dev(plain)} and ${dev(command)} are set`),
    );
    m.assertNotRun("both");
  });

  test(`${command}: not run when its auth method is not in use, nor without credentials`, async () => {
    const m = marker();
    const { loaded, warnings } = await load({
      ...elsewhere(s),
      [command]: cmd("marker", m.path),
    });
    assert.deepEqual(warnings.length, 1, warnings.join("\n"));
    assert.match(
      warnings[0],
      s.unusedWarning ??
        new RegExp(
          `^${command} was not run: the auth method in use \\(${loaded.auth.kind}\\) needs no ${noun}\\.$`,
        ),
    );
    assert.equal(loaded.credentialCommands, undefined);
    m.assertNotRun("another method");
    // A load without credentials (replay, config validate) never runs it.
    const offline = await load(
      { ...s.env, [command]: cmd("marker", m.path) },
      { credentials: false },
    );
    assert.equal(offline.loaded.auth, undefined);
    assert.equal(offline.loaded.tls, undefined);
    m.assertNotRun("credentials: false");
    // `runPasswordCommand: false` (run --plan) checks the line, starts nothing.
    const plan = await load(
      { ...s.env, [command]: cmd("marker", m.path) },
      { runPasswordCommand: false },
    );
    assert.deepEqual(plan.loaded.credentialCommands, [command]);
    m.assertNotRun("runPasswordCommand: false");
    assert.match(
      await refusal(
        { ...s.env, [command]: "./get-secret" },
        { runPasswordCommand: false },
      ),
      new RegExp(`^${command} must name the program by`),
    );
  });

  test(`${command}: an unexpanded Azure variable counts as unset and is not started`, async () => {
    for (const key of [command, dev(command)]) {
      const azure = { TF_BUILD: "True", [key]: "$(SomeSecretCmd)" };
      const { loaded, warnings } = await load(azure, { envPrefix: "dev" });
      assert.equal(loaded.auth, undefined);
      assert.equal(loaded.credentialCommands, undefined);
      assert.deepEqual(warnings.length, 1, warnings.join("\n"));
      assert.match(
        warnings[0],
        new RegExp(`^${key} holds an unexpanded Azure Pipelines variable`),
      );
      // Outside Azure the same text is a command line, and fails as one.
      assert.match(
        await refusal(
          { ...s.env, [key]: "$(SomeSecretCmd)" },
          { envPrefix: "dev" },
        ),
        new RegExp(`^${key} could not be started`),
      );
    }
  });

  if (s.gap) {
    test(`${command}: a credential gap names the variable the command stands in for`, async () => {
      const m = marker();
      assert.match(await refusal({ [command]: cmd("marker", m.path) }), s.gap);
      m.assertNotRun("gap");
    });
  }
}

test("a gap that does not involve the command's variable carries no note", async () => {
  const m = marker();
  assert.equal(
    await refusal({
      SNPF_USER: "someone",
      SNPF_MTLS_PASSPHRASE_CMD: cmd("marker", m.path),
    }),
    "SNPF_USER is set but SNPF_PASS is not.",
  );
  m.assertNotRun("gap");
});

test("a command value that is not a TOTP seed is refused without echoing it", async () => {
  const message = await refusal({
    SNPF_USER: "someone",
    SNPF_PASS: "fake-pass",
    SNPF_MFA_TOTP_SECRET_CMD: cmd("print", "not-a-seed-0189"),
  });
  assert.equal(
    message,
    "SNPF_MFA_TOTP_SECRET_CMD printed a value that is not a valid base32 TOTP seed (A-Z, 2-7).",
  );
});

test("several commands in one load each run once, for the method in use only", async () => {
  const counts = join(HELPERS, "counts-load");
  const m = marker();
  const { loaded, warnings } = await load({
    SNPF_OAUTH_CLIENT_ID: "client",
    SNPF_OAUTH_CLIENT_SECRET_CMD: cmd("count", counts, "fake-client-secret"),
    SNPF_OAUTH_REFRESH_TOKEN_CMD: cmd("count", counts, "fake-refresh"),
    SNPF_TOKEN_CMD: cmd("marker", m.path),
    SNPF_USER: "someone",
    SNPF_PASSWORD_CMD: cmd("marker", m.path),
  });
  assert.equal(loaded.auth.kind, "oauth-refresh");
  assert.equal(loaded.auth.clientSecret, "fake-client-secret");
  assert.equal(loaded.auth.refreshToken, "fake-refresh");
  assert.deepEqual(loaded.credentialCommands, [
    "SNPF_OAUTH_CLIENT_SECRET_CMD",
    "SNPF_OAUTH_REFRESH_TOKEN_CMD",
  ]);
  assert.equal(readFileSync(counts, "utf8"), "ran\nran\n");
  assert.equal(warnings.length, 2, warnings.join("\n"));
  m.assertNotRun("password and token under oauth-refresh");
});

// --- the CLI ----------------------------------------------------------------

/** Every command variable set at once, each to a marker command. */
function allCommands(path) {
  return Object.fromEntries(
    SECRETS.map((s) => [s.command, cmd("marker", path)]),
  );
}

test("CLI: offline commands never run any credential command", () => {
  const dir = project({ "preflight.config.json": "{}" });
  const m = marker();
  const env = {
    SNPF_USER: "someone",
    ...CLIENT,
    SNPF_MTLS_CERT: "fake-cert-pem",
    SNPF_MTLS_KEY: "fake-key-pem",
    ...allCommands(m.path),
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
      ["init", "--yes", "--force"],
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

test("CLI: --plan runs no command, whichever method is in use, and refuses a bad one", () => {
  const dir = project();
  try {
    for (const s of SECRETS) {
      const m = marker();
      const plan = (command) =>
        cli(
          ["run", "--plan", "--instance", "https://127.0.0.1:1"],
          { ...s.env, [s.command]: command },
          dir,
        );
      const good = plan(cmd("marker", m.path));
      assert.equal(good.status, 0, `${s.command}: ${good.stderr}`);
      assert.match(good.stdout, /Credentials: resolved\./);
      assert.ok(!(good.stdout + good.stderr).includes("holdshort:command"));
      m.assertNotRun(`run --plan with ${s.command}`);

      const bad = plan("./get-secret");
      assert.equal(bad.status, 2, bad.stdout);
      assert.match(
        bad.stderr,
        new RegExp(`${s.command} must name the program by`),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: a failing command is exit 2 and its output and command line never show", () => {
  const dir = project();
  try {
    for (const s of SECRETS) {
      const res = cli(
        ["run", "--instance", "https://127.0.0.1:1"],
        { ...s.env, [s.command]: cmd("fail") },
        dir,
      );
      assert.equal(res.status, 2, res.stderr);
      assert.match(res.stderr, new RegExp(`${s.command} exited with status 3`));
      const out = res.stdout + res.stderr;
      for (const leak of [
        "LEAKED-STDOUT",
        "LEAKED-STDERR",
        HELPER,
        "helper.mjs",
      ]) {
        assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A mock instance: `/oauth_token.do` mints a token, every other path answers
 * an empty result. `rejectFirst` answers the first API request with a 401, so
 * a grant flow has to ask for a second token.
 */
async function startInstance({ rejectFirst = false } = {}) {
  const seen = { api: [], token: [] };
  let rejected = !rejectFirst;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url.startsWith("/oauth_token.do")) {
        seen.token.push(body);
        json(200, {
          access_token: `minted-${seen.token.length}`,
          expires_in: 1800,
        });
        return;
      }
      seen.api.push(req.headers);
      if (!rejected) {
        rejected = true;
        json(401, { error: { message: "User Not Authenticated" } });
        return;
      }
      json(200, { result: [] });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function cliAsync(args, env, cwd) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...cleanEnv(), ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const [status] = await once(child, "close");
  return { status, stdout, stderr };
}

/** Every file under `dir`, read as text and joined. */
function textUnder(dir) {
  let text = "";
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    text += entry.isDirectory() ? textUnder(path) : readFileSync(path, "utf8");
  }
  return text;
}

/** What the instance must have received for each secret, given its value. */
const ON_THE_WIRE = {
  SNPF_PASSWORD_CMD: (seen, s) =>
    seen.api.every(
      (h) =>
        h.authorization ===
        `Basic ${Buffer.from(`someone:${s.expected}`).toString("base64")}`,
    ),
  SNPF_TOKEN_CMD: (seen, s) =>
    seen.api.every((h) => h.authorization === `Bearer ${s.value}`),
  SNPF_API_KEY_CMD: (seen, s) =>
    seen.api.every((h) => h["x-sn-apikey"] === s.value),
  SNPF_OAUTH_CLIENT_SECRET_CMD: (seen, s) =>
    seen.token.length > 0 && seen.token.every((b) => b.includes(s.value)),
  SNPF_OAUTH_REFRESH_TOKEN_CMD: (seen, s) =>
    seen.token.length > 0 && seen.token.every((b) => b.includes(s.value)),
  // Signed with the key: the token request carries an assertion.
  SNPF_OAUTH_JWT_KEY_CMD: (seen) =>
    seen.token.length > 0 && seen.token.every((b) => /assertion=ey/.test(b)),
  SNPF_OAUTH_JWT_ASSERTION_CMD: (seen, s) =>
    seen.token.length > 0 && seen.token.every((b) => b.includes(s.value)),
  // The passphrase never leaves the machine: only the leaks are checked.
  SNPF_MTLS_PASSPHRASE_CMD: () => true,
  // The code follows the password, so the header is not the bare pair.
  SNPF_MFA_TOTP_SECRET_CMD: (seen) =>
    seen.api.every((h) =>
      /^someone:fake-pass\d{6}$/.test(
        Buffer.from(
          h.authorization.slice("Basic ".length),
          "base64",
        ).toString(),
      ),
    ),
};

for (const s of SECRETS.filter((x) => ON_THE_WIRE[x.command])) {
  test(`CLI: the ${s.command} value reaches the instance and nothing else (output, trace, recording, doctor)`, async () => {
    const instance = await startInstance();
    const dir = project();
    const env = { ...s.env, [s.command]: printing(s) };
    try {
      const run = await cliAsync(
        [
          "run",
          "--instance",
          instance.url,
          "--only",
          "connectivity-auth",
          "--json",
          "--record",
          "rec",
          "--trace",
          "trace.ndjson",
        ],
        env,
        dir,
      );
      assert.notEqual(run.status, 2, run.stderr);
      // The mock's fake certificate does not load, so no request is made.
      if (!s.env.SNPF_MTLS_CERT) {
        assert.ok(instance.seen.api.length > 0, run.stderr);
      }
      assert.ok(
        ON_THE_WIRE[s.command](instance.seen, s),
        JSON.stringify(instance.seen),
      );
      assert.ok(existsSync(join(dir, "rec")), run.stderr);
      const doctor = await cliAsync(
        ["doctor", "--instance", instance.url, "--json"],
        env,
        dir,
      );
      assert.notEqual(doctor.status, 2, doctor.stderr);
      const config = reportOf(doctor.stdout).results.find(
        (r) => r.name === "doctor-config",
      );
      assert.match(
        config.message,
        new RegExp(`; ${s.command} read from a command[;.]`),
      );
      const written =
        run.stdout +
        run.stderr +
        doctor.stdout +
        doctor.stderr +
        textUnder(join(dir, "rec")) +
        readFileSync(join(dir, "trace.ndjson"), "utf8");
      // The value itself, and for a key its body (any 24 characters of it).
      const needle = s.multiline
        ? s.value.split("\n")[2].slice(0, 24)
        : s.value;
      assert.ok(!written.includes(needle), `${s.command} value leaked`);
      assert.ok(!written.includes("helper.mjs"), "the command line leaked");
    } finally {
      instance.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("CLI: a command runs once per run, not once per token request", async () => {
  const instance = await startInstance({ rejectFirst: true });
  const dir = project();
  const counts = join(HELPERS, "counts-run");
  try {
    const run = await cliAsync(
      [
        "run",
        "--instance",
        instance.url,
        "--only",
        "connectivity-auth",
        "--json",
      ],
      {
        ...CLIENT,
        SNPF_OAUTH_CLIENT_SECRET_CMD: cmd("count", counts, "fake-secret-1"),
        SNPF_OAUTH_REFRESH_TOKEN_CMD: cmd("count", counts, "fake-refresh-1"),
      },
      dir,
    );
    assert.notEqual(run.status, 2, run.stderr);
    // The 401 made the client ask for a second token …
    assert.equal(instance.seen.token.length, 2, run.stdout + run.stderr);
    assert.ok(instance.seen.token.every((b) => b.includes("fake-refresh-1")));
    // … and neither command ran again for it.
    assert.equal(readFileSync(counts, "utf8"), "ran\nran\n");
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
