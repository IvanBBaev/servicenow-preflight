// RR-62 (CFG-13…CFG-16): config type checks, switch/number parsing, migrate
// respecting `select`, and credential edge cases.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadConfig,
  parseConcurrency,
  parseRequestLimit,
  parseSwitch,
  resolveAuthFromEnv,
  resolveTlsFromEnv,
  UsageError,
} from "../build/config.js";
import { defaultChecks } from "../build/checks/index.js";
import { validateConfig } from "../build/options/config-schema.js";
import { migrateConfig } from "../build/options/migrate.js";

const ALL = defaultChecks;

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snpf-rr62-"));
}

/** Load a config file holding `config` with no ambient env or `.env`. */
async function loadWith(config, extra = {}) {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "preflight.config.json"), JSON.stringify(config));
    return await loadConfig(dir, { env: {}, dotenv: false, ...extra });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- CFG-13: switch and number parsing -----------------------------------

test("parseSwitch rejects inherited Object.prototype names", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"])
    assert.throws(() => parseSwitch(name, "SNPF_X"), UsageError, name);
  assert.equal(parseSwitch("true", "SNPF_X"), true);
  assert.equal(parseSwitch("off", "SNPF_X"), false);
});

test("number variables reject hex, exponent and other Number() spellings", () => {
  for (const raw of ["0x10", "1e1", "0b11", "0o7", "Infinity", " 1 2"])
    assert.throws(() => parseConcurrency(raw), UsageError, raw);
  assert.equal(parseConcurrency("4"), 4);
  for (const raw of ["0x10", "1e1", "1.5"])
    assert.throws(() => parseRequestLimit("maxInFlight", raw), UsageError, raw);
  for (const raw of ["0x1", "1e1", "Infinity"])
    assert.throws(() => parseRequestLimit("rps", raw), UsageError, raw);
  assert.equal(parseRequestLimit("rps", "0.5"), 0.5);
  assert.equal(parseRequestLimit("rps", ".5"), 0.5);
});

test("MFA digits and period reject hex and exponent values", () => {
  const base = {
    SNPF_USER: "alice",
    SNPF_PASS: "pw",
    SNPF_MFA_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
  };
  assert.throws(
    () => resolveAuthFromEnv({ ...base, SNPF_MFA_TOTP_PERIOD: "0x1e" }),
    UsageError,
  );
  assert.throws(
    () => resolveAuthFromEnv({ ...base, SNPF_MFA_TOTP_DIGITS: "6e0" }),
    UsageError,
  );
  const auth = resolveAuthFromEnv({ ...base, SNPF_MFA_TOTP_PERIOD: "30" });
  assert.equal(auth.mfa.period, 30);
});

// --- CFG-14: config-file core types and formats ---------------------------

test("loadConfig rejects wrongly typed core fields", async () => {
  const bad = [
    [{ instanceUrl: 42 }, /instanceUrl must be a string/],
    [{ instanceUrl: null }, /instanceUrl must be a string/],
    [{ scope: ["x_a"] }, /scope must be a string, got an array/],
    [{ updateSetId: { id: 1 } }, /updateSetId must be a string/],
    [{ select: "all" }, /select must be an object/],
    [{ select: { only: "a" } }, /select\.only must be an array of check names/],
    [{ select: { skip: [1] } }, /select\.skip must be an array of check names/],
    [{ options: "str" }, /options must be an object/],
  ];
  for (const [config, message] of bad)
    await assert.rejects(loadWith(config), message, JSON.stringify(config));
});

test("a non-string proxy is rejected even when env precedence wins", async () => {
  await assert.rejects(
    loadWith(
      { proxy: 3128 },
      { precedence: "env", env: { SNPF_PROXY: "http://p:1" } },
    ),
    UsageError,
  );
});

test("loadConfig rejects a malformed proxy URL", async () => {
  await assert.rejects(loadWith({ proxy: "::::" }), UsageError);
  await assert.rejects(
    loadWith({}, { env: { SNPF_PROXY: "ftp://proxy:21" } }),
    /SNPF_PROXY/,
  );
  const ok = await loadWith({ proxy: "http://proxy:3128" });
  assert.equal(ok.config.proxy, "http://proxy:3128");
});

test("MFA-looking keys are rejected at any depth of the config file", async () => {
  await assert.rejects(
    loadWith({ options: { totpSecret: "x" } }),
    /options\.totpSecret/,
  );
  await assert.rejects(
    loadWith({ checks: { "update-set": { nested: { otpCode: "1" } } } }),
    /otpCode/,
  );
});

