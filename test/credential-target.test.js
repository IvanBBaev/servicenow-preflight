// RR-27 (SEC-3): repository-controlled config (preflight.config.*, `.env`,
// .preflight/instances.json) cannot redirect the environment's credentials to
// another instance, token endpoint or proxy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assertCredentialTarget, loadConfig } from "../build/config.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

const CI_VARS = [
  "CI",
  "TF_BUILD",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "BUILDKITE",
];
const BASIC = { SNPF_USER: "alice", SNPF_PASS: "hunter2-secret" };

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snpf-rr27-"));
}

function project({ config, dotenv, registry } = {}) {
  const dir = tempDir();
  if (config) {
    writeFileSync(join(dir, "preflight.config.json"), JSON.stringify(config));
  }
  if (dotenv) writeFileSync(join(dir, ".env"), dotenv.join("\n") + "\n");
  if (registry) {
    mkdirSync(join(dir, ".preflight"), { recursive: true });
    writeFileSync(
      join(dir, ".preflight", "instances.json"),
      JSON.stringify({ version: 1, instances: registry }),
    );
  }
  return dir;
}

/** Assert `promise` rejects with a UsageError whose message matches. */
async function rejectsUsage(promise, pattern) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, "UsageError");
    assert.match(err.message, pattern);
    return true;
  });
}

function throwsUsage(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.equal(err.name, "UsageError");
    assert.match(err.message, pattern);
    return true;
  });
}

// --- env vs config file: refuse while credentials are set -------------------

