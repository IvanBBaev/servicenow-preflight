// `extends` in the config file: one shared policy for many app repos. Local
// JSON files only, applied in order with the extending file on top.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, UsageError } from "../build/config.js";
import { loadConfig as libraryLoadConfig } from "../build/index.js";
import { defaultChecks } from "../build/checks/index.js";
import {
  renderConfigSchema,
  validateConfig,
} from "../build/options/config-schema.js";
import {
  MAX_EXTENDS_DEPTH,
  MAX_EXTENDS_FILES,
  mergeConfigFiles,
  readConfigChain,
} from "../build/options/extends.js";
import { builtinPresets } from "../build/options/presets.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Run `fn(dir)` in a temp dir holding `files` (relative path -> content). */
async function withProject(files, fn) {
  // realpath: macOS reports /private/var for a /var temp dir.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "snpf-extends-")));
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        typeof content === "string" ? content : JSON.stringify(content),
      );
    }
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Load the project's config with no ambient env, `.env` or credentials. */
function load(dir, extra = {}) {
  return loadConfig(dir, {
    env: {},
    dotenv: false,
    credentials: false,
    ...extra,
  });
}

/** The usage error loading `files` ends in. */
async function refusal(files, extra = {}) {
  return withProject(files, async (dir) => {
    try {
      await load(dir, extra);
    } catch (err) {
      assert.ok(err instanceof UsageError, String(err));
      return { message: err.message, dir };
    }
    assert.fail("expected a usage error");
  });
}

function runCli(args, cwd) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SNPF_")) delete env[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
}

// --- loading ------------------------------------------------------------------

test("extends: a single base is applied under the extending file", async () => {
  await withProject(
    {
      "base.json": { scope: "x_base", failOn: "warn" },
      "preflight.config.json": { extends: "./base.json", scope: "x_app" },
    },
    async (dir) => {
      const loaded = await load(dir);
      assert.deepEqual(loaded.config, { scope: "x_app", failOn: "warn" });
      assert.equal(loaded.configPath, join(dir, "preflight.config.json"));
      assert.deepEqual(
        loaded.configFiles.map((f) => f.path),
        [join(dir, "base.json"), join(dir, "preflight.config.json")],
      );
      // Each entry keeps the file's own content, before merging.
      assert.deepEqual(loaded.configFiles[0].config, {
        scope: "x_base",
        failOn: "warn",
      });
      assert.equal(loaded.configFiles[1].config.extends, "./base.json");
    },
  );
});

test("extends: no config file, or one without extends, lists what was read", async () => {
  await withProject({}, async (dir) => {
    assert.deepEqual((await load(dir)).configFiles, []);
  });
  await withProject(
    { "preflight.config.json": { scope: "x_app" } },
    async (dir) => {
      const loaded = await load(dir);
      assert.deepEqual(
        loaded.configFiles.map((f) => f.path),
        [join(dir, "preflight.config.json")],
      );
      assert.equal(loaded.configFiles[0].config, loaded.config);
    },
  );
});

test("extends: several bases apply in order, the later one wins", async () => {
  await withProject(
    {
      "a.json": { scope: "x_a", failOn: "warn", updateSetId: "aaa" },
      "b.json": { scope: "x_b", failOn: "fail" },
      "preflight.config.json": { extends: ["a.json", "b.json"] },
    },
    async (dir) => {
      const loaded = await load(dir);
      assert.deepEqual(loaded.config, {
        scope: "x_b",
        failOn: "fail",
        updateSetId: "aaa",
      });
      assert.deepEqual(
        loaded.configFiles.map((f) => f.path),
        [
          join(dir, "a.json"),
          join(dir, "b.json"),
          join(dir, "preflight.config.json"),
        ],
      );
    },
  );
});

test("extends: a base may extend another, relative to its own directory", async () => {
  await withProject(
    {
      "policy/org/root.json": { failOn: "warn", scope: "x_root" },
      "policy/team.json": { extends: "org/root.json", scope: "x_team" },
      "app/preflight.config.json": { extends: "../policy/team.json" },
    },
    async (dir) => {
      const loaded = await load(join(dir, "app"));
      assert.deepEqual(loaded.config, { failOn: "warn", scope: "x_team" });
      assert.deepEqual(
        loaded.configFiles.map((f) => f.path),
        [
          join(dir, "policy", "org", "root.json"),
          join(dir, "policy", "team.json"),
          join(dir, "app", "preflight.config.json"),
        ],
      );
    },
  );
});

test("extends: a relative path is taken from the naming file, not the working directory", async () => {
  await withProject(
    {
      // A decoy next to the working directory must not be picked up.
      "base.json": { scope: "x_decoy" },
      "conf/base.json": { scope: "x_right" },
      "conf/app.json": { extends: "base.json" },
    },
    async (dir) => {
      const loaded = await load(dir, { configPath: "conf/app.json" });
      assert.equal(loaded.config.scope, "x_right");
    },
  );
});

