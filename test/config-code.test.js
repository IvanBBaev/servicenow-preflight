// RR-28 (SEC-4): an executable config file runs only on an explicit opt-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, UsageError } from "../build/config.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

/** A module that leaves a marker file next to itself when imported. */
const MARKING_MODULE =
  'import { writeFileSync } from "node:fs";\n' +
  'writeFileSync(new URL("./imported.marker", import.meta.url), "x");\n' +
  'export default { instanceUrl: "https://code.service-now.com" };\n';

/** Run `fn(dir, imported)` in a temp project holding `files`; awaits async `fn`. */
function withProject(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-config-code-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content);
    }
    result = fn(dir, () => existsSync(join(dir, "imported.marker")));
  } catch (err) {
    cleanup();
    throw err;
  }
  if (result instanceof Promise) return result.finally(cleanup);
  cleanup();
  return result;
}

function runCli(args, cwd, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SNPF_")) delete env[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...env, ...extraEnv },
    encoding: "utf8",
  });
}

const REFUSAL =
  /is executable code.*--allow-config-code.*SNPF_ALLOW_CONFIG_CODE=1/;

test("loadConfig refuses an auto-discovered .mjs config without importing it", async () => {
  await withProject(
    { "preflight.config.mjs": MARKING_MODULE },
    async (dir, imported) => {
      await assert.rejects(
        loadConfig(dir, { env: {}, dotenv: false }),
        (err) =>
          err instanceof UsageError &&
          REFUSAL.test(err.message) &&
          err.message.includes("preflight.config.mjs"),
      );
      assert.equal(imported(), false);
    },
  );
});

test("loadConfig refuses an explicit .js or .cjs config path", async () => {
  for (const name of ["custom.config.js", "custom.config.cjs"]) {
    await withProject({ [name]: MARKING_MODULE }, async (dir, imported) => {
      await assert.rejects(
        loadConfig(dir, { env: {}, dotenv: false, configPath: name }),
        REFUSAL,
      );
      assert.equal(imported(), false);
    });
  }
});

test("a .env cannot opt in to config code", async () => {
  await withProject(
    {
      "preflight.config.mjs": MARKING_MODULE,
      ".env": "SNPF_ALLOW_CONFIG_CODE=1\n",
    },
    async (dir, imported) => {
      await assert.rejects(loadConfig(dir, { env: {} }), REFUSAL);
      const warnings = [];
      await assert.rejects(
        loadConfig(dir, {
          env: { CI: "true" },
          onWarning: (m) => warnings.push(m),
        }),
        REFUSAL,
      );
      assert.ok(
        warnings.some((w) => w.includes("SNPF_ALLOW_CONFIG_CODE")),
        warnings.join("\n"),
      );
      assert.equal(imported(), false);
    },
  );
});

test("the env switch or the option loads the module; the option wins", async () => {
  await withProject(
    { "preflight.config.mjs": MARKING_MODULE },
    async (dir, imported) => {
      await assert.rejects(
        loadConfig(dir, {
          env: { SNPF_ALLOW_CONFIG_CODE: "1" },
          dotenv: false,
          allowConfigCode: false,
        }),
        REFUSAL,
      );
      assert.equal(imported(), false);
      const viaEnv = await loadConfig(dir, {
        env: { SNPF_ALLOW_CONFIG_CODE: "yes" },
        dotenv: false,
      });
      assert.equal(viaEnv.config.instanceUrl, "https://code.service-now.com");
      assert.equal(imported(), true);
    },
  );
  await withProject(
    { "preflight.config.mjs": MARKING_MODULE },
    async (dir, imported) => {
      const viaOpt = await loadConfig(dir, {
        env: {},
        dotenv: false,
        allowConfigCode: true,
      });
      assert.equal(viaOpt.config.instanceUrl, "https://code.service-now.com");
      assert.equal(imported(), true);
    },
  );
});

test("a JSON config is unaffected and wins over a module beside it", async () => {
  await withProject(
    {
      "preflight.config.json":
        '{ "instanceUrl": "https://json.service-now.com" }',
      "preflight.config.mjs": MARKING_MODULE,
    },
    async (dir, imported) => {
      const loaded = await loadConfig(dir, { env: {}, dotenv: false });
      assert.equal(loaded.config.instanceUrl, "https://json.service-now.com");
      assert.equal(imported(), false);
    },
  );
});

test("an unknown SNPF_ALLOW_CONFIG_CODE value is a usage error", async () => {
  await withProject(
    { "preflight.config.mjs": MARKING_MODULE },
    async (dir, imported) => {
      await assert.rejects(
        loadConfig(dir, {
          env: { SNPF_ALLOW_CONFIG_CODE: "maybe" },
          dotenv: false,
        }),
        /SNPF_ALLOW_CONFIG_CODE must be one of/,
      );
      assert.equal(imported(), false);
    },
  );
});

test("CLI run under CI exits 2 on a .mjs config and never imports it", () => {
  withProject({ "preflight.config.mjs": MARKING_MODULE }, (dir, imported) => {
    const res = runCli(["run"], dir, { CI: "true" });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, REFUSAL);
    assert.equal(imported(), false);
  });
});

test("CLI --allow-config-code imports the .mjs config", () => {
  // No instanceUrl in the module, so the run stops at the missing instance
  // (a fail row) after the import and never reaches the network.
  const module = MARKING_MODULE.replace(
    '{ instanceUrl: "https://code.service-now.com" }',
    "{}",
  );
  withProject({ "preflight.config.mjs": module }, (dir, imported) => {
    const res = runCli(["run", "--allow-config-code"], dir);
    assert.equal(res.status, 1, res.stderr);
    assert.doesNotMatch(res.stderr, REFUSAL);
    assert.match(res.stdout + res.stderr, /instance/i);
    assert.equal(imported(), true);
  });
});

test("config validate never executes a .mjs config without the opt-in", () => {
  withProject({ "preflight.config.mjs": MARKING_MODULE }, (dir, imported) => {
    const res = runCli(["config", "validate"], dir);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, REFUSAL);
    assert.equal(imported(), false);

    const viaEnv = runCli(["config", "validate"], dir, {
      SNPF_ALLOW_CONFIG_CODE: "1",
    });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    assert.equal(viaEnv.stdout, "preflight.config.mjs: valid.\n");
    assert.equal(imported(), true);
  });
  withProject({ "preflight.config.mjs": MARKING_MODULE }, (dir, imported) => {
    const res = runCli(["config", "validate", "--allow-config-code"], dir);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(imported(), true);
  });
});
