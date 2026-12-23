// RR-36: the least-privilege recipe (docs/required-access.md) and the doctor's
// table-access probe both derive from each check's `meta.tables`. Some checks
// pass the table name through a variable, so a static scan of src/checks/
// cannot prove the declaration complete — these tests run every default check
// against a recording client and pin that every table it actually reads is
// declared, so the recipe cannot drift from the code.
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

import { runPreflight, defaultChecks } from "../build/index.js";
import { createFakeSnClient } from "../build/api/testing.js";
import {
  doctorChecks,
  readTablesOf,
  tablesOf,
  SCOPE_TABLE,
} from "../build/doctor.js";
import { ROLE_HINTS, renderAccessDoc } from "../scripts/gen-access.mjs";

const SYS_ID = "0123456789abcdef0123456789abcdef";
const SCOPE = "x_acme_app";

/** A row with every field a check commonly reads, so code paths run deep. */
function genericRow(table) {
  return {
    sys_id: SYS_ID,
    name: `${table}_record`,
    sys_name: `${table}_record`,
    active: "true",
    state: "complete",
    status: "success",
    sys_scope: { value: SYS_ID, link: "x", display_value: SCOPE },
    "sys_scope.scope": SCOPE,
    sys_class_name: table,
    script: "gs.log('debug'); var x = eval('1');",
    condition: "1==1",
    roles: "",
    operation: "read",
    type: "record",
    value: "true",
    element: "script",
    internal_type: "script",
    collection: "x_acme_app_table",
    language: "fr",
    application: SYS_ID,
    update_set: SYS_ID,
    remote_update_set: SYS_ID,
    test_suite: SYS_ID,
    test: SYS_ID,
    version: "1.0.0",
    source: SCOPE,
    run_as: SYS_ID,
    sys_updated_on: "2026-01-01 00:00:00",
  };
}

/** A client that answers every table read with one generic row. */
function permissiveClient() {
  const table = (name) => ({
    async get() {
      return genericRow(name);
    },
    async query() {
      return [genericRow(name)];
    },
    async queryWithMeta() {
      return {
        rows: [genericRow(name)],
        totalCount: 1,
        securityTrimmed: false,
      };
    },
  });
  return {
    table,
    cicd: {
      async runTestSuite() {
        return { status: "failure", resultId: SYS_ID };
      },
    },
    async request() {
      throw new Error("checks must read through ctx.http.table()");
    },
  };
}