test("extends: an absolute path is accepted", async () => {
  await withProject({ "shared/base.json": { scope: "x_abs" } }, async (dir) => {
    writeFileSync(
      join(dir, "preflight.config.json"),
      JSON.stringify({ extends: join(dir, "shared", "base.json") }),
    );
    assert.equal((await load(dir)).config.scope, "x_abs");
  });
});

test("extends: an installed package is named by its path under node_modules", async () => {
  await withProject(
    {
      "node_modules/@acme/policy/preflight.json": { failOn: "warn" },
      "preflight.config.json": {
        extends: "./node_modules/@acme/policy/preflight.json",
      },
    },
    async (dir) => {
      assert.equal((await load(dir)).config.failOn, "warn");
    },
  );
});

test("extends: the same base reached twice is loaded twice, not a cycle", async () => {
  await withProject(
    {
      "root.json": { failOn: "warn" },
      "a.json": { extends: "root.json", scope: "x_a" },
      "b.json": { extends: "root.json", updateSetId: "bbb" },
      "preflight.config.json": { extends: ["a.json", "b.json"] },
    },
    async (dir) => {
      const loaded = await load(dir);
      assert.deepEqual(loaded.config, {
        failOn: "warn",
        scope: "x_a",
        updateSetId: "bbb",
      });
      assert.equal(loaded.configFiles.length, 5);
    },
  );
});

test("extends: an empty list is no base at all", async () => {
  await withProject(
    { "preflight.config.json": { extends: [], scope: "x_app" } },
    async (dir) => {
      const loaded = await load(dir);
      assert.deepEqual(loaded.config, { scope: "x_app" });
    },
  );
});

// --- merge rules --------------------------------------------------------------

test("extends: scalars are replaced by the later file", async () => {
  await withProject(
    {
      "base.json": {
        instanceUrl: "https://base.service-now.com",
        scope: "x_base",
        updateSetId: "a1",
        failOn: "warn",
        proxy: "http://base-proxy:3128",
        noProxy: "base.internal",
        baseline: true,
      },
      "preflight.config.json": {
        extends: "base.json",
        instanceUrl: "https://app.service-now.com",
        scope: "x_app",
        updateSetId: "b2",
        failOn: "fail",
        proxy: "http://app-proxy:3128",
        noProxy: "app.internal",
        baseline: false,
      },
    },
    async (dir) => {
      assert.deepEqual((await load(dir)).config, {
        instanceUrl: "https://app.service-now.com",
        scope: "x_app",
        updateSetId: "b2",
        failOn: "fail",
        proxy: "http://app-proxy:3128",
        noProxy: "app.internal",
        baseline: false,
      });
    },
  );
});

test("extends: scalars a file does not set come from the base", async () => {
  await withProject(
    {
      "base.json": {
        instanceUrl: "https://base.service-now.com",
        proxy: "http://base-proxy:3128",
        noProxy: "base.internal",
      },
      "preflight.config.json": { extends: "base.json", scope: "x_app" },
    },
    async (dir) => {
      const loaded = await load(dir);
      assert.equal(loaded.config.instanceUrl, "https://base.service-now.com");
      assert.equal(loaded.config.proxy, "http://base-proxy:3128");
      assert.equal(loaded.config.noProxy, "base.internal");
      assert.equal(loaded.sources.instanceUrl, "file");
    },
  );
});

test("extends: severity merges per check name, the later file wins", async () => {
  await withProject(
    {
      "base.json": {
        severity: { "table-namespace": "warn", "cors-rules": "fail" },
      },
      "preflight.config.json": {
        extends: "base.json",
        severity: { "cors-rules": "off", "public-pages": "warn" },
      },
    },
    async (dir) => {
      assert.deepEqual((await load(dir)).config.severity, {
        "table-namespace": "warn",
        "cors-rules": "off",
        "public-pages": "warn",
      });
    },
  );
});

test("extends: options merge per key and an option value is replaced whole", async () => {
  await withProject(
    {
      "base.json": {
        options: {
          languages: ["de", "fr"],
          publicPages: { allow: ["a.do", "b.do"] },
          baseLanguage: "en",
        },
      },
      "preflight.config.json": {
        extends: "base.json",
        options: { languages: ["es"], publicPages: { allow: ["c.do"] } },
      },
    },
    async (dir) => {
      assert.deepEqual((await load(dir)).config.options, {
        // Not ["de", "fr", "es"], and not { allow: ["a.do", "b.do", "c.do"] }.
        languages: ["es"],
        publicPages: { allow: ["c.do"] },
        baseLanguage: "en",
      });
    },
  );
});

