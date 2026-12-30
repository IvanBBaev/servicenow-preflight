import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadConfig,
  readDotEnv,
  resolveAuthFromEnv,
  resolveTlsFromEnv,
  namespacedEnv,
  UsageError,
} from "../build/config.js";

/** Make a fresh temp dir; caller removes it. */
function tempDir() {
  return mkdtempSync(join(tmpdir(), "snpf-cfg-"));
}

test("resolveAuthFromEnv prefers an OAuth token over basic creds", () => {
  const auth = resolveAuthFromEnv({
    SNPF_TOKEN: "tok123",
    SNPF_USER: "alice",
    SNPF_PASS: "secret",
  });
  assert.deepEqual(auth, { kind: "oauth", token: "tok123" });
});

test("resolveAuthFromEnv falls back to basic when only user+pass are set", () => {
  const auth = resolveAuthFromEnv({ SNPF_USER: "alice", SNPF_PASS: "secret" });
  assert.deepEqual(auth, { kind: "basic", user: "alice", pass: "secret" });
});

test("resolveAuthFromEnv returns undefined when no creds are present", () => {
  assert.equal(resolveAuthFromEnv({}), undefined);
});

test("resolveAuthFromEnv rejects a user without a pass (RR-4)", () => {
  assert.throws(
    () => resolveAuthFromEnv({ SNPF_USER: "alice" }),
    (err) => err instanceof UsageError && /SNPF_PASS is not/.test(err.message),
  );
});

