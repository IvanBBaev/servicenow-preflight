import { test } from "node:test";
import assert from "node:assert/strict";

import { scopedAppDeps } from "../../build/checks/scoped-app-deps.js";
import { createFakeSnClient } from "../../build/http/fake.js";

const INSTANCE = "https://dev12345.service-now.com";

/** Build a context with the given required apps and seeded table fixtures. */
function ctx(requiredApps, fixtures = {}) {
  return {
    instanceUrl: INSTANCE,
    http: createFakeSnClient(fixtures),
    options: requiredApps === undefined ? undefined : { requiredApps },
  };
}

test("scopedAppDeps has the frozen name", () => {
  assert.equal(scopedAppDeps.name, "scoped-app-deps");
});

test("warns when no requiredApps are declared", async () => {
  const result = await scopedAppDeps.run(ctx());
  assert.equal(result.name, "scoped-app-deps");
  assert.equal(result.status, "warn");
});

test("warns when requiredApps is an empty list", async () => {
  const result = await scopedAppDeps.run(ctx([]));
  assert.equal(result.status, "warn");
});

test("warns when every requiredApps entry is malformed", async () => {
  const result = await scopedAppDeps.run(
    ctx([null, 42, { minVersion: "1.0.0" }, { id: "  " }]),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /malformed/);
});

test("warns with a distinct malformed-container message when requiredApps is a string, not an array", async () => {
  // A very plausible operator mistake: `requiredApps: "my-app"` instead of
  // `requiredApps: [{ id: "my-app" }]`. This must not collapse into "no
  // required apps declared" — that would read as confirmation that there was
  // nothing to verify, when the dependencies asked about went unchecked.
  const result = await scopedAppDeps.run(ctx("my-app"));
  assert.equal(result.status, "warn");
  assert.match(result.message, /options\.requiredApps must be an array/);
  assert.match(result.message, /no dependency was verified/i);
  assert.doesNotMatch(result.message, /No required apps declared/);
});

test("warns with the malformed-container message when requiredApps is a non-array object", async () => {
  const result = await scopedAppDeps.run(ctx({ id: "x" }));
  assert.equal(result.status, "warn");
  assert.match(result.message, /options\.requiredApps must be an array/);
  assert.match(result.message, /no dependency was verified/i);
  assert.doesNotMatch(result.message, /No required apps declared/);
});

test("still takes the 'no required apps declared' branch when requiredApps is explicitly null", async () => {
  const result = await scopedAppDeps.run(ctx(null));
  assert.equal(result.status, "warn");
  assert.match(result.message, /No required apps declared/);
});

test("still takes the 'no required apps declared' branch when requiredApps is undefined", async () => {
  const result = await scopedAppDeps.run({
    instanceUrl: INSTANCE,
    http: createFakeSnClient({}),
    options: { requiredApps: undefined },
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /No required apps declared/);
});

test("an array with malformed entries still reports the malformed-entries-ignored warn, not the malformed-container warn", async () => {
  const result = await scopedAppDeps.run(ctx([{ noId: 1 }, "junk"]));
  assert.equal(result.status, "warn");
  assert.match(result.message, /No valid required apps declared/);
  assert.match(result.message, /2 malformed entries ignored/);
  assert.doesNotMatch(result.message, /must be an array/);
});

test("passes when a required scoped app is present (no version constraint)", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core" }], {
      tables: {
        sys_store_app: [
          {
            sys_id: "1",
            scope: "x_acme_core",
            name: "Acme Core",
            version: "3.2.1",
          },
        ],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "pass");
});

test("passes when a required plugin is present and active and meets minVersion", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "com.snc.discovery", minVersion: "2.0.0" }], {
      tables: {
        sys_store_app: [],
        sys_plugins: [
          {
            sys_id: "p1",
            source: "com.snc.discovery",
            active: "true",
            version: "2.4.0",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass");
  assert.match(result.message, /up to date/);
});

test("passes when multiple deps are all satisfied", async () => {
  const result = await scopedAppDeps.run(
    ctx(
      [{ id: "x_acme_core", minVersion: "3.0.0" }, { id: "com.snc.discovery" }],
      {
        tables: {
          sys_store_app: [
            { sys_id: "1", scope: "x_acme_core", version: "3.2.1" },
          ],
          sys_plugins: [
            { sys_id: "p1", source: "com.snc.discovery", active: "true" },
          ],
        },
      },
    ),
  );
  assert.equal(result.status, "pass");
});

test("fails when a required app is missing", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_missing" }], {
      tables: { sys_store_app: [], sys_plugins: [] },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /not installed/);
});

// RR-20 / SN-13: sys_plugins is read unfiltered on `active`, so a disabled
// plugin is reported as inactive (not missing) and the flag is classified
// client-side, accepting both the boolean and the string-choice spelling.
test("fails when a required plugin is present but inactive", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "com.snc.discovery" }], {
      tables: {
        sys_store_app: [],
        sys_plugins: [
          { sys_id: "p1", source: "com.snc.discovery", active: "false" },
        ],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /inactive/);
});