test("extends: checks merge per check name and, within a check, per option key", async () => {
  await withProject(
    {
      "base.json": {
        checks: {
          "i18n-completeness": { languages: ["de"], baseLanguage: "en" },
          "public-pages": { publicPages: { allow: ["a.do"] } },
        },
      },
      "preflight.config.json": {
        extends: "base.json",
        checks: {
          "i18n-completeness": { languages: ["fr"] },
          "certificate-expiry": { certificateExpiry: { days: 10 } },
        },
      },
    },
    async (dir) => {
      assert.deepEqual((await load(dir)).config.checks, {
        "i18n-completeness": { languages: ["fr"], baseLanguage: "en" },
        "public-pages": { publicPages: { allow: ["a.do"] } },
        "certificate-expiry": { certificateExpiry: { days: 10 } },
      });
    },
  );
});

test("extends: select is replaced whole, so a repo can narrow a preset", async () => {
  await withProject(
    {
      "base.json": { select: { skip: ["atf-run", "cors-rules"] } },
      "preflight.config.json": {
        extends: "base.json",
        select: { only: ["table-namespace"] },
      },
    },
    async (dir) => {
      // The base's skip list is gone: no concatenation, no per-list merge.
      assert.deepEqual((await load(dir)).config.select, {
        only: ["table-namespace"],
      });
    },
  );
  await withProject(
    {
      "base.json": { select: { skip: ["atf-run"] } },
      "preflight.config.json": { extends: "base.json" },
    },
    async (dir) => {
      assert.deepEqual((await load(dir)).config.select, { skip: ["atf-run"] });
    },
  );
});

test("extends: $schema and extends do not leak from a base into the result", async () => {
  await withProject(
    {
      "root.json": { failOn: "warn" },
      "base.json": {
        $schema: "https://example.invalid/base-schema.json",
        extends: "root.json",
      },
      "preflight.config.json": { extends: "base.json" },
    },
    async (dir) => {
      assert.deepEqual((await load(dir)).config, { failOn: "warn" });
    },
  );
});

test("extends: a __proto__ key in a base does not reach the prototype", async () => {
  await withProject(
    {
      "base.json": '{"__proto__": {"polluted": true}, "scope": "x_app"}',
      "preflight.config.json": { extends: "base.json" },
    },
    async (dir) => {
      const loaded = await load(dir);
      assert.equal(loaded.config.scope, "x_app");
      assert.equal(loaded.config.polluted, undefined);
      assert.equal({}.polluted, undefined);
    },
  );
});

// --- security-relevant keys ---------------------------------------------------

test("extends: a relative baseline in a base resolves from the base's directory", async () => {
  await withProject(
    {
      "policy/base.json": { baseline: "accepted/baseline.json" },
      "app/preflight.config.json": { extends: "../policy/base.json" },
    },
    async (dir) => {
      const loaded = await load(join(dir, "app"));
      assert.equal(
        loaded.config.baseline,
        join(dir, "policy", "accepted", "baseline.json"),
      );
    },
  );
});

test("extends: the main file's own baseline path is left as written", async () => {
  await withProject(
    {
      "policy/base.json": { baseline: "accepted/baseline.json" },
      "app/preflight.config.json": {
        extends: "../policy/base.json",
        baseline: "mine.json",
      },
    },
    async (dir) => {
      // Unchanged rule: the run resolves it against the working directory.
      assert.equal((await load(join(dir, "app"))).config.baseline, "mine.json");
    },
  );
});

test("extends: a malformed instanceUrl from a base names the base file", async () => {
  const { message } = await refusal({
    "base.json": { instanceUrl: "ftp://nope.example" },
    "preflight.config.json": { extends: "base.json" },
  });
  assert.match(message, /instanceUrl in base\.json/);
});

// --- refusals -----------------------------------------------------------------

test("extends: a URL is refused, local JSON files only", async () => {
  for (const value of [
    "https://user:secret@example.com/preset.json",
    "file:///etc/preset.json",
    "git+ssh://git@example.com/acme/preset.json",
  ]) {
    const { message, dir } = await refusal({
      "preflight.config.json": { extends: value },
    });
    assert.match(message, /only local JSON files are supported/, value);
    assert.match(message, /is a URL/, value);
    assert.ok(message.includes(join(dir, "preflight.config.json")), message);
    // A URL may carry credentials: only its scheme is echoed.
    assert.doesNotMatch(message, /secret|example\.com/, value);
  }
});