test("validateConfig flags inherited names as unknown keys", () => {
  for (const key of ["constructor", "toString"]) {
    const top = validateConfig({ [key]: 1 }, ALL);
    assert.ok(top.length > 0, `top-level ${key}`);
    const name = ALL.find((c) => c.optionsSchema)?.name ?? ALL[0].name;
    const nested = validateConfig({ checks: { [name]: { [key]: 1 } } }, ALL);
    assert.ok(nested.length > 0, `checks.${name}.${key}`);
  }
});

test("validateConfig checks the format of URLs and identifiers", () => {
  const paths = (raw) => validateConfig(raw, ALL).map((i) => i.path);
  assert.deepEqual(paths({ instanceUrl: "not a url" }), ["instanceUrl"]);
  assert.deepEqual(paths({ proxy: "::::" }), ["proxy"]);
  assert.deepEqual(paths({ scope: "a^b" }), ["scope"]);
  assert.deepEqual(paths({ updateSetId: "x y" }), ["updateSetId"]);
  assert.deepEqual(
    paths({
      instanceUrl: "dev1.service-now.com",
      proxy: "http://proxy:3128",
      scope: "x_acme_app",
      updateSetId: "0123456789abcdef0123456789abcdef",
    }),
    [],
  );
});

// --- CFG-15: migrate respects `select` -----------------------------------

test("migrate does not hand options to checks the config deselects", () => {
  const owners = ALL.filter((c) =>
    Object.hasOwn(c.optionsSchema?.shape ?? {}, "languages"),
  ).map((c) => c.name);
  assert.ok(owners.length > 0);
  const [keep] = owners;
  const { config, moved, kept } = migrateConfig(
    { select: { only: [keep] }, options: { languages: "fr", custom: 1 } },
    ALL,
  );
  assert.deepEqual(moved.languages, [keep]);
  assert.deepEqual(Object.keys(config.checks), [keep]);
  assert.deepEqual(kept, ["custom"]);
  assert.deepEqual(config.options, { custom: 1 });

  const skipped = migrateConfig(
    { select: { skip: owners }, options: { languages: "fr" } },
    ALL,
  );
  assert.equal(skipped.changed, false);
  assert.deepEqual(skipped.kept, ["languages"]);
});

test("migrate reports a non-object options value", () => {
  const result = migrateConfig({ options: [1] }, ALL);
  assert.equal(result.changed, false);
  assert.match(result.problem, /options must be an object.*an array/);
});

// --- CFG-16: credential edge cases ---------------------------------------

test("an empty real variable does not mask a .env value", async () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, ".env"), "SNPF_USER=alice\nSNPF_PASS=pw\n");
    const loaded = await loadConfig(dir, {
      env: { SNPF_USER: "", SNPF_PASS: "  " },
    });
    assert.deepEqual(loaded.auth, { kind: "basic", user: "alice", pass: "pw" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("@file values resolve against the loadConfig cwd", async () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, "certs"));
    writeFileSync(join(dir, "certs", "c.pem"), "CERT");
    writeFileSync(join(dir, "certs", "k.pem"), "KEY");
    assert.notEqual(process.cwd(), dir);
    const loaded = await loadConfig(dir, {
      dotenv: false,
      env: { SNPF_MTLS_CERT: "@certs/c.pem", SNPF_MTLS_KEY: "@certs/k.pem" },
    });
    assert.deepEqual(loaded.tls, { cert: "CERT", key: "KEY" });
    const direct = resolveTlsFromEnv(
      { SNPF_MTLS_CERT: "@certs/c.pem", SNPF_MTLS_KEY: "@certs/k.pem" },
      undefined,
      dir,
    );
    assert.equal(direct.cert, "CERT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a JWT client without a secret is auto-detected as oauth-jwt", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_JWT_ASSERTION: "eyJ.a.b",
  });
  assert.equal(auth.kind, "oauth-jwt");
  assert.equal(auth.clientId, "cid");
});

test("passwords lose a trailing newline; a blank password is rejected", () => {
  const auth = resolveAuthFromEnv({ SNPF_USER: "alice", SNPF_PASS: "pw\r\n" });
  assert.equal(auth.pass, "pw");
  const inner = resolveAuthFromEnv({ SNPF_USER: "alice", SNPF_PASS: " p w " });
  assert.equal(inner.pass, " p w ");
  assert.throws(
    () => resolveAuthFromEnv({ SNPF_USER: "alice", SNPF_PASS: "   " }),
    UsageError,
  );
});