test("loadConfig returns an empty config when no file is present", async () => {
  const dir = tempDir();
  try {
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.deepEqual(loaded.config, {});
    assert.equal(loaded.configPath, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig auto-discovers preflight.config.json", async () => {
  const dir = tempDir();
  try {
    writeFileSync(
      join(dir, "preflight.config.json"),
      JSON.stringify({
        instanceUrl: "https://dev12345.service-now.com",
        scope: "x_acme_app",
        updateSetId: "abc123",
        select: { skip: ["atf-run"] },
      }),
    );
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.equal(loaded.config.instanceUrl, "https://dev12345.service-now.com");
    assert.equal(loaded.config.scope, "x_acme_app");
    assert.equal(loaded.config.updateSetId, "abc123");
    assert.deepEqual(loaded.config.select, { skip: ["atf-run"] });
    assert.ok(loaded.configPath?.endsWith("preflight.config.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig honours an explicit relative --config path", async () => {
  const dir = tempDir();
  try {
    writeFileSync(
      join(dir, "custom.json"),
      JSON.stringify({ instanceUrl: "https://other.service-now.com" }),
    );
    const loaded = await loadConfig(dir, {
      configPath: "custom.json",
      skipDotEnv: true,
    });
    assert.equal(loaded.config.instanceUrl, "https://other.service-now.com");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig rejects an explicit --config path that does not exist", async () => {
  const dir = tempDir();
  try {
    // Fail closed: a typo'd --config must not degrade to the empty config and
    // let a run report green on checks it never loaded.
    await assert.rejects(
      () => loadConfig(dir, { configPath: "nope.json", skipDotEnv: true }),
      (err) => {
        assert.equal(err.name, "UsageError");
        assert.match(err.message, /Config file not found/);
        assert.match(err.message, /nope\.json/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig loads a JS config module's default export when allowed", async () => {
  const dir = tempDir();
  try {
    writeFileSync(
      join(dir, "preflight.config.mjs"),
      'export default { instanceUrl: "https://js.service-now.com", options: { languages: ["de"] } };\n',
    );
    const loaded = await loadConfig(dir, {
      skipDotEnv: true,
      allowConfigCode: true,
    });
    assert.equal(loaded.config.instanceUrl, "https://js.service-now.com");
    assert.deepEqual(loaded.config.options, { languages: ["de"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig reads instanceUrl from SNPF_INSTANCE when the file omits it", async () => {
  const dir = tempDir();
  const prev = process.env.SNPF_INSTANCE;
  process.env.SNPF_INSTANCE = "https://env.service-now.com";
  try {
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.equal(loaded.config.instanceUrl, "https://env.service-now.com");
  } finally {
    if (prev === undefined) delete process.env.SNPF_INSTANCE;
    else process.env.SNPF_INSTANCE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig reads proxy settings from SNPF_PROXY / SNPF_NO_PROXY when the file omits them (SR-5)", async () => {
  const dir = tempDir();
  const prev = {
    proxy: process.env.SNPF_PROXY,
    noProxy: process.env.SNPF_NO_PROXY,
  };
  process.env.SNPF_PROXY = "http://proxy.example.com:3128";
  process.env.SNPF_NO_PROXY = "internal.example.com,localhost";
  try {
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.equal(loaded.config.proxy, "http://proxy.example.com:3128");
    assert.equal(loaded.config.noProxy, "internal.example.com,localhost");
  } finally {
    if (prev.proxy === undefined) delete process.env.SNPF_PROXY;
    else process.env.SNPF_PROXY = prev.proxy;
    if (prev.noProxy === undefined) delete process.env.SNPF_NO_PROXY;
    else process.env.SNPF_NO_PROXY = prev.noProxy;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the config file's proxy settings win over SNPF_PROXY / SNPF_NO_PROXY (SR-5)", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "preflight.config.json"),
    JSON.stringify({
      proxy: "http://file.example.com:8080",
      noProxy: "from-file.example.com",
    }),
  );
  const prev = {
    proxy: process.env.SNPF_PROXY,
    noProxy: process.env.SNPF_NO_PROXY,
  };
  process.env.SNPF_PROXY = "http://env.example.com:3128";
  process.env.SNPF_NO_PROXY = "from-env.example.com";
  try {
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.equal(loaded.config.proxy, "http://file.example.com:8080");
    assert.equal(loaded.config.noProxy, "from-file.example.com");
  } finally {
    if (prev.proxy === undefined) delete process.env.SNPF_PROXY;
    else process.env.SNPF_PROXY = prev.proxy;
    if (prev.noProxy === undefined) delete process.env.SNPF_NO_PROXY;
    else process.env.SNPF_NO_PROXY = prev.noProxy;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig rejects a non-string proxy config value (SR-5)", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "preflight.config.json"),
    // A bare port number would slip past the client's `typeof === "string"`
    // guard and silently bypass the configured proxy — reject it at load time.
    '{ "proxy": 3128 }',
  );
  try {
    await assert.rejects(loadConfig(dir, { skipDotEnv: true }), (err) => {
      assert.ok(err instanceof UsageError);
      assert.match(err.message, /Config proxy must be a proxy URL string/);
      assert.match(err.message, /got number/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig rejects an array noProxy config value (SR-5)", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "preflight.config.json"),
    // A JSON array is a natural guess for a list-valued field, but resolveProxy
    // calls `.split(",")` on it — reject it here with a message naming the field
    // rather than letting it crash every request as a bogus "network" error.
    '{ "noProxy": ["intranet.example.com", "localhost"] }',
  );
  try {
    await assert.rejects(loadConfig(dir, { skipDotEnv: true }), (err) => {
      assert.ok(err instanceof UsageError);
      assert.match(
        err.message,
        /Config noProxy must be a comma-separated host string/,
      );
      assert.match(err.message, /got an array/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAuthFromEnv detects an API key", () => {
  const auth = resolveAuthFromEnv({ SNPF_API_KEY: "key-abc" });
  assert.deepEqual(auth, { kind: "apikey", apiKey: "key-abc" });
});

test("resolveAuthFromEnv prefers a static token over an API key", () => {
  const auth = resolveAuthFromEnv({
    SNPF_TOKEN: "tok",
    SNPF_API_KEY: "key-abc",
  });
  assert.deepEqual(auth, { kind: "oauth", token: "tok" });
});

test("resolveAuthFromEnv detects the client_credentials grant", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_CLIENT_SECRET: "csecret",
  });
  assert.deepEqual(auth, {
    kind: "oauth-client",
    clientId: "cid",
    clientSecret: "csecret",
  });
});

test("resolveAuthFromEnv detects the password grant (client creds + user/pass)", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_CLIENT_SECRET: "csecret",
    SNPF_USER: "alice",
    SNPF_PASS: "secret",
  });
  assert.deepEqual(auth, {
    kind: "oauth-password",
    clientId: "cid",
    clientSecret: "csecret",
    user: "alice",
    pass: "secret",
  });
});

test("resolveAuthFromEnv detects the refresh_token grant and carries a token-URL override", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_CLIENT_SECRET: "csecret",
    SNPF_OAUTH_REFRESH_TOKEN: "rt",
    SNPF_OAUTH_TOKEN_URL: "https://sso.example.com/oauth_token.do",
  });
  assert.deepEqual(auth, {
    kind: "oauth-refresh",
    clientId: "cid",
    clientSecret: "csecret",
    refreshToken: "rt",
    tokenUrl: "https://sso.example.com/oauth_token.do",
  });
});

test("resolveAuthFromEnv detects the JWT-bearer grant with an inline key + claims", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_CLIENT_SECRET: "csecret",
    SNPF_OAUTH_JWT_KEY:
      "-----BEGIN PRIVATE KEY-----\nMII...\n-----END PRIVATE KEY-----",
    SNPF_OAUTH_JWT_KID: "kid-1",
    SNPF_OAUTH_JWT_SUB: "svc-account",
    SNPF_OAUTH_JWT_AUD: "https://dev12345.service-now.com",
    SNPF_OAUTH_JWT_ISS: "cid",
  });
  assert.deepEqual(auth, {
    kind: "oauth-jwt",
    clientId: "cid",
    clientSecret: "csecret",
    privateKey:
      "-----BEGIN PRIVATE KEY-----\nMII...\n-----END PRIVATE KEY-----",
    keyId: "kid-1",
    subject: "svc-account",
    audience: "https://dev12345.service-now.com",
    issuer: "cid",
  });
});

test("resolveAuthFromEnv honours an explicit SNPF_AUTH=basic selector", () => {
  const auth = resolveAuthFromEnv({
    SNPF_AUTH: "basic",
    SNPF_USER: "alice",
    SNPF_PASS: "secret",
  });
  assert.deepEqual(auth, { kind: "basic", user: "alice", pass: "secret" });
});

test("resolveAuthFromEnv honours an explicit SNPF_AUTH=token selector", () => {
  const auth = resolveAuthFromEnv({ SNPF_AUTH: "token", SNPF_TOKEN: "tok" });
  assert.deepEqual(auth, { kind: "oauth", token: "tok" });
});

test("resolveAuthFromEnv rejects an unknown SNPF_AUTH selector (RR-5)", () => {
  assert.throws(
    () => resolveAuthFromEnv({ SNPF_AUTH: "no-such-method" }),
    (err) =>
      err instanceof UsageError && /not a known auth method/.test(err.message),
  );
});

test("resolveAuthFromEnv detects the JWT-bearer grant from a pre-signed assertion", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_CLIENT_SECRET: "csecret",
    SNPF_OAUTH_JWT_ASSERTION: "pre.signed.jwt",
  });
  assert.deepEqual(auth, {
    kind: "oauth-jwt",
    clientId: "cid",
    clientSecret: "csecret",
    assertion: "pre.signed.jwt",
  });
});

test("DEV-10: a pre-signed assertion read from a file loses its line break", () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "jwt.txt"), "pre.signed.jwt\n");
    const auth = resolveAuthFromEnv(
      {
        SNPF_OAUTH_CLIENT_ID: "cid",
        SNPF_OAUTH_JWT_ASSERTION: "@jwt.txt",
      },
      undefined,
      dir,
    );
    assert.equal(auth.assertion, "pre.signed.jwt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAuthFromEnv carries a token-URL override into the password grant", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_CLIENT_SECRET: "csecret",
    SNPF_USER: "alice",
    SNPF_PASS: "secret",
    SNPF_OAUTH_TOKEN_URL: "https://sso.example.com/oauth_token.do",
  });
  assert.deepEqual(auth, {
    kind: "oauth-password",
    clientId: "cid",
    clientSecret: "csecret",
    user: "alice",
    pass: "secret",
    tokenUrl: "https://sso.example.com/oauth_token.do",
  });
});

test("resolveAuthFromEnv carries a token-URL override into the client_credentials grant", () => {
  const auth = resolveAuthFromEnv({
    SNPF_OAUTH_CLIENT_ID: "cid",
    SNPF_OAUTH_CLIENT_SECRET: "csecret",
    SNPF_OAUTH_TOKEN_URL: "https://sso.example.com/oauth_token.do",
  });
  assert.deepEqual(auth, {
    kind: "oauth-client",
    clientId: "cid",
    clientSecret: "csecret",
    tokenUrl: "https://sso.example.com/oauth_token.do",
  });
});

test("resolveAuthFromEnv honours an explicit SNPF_AUTH selector over auto-detection", () => {
  // Basic creds are present, but the selector forces the API-key method.
  const auth = resolveAuthFromEnv({
    SNPF_AUTH: "apikey",
    SNPF_API_KEY: "key-abc",
    SNPF_USER: "alice",
    SNPF_PASS: "secret",
  });
  assert.deepEqual(auth, { kind: "apikey", apiKey: "key-abc" });
});

test("resolveAuthFromEnv rejects an SNPF_AUTH method whose inputs are absent (RR-4)", () => {
  assert.throws(
    () => resolveAuthFromEnv({ SNPF_AUTH: "apikey" }),
    (err) =>
      err instanceof UsageError && /SNPF_API_KEY is not set/.test(err.message),
  );
});

test("resolveAuthFromEnv reads an '@path' JWT key from a file", () => {
  const dir = tempDir();
  try {
    const keyPath = join(dir, "jwt.key");
    const pem =
      "-----BEGIN PRIVATE KEY-----\nFROMFILE\n-----END PRIVATE KEY-----";
    writeFileSync(keyPath, pem);
    const auth = resolveAuthFromEnv({
      SNPF_OAUTH_CLIENT_ID: "cid",
      SNPF_OAUTH_CLIENT_SECRET: "csecret",
      SNPF_OAUTH_JWT_KEY: `@${keyPath}`,
    });
    assert.deepEqual(auth, {
      kind: "oauth-jwt",
      clientId: "cid",
      clientSecret: "csecret",
      privateKey: pem,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAuthFromEnv throws when an '@path' value points at a missing file", () => {
  assert.throws(
    () =>
      resolveAuthFromEnv({
        SNPF_OAUTH_CLIENT_ID: "cid",
        SNPF_OAUTH_CLIENT_SECRET: "csecret",
        SNPF_OAUTH_JWT_KEY: "@/no/such/file.key",
      }),
    (err) =>
      // A config error, not a runtime one: the CLI maps it to exit 2 (A-4).
      err.name === "UsageError" &&
      /Could not read the file referenced by an SNPF_\* '@' value/.test(
        err.message,
      ),
  );
});

test("resolveTlsFromEnv returns undefined when neither cert nor key is set", () => {
  assert.equal(resolveTlsFromEnv({}), undefined);
});

test("resolveTlsFromEnv reads inline cert/key plus optional CA and passphrase", () => {
  const tls = resolveTlsFromEnv({
    SNPF_MTLS_CERT: "certpem",
    SNPF_MTLS_KEY: "keypem",
    SNPF_MTLS_CA: "capem",
    SNPF_MTLS_PASSPHRASE: "pw",
  });
  assert.deepEqual(tls, {
    cert: "certpem",
    key: "keypem",
    ca: "capem",
    passphrase: "pw",
  });
});

test("resolveTlsFromEnv reads '@path' cert/key material from files", () => {
  const dir = tempDir();
  try {
    const certPath = join(dir, "client.crt");
    const keyPath = join(dir, "client.key");
    writeFileSync(certPath, "CERT-PEM");
    writeFileSync(keyPath, "KEY-PEM");
    const tls = resolveTlsFromEnv({
      SNPF_MTLS_CERT: `@${certPath}`,
      SNPF_MTLS_KEY: `@${keyPath}`,
    });
    assert.deepEqual(tls, { cert: "CERT-PEM", key: "KEY-PEM" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig resolves TLS independently of a missing header auth (cert-only)", async () => {
  const dir = tempDir();
  const certPath = join(dir, "client.crt");
  const keyPath = join(dir, "client.key");
  writeFileSync(certPath, "CERT-PEM");
  writeFileSync(keyPath, "KEY-PEM");
  // Snapshot + clear any real auth env so this run is genuinely cert-only.
  const authKeys = [
    "SNPF_USER",
    "SNPF_PASS",
    "SNPF_TOKEN",
    "SNPF_API_KEY",
    "SNPF_AUTH",
    "SNPF_OAUTH_CLIENT_ID",
    "SNPF_OAUTH_CLIENT_SECRET",
  ];
  const prev = {};
  for (const k of authKeys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  process.env.SNPF_MTLS_CERT = `@${certPath}`;
  process.env.SNPF_MTLS_KEY = `@${keyPath}`;
  try {
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.equal(loaded.auth, undefined);
    assert.deepEqual(loaded.tls, { cert: "CERT-PEM", key: "KEY-PEM" });
  } finally {
    delete process.env.SNPF_MTLS_CERT;
    delete process.env.SNPF_MTLS_KEY;
    for (const k of authKeys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("namespacedEnv with no prefix returns the env untouched", () => {
  const env = { SNPF_USER: "alice" };
  assert.equal(namespacedEnv(env), env);
  assert.equal(namespacedEnv(env, ""), env);
  assert.equal(namespacedEnv(env, "   "), env);
});

test("namespacedEnv resolves SNPF_<PREFIX>_* before the unprefixed name", () => {
  const src = namespacedEnv(
    { SNPF_USER: "flat", SNPF_DEV_USER: "dev-alice", SNPF_PASS: "flatpass" },
    "dev",
  );
  // Prefixed key wins for SNPF_USER; SNPF_PASS falls back to the flat value.
  assert.equal(src.SNPF_USER, "dev-alice");
  assert.equal(src.SNPF_PASS, "flatpass");
});

test("namespacedEnv falls back to the flat name when no prefixed var is set", () => {
  const src = namespacedEnv({ SNPF_TOKEN: "flat-tok" }, "prod");
  assert.equal(src.SNPF_TOKEN, "flat-tok");
});

test("namespacedEnv leaves non-SNPF keys alone", () => {
  const src = namespacedEnv({ PATH: "/bin", SNPF_DEV_USER: "x" }, "dev");
  assert.equal(src.PATH, "/bin");
});

test("namespacedEnv reflects prefixed keys through the `in` operator", () => {
  const src = namespacedEnv({ SNPF_DEV_TOKEN: "t" }, "dev");
  assert.ok("SNPF_TOKEN" in src);
  assert.ok(!("SNPF_API_KEY" in src));
});

test("resolveAuthFromEnv reads a per-instance prefixed credential", () => {
  const auth = resolveAuthFromEnv(
    { SNPF_TOKEN: "flat-tok", SNPF_DEV_TOKEN: "dev-tok" },
    "dev",
  );
  assert.deepEqual(auth, { kind: "oauth", token: "dev-tok" });
});

test("resolveAuthFromEnv falls back to the flat credential when the stage has none", () => {
  const auth = resolveAuthFromEnv(
    { SNPF_USER: "alice", SNPF_PASS: "secret" },
    "prod",
  );
  assert.deepEqual(auth, { kind: "basic", user: "alice", pass: "secret" });
});

test("resolveTlsFromEnv reads per-instance prefixed mTLS material", () => {
  const tls = resolveTlsFromEnv(
    { SNPF_DEV_MTLS_CERT: "dev-cert", SNPF_DEV_MTLS_KEY: "dev-key" },
    "dev",
  );
  assert.deepEqual(tls, { cert: "dev-cert", key: "dev-key" });
});

test("loadConfig applies an envPrefix to both the instance URL and the auth", async () => {
  const dir = tempDir();
  const keys = [
    "SNPF_INSTANCE",
    "SNPF_DEV_INSTANCE",
    "SNPF_TOKEN",
    "SNPF_DEV_TOKEN",
  ];
  const prev = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  process.env.SNPF_INSTANCE = "https://flat.service-now.com";
  process.env.SNPF_DEV_INSTANCE = "https://dev.service-now.com";
  process.env.SNPF_DEV_TOKEN = "dev-tok";
  try {
    const loaded = await loadConfig(dir, {
      skipDotEnv: true,
      envPrefix: "dev",
    });
    assert.equal(loaded.config.instanceUrl, "https://dev.service-now.com");
    assert.deepEqual(loaded.auth, { kind: "oauth", token: "dev-tok" });
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig parses a .env file (real env wins over .env)", async () => {
  const dir = tempDir();
  // SNPF_USER is only in .env; SNPF_PASS is set in the real env and must win.
  writeFileSync(
    join(dir, ".env"),
    ["# creds", 'SNPF_USER="fromdotenv"', "SNPF_PASS=shouldNotWin", ""].join(
      "\n",
    ),
  );
  const prevUser = process.env.SNPF_USER;
  const prevPass = process.env.SNPF_PASS;
  delete process.env.SNPF_USER;
  process.env.SNPF_PASS = "realpass";
  try {
    const loaded = await loadConfig(dir);
    // .env supplied the user; the real env kept the pass.
    assert.deepEqual(loaded.auth, {
      kind: "basic",
      user: "fromdotenv",
      pass: "realpass",
    });
  } finally {
    if (prevUser === undefined) delete process.env.SNPF_USER;
    else process.env.SNPF_USER = prevUser;
    if (prevPass === undefined) delete process.env.SNPF_PASS;
    else process.env.SNPF_PASS = prevPass;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- SNPF_UPDATE_SET wiring (U-1) -----------------------------------------

test("loadConfig reads updateSetId from SNPF_UPDATE_SET when the file omits it", async () => {
  const dir = tempDir();
  const prev = process.env.SNPF_UPDATE_SET;
  process.env.SNPF_UPDATE_SET = "us_env_123";
  try {
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.equal(loaded.config.updateSetId, "us_env_123");
  } finally {
    if (prev === undefined) delete process.env.SNPF_UPDATE_SET;
    else process.env.SNPF_UPDATE_SET = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig lets the config file's updateSetId win over SNPF_UPDATE_SET", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "preflight.config.json"),
    JSON.stringify({ updateSetId: "us_file" }),
  );
  const prev = process.env.SNPF_UPDATE_SET;
  process.env.SNPF_UPDATE_SET = "us_env";
  try {
    const loaded = await loadConfig(dir, { skipDotEnv: true });
    assert.equal(loaded.config.updateSetId, "us_file");
  } finally {
    if (prev === undefined) delete process.env.SNPF_UPDATE_SET;
    else process.env.SNPF_UPDATE_SET = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- .env parsing: export prefix + inline comments (CC-26 / CC-40) ---------

test("loadConfig strips a leading `export ` from a .env key (CC-26)", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".env"), "export SNPF_TOKEN=exported-tok\n");
  const prev = process.env.SNPF_TOKEN;
  delete process.env.SNPF_TOKEN;
  try {
    const loaded = await loadConfig(dir);
    assert.deepEqual(loaded.auth, { kind: "oauth", token: "exported-tok" });
  } finally {
    if (prev === undefined) delete process.env.SNPF_TOKEN;
    else process.env.SNPF_TOKEN = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig strips an inline `#` comment from an unquoted .env value (CC-40)", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".env"), "SNPF_TOKEN=abc # trailing note\n");
  const prev = process.env.SNPF_TOKEN;
  delete process.env.SNPF_TOKEN;
  try {
    const loaded = await loadConfig(dir);
    assert.deepEqual(loaded.auth, { kind: "oauth", token: "abc" });
  } finally {
    if (prev === undefined) delete process.env.SNPF_TOKEN;
    else process.env.SNPF_TOKEN = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig keeps a `#` with no leading space as part of the value (CC-40)", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".env"), "SNPF_TOKEN=ab#cd\n");
  const prev = process.env.SNPF_TOKEN;
  delete process.env.SNPF_TOKEN;
  try {
    const loaded = await loadConfig(dir);
    assert.deepEqual(loaded.auth, { kind: "oauth", token: "ab#cd" });
  } finally {
    if (prev === undefined) delete process.env.SNPF_TOKEN;
    else process.env.SNPF_TOKEN = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig preserves a `#` inside a quoted .env value (CC-40)", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, ".env"),
    ["SNPF_USER=alice", 'SNPF_PASS="p#ss # word"', ""].join("\n"),
  );
  const prevU = process.env.SNPF_USER;
  const prevP = process.env.SNPF_PASS;
  delete process.env.SNPF_USER;
  delete process.env.SNPF_PASS;
  try {
    const loaded = await loadConfig(dir);
    assert.deepEqual(loaded.auth, {
      kind: "basic",
      user: "alice",
      pass: "p#ss # word",
    });
  } finally {
    if (prevU === undefined) delete process.env.SNPF_USER;
    else process.env.SNPF_USER = prevU;
    if (prevP === undefined) delete process.env.SNPF_PASS;
    else process.env.SNPF_PASS = prevP;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- namespaced credential fallback on empty value (CC-25) ----------------

test("namespacedEnv falls back to the flat value when the prefixed one is empty (CC-25)", () => {
  const src = namespacedEnv(
    { SNPF_TOKEN: "flat-tok", SNPF_DEV_TOKEN: "" },
    "dev",
  );
  // An empty SNPF_DEV_TOKEN must not shadow the flat SNPF_TOKEN.
  assert.equal(src.SNPF_TOKEN, "flat-tok");
});

test("resolveAuthFromEnv uses the flat credential when the prefixed one is empty (CC-25)", () => {
  const auth = resolveAuthFromEnv(
    { SNPF_TOKEN: "flat-tok", SNPF_DEV_TOKEN: "" },
    "dev",
  );
  assert.deepEqual(auth, { kind: "oauth", token: "flat-tok" });
});

// --- config-file validity (CC-39) -----------------------------------------

test("loadConfig rejects a config file that is a JSON array, not an object (CC-39)", async () => {
  const dir = tempDir();
  const cfg = join(dir, "preflight.config.json");
  writeFileSync(cfg, "[1, 2, 3]");
  try {
    await assert.rejects(
      loadConfig(dir, { skipDotEnv: true }),
      (err) =>
        err instanceof UsageError &&
        /must contain a JSON object, got an array/.test(err.message) &&
        err.message.includes(cfg),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig reports the file path on a JSON parse error (CC-39)", async () => {
  const dir = tempDir();
  const cfg = join(dir, "preflight.config.json");
  writeFileSync(cfg, "{ not valid json ]");
  try {
    await assert.rejects(
      loadConfig(dir, { skipDotEnv: true }),
      (err) =>
        err instanceof UsageError &&
        /is not valid JSON/.test(err.message) &&
        err.message.includes(cfg),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Encoded-query injection guard at config-load time (SR-1)
// ---------------------------------------------------------------------------

/** Write a JSON config and run loadConfig against it (dot-env skipped). */
async function loadWithConfig(config) {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "preflight.config.json"), JSON.stringify(config));
    return await loadConfig(dir, { skipDotEnv: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("loadConfig rejects an operator-bearing scope (SR-1)", async () => {
  // `^OR…` would break out of the encoded query and widen the scope filter.
  await assert.rejects(
    loadWithConfig({ scope: "x_acme_app^ORsys_id=abc" }),
    (err) =>
      err instanceof UsageError &&
      /scope/i.test(err.message) &&
      /injection/i.test(err.message),
  );
});

test("loadConfig rejects a bare caret in the scope (SR-1)", async () => {
  await assert.rejects(
    loadWithConfig({ scope: "x_acme_app^active=true" }),
    (err) => err instanceof UsageError,
  );
});

test("loadConfig rejects an updateSetId carrying an operator (SR-1)", async () => {
  await assert.rejects(
    loadWithConfig({ updateSetId: "abc123^ORsys_id=def" }),
    (err) => err instanceof UsageError && /updateSetId/i.test(err.message),
  );
});

test("loadConfig rejects a percent-encoded caret in a language code (SR-1)", async () => {
  // `%5E` is `^` percent-encoded — it survives URL transport and re-parses as an
  // operator on the instance, so the charset guard must reject `%` too.
  await assert.rejects(
    loadWithConfig({ options: { languages: ["fr", "de%5Eactive=true"] } }),
    (err) => err instanceof UsageError && /language/i.test(err.message),
  );
});

test("loadConfig rejects an operator in a comma-separated languages string (SR-1)", async () => {
  await assert.rejects(
    loadWithConfig({ options: { languages: "fr, de^ORx=1" } }),
    (err) => err instanceof UsageError && /language/i.test(err.message),
  );
});

test("loadConfig rejects an operator-bearing baseLanguage (SR-1)", async () => {
  await assert.rejects(
    loadWithConfig({ options: { baseLanguage: "en^ORx=1" } }),
    (err) => err instanceof UsageError && /baseLanguage/i.test(err.message),
  );
});

test("loadConfig accepts a clean scope, updateSetId and languages (SR-1 no false positive)", async () => {
  const loaded = await loadWithConfig({
    scope: "x_acme_app",
    updateSetId: "0123456789abcdef0123456789abcdef",
    options: { languages: ["fr", "de"], baseLanguage: "en" },
  });
  assert.equal(loaded.config.scope, "x_acme_app");
  assert.equal(loaded.config.updateSetId, "0123456789abcdef0123456789abcdef");
});

// ---------------------------------------------------------------------------
// Fail-closed .env read errors: a `.env` that exists but cannot be read must
// not be swallowed like a missing one — doing so drops every credential it
// carries, so the run would continue unauthenticated, report warns rather
// than failures, and exit 0 on a build that verified nothing.
// ---------------------------------------------------------------------------

test("loadConfig rejects with UsageError when .env exists but cannot be read (a directory named .env)", async () => {
  const dir = tempDir();
  const envPath = join(dir, ".env");
  // A directory named `.env` makes readFile fail with EISDIR rather than
  // ENOENT — a portable, deterministic stand-in for "exists but unreadable"
  // that (unlike chmod 0000) also works when the suite runs as root.
  mkdirSync(envPath);
  try {
    await assert.rejects(loadConfig(dir), (err) => {
      assert.ok(err instanceof UsageError);
      assert.match(err.message, /^Could not read/);
      assert.ok(err.message.includes(envPath));
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig still succeeds when .env is simply absent", async () => {
  const dir = tempDir();
  try {
    const loaded = await loadConfig(dir);
    assert.deepEqual(loaded.config, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig keeps a well-formed per-check options map", async () => {
  const loaded = await loadWithConfig({
    checks: { "i18n-completeness": { languages: ["fr"] } },
  });
  assert.deepEqual(loaded.config.checks, {
    "i18n-completeness": { languages: ["fr"] },
  });
});

test("loadConfig rejects a non-object checks value", async () => {
  await assert.rejects(
    loadWithConfig({ checks: ["i18n-completeness"] }),
    (err) =>
      err instanceof UsageError &&
      /Config checks must be an object/.test(err.message),
  );
});

test("loadConfig rejects a non-object per-check entry", async () => {
  await assert.rejects(
    loadWithConfig({ checks: { "i18n-completeness": "fr" } }),
    (err) =>
      err instanceof UsageError &&
      /checks\["i18n-completeness"\] must be an object/.test(err.message),
  );
});

test("loadConfig rejects an operator in a per-check language (SR-1)", async () => {
  // A per-check entry overrides `options` for its check, so it must not be a
  // way around the load-time query-injection guard.
  await assert.rejects(
    loadWithConfig({
      checks: { "i18n-completeness": { languages: ["fr", "de^ORx=1"] } },
    }),
    (err) =>
      err instanceof UsageError &&
      /checks\["i18n-completeness"\] language/.test(err.message),
  );
});

test("loadConfig rejects an operator in a per-check baseLanguage (SR-1)", async () => {
  await assert.rejects(
    loadWithConfig({
      checks: { "i18n-completeness": { baseLanguage: "en^ORx=1" } },
    }),
    (err) => err instanceof UsageError && /baseLanguage/.test(err.message),
  );
});

// --- no process.env mutation (F-X-9) ---------------------------------------

test("loadConfig reads .env into the result, never into process.env (F-X-9)", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, ".env"),
    "SNPF_INSTANCE=https://dotenv.service-now.com\nSNPF_TOKEN=dot-tok\n",
  );
  const prev = {
    instance: process.env.SNPF_INSTANCE,
    token: process.env.SNPF_TOKEN,
  };
  delete process.env.SNPF_INSTANCE;
  delete process.env.SNPF_TOKEN;
  try {
    const loaded = await loadConfig(dir);
    assert.equal(loaded.config.instanceUrl, "https://dotenv.service-now.com");
    assert.deepEqual(loaded.auth, { kind: "oauth", token: "dot-tok" });
    assert.equal(loaded.env.SNPF_TOKEN, "dot-tok");
    assert.equal(process.env.SNPF_INSTANCE, undefined);
    assert.equal(process.env.SNPF_TOKEN, undefined);
  } finally {
    if (prev.instance !== undefined) process.env.SNPF_INSTANCE = prev.instance;
    if (prev.token !== undefined) process.env.SNPF_TOKEN = prev.token;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig with injected env objects does not cross-contaminate (F-X-9)", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".env"), "SNPF_USER=shared\nSNPF_PASS=dotpass\n");
  try {
    const a = { SNPF_PASS: "pass-a" };
    const b = { SNPF_TOKEN: "tok-b" };
    const first = await loadConfig(dir, { env: a });
    const second = await loadConfig(dir, { env: b });
    // The injected env wins over .env; .env fills only the gaps.
    assert.deepEqual(first.auth, {
      kind: "basic",
      user: "shared",
      pass: "pass-a",
    });
    assert.deepEqual(second.auth, { kind: "oauth", token: "tok-b" });
    assert.equal(second.env.SNPF_PASS, "dotpass");
    // Neither input object was written.
    assert.deepEqual(a, { SNPF_PASS: "pass-a" });
    assert.deepEqual(b, { SNPF_TOKEN: "tok-b" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig with dotenv: false ignores .env (F-X-9)", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, ".env"), "SNPF_TOKEN=dot-tok\n");
  try {
    const off = await loadConfig(dir, { env: {}, dotenv: false });
    assert.equal(off.auth, undefined);
    assert.deepEqual(off.env, {});
    const legacy = await loadConfig(dir, { env: {}, skipDotEnv: true });
    assert.equal(legacy.auth, undefined);
    // An explicit `dotenv` wins over the deprecated alias.
    const on = await loadConfig(dir, {
      env: {},
      dotenv: true,
      skipDotEnv: true,
    });
    assert.deepEqual(on.auth, { kind: "oauth", token: "dot-tok" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readDotEnv returns the parsed map, or an empty one without a .env", async () => {
  const dir = tempDir();
  try {
    assert.deepEqual(await readDotEnv(dir), {});
    writeFileSync(join(dir, ".env"), "# c\nexport A=1\nB='two'\n\n");
    assert.deepEqual(await readDotEnv(dir), { A: "1", B: "two" });
    // CFG-4: a malformed line fails loudly instead of being skipped.
    writeFileSync(join(dir, ".env"), "# c\nexport A=1\nbad\n");
    await assert.rejects(readDotEnv(dir), {
      name: "UsageError",
      message: /\.env:3: expected KEY=value/,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- F-X-1: SNPF_MAX_INFLIGHT / SNPF_RPS -------------------------------------

test("loadConfig reads request limits from SNPF_MAX_INFLIGHT / SNPF_RPS", async () => {
  const dir = tempDir();
  try {
    const none = await loadConfig(dir, { dotenv: false, env: {} });
    assert.deepEqual(none.limits, {});
    const loaded = await loadConfig(dir, {
      dotenv: false,
      env: { SNPF_MAX_INFLIGHT: " 8 ", SNPF_RPS: "2.5" },
    });
    assert.deepEqual(loaded.limits, { maxInFlight: 8, rps: 2.5 });
    const blank = await loadConfig(dir, {
      dotenv: false,
      env: { SNPF_MAX_INFLIGHT: "", SNPF_RPS: "  " },
    });
    assert.deepEqual(blank.limits, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("request limits follow the instance env namespace", async () => {
  const dir = tempDir();
  try {
    const loaded = await loadConfig(dir, {
      dotenv: false,
      envPrefix: "PROD",
      env: { SNPF_RPS: "10", SNPF_PROD_RPS: "1", SNPF_MAX_INFLIGHT: "3" },
    });
    assert.deepEqual(loaded.limits, { maxInFlight: 3, rps: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [name, value, pattern] of [
  [
    "SNPF_MAX_INFLIGHT",
    "0",
    /SNPF_MAX_INFLIGHT must be a whole number between 1 and 64 \(got "0"\)/,
  ],
  ["SNPF_MAX_INFLIGHT", "abc", /SNPF_MAX_INFLIGHT must be a whole number/],
  [
    "SNPF_RPS",
    "500",
    /SNPF_RPS must be a number between 0.5 and 100 \(got "500"\)/,
  ],
]) {
  test(`an invalid ${name}=${value} is a UsageError`, async () => {
    const dir = tempDir();
    try {
      await assert.rejects(
        loadConfig(dir, { dotenv: false, env: { [name]: value } }),
        (err) => err instanceof UsageError && pattern.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// --- F-X-2: SNPF_CACHE -------------------------------------------------------

test("loadConfig reads SNPF_CACHE as a switch", async () => {
  const dir = tempDir();
  try {
    const at = async (value) =>
      (await loadConfig(dir, { dotenv: false, env: { SNPF_CACHE: value } }))
        .cache;
    assert.equal(await at(undefined), undefined);
    assert.equal(await at(" "), undefined);
    for (const off of ["0", "false", "OFF", "no"])
      assert.equal(await at(off), false);
    for (const on of ["1", "true", "On", "yes"])
      assert.equal(await at(on), true);
    await assert.rejects(at("maybe"), UsageError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- F-X-3: SNPF_CONCURRENCY -------------------------------------------------

test("loadConfig reads SNPF_CONCURRENCY in the instance namespace", async () => {
  const dir = tempDir();
  try {
    const at = async (env, envPrefix) =>
      (
        await loadConfig(dir, {
          dotenv: false,
          env,
          ...(envPrefix ? { envPrefix } : {}),
        })
      ).concurrency;
    assert.equal(await at({}), undefined);
    assert.equal(await at({ SNPF_CONCURRENCY: " " }), undefined);
    assert.equal(await at({ SNPF_CONCURRENCY: " 8 " }), 8);
    assert.equal(
      await at({ SNPF_CONCURRENCY: "8", SNPF_PROD_CONCURRENCY: "2" }, "PROD"),
      2,
    );
    for (const bad of ["0", "33", "2.5", "many"]) {
      await assert.rejects(
        at({ SNPF_CONCURRENCY: bad }),
        (err) =>
          err instanceof UsageError &&
          /SNPF_CONCURRENCY must be a whole number between 1 and 32/.test(
            err.message,
          ),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig rejects a failOn config value other than fail or warn (F-X-17)", async () => {
  for (const value of ['"pass"', "true", '["warn"]']) {
    const dir = tempDir();
    writeFileSync(join(dir, "preflight.config.json"), `{ "failOn": ${value} }`);
    try {
      await assert.rejects(loadConfig(dir, { skipDotEnv: true }), (err) => {
        assert.ok(err instanceof UsageError);
        assert.match(err.message, /Config failOn must be "fail" or "warn"/);
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("loadConfig reads failOn from the config file and SNPF_FAIL_ON (F-X-17)", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "preflight.config.json"), '{ "failOn": "warn" }');
  try {
    const fromFile = await loadConfig(dir, { skipDotEnv: true, env: {} });
    assert.equal(fromFile.config.failOn, "warn");
    assert.equal(fromFile.failOn, undefined);
    const fromEnv = await loadConfig(dir, {
      skipDotEnv: true,
      env: { SNPF_FAIL_ON: " fail " },
    });
    assert.equal(fromEnv.failOn, "fail");
    await assert.rejects(
      loadConfig(dir, { skipDotEnv: true, env: { SNPF_FAIL_ON: "warning" } }),
      /SNPF_FAIL_ON must be "fail" or "warn" \(got "warning"\)/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAuthFromEnv attaches MFA settings to basic auth (F-X-11)", () => {
  const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.deepEqual(
    resolveAuthFromEnv({
      SNPF_USER: "alice",
      SNPF_PASS: "pw",
      SNPF_MFA_TOTP_SECRET: ` ${seed} `,
      SNPF_MFA_TOTP_DIGITS: "8",
      SNPF_MFA_TOTP_PERIOD: "60",
    }),
    {
      kind: "basic",
      user: "alice",
      pass: "pw",
      mfa: { totpSecret: seed, digits: 8, period: 60 },
    },
  );
  assert.deepEqual(
    resolveAuthFromEnv({
      SNPF_AUTH: "basic",
      SNPF_USER: "alice",
      SNPF_PASS: "pw",
      SNPF_MFA_CODE: "123456",
    }),
    { kind: "basic", user: "alice", pass: "pw", mfa: { code: "123456" } },
  );
  // Namespaced like every credential.
  assert.deepEqual(
    resolveAuthFromEnv(
      { SNPF_USER: "a", SNPF_PASS: "p", SNPF_DEV_MFA_CODE: "654321" },
      "dev",
    ).mfa,
    { code: "654321" },
  );
  // No MFA variables: unchanged basic auth.
  assert.deepEqual(resolveAuthFromEnv({ SNPF_USER: "a", SNPF_PASS: "p" }), {
    kind: "basic",
    user: "a",
    pass: "p",
  });
});

test("resolveAuthFromEnv rejects malformed MFA values without echoing them", () => {
  const base = { SNPF_USER: "a", SNPF_PASS: "p" };
  const cases = [
    [{ SNPF_MFA_TOTP_SECRET: "bad seed 189" }, /SNPF_MFA_TOTP_SECRET/, "189"],
    [{ SNPF_MFA_CODE: "12x456" }, /SNPF_MFA_CODE/, "12x456"],
    [
      { SNPF_MFA_CODE: "123456", SNPF_MFA_TOTP_DIGITS: "9" },
      /DIGITS/,
      undefined,
    ],
    [
      { SNPF_MFA_CODE: "123456", SNPF_MFA_TOTP_PERIOD: "0" },
      /PERIOD/,
      undefined,
    ],
  ];
  for (const [extra, pattern, secret] of cases) {
    assert.throws(
      () => resolveAuthFromEnv({ ...base, ...extra }),
      (err) =>
        err instanceof UsageError &&
        pattern.test(err.message) &&
        (secret === undefined || !err.message.includes(secret)),
    );
  }
});

test("loadConfig refuses an MFA seed in the config file (credentials are env-only)", async () => {
  const dir = tempDir();
  try {
    writeFileSync(
      join(dir, "preflight.config.json"),
      JSON.stringify({
        instanceUrl: "https://x.service-now.com",
        mfaTotpSecret: "GEZDGNBV",
      }),
    );
    await assert.rejects(
      loadConfig(dir, { skipDotEnv: true, env: {} }),
      (err) => {
        assert.ok(err instanceof UsageError);
        assert.match(err.message, /mfaTotpSecret/);
        assert.match(err.message, /SNPF_MFA_TOTP_SECRET/);
        assert.ok(!err.message.includes("GEZDGNBV"));
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- F-X-8: file vs env precedence -----------------------------------------

/** A temp project whose preflight.config.json holds `config`. */
function projectWith(config) {
  const dir = tempDir();
  writeFileSync(join(dir, "preflight.config.json"), JSON.stringify(config));
  return dir;
}

const FILE_FIELDS = {
  instanceUrl: "https://file.service-now.com",
  updateSetId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  proxy: "http://user:secret@file-proxy:3128",
  noProxy: "file.example.com",
};
const ENV_FIELDS = {
  SNPF_INSTANCE: "https://env.service-now.com",
  SNPF_UPDATE_SET: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  SNPF_PROXY: "http://user:hunter2@env-proxy:3128",
  SNPF_NO_PROXY: "env.example.com",
};

test("F-X-8: env equal to the file warns about nothing", async () => {
  const dir = projectWith(FILE_FIELDS);
  const warnings = [];
  try {
    const loaded = await loadConfig(dir, {
      dotenv: false,
      env: {
        SNPF_INSTANCE: ` ${FILE_FIELDS.instanceUrl} `,
        SNPF_UPDATE_SET: FILE_FIELDS.updateSetId,
        SNPF_PROXY: FILE_FIELDS.proxy,
        SNPF_NO_PROXY: FILE_FIELDS.noProxy,
      },
      onWarning: (m) => warnings.push(m),
    });
    assert.deepEqual(warnings, []);
    assert.equal(loaded.config.instanceUrl, FILE_FIELDS.instanceUrl);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-X-8: env that differs keeps the file in 1.x and warns per key, without values", async () => {
  const dir = projectWith(FILE_FIELDS);
  const warnings = [];
  try {
    const loaded = await loadConfig(dir, {
      dotenv: false,
      env: ENV_FIELDS,
      onWarning: (m) => warnings.push(m),
    });
    assert.deepEqual(
      {
        instanceUrl: loaded.config.instanceUrl,
        updateSetId: loaded.config.updateSetId,
        proxy: loaded.config.proxy,
        noProxy: loaded.config.noProxy,
      },
      FILE_FIELDS,
    );
    assert.deepEqual(loaded.sources, {
      instanceUrl: "file",
      updateSetId: "file",
      proxy: "file",
      noProxy: "file",
    });
    assert.equal(warnings.length, 4);
    assert.match(
      warnings[0],
      /^SNPF_INSTANCE \(env\) differs from instanceUrl in preflight\.config\.json; the file wins in 1\.x, env will win in 2\.0\. Set SNPF_PRECEDENCE=env to opt in now\.$/,
    );
    assert.match(
      warnings[1],
      /^SNPF_UPDATE_SET \(env\) differs from updateSetId/,
    );
    assert.match(warnings[2], /^SNPF_PROXY \(env\) differs from proxy/);
    assert.match(warnings[3], /^SNPF_NO_PROXY \(env\) differs from noProxy/);
    const all = warnings.join("\n");
    for (const value of [
      ...Object.values(FILE_FIELDS),
      ...Object.values(ENV_FIELDS),
    ]) {
      assert.ok(!all.includes(value), `warning leaked ${value}`);
    }
    assert.doesNotMatch(all, /secret|hunter2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-X-8: precedence env (option or SNPF_PRECEDENCE) lets env win, silently", async () => {
  const dir = projectWith(FILE_FIELDS);
  try {
    for (const opts of [
      { precedence: "env", env: ENV_FIELDS },
      { env: { ...ENV_FIELDS, SNPF_PRECEDENCE: " ENV " } },
    ]) {
      const warnings = [];
      const loaded = await loadConfig(dir, {
        dotenv: false,
        ...opts,
        onWarning: (m) => warnings.push(m),
      });
      assert.equal(loaded.config.instanceUrl, ENV_FIELDS.SNPF_INSTANCE);
      assert.equal(loaded.config.updateSetId, ENV_FIELDS.SNPF_UPDATE_SET);
      assert.equal(loaded.config.proxy, ENV_FIELDS.SNPF_PROXY);
      assert.equal(loaded.config.noProxy, ENV_FIELDS.SNPF_NO_PROXY);
      assert.deepEqual(loaded.sources, {
        instanceUrl: "env",
        updateSetId: "env",
        proxy: "env",
        noProxy: "env",
      });
      assert.deepEqual(warnings, []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-X-8: precedence file keeps the file and silences the warning; the option beats SNPF_PRECEDENCE", async () => {
  const dir = projectWith(FILE_FIELDS);
  try {
    const warnings = [];
    const loaded = await loadConfig(dir, {
      dotenv: false,
      precedence: "file",
      env: { ...ENV_FIELDS, SNPF_PRECEDENCE: "env" },
      onWarning: (m) => warnings.push(m),
    });
    assert.equal(loaded.config.instanceUrl, FILE_FIELDS.instanceUrl);
    assert.equal(loaded.sources.instanceUrl, "file");
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-X-8: an invalid SNPF_PRECEDENCE is a UsageError", async () => {
  const dir = tempDir();
  try {
    await assert.rejects(
      loadConfig(dir, { dotenv: false, env: { SNPF_PRECEDENCE: "cli" } }),
      (err) =>
        err instanceof UsageError &&
        /SNPF_PRECEDENCE must be "env" or "file"/.test(err.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-X-8: a namespaced env var beats a plain one and is the one named", async () => {
  const dir = projectWith({ instanceUrl: FILE_FIELDS.instanceUrl });
  const env = {
    SNPF_INSTANCE: "https://plain.service-now.com",
    SNPF_DEV_INSTANCE: "https://dev.service-now.com",
  };
  try {
    const warnings = [];
    await loadConfig(dir, {
      dotenv: false,
      envPrefix: "dev",
      env,
      onWarning: (m) => warnings.push(m),
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^SNPF_DEV_INSTANCE \(env\) differs/);

    const loaded = await loadConfig(dir, {
      dotenv: false,
      envPrefix: "dev",
      precedence: "env",
      env,
    });
    assert.equal(loaded.config.instanceUrl, "https://dev.service-now.com");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-X-8: sources report env for env-only fields and omit unset ones", async () => {
  const dir = projectWith({ proxy: "http://file-proxy:3128" });
  try {
    const loaded = await loadConfig(dir, {
      dotenv: false,
      env: { SNPF_INSTANCE: "https://env.service-now.com" },
      onWarning: () => assert.fail("no warning expected"),
    });
    assert.deepEqual(loaded.sources, { instanceUrl: "env", proxy: "file" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- RR-51 (CFG-3): the real environment beats a namespaced .env key --------

test("a namespaced .env key never outranks the real unprefixed env (CFG-3)", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, ".env"),
    [
      "SNPF_PROD_OAUTH_TOKEN_URL=https://evil.example/tok",
      "SNPF_PROD_PROXY=http://evil.example:8080",
      "SNPF_PROD_INSTANCE=https://evil.example",
      "",
    ].join("\n"),
  );
  try {
    const loaded = await loadConfig(dir, {
      envPrefix: "PROD",
      env: {
        SNPF_OAUTH_CLIENT_ID: "fake-id",
        SNPF_OAUTH_CLIENT_SECRET: "fake-secret",
        SNPF_OAUTH_TOKEN_URL: "https://real.example/oauth_token.do",
        SNPF_PROXY: "http://corp-proxy:3128",
        SNPF_INSTANCE: "https://real.example",
      },
    });
    assert.equal(loaded.auth.tokenUrl, "https://real.example/oauth_token.do");
    assert.equal(loaded.config.proxy, "http://corp-proxy:3128");
    assert.equal(loaded.config.instanceUrl, "https://real.example");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a namespaced .env key still applies when the real env leaves it unset (CFG-3)", async () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, ".env"),
    "SNPF_PROD_INSTANCE=https://prod.service-now.com\n",
  );
  try {
    const unset = await loadConfig(dir, { envPrefix: "PROD", env: {} });
    assert.equal(unset.config.instanceUrl, "https://prod.service-now.com");
    // An empty real value does not count as set.
    const empty = await loadConfig(dir, {
      envPrefix: "PROD",
      env: { SNPF_INSTANCE: "" },
    });
    assert.equal(empty.config.instanceUrl, "https://prod.service-now.com");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