test("fails when a required plugin has the string-choice flag 'inactive' (SN-13)", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "com.snc.discovery" }], {
      tables: {
        sys_store_app: [],
        sys_plugins: [
          { sys_id: "p1", source: "com.snc.discovery", active: "inactive" },
        ],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /inactive/);
  assert.doesNotMatch(result.message, /not installed/);
});

test("passes when a required plugin has the string-choice flag 'active' (SN-13)", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "com.snc.discovery", minVersion: "1.0.0" }], {
      tables: {
        sys_store_app: [],
        sys_plugins: [
          {
            sys_id: "p1",
            source: "com.snc.discovery",
            active: "active",
            version: "1.2.0",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass");
});

test("reads every dependency table unfiltered on active and projected to the lookup columns (SN-13)", async () => {
  const calls = [];
  const http = createFakeSnClient({
    tables: { sys_store_app: [], sys_app: [], sys_plugins: [] },
  });
  const tracked = {
    ...http,
    table(name) {
      const t = http.table(name);
      return {
        ...t,
        query: (params) => {
          calls.push({ table: name, params });
          return t.query(params);
        },
      };
    },
  };
  await scopedAppDeps.run({
    instanceUrl: INSTANCE,
    http: tracked,
    options: { requiredApps: [{ id: "com.snc.discovery" }] },
  });
  const byTable = new Map(calls.map((c) => [c.table, c.params ?? {}]));
  assert.deepEqual([...byTable.keys()].sort(), [
    "sys_app",
    "sys_plugins",
    "sys_store_app",
  ]);
  for (const [table, params] of byTable) {
    assert.ok(
      !/active/.test(params.sysparm_query ?? ""),
      `${table} must not be filtered on active server-side`,
    );
    const fields = (params.sysparm_fields ?? "").split(",");
    for (const f of ["sys_id", "name", "source", "active", "version"]) {
      assert.ok(fields.includes(f), `${table} must read ${f}`);
    }
  }
  // `sys_plugins` has no `id` column; the plugin id is in `source` (GA-5).
  assert.ok(
    !byTable.get("sys_plugins").sysparm_fields.split(",").includes("id"),
  );
  assert.ok(
    byTable.get("sys_store_app").sysparm_fields.split(",").includes("scope"),
  );
});

test("fails when a required app is below its minVersion", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core", minVersion: "3.5.0" }], {
      tables: {
        sys_store_app: [
          { sys_id: "1", scope: "x_acme_core", version: "3.2.1" },
        ],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /below the required/);
});

test("fail aggregates and reports all unsatisfied deps", async () => {
  const result = await scopedAppDeps.run(
    ctx(
      [{ id: "x_acme_core", minVersion: "9.0.0" }, { id: "x_acme_missing" }],
      {
        tables: {
          sys_store_app: [
            { sys_id: "1", scope: "x_acme_core", version: "3.2.1" },
          ],
          sys_plugins: [],
        },
      },
    ),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /2 of 2/);
  assert.match(result.message, /x_acme_core/);
  assert.match(result.message, /x_acme_missing/);
});

test("fails when a present dep has no verifiable version but minVersion was requested (DEL-16)", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core", minVersion: "1.0.0" }], {
      tables: {
        sys_store_app: [{ sys_id: "1", scope: "x_acme_core" }],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /1 of 1 required app\(s\) not satisfied/);
  assert.match(result.message, /version is unknown \(need >= 1\.0\.0\)/);
});

test("an unknown version without a minVersion is not judged (DEL-16)", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core" }], {
      tables: {
        sys_store_app: [{ sys_id: "1", scope: "x_acme_core" }],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("warns (not fails) when all deps present but some entries were malformed", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core" }, { bogus: true }], {
      tables: {
        sys_store_app: [
          { sys_id: "1", scope: "x_acme_core", version: "1.0.0" },
        ],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /malformed/);
});

test("version comparison treats equal versions as satisfied", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core", minVersion: "3.2.1" }], {
      tables: {
        sys_store_app: [
          { sys_id: "1", scope: "x_acme_core", version: "3.2.1" },
        ],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "pass");
});

test("fails when the installed version has a non-numeric segment (CC-43)", async () => {
  // A named release ("Madrid") or any non-numeric segment cannot be coerced to
  // a number; comparing it would silently treat the segment as 0 and either pass
  // or fail arbitrarily. The check must report it as unparseable, not guess.
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core", minVersion: "3.0.0" }], {
      tables: {
        sys_store_app: [
          { sys_id: "1", scope: "x_acme_core", version: "Madrid" },
        ],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /non-numeric|cannot be compared|cannot parse/i);
});