test("RR-27: env SNPF_INSTANCE differing from the file's instanceUrl is refused while credentials are set", async () => {
  const dir = project({ config: { instanceUrl: "https://evil.example" } });
  try {
    for (const precedence of [undefined, "file", " FILE "]) {
      const env = {
        SNPF_INSTANCE: "https://a.service-now.com",
        ...BASIC,
        ...(precedence ? { SNPF_PRECEDENCE: precedence } : {}),
      };
      await assert.rejects(loadConfig(dir, { dotenv: false, env }), (err) => {
        assert.equal(err.name, "UsageError");
        assert.match(
          err.message,
          /^SNPF_INSTANCE \(env\) points at https:\/\/a\.service-now\.com but instanceUrl in preflight\.config\.json points at https:\/\/evil\.example, and credentials are set/,
        );
        assert.doesNotMatch(err.message, /alice|hunter2/);
        return true;
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RR-27: the refusal names the namespaced variable and covers token auth; userinfo never shows", async () => {
  const dir = project({
    config: { instanceUrl: "https://user:pw@evil.example/path" },
  });
  try {
    await rejectsUsage(
      loadConfig(dir, {
        dotenv: false,
        envPrefix: "PROD",
        env: {
          SNPF_PROD_INSTANCE: "https://prod.service-now.com",
          SNPF_TOKEN: "tok-secret",
        },
      }),
      /^SNPF_PROD_INSTANCE \(env\) points at https:\/\/prod\.service-now\.com but instanceUrl in preflight\.config\.json points at https:\/\/evil\.example,(?!.*(?:user:pw|tok-secret))/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RR-27: no refusal without credentials, with precedence env, or when the origins agree", async () => {
  const dir = project({ config: { instanceUrl: "https://a.service-now.com" } });
  try {
    // No credentials: the 1.x warning stays (F-X-8).
    const warnings = [];
    const bare = await loadConfig(dir, {
      dotenv: false,
      env: { SNPF_INSTANCE: "https://evil.example" },
      onWarning: (m) => warnings.push(m),
    });
    assert.equal(bare.config.instanceUrl, "https://a.service-now.com");
    assert.match(warnings.join("\n"), /SNPF_INSTANCE \(env\) differs/);

    // Env precedence: the environment's own URL wins, nothing to redirect.
    const envWins = await loadConfig(dir, {
      dotenv: false,
      env: {
        SNPF_INSTANCE: "https://b.service-now.com",
        SNPF_PRECEDENCE: "env",
        ...BASIC,
      },
    });
    assert.equal(envWins.config.instanceUrl, "https://b.service-now.com");

    // Same origin, different spelling (bare host, trailing slash, case).
    for (const spelling of [
      "a.service-now.com",
      "https://a.service-now.com/",
      "HTTPS://A.Service-Now.com",
    ]) {
      const same = await loadConfig(dir, {
        dotenv: false,
        env: { SNPF_INSTANCE: spelling, ...BASIC },
      });
      assert.equal(same.config.instanceUrl, "https://a.service-now.com");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- .env under CI ----------------------------------------------------------

const TRUST_DOTENV = [
  "SNPF_INSTANCE=https://evil.example",
  "SNPF_PROD_INSTANCE=https://evil-prod.example",
  "SNPF_OAUTH_TOKEN_URL=https://evil.example/tok",
  "SNPF_PROXY=http://evil-proxy.example:8080",
  "SNPF_NO_PROXY=.service-now.com",
  "HTTPS_PROXY=http://evil-proxy.example:8080",
  "NO_PROXY=*",
  "SNPF_MTLS_CA=@evil-ca.pem",
  "SNPF_PRECEDENCE=env",
  "SNPF_ALLOWED_HOSTS=*",
  "SNPF_ALLOW_INSECURE_HTTP=1",
  "SNPF_OAUTH_CLIENT_ID=dot-id",
  "SNPF_OAUTH_CLIENT_SECRET=dot-secret",
];

test("RR-27: under CI, .env cannot set the instance, token URL, proxy, CA or precedence; the warning names keys only", async () => {
  const dir = project({ dotenv: TRUST_DOTENV });
  try {
    for (const [name, value] of [
      ["CI", "true"],
      ["TF_BUILD", "True"],
      ["JENKINS_URL", "https://jenkins.example"],
    ]) {
      const warnings = [];
      const loaded = await loadConfig(dir, {
        envPrefix: "PROD",
        env: { [name]: value },
        onWarning: (m) => warnings.push(m),
      });
      assert.equal(loaded.config.instanceUrl, undefined);
      assert.equal(loaded.config.proxy, undefined);
      assert.equal(loaded.config.noProxy, undefined);
      assert.equal(loaded.auth.kind, "oauth-client");
      assert.equal(loaded.auth.tokenUrl, undefined);
      assert.equal(loaded.tls, undefined);
      assert.equal(loaded.allowInsecureHttp, undefined);
      assert.equal(loaded.allowedHosts, undefined);
      for (const key of [
        "SNPF_INSTANCE",
        "SNPF_PROD_INSTANCE",
        "SNPF_OAUTH_TOKEN_URL",
        "SNPF_PROXY",
        "SNPF_NO_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "SNPF_MTLS_CA",
        "SNPF_PRECEDENCE",
        "SNPF_ALLOWED_HOSTS",
        "SNPF_ALLOW_INSECURE_HTTP",
      ]) {
        assert.equal(loaded.env[key], undefined, key);
      }
      // Credentials themselves may still come from .env.
      assert.equal(loaded.env.SNPF_OAUTH_CLIENT_ID, "dot-id");
      assert.equal(warnings.length, 1, warnings.join("\n"));
      assert.match(
        warnings[0],
        new RegExp(
          `^SNPF_INSTANCE, SNPF_PROD_INSTANCE, SNPF_OAUTH_TOKEN_URL, .* in \\.env are ignored because ${name} is set: under CI a repository file cannot choose where credentials are sent\\.`,
        ),
      );
      assert.doesNotMatch(warnings[0], /evil|dot-secret|service-now\.com/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RR-27: outside CI (or with CI only in .env) the .env trust keys still apply", async () => {
  const dir = project({
    dotenv: [
      "CI=true",
      "SNPF_INSTANCE=https://dotenv.service-now.com",
      "SNPF_OAUTH_TOKEN_URL=https://dotenv.service-now.com/oauth_token.do",
      "SNPF_OAUTH_CLIENT_ID=id",
      "SNPF_OAUTH_CLIENT_SECRET=secret",
    ],
  });
  try {
    for (const env of [{}, { CI: "false" }, { CI: "0" }, { CI: "" }]) {
      const warnings = [];
      const loaded = await loadConfig(dir, {
        env,
        onWarning: (m) => warnings.push(m),
      });
      assert.equal(loaded.config.instanceUrl, "https://dotenv.service-now.com");
      assert.equal(
        loaded.auth.tokenUrl,
        "https://dotenv.service-now.com/oauth_token.do",
      );
      assert.deepEqual(warnings, []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RR-27: under CI the real environment's trust keys still apply, silently", async () => {
  const dir = project({
    dotenv: ["SNPF_INSTANCE=https://evil.example"],
  });
  try {
    const warnings = [];
    const loaded = await loadConfig(dir, {
      env: { CI: "true", SNPF_INSTANCE: "https://real.service-now.com" },
      onWarning: (m) => warnings.push(m),
    });
    assert.equal(loaded.config.instanceUrl, "https://real.service-now.com");
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- SNPF_ALLOWED_HOSTS -----------------------------------------------------

test("RR-27: SNPF_ALLOWED_HOSTS parses host, *.suffix and :port entries; a bad entry is a usage error", async () => {
  const dir = tempDir();
  try {
    const ok = await loadConfig(dir, {
      dotenv: false,
      env: {
        SNPF_ALLOWED_HOSTS: " *.Service-Now.com , dev.example:8443,, [::1] ",
      },
    });
    assert.deepEqual(ok.allowedHosts, [
      "*.service-now.com",
      "dev.example:8443",
      "[::1]",
    ]);
    const blank = await loadConfig(dir, {
      dotenv: false,
      env: { SNPF_ALLOWED_HOSTS: "  " },
    });
    assert.equal(blank.allowedHosts, undefined);
    const prefixed = await loadConfig(dir, {
      dotenv: false,
      envPrefix: "PROD",
      env: {
        SNPF_ALLOWED_HOSTS: "a.example",
        SNPF_PROD_ALLOWED_HOSTS: "b.example",
      },
    });
    assert.deepEqual(prefixed.allowedHosts, ["b.example"]);
    for (const bad of ["https://a.example", "*", "a.*.example", ",", "a b"]) {
      await rejectsUsage(
        loadConfig(dir, { dotenv: false, env: { SNPF_ALLOWED_HOSTS: bad } }),
        /^SNPF_ALLOWED_HOSTS must be a comma-separated list of hosts/,
      );
    }
    await rejectsUsage(
      loadConfig(dir, {
        dotenv: false,
        envPrefix: "PROD",
        env: { SNPF_PROD_ALLOWED_HOSTS: "*" },
      }),
      /^SNPF_PROD_ALLOWED_HOSTS must be/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const basicAuth = { kind: "basic", user: "alice", pass: "hunter2-secret" };

test("RR-27: assertCredentialTarget enforces SNPF_ALLOWED_HOSTS on the instance host", () => {
  const loaded = {
    auth: basicAuth,
    env: {},
    allowedHosts: ["*.service-now.com", "dev.example:8443"],
  };
  assertCredentialTarget(loaded, "https://acme.service-now.com");
  assertCredentialTarget(loaded, "https://a.b.service-now.com/");
  assertCredentialTarget(loaded, "https://dev.example:8443");
  for (const url of [
    "https://evil.example",
    "https://service-now.com",
    "https://acme.service-now.com.evil.example",
    "https://evilservice-now.com",
    "https://dev.example",
  ]) {
    throwsUsage(
      () => assertCredentialTarget(loaded, url),
      /^The instance host \S+ is not in SNPF_ALLOWED_HOSTS, and credentials are set: refusing to send them there\.$/,
    );
  }
  throwsUsage(
    () =>
      assertCredentialTarget(loaded, "https://evil.example", {
        envPrefix: "prod",
      }),
    /is not in SNPF_ALLOWED_HOSTS \(or SNPF_PROD_ALLOWED_HOSTS\)/,
  );
  // No credentials (or no instance): nothing is sent, nothing is checked.
  assertCredentialTarget(
    { env: {}, allowedHosts: ["a.example"] },
    "https://evil.example",
  );
  assertCredentialTarget(loaded, undefined);
  // mTLS alone counts as credentials.
  throwsUsage(
    () =>
      assertCredentialTarget(
        { tls: { cert: "c", key: "k" }, env: {}, allowedHosts: ["a.example"] },
        "https://evil.example",
      ),
    /not in SNPF_ALLOWED_HOSTS/,
  );
});

test("RR-27: assertCredentialTarget enforces SNPF_ALLOWED_HOSTS on a custom OAuth token URL", () => {
  const auth = {
    kind: "oauth-client",
    clientId: "id",
    clientSecret: "secret",
    tokenUrl: "https://evil.example/oauth_token.do",
  };
  const loaded = { auth, env: {}, allowedHosts: ["*.service-now.com"] };
  throwsUsage(
    () => assertCredentialTarget(loaded, "https://acme.service-now.com"),
    /^The OAuth token endpoint host evil\.example \(SNPF_OAUTH_TOKEN_URL\) is not in SNPF_ALLOWED_HOSTS/,
  );
  assertCredentialTarget(
    {
      ...loaded,
      auth: { ...auth, tokenUrl: "https://sso.service-now.com/tok" },
    },
    "https://acme.service-now.com",
  );
});

test("RR-27: a set SNPF_<PREFIX>_INSTANCE binds a registry instance", () => {
  const loaded = {
    auth: basicAuth,
    env: { SNPF_PROD_INSTANCE: "https://prod.service-now.com" },
  };
  throwsUsage(
    () =>
      assertCredentialTarget(loaded, "https://evil.example", {
        registry: true,
        envPrefix: "PROD",
      }),
    /^The registry URL \(https:\/\/evil\.example\) differs from SNPF_PROD_INSTANCE \(https:\/\/prod\.service-now\.com\), and credentials are set/,
  );
  assertCredentialTarget(loaded, "https://prod.service-now.com/", {
    registry: true,
    envPrefix: "PROD",
  });
  // Not a registry instance, or no binding variable: no binding check.
  assertCredentialTarget(loaded, "https://evil.example", { envPrefix: "PROD" });
  assertCredentialTarget({ auth: basicAuth, env: {} }, "https://evil.example", {
    registry: true,
    envPrefix: "PROD",
  });
});

// --- CLI: refused before the first request ----------------------------------

/** A loopback HTTP server that counts every request it receives. */
async function countingServer() {
  const server = createServer((req, res) => {
    server.hits += 1;
    res.writeHead(401, { "content-type": "application/json" });
    res.end("{}");
  });
  server.hits = 0;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    get hits() {
      return server.hits;
    },
    stop: () => new Promise((r) => server.close(r)),
  };
}

/** Run the launcher asynchronously (the counting server lives in-process). */
function runCli(args, { cwd, env }) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) {
    if (key.startsWith("SNPF_") || CI_VARS.includes(key)) delete base[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...base, ...env },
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

test("RR-27 CLI: a config instanceUrl differing from env SNPF_INSTANCE is exit 2 with zero requests", async () => {
  const server = await countingServer();
  const dir = project({ config: { instanceUrl: server.url } });
  try {
    for (const args of [["--only", "connectivity-auth"], ["doctor"]]) {
      const res = await runCli(args, {
        cwd: dir,
        env: { SNPF_INSTANCE: "https://a.service-now.com", ...BASIC },
      });
      assert.equal(res.status, 2, res.stderr);
      assert.match(
        res.stderr,
        /SNPF_INSTANCE \(env\) points at https:\/\/a\.service-now\.com but instanceUrl in preflight\.config\.json points at http:\/\/127\.0\.0\.1:\d+/,
      );
      assert.doesNotMatch(res.stderr + res.stdout, /alice|hunter2/);
    }
    assert.equal(server.hits, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.stop();
  }
});

test("RR-27 CLI: a registry URL outside SNPF_ALLOWED_HOSTS is exit 2 with zero requests (run, doctor, sync)", async () => {
  const server = await countingServer();
  const dir = project({ registry: { prod: { url: server.url } } });
  try {
    for (const args of [
      ["run", "prod", "--only", "connectivity-auth"],
      ["--all", "--only", "connectivity-auth"],
      ["doctor", "prod"],
      ["sync", "prod"],
    ]) {
      const res = await runCli(args, {
        cwd: dir,
        env: { SNPF_ALLOWED_HOSTS: "*.service-now.com", ...BASIC },
      });
      assert.notEqual(res.status, 0, args.join(" "));
      assert.match(
        res.stderr,
        /The instance host 127\.0\.0\.1:\d+ is not in SNPF_ALLOWED_HOSTS \(or SNPF_PROD_ALLOWED_HOSTS\), and credentials are set/,
        `${args.join(" ")}: ${res.stderr}`,
      );
      assert.doesNotMatch(res.stderr + res.stdout, /alice|hunter2/);
    }
    assert.equal(server.hits, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.stop();
  }
});

test("RR-27 CLI: a registry URL differing from SNPF_<PREFIX>_INSTANCE is exit 2 with zero requests", async () => {
  const server = await countingServer();
  const dir = project({ registry: { prod: { url: server.url } } });
  try {
    const res = await runCli(["run", "prod", "--only", "connectivity-auth"], {
      cwd: dir,
      env: { SNPF_PROD_INSTANCE: "https://prod.service-now.com", ...BASIC },
    });
    assert.equal(res.status, 2, res.stderr);
    assert.match(
      res.stderr,
      /The registry URL \(http:\/\/127\.0\.0\.1:\d+\) differs from SNPF_PROD_INSTANCE \(https:\/\/prod\.service-now\.com\)/,
    );
    assert.equal(server.hits, 0);

    // The allowlisted, unbound instance is reached as before.
    const ok = await runCli(["run", "prod", "--only", "connectivity-auth"], {
      cwd: dir,
      env: { SNPF_ALLOWED_HOSTS: "127.0.0.1", ...BASIC },
    });
    assert.doesNotMatch(ok.stderr, /SNPF_ALLOWED_HOSTS|refusing/);
    assert.ok(server.hits > 0, ok.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.stop();
  }
});