test("extends: a package or module name is refused, local JSON files only", async () => {
  for (const value of [
    "acme-preset",
    "@acme/preset",
    "holdshort-config-acme/strict",
  ]) {
    const { message, dir } = await refusal({
      "node_modules/acme-preset/index.json": {},
      "preflight.config.json": { extends: value },
    });
    assert.match(message, /only local JSON files are supported/, value);
    assert.ok(message.includes(`"${value}"`), message);
    assert.ok(message.includes(join(dir, "preflight.config.json")), message);
    assert.match(message, /node_modules\//, value);
  }
});

test("extends: ~, environment variables and globs are not expanded", async () => {
  for (const value of [
    "~/presets/base.json",
    "$HOME/base.json",
    "${PRESETS}/base.json",
    "%USERPROFILE%/base.json",
    "presets/*.json",
    "presets/base?.json",
  ]) {
    const { message } = await refusal({
      "preflight.config.json": { extends: value },
    });
    assert.match(message, /only local JSON files are supported/, value);
    assert.match(message, /is not expanded/, value);
  }
});

test("extends: a code base is refused, with --allow-config-code too", async () => {
  for (const name of ["base.js", "base.mjs", "base.cjs"]) {
    for (const allowConfigCode of [false, true]) {
      const { message, dir } = await refusal(
        {
          [name]: "throw new Error('a base must never be imported');",
          "preflight.config.json": { extends: `./${name}` },
        },
        { allowConfigCode },
      );
      assert.match(message, /executable code/, name);
      assert.match(message, /must be a JSON file/, name);
      assert.match(message, /--allow-config-code/, name);
      assert.ok(message.includes(join(dir, "preflight.config.json")), message);
    }
  }
});

test("extends: a value that is not a path string or a list of them is refused", async () => {
  for (const value of [5, true, null, {}, [1], [""], "", "  ", [["a.json"]]]) {
    const { message } = await refusal({
      "preflight.config.json": { extends: value },
    });
    assert.match(
      message,
      /"extends" must be a path string or an array of path strings/,
      JSON.stringify(value),
    );
  }
});

test("extends: a missing base is refused and the chain is named", async () => {
  const { message, dir } = await refusal({
    "mid.json": { extends: "gone.json" },
    "preflight.config.json": { extends: "mid.json" },
  });
  assert.match(message, /was not found/);
  assert.ok(
    message.includes(
      `Extends chain: ${join(dir, "preflight.config.json")} -> ${join(dir, "mid.json")} -> ${join(dir, "gone.json")}.`,
    ),
    message,
  );
});

test("extends: an unreadable base (a directory) is refused", async () => {
  const { message, dir } = await refusal({
    "base.json/keep.txt": "",
    "preflight.config.json": { extends: "base.json" },
  });
  assert.match(message, /could not be read \(EISDIR\)/);
  assert.ok(message.includes(join(dir, "base.json")), message);
  assert.match(message, /Extends chain: /);
});

test("extends: a base that is not valid JSON, or not an object, is refused", async () => {
  const bad = await refusal({
    "base.json": "SENTINEL_CONTENT=1",
    "preflight.config.json": { extends: "base.json" },
  });
  assert.match(bad.message, /is not valid JSON/);
  // The parser's message quotes the file: a base may be any local file.
  assert.doesNotMatch(bad.message, /SENTINEL_CONTENT/);
  assert.ok(bad.message.includes(join(bad.dir, "base.json")), bad.message);
  assert.match(bad.message, /Extends chain: /);
  const list = await refusal({
    "base.json": "[1, 2]",
    "preflight.config.json": { extends: "base.json" },
  });
  assert.match(list.message, /must contain a JSON object, got an array/);
  assert.match(list.message, /Extends chain: /);
});

test("extends: a cycle is refused, a file extending itself included", async () => {
  const { message, dir } = await refusal({
    "a.json": { extends: "b.json" },
    "b.json": { extends: "a.json" },
    "preflight.config.json": { extends: "a.json" },
  });
  assert.match(message, /cycle/);
  assert.ok(
    message.includes(
      `${join(dir, "preflight.config.json")} -> ${join(dir, "a.json")} -> ${join(dir, "b.json")} -> ${join(dir, "a.json")}`,
    ),
    message,
  );
  const self = await refusal({
    "preflight.config.json": { extends: "./preflight.config.json" },
  });
  assert.match(self.message, /cycle/);
});

test("extends: a chain deeper than the limit is refused", async () => {
  const chain = (levels) => {
    const files = { "preflight.config.json": { extends: "b1.json" } };
    for (let i = 1; i <= levels; i++) {
      files[`b${i}.json`] =
        i < levels ? { extends: `b${i + 1}.json` } : { failOn: "warn" };
    }
    return files;
  };
  await withProject(chain(MAX_EXTENDS_DEPTH), async (dir) => {
    assert.equal((await load(dir)).config.failOn, "warn");
  });
  const { message } = await refusal(chain(MAX_EXTENDS_DEPTH + 1));
  assert.match(
    message,
    new RegExp(`deeper than ${MAX_EXTENDS_DEPTH} levels`),
    message,
  );
  assert.match(message, /Extends chain: .*b1\.json -> .*b6\.json/);
  assert.equal(MAX_EXTENDS_DEPTH, 5);
});

test("extends: more files than the limit in total are refused", async () => {
  const many = (bases) => {
    const files = {
      "preflight.config.json": {
        extends: Array.from({ length: bases }, (_, i) => `b${i}.json`),
      },
    };
    for (let i = 0; i < bases; i++) files[`b${i}.json`] = {};
    return files;
  };
  await withProject(many(MAX_EXTENDS_FILES - 1), async (dir) => {
    assert.equal((await load(dir)).configFiles.length, MAX_EXTENDS_FILES);
  });
  const { message } = await refusal(many(MAX_EXTENDS_FILES));
  assert.match(
    message,
    new RegExp(`more than ${MAX_EXTENDS_FILES} files`),
    message,
  );
  assert.match(message, /Extends chain: /);
});

test("extends: a base's load-time problem is a usage error naming the base", async () => {
  const cases = [
    [{ scope: 5 }, /Config scope must be a string, got number/],
    [{ options: [] }, /Config options must be an object/],
    [{ severity: { "cors-rules": "loud" } }, /Config severity\["cors-rules"\]/],
    [{ failOn: "never" }, /Config failOn must be "fail" or "warn"/],
    [{ baseline: 3 }, /Config baseline must be true, false or/],
    [{ noProxy: ["a"] }, /Config noProxy must be/],
    [{ checks: { "cors-rules": 1 } }, /Config checks\["cors-rules"\]/],
    [{ scope: "x^ORactive=true" }, /contains characters outside/],
    [{ options: { totpSecret: "x" } }, /looks like an MFA credential/],
    [{ passwordCmd: "cat secret" }, /looks like a password command/],
    // Every credential command, not only the password one.
    [{ tokenCmd: "cat secret" }, /SNPF_TOKEN_CMD/],
    [
      { oauthClientSecretCommand: "vault read x" },
      /SNPF_OAUTH_CLIENT_SECRET_CMD/,
    ],
  ];
  for (const [base, pattern] of cases) {
    const { message, dir } = await refusal({
      "base.json": base,
      // The extending file overrides nothing away: the base is still wrong.
      "preflight.config.json": {
        extends: "base.json",
        scope: "x_app",
        options: {},
        failOn: "fail",
        baseline: false,
        noProxy: "",
        severity: { "cors-rules": "warn" },
        checks: { "cors-rules": {} },
      },
    });
    assert.match(message, pattern);
    assert.ok(
      message.startsWith(`Extended config file ${join(dir, "base.json")}: `),
      message,
    );
    assert.match(message, /Extends chain: /);
  }
});

test("extends: the main file's own problem keeps its message", async () => {
  const { message } = await refusal({
    "base.json": { scope: "x_base" },
    "preflight.config.json": { extends: "base.json", scope: 5 },
  });
  assert.equal(message, "Config scope must be a string, got number.");
});

// --- code configs -------------------------------------------------------------

test("extends: an opted-in code config may extend JSON bases", async () => {
  await withProject(
    {
      "base.json": { failOn: "warn", scope: "x_base" },
      "preflight.config.mjs":
        'export default { extends: "./base.json", scope: "x_code" };',
    },
    async (dir) => {
      const loaded = await load(dir, { allowConfigCode: true });
      assert.deepEqual(loaded.config, { failOn: "warn", scope: "x_code" });
      await assert.rejects(load(dir), /executable code/);
    },
  );
});

// --- schema, validate, migrate ------------------------------------------------

test("extends: the schema declares it as a path or a list of paths", () => {
  const schema = renderConfigSchema(defaultChecks);
  assert.ok(schema.properties.extends, "extends is in the schema");
  const committed = JSON.parse(
    readFileSync(join(ROOT, "schemas", "preflight.config.v1.json"), "utf8"),
  );
  assert.deepEqual(committed.properties.extends, schema.properties.extends);
  assert.deepEqual(validateConfig({ extends: "a.json" }, defaultChecks), []);
  assert.deepEqual(validateConfig({ extends: ["a.json"] }, defaultChecks), []);
  assert.equal(validateConfig({ extends: 5 }, defaultChecks).length, 1);
  assert.equal(validateConfig({ extends: [5] }, defaultChecks).length, 1);
});

test("extends: gen:schema --check agrees with the committed schema", () => {
  const res = spawnSync(
    process.execPath,
    [join(ROOT, "scripts", "gen-schema.mjs"), "--check"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

test("config validate: a chain with a problem in the base reports it under the base's path", async () => {
  await withProject(
    {
      "policy/base.json": { options: { langauges: ["de"] }, failOn: "never" },
      "preflight.config.json": {
        extends: "policy/base.json",
        optoins: {},
      },
    },
    async (dir) => {
      const res = runCli(["config", "validate"], dir);
      assert.equal(res.status, 2, res.stdout + res.stderr);
      assert.match(
        res.stderr,
        /^policy\/base\.json: options\.langauges: unknown key \(did you mean languages\?\)$/m,
      );
      assert.match(res.stderr, /^policy\/base\.json: failOn: /m);
      assert.match(res.stderr, /^preflight\.config\.json: optoins: /m);
      assert.match(
        res.stderr,
        /preflight\.config\.json: 3 problems found in 2 files\./,
      );
    },
  );
});

test("config validate: a valid chain names every file it checked", async () => {
  await withProject(
    {
      "base.json": { failOn: "warn" },
      "preflight.config.json": { extends: "base.json", scope: "x_app" },
    },
    async (dir) => {
      const res = runCli(["config", "validate"], dir);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(
        res.stdout,
        "preflight.config.json: valid (with base.json).\n",
      );
    },
  );
});

test("config validate: a refused base is exit 2 with the chain", async () => {
  await withProject(
    { "preflight.config.json": { extends: "https://example.com/p.json" } },
    async (dir) => {
      const res = runCli(["config", "validate"], dir);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /only local JSON files are supported/);
    },
  );
  await withProject(
    {
      "base.json": { scope: "bad^scope" },
      "preflight.config.json": { extends: "base.json", scope: "x_app" },
    },
    async (dir) => {
      const res = runCli(["config", "validate"], dir);
      assert.equal(res.status, 2, res.stdout);
      assert.match(res.stderr, /base\.json: scope: /);
    },
  );
});

test("config migrate rewrites only the given file and keeps its extends", async () => {
  await withProject(
    {
      "base.json": { options: { languages: ["de"] }, failOn: "warn" },
      "preflight.config.json": {
        extends: ["./base.json"],
        options: { requiredApps: [{ id: "x_lib" }] },
      },
    },
    async (dir) => {
      const before = readFileSync(join(dir, "base.json"), "utf8");
      const diff = runCli(["config", "migrate"], dir);
      assert.equal(diff.status, 0, diff.stderr);
      assert.doesNotMatch(diff.stdout, /^[-+].*(extends|base\.json)/m);
      assert.doesNotMatch(diff.stdout, /languages|failOn/);
      const write = runCli(["config", "migrate", "--write"], dir);
      assert.equal(write.status, 0, write.stderr);
      const after = JSON.parse(
        readFileSync(join(dir, "preflight.config.json"), "utf8"),
      );
      assert.deepEqual(after, {
        extends: ["./base.json"],
        checks: { "scoped-app-deps": { requiredApps: [{ id: "x_lib" }] } },
      });
      assert.equal(readFileSync(join(dir, "base.json"), "utf8"), before);
    },
  );
});

// --- run, doctor, plan --------------------------------------------------------

test("run --plan: a base's schema problem warns under its path, the plan lists the chain", async () => {
  await withProject(
    {
      "policy/base.json": {
        options: { langauges: ["de"] },
        select: { skip: ["cors-rules"] },
        scope: "x_base",
      },
      "preflight.config.json": {
        extends: "policy/base.json",
        optoins: {},
      },
    },
    async (dir) => {
      const res = runCli(["run", "--plan"], dir);
      assert.equal(res.status, 0, res.stderr);
      assert.ok(
        res.stderr.includes(
          `holdshort: config warning: ${join(dir, "policy", "base.json")}: options.langauges: unknown key`,
        ),
        res.stderr,
      );
      assert.match(res.stderr, /holdshort: config warning: optoins: /);
      assert.ok(
        res.stdout.includes(
          `\nConfig: ${join(dir, "preflight.config.json")}, extending ${join(dir, "policy", "base.json")} (applied first).\n`,
        ),
        res.stdout,
      );
      assert.match(res.stdout, /Scope: x_base\./);
      assert.match(res.stdout, /not selected +cors-rules/);

      const json = runCli(["run", "--plan", "--format", "json"], dir);
      assert.equal(json.status, 0, json.stderr);
      assert.deepEqual(JSON.parse(json.stdout).plans[0].configFiles, [
        join(dir, "policy", "base.json"),
        join(dir, "preflight.config.json"),
      ]);
    },
  );
});

test("run --plan: one config file is named, none is said", async () => {
  await withProject(
    { "preflight.config.json": { scope: "x_app" } },
    async (dir) => {
      const res = runCli(["run", "--plan"], dir);
      assert.ok(
        res.stdout.includes(
          `\nConfig: ${join(dir, "preflight.config.json")}.\n`,
        ),
        res.stdout,
      );
    },
  );
  await withProject({}, async (dir) => {
    const res = runCli(["run", "--plan"], dir);
    assert.match(res.stdout, /\nConfig: no config file \(defaults apply\)\.\n/);
    const json = runCli(["run", "--plan", "--format", "json"], dir);
    assert.deepEqual(JSON.parse(json.stdout).plans[0].configFiles, []);
  });
});

test("run: a refused base is exit 2 before anything else", async () => {
  await withProject(
    {
      "a.json": { extends: "preflight.config.json" },
      "preflight.config.json": { extends: "a.json" },
    },
    async (dir) => {
      const res = runCli(["run", "--plan"], dir);
      assert.equal(res.status, 2);
      assert.match(res.stderr, /cycle/);
      assert.equal(res.stdout, "");
    },
  );
});

test("doctor: the config row lists every file of the chain in order", async () => {
  await withProject(
    {
      "org.json": { failOn: "warn" },
      "team.json": { extends: "org.json" },
      "preflight.config.json": { extends: "team.json" },
    },
    async (dir) => {
      const res = runCli(["doctor"], dir);
      assert.ok(
        res.stdout.includes(
          `config file ${join(dir, "preflight.config.json")}, extending ${join(dir, "org.json")}, ${join(dir, "team.json")} (applied first, in that order);`,
        ),
        res.stdout,
      );
    },
  );
  await withProject(
    { "preflight.config.json": { failOn: "warn" } },
    async (dir) => {
      const res = runCli(["doctor"], dir);
      assert.ok(
        res.stdout.includes(
          `config file ${join(dir, "preflight.config.json")};`,
        ),
        res.stdout,
      );
    },
  );
});

// --- library ------------------------------------------------------------------

test("library: loadConfig honours extends the same way", async () => {
  await withProject(
    {
      "base.json": { failOn: "warn", severity: { "cors-rules": "warn" } },
      "preflight.config.json": {
        extends: "base.json",
        severity: { "cors-rules": "fail" },
      },
    },
    async (dir) => {
      const loaded = await libraryLoadConfig(dir, {
        env: {},
        dotenv: false,
        credentials: false,
      });
      assert.deepEqual(loaded.config, {
        failOn: "warn",
        severity: { "cors-rules": "fail" },
      });
      assert.equal(loaded.configFiles.length, 2);
    },
  );
});

test("extends: a later file's shared option beats a base's per-check one", () => {
  const { config } = mergeConfigFiles([
    {
      path: "/p/base.json",
      config: {
        checks: {
          "atf-run": { atfPending: "fail", atfWait: "30m" },
          "cors-rules": { atfPending: "fail" },
        },
      },
    },
    {
      path: "/p/app.json",
      config: {
        options: { atfPending: "warn" },
        // The file's own per-check value still wins over its shared one.
        checks: { "cors-rules": { atfPending: "fail" } },
      },
    },
  ]);
  assert.deepEqual(config.options, { atfPending: "warn" });
  assert.deepEqual(config.checks, {
    "atf-run": { atfWait: "30m" },
    "cors-rules": { atfPending: "fail" },
  });
});

// --- built-in presets ----------------------------------------------------------

test("presets: holdshort:strict is applied under the config file", async () => {
  await withProject(
    {
      "preflight.config.json": { extends: "holdshort:strict", scope: "x_app" },
    },
    async (dir) => {
      const loaded = await load(dir);
      assert.deepEqual(loaded.config, { failOn: "warn", scope: "x_app" });
      assert.deepEqual(
        loaded.configFiles.map((f) => f.path),
        ["holdshort:strict", join(dir, "preflight.config.json")],
      );
    },
  );
});

test("presets: holdshort:store promotes exactly the advisory checks with a rule id", async () => {
  const expected = Object.fromEntries(
    defaultChecks
      .filter((c) => c.meta?.severity === "advisory" && c.meta.rule)
      .map((c) => [c.name, "fail"]),
  );
  assert.ok(Object.keys(expected).length > 10, "the catalogue has such checks");
  assert.equal(expected["tabnabbing"], "fail");
  // An advisory check without a rule id, and a blocker, are left alone.
  assert.equal(expected["platform-release"], undefined);
  assert.equal(expected["table-crud-acl"], undefined);
  assert.deepEqual(builtinPresets(defaultChecks).store.config, {
    severity: expected,
  });
  await withProject(
    { "preflight.config.json": { extends: "holdshort:store" } },
    async (dir) => {
      assert.deepEqual((await load(dir)).config, { severity: expected });
    },
  );
});

test("presets: a preset holds policy only and passes the config schema", () => {
  for (const [name, preset] of Object.entries(builtinPresets(defaultChecks))) {
    assert.deepEqual(validateConfig(preset.config, defaultChecks), [], name);
    for (const key of Object.keys(preset.config)) {
      assert.ok(["severity", "failOn"].includes(key), `${name}: ${key}`);
    }
    assert.ok(preset.description.length > 0, name);
  }
});

test("presets: the config file and a later base win over a preset", async () => {
  await withProject(
    {
      "base.json": { failOn: "fail", severity: { "log-leftovers": "off" } },
      "preflight.config.json": {
        extends: ["holdshort:store", "holdshort:strict", "base.json"],
        severity: { tabnabbing: "warn" },
      },
    },
    async (dir) => {
      const { config } = await load(dir);
      assert.equal(config.failOn, "fail");
      assert.equal(config.severity["tabnabbing"], "warn");
      assert.equal(config.severity["log-leftovers"], "off");
      assert.equal(config.severity["external-sri"], "fail");
    },
  );
});

test("presets: a base file may name a preset, and one preset twice is no cycle", async () => {
  await withProject(
    {
      "base.json": { extends: "holdshort:strict", scope: "x_base" },
      "preflight.config.json": { extends: ["holdshort:strict", "base.json"] },
    },
    async (dir) => {
      const loaded = await load(dir);
      assert.deepEqual(loaded.config, { failOn: "warn", scope: "x_base" });
      assert.deepEqual(
        loaded.configFiles.map((f) => f.path),
        [
          "holdshort:strict",
          "holdshort:strict",
          join(dir, "base.json"),
          join(dir, "preflight.config.json"),
        ],
      );
    },
  );
});

test("presets: a loaded preset is a copy, so a caller cannot change the next load", async () => {
  await withProject(
    { "preflight.config.json": { extends: "holdshort:store" } },
    async (dir) => {
      const first = await load(dir);
      first.configFiles[0].config.severity["tabnabbing"] = "off";
      const second = await load(dir);
      assert.equal(second.config.severity["tabnabbing"], "fail");
    },
  );
});

test("presets: an unknown preset is refused and the known ones are named", async () => {
  for (const value of ["holdshort:nope", "holdshort:", "holdshort:Store"]) {
    const { message } = await refusal({
      "preflight.config.json": { extends: value },
    });
    assert.match(message, /is not a built-in preset/, value);
    assert.match(message, /holdshort:store, holdshort:strict/, value);
    assert.match(message, /Extends chain: /, value);
  }
  // Without the prefix a name is still a module name, and refused as one.
  const { message } = await refusal({
    "preflight.config.json": { extends: "strict" },
  });
  assert.match(message, /only local JSON files are supported/);
});

test("presets: a preset counts toward the file limit", async () => {
  const { message } = await refusal({
    "preflight.config.json": {
      extends: Array.from(
        { length: MAX_EXTENDS_FILES },
        () => "holdshort:strict",
      ),
    },
  });
  assert.match(message, /loads more than \d+ files/);
});

test("presets: readConfigChain knows no preset unless it is handed them", async () => {
  await assert.rejects(
    readConfigChain("/p/preflight.config.json", {
      extends: "holdshort:strict",
    }),
    /is not a built-in preset \(there are none\)/,
  );
});

test("config presets prints every preset with its content", async () => {
  await withProject({}, async (dir) => {
    const res = runCli(["config", "presets"], dir);
    assert.equal(res.status, 0, res.stderr);
    const printed = JSON.parse(res.stdout);
    assert.deepEqual(Object.keys(printed), [
      "holdshort:store",
      "holdshort:strict",
    ]);
    assert.deepEqual(printed["holdshort:strict"].config, { failOn: "warn" });
    assert.equal(
      printed["holdshort:store"].config.severity["store-readiness"],
      "fail",
    );
  });
});

test("config validate and run --plan name a preset in the chain", async () => {
  await withProject(
    {
      "preflight.config.json": {
        extends: ["holdshort:store", "holdshort:strict"],
        instanceUrl: "https://example.service-now.com",
        scope: "x_app",
      },
    },
    async (dir) => {
      const valid = runCli(["config", "validate"], dir);
      assert.equal(valid.status, 0, valid.stderr);
      assert.equal(
        valid.stdout,
        "preflight.config.json: valid (with holdshort:store, holdshort:strict).\n",
      );
      const plan = runCli(["run", "--plan"], dir);
      assert.equal(plan.status, 0, plan.stderr);
      assert.match(
        plan.stdout,
        /extending holdshort:store, holdshort:strict \(applied first, in that order\)/,
      );
    },
  );
});