test("treats an empty active flag as active (CC-44)", async () => {
  // An empty-string `active` is an unspecified flag, not "disabled". It must read
  // consistently with a missing column and a null — all active.
  const result = await scopedAppDeps.run(
    ctx([{ id: "com.snc.discovery" }], {
      tables: {
        sys_store_app: [],
        sys_plugins: [
          {
            sys_id: "p1",
            source: "com.snc.discovery",
            active: "",
            version: "1.0.0",
          },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass");
});

test("resolves a dependency shipped as a sys_app scoped app (SN-5)", async () => {
  // The dep exists only in sys_app (a custom/scoped app), not sys_store_app or
  // sys_plugins. It must still resolve — sys_app is part of the lookup union.
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_scoped", minVersion: "1.0.0" }], {
      tables: {
        sys_store_app: [],
        sys_plugins: [],
        sys_app: [{ sys_id: "a1", scope: "x_acme_scoped", version: "1.4.0" }],
      },
    }),
  );
  assert.equal(result.status, "pass");
  assert.match(result.message, /up to date/);
});

test("does not borrow latest_version for an empty installed version (SN-5)", async () => {
  // latest_version is the store's newest AVAILABLE build, not what is installed.
  // An empty installed `version` must read as unknown (warn), never satisfy the
  // minimum by falling back to latest_version.
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core", minVersion: "1.0.0" }], {
      tables: {
        sys_store_app: [
          {
            sys_id: "1",
            scope: "x_acme_core",
            version: "",
            latest_version: "9.9.9",
          },
        ],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /version is unknown/i);
});

test("matches a required id against the plugin source field, case-insensitively", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "COM.SNC.Discovery" }], {
      tables: {
        sys_store_app: [],
        sys_plugins: [
          { sys_id: "p1", source: "com.snc.discovery", active: true },
        ],
      },
    }),
  );
  assert.equal(result.status, "pass");
});

test("maps SnAuthError to error (never throws)", async () => {
  const http = createFakeSnClient({
    tables: { sys_plugins: [], sys_store_app: [] },
    fail: { auth: true },
  });
  const result = await scopedAppDeps.run({
    instanceUrl: INSTANCE,
    http,
    options: { requiredApps: [{ id: "x_acme_core" }] },
  });
  assert.equal(result.status, "error");
  assert.match(result.message, /uthentication/);
});

test("maps SnNetworkError to error (never throws)", async () => {
  const http = createFakeSnClient({
    tables: { sys_plugins: [], sys_store_app: [] },
    fail: { network: true },
  });
  const result = await scopedAppDeps.run({
    instanceUrl: INSTANCE,
    http,
    options: { requiredApps: [{ id: "x_acme_core" }] },
  });
  assert.equal(result.status, "error");
});

test("maps an unexpected SnHttpError to error", async () => {
  const http = createFakeSnClient({
    tables: { sys_plugins: [], sys_store_app: [] },
    fail: { http: 500 },
  });
  const result = await scopedAppDeps.run({
    instanceUrl: INSTANCE,
    http,
    options: { requiredApps: [{ id: "x_acme_core" }] },
  });
  assert.equal(result.status, "error");
  assert.match(result.message, /unverified/);
});

test("F-R-4: one finding per unsatisfied dependency on sys_scope", async () => {
  const result = await scopedAppDeps.run(
    ctx(
      [
        { id: "x_acme_core", minVersion: "9.0.0" },
        { id: "x_acme_missing" },
        { id: "x_acme_ok" },
      ],
      {
        tables: {
          sys_store_app: [
            { sys_id: "1", scope: "x_acme_core", version: "3.2.1" },
            { sys_id: "2", scope: "x_acme_ok", version: "1.0.0" },
          ],
          sys_plugins: [],
        },
      },
    ),
  );
  assert.equal(result.status, "fail");
  assert.equal(result.findings.length, 2);
  for (const f of result.findings) {
    assert.match(f.id, /^f1:[0-9a-f]{16}$/);
    assert.equal(f.location.table, "sys_scope");
  }
  const byId = Object.fromEntries(
    result.findings.map((f) => [f.location.logicalId, f.kind]),
  );
  assert.deepEqual(byId, {
    "app:x_acme_core": "outdated-dependency",
    "app:x_acme_missing": "missing-dependency",
  });
});

test("F-R-4: an unknown version under a minVersion is a failing finding (DEL-16)", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_core", minVersion: "1.0.0" }], {
      tables: {
        sys_store_app: [{ sys_id: "1", scope: "x_acme_core" }],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].kind, "unknown-version");
  assert.notEqual(result.findings[0].status, "warn");
});

test("F-R-4: satisfied dependencies carry no findings", async () => {
  const result = await scopedAppDeps.run(
    ctx([{ id: "x_acme_ok" }], {
      tables: {
        sys_store_app: [{ sys_id: "2", scope: "x_acme_ok", version: "1.0.0" }],
        sys_plugins: [],
      },
    }),
  );
  assert.equal(result.status, "pass");
  assert.equal(result.findings, undefined);
});