/** Record every table a check opens through `ctx.http.table()`. */
function recordTables(http) {
  const seen = new Set();
  const client = new Proxy(http, {
    get(target, prop, receiver) {
      if (prop === "table") {
        return (name) => {
          seen.add(name);
          return target.table(name);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { client, seen };
}

const OPTIONS = {
  atfSuiteId: SYS_ID,
  requiredApps: [{ id: SCOPE, minVersion: "1.0.0" }],
  platform: { minRelease: "washingtondc" },
  atfEnablement: { requireClientTestRunner: true },
  languages: ["fr"],
  baseLanguage: "en",
  sourceControl: { branch: "main" },
  certificateExpiry: { days: 30 },
  atfTestQuality: { validationStepConfigs: [SYS_ID] },
};

async function readsOf(check, http) {
  const rec = recordTables(http);
  await runPreflight(
    {
      instanceUrl: "https://example.service-now.com",
      auth: { kind: "basic", user: "ci", pass: "x" },
      http: rec.client,
      scope: SCOPE,
      updateSetId: SYS_ID,
      options: OPTIONS,
    },
    [check],
  );
  return rec.seen;
}

for (const check of defaultChecks) {
  test(`${check.name} reads only the tables it declares`, async () => {
    const declared = new Set(readTablesOf(check));
    const observed = new Set([
      ...(await readsOf(check, permissiveClient())),
      ...(await readsOf(check, createFakeSnClient({ tables: {} }))),
    ]);
    const undeclared = [...observed].filter((t) => !declared.has(t)).sort();
    assert.deepEqual(
      undeclared,
      [],
      `${check.name} reads ${undeclared.join(", ")} but neither meta.tables nor the scope lookup covers it — the required-access recipe and doctor-table-access would miss it`,
    );
  });
}

test("the recording catches an undeclared read (guards the guard)", async () => {
  const sneaky = {
    name: "sneaky",
    description: "reads a table it does not declare",
    meta: { tables: ["sys_user"] },
    async run(ctx) {
      await ctx.http.table("sys_user").query({});
      await ctx.http.table("sys_audit").query({});
      return { status: "pass", message: "ok" };
    },
  };
  const seen = await readsOf(sneaky, permissiveClient());
  assert.deepEqual([...seen].sort(), ["sys_audit", "sys_user"]);
});

test("the recording reaches most declared tables (the stub runs deep)", async () => {
  const observed = new Set();
  for (const check of defaultChecks) {
    for (const t of await readsOf(check, permissiveClient())) observed.add(t);
  }
  const declared = [...tablesOf(defaultChecks).keys()];
  const reached = declared.filter((t) => observed.has(t));
  assert.ok(
    reached.length >= Math.floor(declared.length * 0.8),
    `only ${reached.length}/${declared.length} declared tables were read: ${declared.filter((t) => !observed.has(t)).join(", ")}`,
  );
});

test("a scope-filtered check also reads sys_scope; others do not", () => {
  const byName = new Map(defaultChecks.map((c) => [c.name, c]));
  assert.ok(readTablesOf(byName.get("table-namespace")).includes(SCOPE_TABLE));
  assert.ok(
    readTablesOf(byName.get("update-set-collisions")).includes(SCOPE_TABLE),
  );
  assert.ok(
    !readTablesOf(byName.get("platform-release")).includes(SCOPE_TABLE),
  );
  assert.ok(
    !readTablesOf(byName.get("connectivity-auth")).includes(SCOPE_TABLE),
  );
});

// --- the generated recipe (scripts/gen-access.mjs → docs/required-access.md)

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "gen-access.mjs");

function doc() {
  return renderAccessDoc({
    checks: defaultChecks,
    doctorRows: doctorChecks({ selected: [], version: "0.0.0" }),
    readTablesOf,
    tablesOf,
    scopeTable: SCOPE_TABLE,
  });
}

test("every table a check reads has a role hint, and no hint is stale", () => {
  const read = [...tablesOf(defaultChecks).keys()].sort();
  assert.deepEqual(Object.keys(ROLE_HINTS).sort(), read);
});

test("the recipe lists every default check with each table it reads", () => {
  const md = doc();
  for (const check of defaultChecks) {
    const line = md
      .split("\n")
      .find((l) => l.startsWith(`| \`${check.name}\` |`));
    assert.ok(line, `${check.name} missing from the per-check table`);
    for (const table of readTablesOf(check)) {
      assert.ok(line.includes(`\`${table}\``), `${check.name} → ${table}`);
    }
  }
  for (const table of tablesOf(defaultChecks).keys()) {
    assert.match(
      md,
      new RegExp(`^\\| \`${table}\`( _\\(optional\\)_)? \\|`, "m"),
    );
  }
  assert.match(md, /`sp_widget` _\(optional\)_ \|/);
  assert.match(md, /`sys_scope` \| every scope-filtered check \(\d+\) \|/);
  assert.match(md, /`sys_user_has_role`/);
  assert.match(md, /snc_read_only/);
  assert.match(md, /sn_cicd\.sys_ci_automation/);
});

test("gen-access --check passes on a fresh file and fails on a stale one", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-access-"));
  try {
    const out = join(dir, "required-access.md");
    const write = spawnSync(process.execPath, [SCRIPT, "--out", out], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(write.status, 0, write.stderr);
    const fresh = spawnSync(
      process.execPath,
      [SCRIPT, "--check", "--out", out],
      {
        cwd: ROOT,
        encoding: "utf8",
      },
    );
    assert.equal(fresh.status, 0, fresh.stderr);
    writeFileSync(out, readFileSync(out, "utf8").replace("sys_alias", "sys_x"));
    const stale = spawnSync(
      process.execPath,
      [SCRIPT, "--check", "--out", out],
      {
        cwd: ROOT,
        encoding: "utf8",
      },
    );
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /out of date/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the committed docs/required-access.md is current", () => {
  const res = spawnSync(process.execPath, [SCRIPT, "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
});
