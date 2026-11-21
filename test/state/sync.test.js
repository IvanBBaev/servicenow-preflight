import { test } from "node:test";
import assert from "node:assert/strict";

import { createFakeSnClient } from "../../build/http/fake.js";
import {
  createSnClient,
  SnAuthError,
  SnNetworkError,
  SnHttpError,
} from "../../build/http/client.js";
import {
  pullManifest,
  syncManifest,
  readBuildInfo,
  EmptySnapshotError,
  IncompleteSnapshotError,
} from "../../build/state/sync.js";

/**
 * A fake instance seeded with a small ATF footprint in scope `x_acme_app`:
 * two in-scope tests (one active, one inactive), one out-of-scope test, an
 * in-scope suite linking all three (the out-of-scope link must drop), a
 * global suite, and result rows so `withLastRun` has something to attach.
 */
function seedRows() {
  return {
    sys_atf_test: [
      {
        sys_id: "t1",
        name: "Login Works",
        active: "true",
        "sys_scope.scope": "x_acme_app",
      },
      {
        sys_id: "t2",
        name: "Logout Works",
        active: "false",
        "sys_scope.scope": "x_acme_app",
      },
      {
        sys_id: "t3",
        name: "Other Scope",
        active: "true",
        "sys_scope.scope": "global",
      },
    ],
    sys_atf_test_suite: [
      { sys_id: "s1", name: "Smoke", "sys_scope.scope": "x_acme_app" },
      { sys_id: "s2", name: "Global Suite", "sys_scope.scope": "global" },
    ],
    sys_atf_test_suite_test: [
      { test_suite: "s1", test: "t1", "sys_scope.scope": "x_acme_app" },
      { test_suite: "s1", test: "t2", "sys_scope.scope": "x_acme_app" },
      // References a test outside the pulled scope — must be skipped in
      // membership. The link itself is in-scope (the app owns the membership
      // record), so it survives the scoped link query; t3 drops only because it
      // is not in the pulled test index.
      { test_suite: "s1", test: "t3", "sys_scope.scope": "x_acme_app" },
    ],
    sys_atf_test_result: [
      {
        sys_id: "r1old",
        test: "t1",
        status: "failure",
        sys_created_on: "2026-06-01 00:00:00",
      },
      {
        sys_id: "r1new",
        test: "t1",
        status: "success",
        sys_created_on: "2026-06-30 00:00:00",
      },
      {
        sys_id: "r2",
        test: "t2",
        status: "success",
        sys_created_on: "2026-06-15 00:00:00",
      },
    ],
  };
}

function seededClient() {
  return createFakeSnClient({ tables: seedRows() });
}

/**
 * Wrap an {@link SnClient} so every `table(name).query(params)` and
 * `table(name).queryWithMeta(params)` is recorded. Lets a test assert *which*
 * tables were read (e.g. that `sys_atf_test_result` is only touched when
 * `withLastRun` is on) and *with what params* (e.g. the sysparm_fields pinned
 * for CC-15). The test/suite reads now go through `queryWithMeta`, so it must be
 * wrapped too or those reads would bypass tracking (and throw).
 */
function tracked(client) {
  const calls = [];
  const wrapped = {
    ...client,
    table(name) {
      const t = client.table(name);
      return {
        get: (sysId) => t.get(sysId),
        query: (params) => {
          calls.push({ table: name, params });
          return t.query(params);
        },
        queryWithMeta: (params) => {
          calls.push({ table: name, params });
          return t.queryWithMeta(params);
        },
      };
    },
  };
  return { client: wrapped, calls };
}

// ---------------------------------------------------------------------------
// pullManifest — the raw instance snapshot (no merge).
// ---------------------------------------------------------------------------

test("pullManifest refuses a url with userinfo before any read and never echoes it (ST-21)", async () => {
  const client = seededClient();
  for (const fn of [
    () =>
      pullManifest(client, "dev", "https://admin:S3cret@dev.service-now.com"),
    () =>
      syncManifest(
        client,
        "dev",
        "https://admin:S3cret@dev.service-now.com",
        undefined,
      ),
  ]) {
    await assert.rejects(fn(), (err) => {
      assert.equal(err.name, "UsageError");
      assert.match(err.message, /carries credentials/);
      assert.doesNotMatch(err.message, /S3cret/);
      return true;
    });
  }
});

test("pullManifest snapshots scoped tests with logical ids, sysIds and active flags", async () => {
  const client = seededClient();
  const m = await pullManifest(client, "dev", "https://dev.service-now.com", {
    scope: "x_acme_app",
  });

  assert.equal(m.instance, "dev");
  assert.equal(m.url, "https://dev.service-now.com");
  assert.equal(m.scope, "x_acme_app");

  // Only the two in-scope tests; the global one is filtered out by the scope query.
  assert.deepEqual(m.tests.map((t) => t.id).sort(), [
    "x_acme_app/login-works",
    "x_acme_app/logout-works",
  ]);

  const login = m.tests.find((t) => t.id === "x_acme_app/login-works");
  assert.equal(login.sysId, "t1");
  assert.equal(login.name, "Login Works");
  assert.equal(login.active, true);

  const logout = m.tests.find((t) => t.id === "x_acme_app/logout-works");
  assert.equal(logout.sysId, "t2");
  assert.equal(logout.active, false);

  // No last-run pull requested → no lastRun on any test.
  assert.equal(login.lastRun, undefined);
  assert.equal(logout.lastRun, undefined);
});

test("pullManifest maps suite membership to logical ids, skipping out-of-scope links", async () => {
  const client = seededClient();
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });

  // url is undefined → not stamped.
  assert.equal(m.url, undefined);

  // Only the in-scope suite is pulled.
  assert.deepEqual(
    m.suites.map((s) => s.id),
    ["x_acme_app/smoke"],
  );
  const smoke = m.suites[0];
  assert.equal(smoke.sysId, "s1");
  // t3 (out of scope) is not in the pulled test index, so it drops from membership.
  assert.deepEqual(smoke.testIds.sort(), [
    "x_acme_app/login-works",
    "x_acme_app/logout-works",
  ]);
});

test("pullManifest without withLastRun never reads the result table", async () => {
  const { client, calls } = tracked(seededClient());
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });

  const readTables = calls.map((c) => c.table);
  // The ATF tables plus the version-capture reads (OPP-1 / OPP-5) — but never
  // sys_atf_test_result without withLastRun.
  assert.deepEqual([...new Set(readTables)].sort(), [
    "sys_app",
    "sys_atf_test",
    "sys_atf_test_suite",
    "sys_atf_test_suite_test",
    "sys_plugins",
    "sys_properties",
    "sys_store_app",
  ]);
  assert.ok(!readTables.includes("sys_atf_test_result"));
  for (const t of m.tests) assert.equal(t.lastRun, undefined);
});

test("pullManifest with withLastRun reads the result table once per test with a sysId", async () => {
  const { client, calls } = tracked(seededClient());
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
    withLastRun: true,
  });

  const resultReads = calls.filter((c) => c.table === "sys_atf_test_result");
  // One query per in-scope test (t1, t2).
  assert.equal(resultReads.length, 2);
  // Each result query bounds a single, newest row and targets one test sys_id.
  for (const c of resultReads) {
    assert.equal(c.params.sysparm_limit, "1");
    assert.match(
      c.params.sysparm_query,
      /^test=t\d\^ORDERBYDESCsys_created_on$/,
    );
  }

  const login = m.tests.find((t) => t.id === "x_acme_app/login-works");
  // Newest result (r1new, success) wins over the older failure; status normalised.
  assert.deepEqual(login.lastRun, {
    at: "2026-06-30T00:00:00Z",
    status: "pass",
    resultId: "r1new",
  });
  const logout = m.tests.find((t) => t.id === "x_acme_app/logout-works");
  assert.deepEqual(logout.lastRun, {
    at: "2026-06-15T00:00:00Z",
    status: "pass",
    resultId: "r2",
  });
});

test("pullManifest withLastRun leaves lastRun unset for a test with no result rows", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "t1",
          name: "Untried",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
      ],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
      sys_atf_test_result: [], // no runs for anyone
    },
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
    withLastRun: true,
  });
  assert.equal(m.tests[0].lastRun, undefined);
});

test("pullManifest on an empty instance yields an empty-but-well-formed manifest", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  const m = await pullManifest(
    client,
    "empty",
    "https://empty.service-now.com",
    {
      scope: "x_acme_app",
      withLastRun: true, // still fine with zero tests — attachLastRuns is a no-op
    },
  );

  assert.equal(m.instance, "empty");
  assert.equal(m.url, "https://empty.service-now.com");
  assert.equal(m.scope, "x_acme_app");
  assert.deepEqual(m.tests, []);
  assert.deepEqual(m.suites, []);
});

test("pullManifest stamps syncedAt from the injected `now`, and the current time otherwise (RR-65 ST-29)", async () => {
  const withNow = await pullManifest(seededClient(), "dev", undefined, {
    scope: "x_acme_app",
    now: "2026-07-04T00:00:00.000Z",
  });
  assert.equal(withNow.syncedAt, "2026-07-04T00:00:00.000Z");

  const withoutNow = await pullManifest(seededClient(), "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.match(
    withoutNow.syncedAt,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  );
  assert.ok(Math.abs(Date.parse(withoutNow.syncedAt) - Date.now()) < 60_000);
});

test("pullManifest sends no explicit sysparm_limit on the ATF table reads (DM-7)", async () => {
  const { client, calls } = tracked(seededClient());
  await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
    withLastRun: true,
  });
  for (const c of calls) {
    if (c.table === "sys_atf_test_result") {
      // The newest-run lookup is a legitimate single-row bound — it stays.
      assert.equal(c.params.sysparm_limit, "1");
    } else {
      // Every other read omits sysparm_limit so SnClient auto-paginates; an
      // explicit cap silently truncated instances with > 1000 rows (DM-7).
      assert.equal(c.params.sysparm_limit, undefined);
    }
  }
});

test("pullManifest scopes the suite-membership link read like its siblings (DM-7)", async () => {
  const { client, calls } = tracked(seededClient());
  await pullManifest(client, "dev", undefined, { scope: "x_acme_app" });
  const linkRead = calls.find((c) => c.table === "sys_atf_test_suite_test");
  // Previously the link table was read unscoped (and capped); it is now scoped
  // to the same app scope as the test/suite reads.
  assert.equal(linkRead.params.sysparm_query, "sys_scope.scope=x_acme_app");
  assert.equal(linkRead.params.sysparm_limit, undefined);
});

test("pullManifest pulls every test across pagination pages — no 1000-row cap (DM-7)", async () => {
  const TOTAL = 2500;
  const realFetch = globalThis.fetch;
  // A real SnClient over a fetch stub that serves `sys_atf_test` in windows and
  // returns an empty set for the suite/link tables. Proves sync no longer caps
  // the pull at a single 1000-row page.
  globalThis.fetch = (url) => {
    const u = new URL(String(url));
    const table = decodeURIComponent(u.pathname.split("/").pop());
    const offset = Number(u.searchParams.get("sysparm_offset") ?? "0");
    const limit = Number(u.searchParams.get("sysparm_limit") ?? "0");
    const result = [];
    if (table === "sys_atf_test") {
      // Honour the client's `sys_id>X` keyset cursor (RR-55), like the
      // instance does: lexical sys_id order, then the window.
      const query = u.searchParams.get("sysparm_query") ?? "";
      const cursor = /(?:^|\^)sys_id>([^^]+)/.exec(query)?.[1];
      const ids = Array.from({ length: TOTAL }, (_, i) => i)
        .sort((a, b) => (`t${a}` < `t${b}` ? -1 : 1))
        .filter((i) => cursor === undefined || `t${i}` > cursor);
      for (const i of ids.slice(offset, offset + limit)) {
        result.push({ sys_id: `t${i}`, name: `Test ${i}`, active: "true" });
      }
    }
    return Promise.resolve({
      status: 200,
      statusText: "OK",
      text: () => Promise.resolve(JSON.stringify({ result })),
    });
  };
  try {
    const client = createSnClient({
      instanceUrl: "https://dev12345.service-now.com",
      auth: { kind: "basic", user: "u", pass: "p" },
    });
    const m = await pullManifest(client, "dev", undefined, {
      scope: "x_acme_app",
    });
    assert.equal(m.tests.length, TOTAL);
    // A row well beyond the first page is present (the old cap dropped these).
    assert.ok(m.tests.some((t) => t.sysId === "t2499"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pullManifest with no scope filter pulls everything; ids derive from each row's own scope", async () => {
  const client = seededClient();
  const m = await pullManifest(client, "dev", undefined, {});

  // No scope filter (opts.scope undefined) → all three tests. Each id's scope
  // prefix comes from the *row's* own `sys_scope.scope`, not from any filter.
  assert.deepEqual(m.tests.map((t) => t.id).sort(), [
    "global/other-scope",
    "x_acme_app/login-works",
    "x_acme_app/logout-works",
  ]);
  // Both suites come through, likewise prefixed by their own scope.
  assert.deepEqual(m.suites.map((s) => s.id).sort(), [
    "global/global-suite",
    "x_acme_app/smoke",
  ]);
  // With every test now in the index, the smoke suite keeps all three links.
  const smoke = m.suites.find((s) => s.id === "x_acme_app/smoke");
  assert.deepEqual(smoke.testIds.sort(), [
    "global/other-scope",
    "x_acme_app/login-works",
    "x_acme_app/logout-works",
  ]);
});

test("pullManifest carries a coverage hint through onto the test state", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "t1",
          name: "Covers SI",
          active: "true",
          "sys_scope.scope": "x_acme_app",
          covers_type: "script_include",
          covers_name: "AcmeUtils",
        },
        // A test with only a partial coverage hint → no `covers` attached.
        {
          sys_id: "t2",
          name: "No Cover",
          active: "true",
          "sys_scope.scope": "x_acme_app",
          coverage_type: "business_rule",
        },
      ],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });

  const covered = m.tests.find((t) => t.id === "x_acme_app/covers-si");
  assert.deepEqual(covered.covers, {
    type: "script_include",
    name: "AcmeUtils",
  });
  const uncovered = m.tests.find((t) => t.id === "x_acme_app/no-cover");
  assert.equal(uncovered.covers, undefined);
});

test("pullManifest reads reference fields in {value, display_value} form", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "t1",
          name: "Login",
          active: "true",
          sys_scope: { value: "sc", display_value: "x_acme_app" },
        },
      ],
      sys_atf_test_suite: [{ sys_id: "s1", name: "Smoke" }],
      sys_atf_test_suite_test: [
        { test_suite: { value: "s1" }, test: { value: "t1" } },
      ],
    },
  });
  // No scope filter here — exercise the plain (unscoped) pull + object refs.
  const m = await pullManifest(client, "dev", undefined, {});
  assert.equal(m.suites[0].testIds.length, 1);
  assert.equal(m.suites[0].testIds[0], m.tests[0].id);
});

test("pullManifest drops rows without a sys_id", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        { sys_id: "t1", name: "Real", active: "true" },
        { name: "Ghost — no sys_id", active: "true" },
      ],
      sys_atf_test_suite: [
        { name: "Ghost suite" },
        { sys_id: "s1", name: "Real suite" },
      ],
      sys_atf_test_suite_test: [],
    },
  });
  const m = await pullManifest(client, "dev", undefined, {});
  assert.deepEqual(
    m.tests.map((t) => t.sysId),
    ["t1"],
  );
  assert.deepEqual(
    m.suites.map((s) => s.sysId),
    ["s1"],
  );
});

test("pullManifest normalises assorted raw run statuses", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        { sys_id: "p", name: "Passed One", active: "true" },
        { sys_id: "f", name: "Failed One", active: "true" },
        { sys_id: "w", name: "Weird One", active: "true" },
      ],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
      sys_atf_test_result: [
        {
          sys_id: "rp",
          test: "p",
          status: "passed",
          sys_created_on: "2026-01-01 00:00:00",
        },
        {
          sys_id: "rf",
          test: "f",
          status: "errored",
          sys_created_on: "2026-01-01 00:00:00",
        },
        {
          sys_id: "rw",
          test: "w",
          status: "skipped",
          sys_created_on: "2026-01-01 00:00:00",
        },
      ],
    },
  });
  const m = await pullManifest(client, "dev", undefined, { withLastRun: true });
  const byId = Object.fromEntries(m.tests.map((t) => [t.id, t.lastRun.status]));
  assert.equal(byId["passed-one"], "pass");
  assert.equal(byId["failed-one"], "fail");
  // Unknown status passes through verbatim (lowercased).
  assert.equal(byId["weird-one"], "skipped");
});

// ---------------------------------------------------------------------------
// CC-15 — the scope prefix of a logical id must be the scope NAME, pinned by
// requesting `sys_scope.scope` on the reads (a real instance returns a 32-hex
// sys_id for `sys_scope` otherwise → per-instance prefix → 100% false drift).
// ---------------------------------------------------------------------------

test("pullManifest pins the scope name by requesting sys_scope.scope on the test AND suite reads (CC-15)", async () => {
  const { client, calls } = tracked(seededClient());
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });

  // The test read must ask for the dot-walked scope-name field. Without it the
  // Table API returns `sys_scope` as a per-instance 32-hex sys_id.
  const testRead = calls.find((c) => c.table === "sys_atf_test");
  assert.ok(
    testRead.params.sysparm_fields.split(",").includes("sys_scope.scope"),
    "test read must request sys_scope.scope",
  );
  // The suite read must pin the same field so its id prefix matches the tests'.
  const suiteRead = calls.find((c) => c.table === "sys_atf_test_suite");
  assert.ok(
    suiteRead.params.sysparm_fields.split(",").includes("sys_scope.scope"),
    "suite read must request sys_scope.scope",
  );

  // The resulting logical id is prefixed by the scope NAME, not a sys_id: every
  // id begins with "x_acme_app/" (a 32-hex prefix would be per-instance).
  const login = m.tests.find((t) => t.name === "Login Works");
  assert.ok(
    login.id.startsWith("x_acme_app/"),
    `expected scope-name prefix, got "${login.id}"`,
  );
  assert.equal(login.id, "x_acme_app/login-works");
  assert.ok(m.suites[0].id.startsWith("x_acme_app/"));
});

// ---------------------------------------------------------------------------
// CC-4 — two same-scope artifacts whose names slug to the same logical id must
// be rejected at sync time (they would corrupt idRemap / suite membership).
// ---------------------------------------------------------------------------

test("pullManifest gives two same-scope tests that slug alike sys_id-suffixed ids (CC-4, RR-65 ST-13)", async () => {
  // "Login!" and "Login?" both slugify to "login" → id "x_acme_app/login". The
  // second must not silently shadow the first (one row where the instance has
  // two), and refusing the whole sync is no fix either: each member of the
  // colliding group gets its sys_id prefix appended.
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "t1",
          name: "Login!",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
        {
          sys_id: "t2",
          name: "Login?",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
      ],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(
    m.tests.map((t) => [t.id, t.name]),
    [
      ["x_acme_app/login-t1", "Login!"],
      ["x_acme_app/login-t2", "Login?"],
    ],
  );
});

test("syncManifest rejects a rename plus a new test of the old name after merge (RR-48)", async () => {
  // Committed: "Smoke" (sys_id t1). On the instance t1 was renamed and a new
  // "Smoke" (t2) created — the snapshot itself has no collision.
  const existing = {
    instance: "dev",
    tests: [
      { id: "x_acme_app/smoke", sysId: "t1", name: "Smoke", active: true },
    ],
    suites: [],
  };
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "t1",
          name: "Smoke (legacy)",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
        {
          sys_id: "t2",
          name: "Smoke",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
      ],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  await assert.rejects(
    () =>
      syncManifest(client, "dev", undefined, existing, { scope: "x_acme_app" }),
    /share the logical id "x_acme_app\/smoke"/,
  );
});

test("syncManifest gives two same-scope suites that slug alike sys_id-suffixed ids (CC-4, RR-65 ST-13)", async () => {
  // The same collision on the suite side is disambiguated the same way.
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [],
      sys_atf_test_suite: [
        { sys_id: "s1", name: "Smoke Suite", "sys_scope.scope": "x_acme_app" },
        { sys_id: "s2", name: "smoke suite", "sys_scope.scope": "x_acme_app" },
      ],
      sys_atf_test_suite_test: [],
    },
  });
  const m = await syncManifest(client, "dev", undefined, undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(
    m.suites.map((s) => s.id),
    ["x_acme_app/smoke-suite-s1", "x_acme_app/smoke-suite-s2"],
  );
});

// ---------------------------------------------------------------------------
// syncManifest — pull + merge against the committed manifest.
// ---------------------------------------------------------------------------

test("syncManifest against an empty/undefined committed manifest equals a raw pull", async () => {
  const merged = await syncManifest(
    seededClient(),
    "dev",
    undefined,
    undefined,
    {
      scope: "x_acme_app",
    },
  );
  assert.deepEqual(merged.tests.map((t) => t.id).sort(), [
    "x_acme_app/login-works",
    "x_acme_app/logout-works",
  ]);
  assert.deepEqual(
    merged.suites.map((s) => s.id),
    ["x_acme_app/smoke"],
  );
});

test("syncManifest merges a fresh snapshot into a committed manifest, preserving curated ids", async () => {
  const client = seededClient();
  // Committed manifest gave t1 a curated logical id (matched here by name).
  const existing = {
    instance: "dev",
    tests: [{ id: "x_acme_app/curated-login", name: "Login Works" }],
    suites: [
      {
        id: "x_acme_app/curated-smoke",
        sysId: "s1",
        name: "Smoke",
        testIds: [],
      },
    ],
  };
  const merged = await syncManifest(client, "dev", undefined, existing, {
    scope: "x_acme_app",
  });

  // The login test keeps its curated id (matched by name); its sysId is refreshed.
  const login = merged.tests.find((t) => t.name === "Login Works");
  assert.equal(login.id, "x_acme_app/curated-login");
  assert.equal(login.sysId, "t1");
  // The suite keeps its curated id (matched by sysId)...
  assert.equal(merged.suites[0].id, "x_acme_app/curated-smoke");
  // ...and its membership is remapped through the same reconciliation, so it
  // points at the curated test id, keeping the merged manifest consistent.
  assert.deepEqual(merged.suites[0].testIds.sort(), [
    "x_acme_app/curated-login",
    "x_acme_app/logout-works",
  ]);
});

test("syncManifest keeps the logical id stable when the instance reports a NEW sys_id", async () => {
  // First sync: instance reports t1 for the login test. Simulate a committed
  // manifest captured from that first sync.
  const first = await syncManifest(
    seededClient(),
    "dev",
    undefined,
    undefined,
    {
      scope: "x_acme_app",
    },
  );
  const committed = first;
  const loginBefore = committed.tests.find(
    (t) => t.id === "x_acme_app/login-works",
  );
  assert.equal(loginBefore.sysId, "t1");

  // Second sync against a DIFFERENT instance where the SAME logical test was
  // locally re-created and therefore has a different sys_id ("t1-prod"). Matching
  // falls back to `name`, so the logical id must not churn.
  const reCreated = seedRows();
  reCreated.sys_atf_test[0] = {
    sys_id: "t1-prod",
    name: "Login Works",
    active: "true",
    "sys_scope.scope": "x_acme_app",
  };
  // Suite membership link now points at the new test sys_id too.
  reCreated.sys_atf_test_suite_test[0] = {
    test_suite: "s1",
    test: "t1-prod",
    "sys_scope.scope": "x_acme_app",
  };
  const prodClient = createFakeSnClient({
    tables: reCreated,
  });

  const second = await syncManifest(prodClient, "prod", undefined, committed, {
    scope: "x_acme_app",
  });

  const loginAfter = second.tests.find((t) => t.name === "Login Works");
  // Same logical id survives the sys_id change...
  assert.equal(loginAfter.id, "x_acme_app/login-works");
  // ...while the volatile per-instance sys_id is refreshed to the new one.
  assert.equal(loginAfter.sysId, "t1-prod");
  // Suite membership still resolves to the stable logical id.
  const smoke = second.suites.find((s) => s.id === "x_acme_app/smoke");
  assert.ok(smoke.testIds.includes("x_acme_app/login-works"));
});

test("syncManifest carries lastRun and coverage from the fresh snapshot through the merge", async () => {
  const committed = {
    instance: "dev",
    tests: [{ id: "x_acme_app/login-works", sysId: "t1", name: "Login Works" }],
    suites: [],
  };
  const merged = await syncManifest(
    seededClient(),
    "dev",
    undefined,
    committed,
    {
      scope: "x_acme_app",
      withLastRun: true,
      now: "2026-07-04T00:00:00.000Z",
    },
  );
  assert.equal(merged.syncedAt, "2026-07-04T00:00:00.000Z");
  const login = merged.tests.find((t) => t.id === "x_acme_app/login-works");
  assert.equal(login.lastRun.status, "pass");
  assert.equal(login.lastRun.resultId, "r1new");
});

test("syncManifest on an empty instance drops committed tests (set follows the instance)", async () => {
  const committed = {
    instance: "dev",
    tests: [{ id: "x_acme_app/gone", sysId: "t9", name: "Gone" }],
    suites: [
      { id: "x_acme_app/gone-suite", sysId: "s9", name: "Gone", testIds: [] },
    ],
  };
  const emptyClient = createFakeSnClient({
    tables: {
      sys_atf_test: [],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  // An all-empty snapshot over a non-empty committed manifest is refused by the
  // SN-1 guard unless the caller opts in — here the emptiness is intentional, so
  // pass allowEmpty (and there is no security-trimming to force a hard refusal).
  const merged = await syncManifest(emptyClient, "dev", undefined, committed, {
    scope: "x_acme_app",
    allowEmpty: true,
  });
  // The merged set reflects the instance, which is now empty.
  assert.deepEqual(merged.tests, []);
  assert.deepEqual(merged.suites, []);
});

// ---------------------------------------------------------------------------
// SN-1 — an all-empty snapshot must not silently overwrite a non-empty
// committed manifest. Soft refusal (overridable) by default; a HARD refusal
// (not overridable) once the instance PROVES it is security-trimming rows.
// ---------------------------------------------------------------------------

/** A committed manifest with real coverage, used as the SN-1 overwrite target. */
function committedWithCoverage() {
  return {
    instance: "prod",
    tests: [
      { id: "x_acme_app/login-works", sysId: "t1", name: "Login Works" },
      { id: "x_acme_app/logout-works", sysId: "t2", name: "Logout Works" },
    ],
    suites: [
      { id: "x_acme_app/smoke", sysId: "s1", name: "Smoke", testIds: [] },
    ],
  };
}

test("syncManifest refuses an all-empty snapshot over a non-empty committed manifest without --allow-empty (SN-1)", async () => {
  // The account sees zero rows and the instance does NOT report a higher total
  // count (no proof of trimming). Committing would erase two committed tests, so
  // the default is a soft refusal the caller can override once they have checked.
  const emptyClient = createFakeSnClient({
    tables: {
      sys_atf_test: [],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  await assert.rejects(
    () =>
      syncManifest(emptyClient, "prod", undefined, committedWithCoverage(), {
        scope: "x_acme_app",
      }),
    (err) => {
      assert.ok(err instanceof EmptySnapshotError);
      // A soft refusal: the emptiness is unproven, so --allow-empty overrides it.
      assert.equal(err.securityTrimmed, false);
      assert.match(err.message, /ACL security-trimming/);
      assert.match(err.message, /--allow-empty/);
      return true;
    },
  );
});

test("syncManifest commits an intentional empty snapshot when --allow-empty is set (SN-1)", async () => {
  // Same empty pull, but the caller has confirmed the emptiness is real and opts
  // in. With no proof of trimming the soft refusal is overridable → the merged
  // manifest reflects the (now empty) instance.
  const emptyClient = createFakeSnClient({
    tables: {
      sys_atf_test: [],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  const merged = await syncManifest(
    emptyClient,
    "prod",
    undefined,
    committedWithCoverage(),
    { scope: "x_acme_app", allowEmpty: true },
  );
  assert.deepEqual(merged.tests, []);
  assert.deepEqual(merged.suites, []);
});

test("syncManifest hard-refuses a security-trimmed empty snapshot even WITH --allow-empty (SN-1/P5, RR-47)", async () => {
  // The instance reports X-Total-Count = 5 on sys_atf_test but returns 0 visible
  // rows — proof that ACL security-trimming is hiding tests from this account.
  // They are not gone, so committing the empty snapshot would erase real
  // coverage. This refusal is HARD: --allow-empty must not override it. Since
  // RR-47 every proven trim raises IncompleteSnapshotError, empty or not.
  const trimmedClient = createFakeSnClient({
    tables: {
      sys_atf_test: [],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
    totalCounts: { sys_atf_test: 5 },
  });
  await assert.rejects(
    () =>
      syncManifest(trimmedClient, "prod", undefined, committedWithCoverage(), {
        scope: "x_acme_app",
        allowEmpty: true, // deliberately set — must NOT override a proven trim
      }),
    (err) => {
      assert.ok(err instanceof IncompleteSnapshotError);
      assert.equal(err.reason, "security-trimmed");
      assert.equal(err.table, "sys_atf_test");
      assert.match(err.message, /reported 5 sys_atf_test row\(s\)/);
      assert.match(err.message, /can see only 0/);
      assert.match(err.message, /--allow-empty does not override this/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// RR-47 — any proven trim or unreadable `active` value fails the sync closed
// (AUDIT-2026-11-12 ST-1, ST-5, ST-19).
// ---------------------------------------------------------------------------

/** Assert an IncompleteSnapshotError for `table` with `reason`. */
function incomplete(table, reason) {
  return (err) => {
    assert.ok(err instanceof IncompleteSnapshotError, String(err));
    assert.equal(err.name, "IncompleteSnapshotError");
    assert.equal(err.table, table);
    assert.equal(err.reason, reason);
    return true;
  };
}

test("a FIRST sync that sees 0 of 50 tests is refused, not written as an empty manifest (RR-47, ST-1)", async () => {
  const client = createFakeSnClient({
    tables: { sys_atf_test: [], sys_atf_test_suite: [] },
    totalCounts: { sys_atf_test: 50, sys_atf_test_suite: 4 },
  });
  await assert.rejects(
    () =>
      syncManifest(client, "staging", undefined, undefined, {
        scope: "x_acme_app",
        allowEmpty: true,
      }),
    incomplete("sys_atf_test", "security-trimmed"),
  );
});

test("a re-sync that sees 1 of 3 tests is refused, even with --allow-empty (RR-47, ST-1)", async () => {
  const existing = {
    instance: "staging",
    tests: [
      { id: "x_acme_app/a", sysId: "1", name: "A", active: true },
      { id: "x_acme_app/b", sysId: "2", name: "B", active: true },
      { id: "x_acme_app/c", sysId: "3", name: "C", active: true },
    ],
    suites: [],
  };
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "1",
          name: "A",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
      ],
      sys_atf_test_suite: [],
    },
    totalCounts: { sys_atf_test: 3 },
  });
  await assert.rejects(
    () =>
      syncManifest(client, "staging", undefined, existing, {
        scope: "x_acme_app",
        allowEmpty: true,
      }),
    (err) => {
      incomplete("sys_atf_test", "security-trimmed")(err);
      assert.match(err.message, /reported 3 sys_atf_test row\(s\)/);
      assert.match(err.message, /can see only 1/);
      return true;
    },
  );
});

test("pullManifest refuses a trimmed test read too — the raw pull is never partial (RR-47)", async () => {
  const client = createFakeSnClient({
    tables: { sys_atf_test: seedRows().sys_atf_test, sys_atf_test_suite: [] },
    totalCounts: { sys_atf_test: 10 },
  });
  await assert.rejects(
    () => pullManifest(client, "staging", undefined, {}),
    incomplete("sys_atf_test", "security-trimmed"),
  );
});

test("a trimmed suite read is refused instead of dropping the hidden suites (RR-47, ST-1)", async () => {
  const client = createFakeSnClient({
    tables: seedRows(),
    totalCounts: { sys_atf_test_suite: 7 },
  });
  await assert.rejects(
    () =>
      syncManifest(client, "staging", undefined, undefined, {
        scope: "x_acme_app",
      }),
    incomplete("sys_atf_test_suite", "security-trimmed"),
  );
});

test("a trimmed suite→test link read is refused instead of an empty membership (RR-47, ST-19)", async () => {
  const { client, calls } = tracked(
    createFakeSnClient({
      tables: {
        sys_atf_test: seedRows().sys_atf_test,
        sys_atf_test_suite: seedRows().sys_atf_test_suite,
        sys_atf_test_suite_test: [],
      },
      totalCounts: { sys_atf_test_suite_test: 12 },
    }),
  );
  await assert.rejects(
    () =>
      syncManifest(client, "staging", undefined, undefined, {
        scope: "x_acme_app",
        allowEmpty: true,
      }),
    incomplete("sys_atf_test_suite_test", "security-trimmed"),
  );
  // The link read carried the scope filter like its siblings.
  const link = calls.find((c) => c.table === "sys_atf_test_suite_test");
  assert.match(link.params.sysparm_query, /x_acme_app/);
});

test("untrimmed reads whose X-Total-Count equals the visible rows still sync (RR-47)", async () => {
  const rows = seedRows();
  const client = createFakeSnClient({
    tables: rows,
    totalCounts: {
      sys_atf_test: 2,
      sys_atf_test_suite: 1,
      sys_atf_test_suite_test: 3,
    },
  });
  const m = await syncManifest(client, "staging", undefined, undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(
    m.tests.map((t) => [t.id, t.active]),
    [
      ["x_acme_app/login-works", true],
      ["x_acme_app/logout-works", false],
    ],
  );
  assert.deepEqual(m.suites[0].testIds, [
    "x_acme_app/login-works",
    "x_acme_app/logout-works",
  ]);
});

test("a test row without an `active` value fails the sync instead of recording it inactive (RR-47, ST-5)", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        { sys_id: "1", name: "A", "sys_scope.scope": "x_acme_app" },
        { sys_id: "2", name: "B", "sys_scope.scope": "x_acme_app" },
      ],
      sys_atf_test_suite: [],
    },
  });
  await assert.rejects(
    () =>
      syncManifest(client, "staging", undefined, undefined, {
        scope: "x_acme_app",
        allowEmpty: true,
      }),
    (err) => {
      incomplete("sys_atf_test", "active-unreadable")(err);
      assert.match(err.message, /2 sys_atf_test row\(s\)/);
      assert.match(err.message, /"A", "B"/);
      assert.match(err.message, /sys_atf_test\.active/);
      return true;
    },
  );
});

for (const [label, active] of [
  ["null", null],
  ["blank", ""],
  ["whitespace", "  "],
  ["an unknown word", "yes"],
  ["an empty display-value object", { value: "", display_value: "" }],
]) {
  test(`an \`active\` value that is ${label} is unreadable, never false (RR-47, ST-5)`, async () => {
    const client = createFakeSnClient({
      tables: {
        sys_atf_test: [
          {
            sys_id: "1",
            name: "A",
            active: "true",
            "sys_scope.scope": "x_acme_app",
          },
          { sys_id: "2", name: "B", active, "sys_scope.scope": "x_acme_app" },
        ],
        sys_atf_test_suite: [],
      },
    });
    await assert.rejects(
      () => pullManifest(client, "staging", undefined, { scope: "x_acme_app" }),
      (err) => {
        incomplete("sys_atf_test", "active-unreadable")(err);
        assert.match(err.message, /1 sys_atf_test row\(s\)/);
        assert.match(err.message, /"B"/);
        return true;
      },
    );
  });
}

test("the unreadable-`active` message lists five names and counts the rest (RR-47, ST-5)", async () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({
    sys_id: `s${i}`,
    name: `T${i}`,
    "sys_scope.scope": "x_acme_app",
  }));
  const client = createFakeSnClient({
    tables: { sys_atf_test: rows, sys_atf_test_suite: [] },
  });
  await assert.rejects(
    () => pullManifest(client, "staging", undefined, { scope: "x_acme_app" }),
    (err) => {
      assert.match(err.message, /7 sys_atf_test row\(s\)/);
      assert.match(err.message, /"T0", "T1", "T2", "T3", "T4" and 2 more/);
      return true;
    },
  );
});

test("readable `active` forms — booleans, any case, display-value objects — still parse (RR-47)", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "1",
          name: "A",
          active: true,
          "sys_scope.scope": "x_acme_app",
        },
        {
          sys_id: "2",
          name: "B",
          active: false,
          "sys_scope.scope": "x_acme_app",
        },
        {
          sys_id: "3",
          name: "C",
          active: " TRUE ",
          "sys_scope.scope": "x_acme_app",
        },
        {
          sys_id: "4",
          name: "D",
          active: "False",
          "sys_scope.scope": "x_acme_app",
        },
        {
          sys_id: "5",
          name: "E",
          active: { value: "true", display_value: "true" },
          "sys_scope.scope": "x_acme_app",
        },
      ],
      sys_atf_test_suite: [],
    },
  });
  const m = await pullManifest(client, "staging", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(
    m.tests.map((t) => [t.name, t.active]),
    [
      ["A", true],
      ["B", false],
      ["C", true],
      ["D", false],
      ["E", true],
    ],
  );
});

// ---------------------------------------------------------------------------
// Error propagation — a failing client surfaces sanely out of sync.
// ---------------------------------------------------------------------------

test("pullManifest propagates an auth failure from the very first read", async () => {
  const client = createFakeSnClient({
    tables: { sys_atf_test: [] },
    fail: { auth: true },
  });
  await assert.rejects(
    () => pullManifest(client, "dev", undefined, { scope: "x_acme_app" }),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.equal(err.status, 401);
      return true;
    },
  );
});

test("pullManifest propagates a network failure scoped to the suite table", async () => {
  const client = createFakeSnClient({
    tables: seedRows(),
    // Tests read fine; the suite read blows up mid-pull.
    fail: { table: { sys_atf_test_suite: { network: true } } },
  });
  await assert.rejects(
    () => pullManifest(client, "dev", undefined, { scope: "x_acme_app" }),
    (err) => {
      assert.ok(err instanceof SnNetworkError);
      return true;
    },
  );
});

test("pullManifest withLastRun propagates a failure from the result table", async () => {
  const client = createFakeSnClient({
    tables: seedRows(),
    fail: {
      table: {
        sys_atf_test_result: { http: 503, message: "result table down" },
      },
    },
  });
  await assert.rejects(
    () =>
      pullManifest(client, "dev", undefined, {
        scope: "x_acme_app",
        withLastRun: true,
      }),
    (err) => {
      assert.ok(err instanceof SnHttpError);
      assert.equal(err.status, 503);
      assert.match(err.message, /result table down/);
      return true;
    },
  );
});

test("syncManifest propagates the underlying pull failure (never swallows it)", async () => {
  const client = createFakeSnClient({
    tables: { sys_atf_test: [] },
    fail: { http: 500, message: "boom" },
  });
  await assert.rejects(
    () =>
      syncManifest(client, "dev", undefined, undefined, {
        scope: "x_acme_app",
      }),
    (err) => {
      assert.ok(err instanceof SnHttpError);
      assert.equal(err.status, 500);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Version capture — instance identity (OPP-1) and installed apps (OPP-5).
// ---------------------------------------------------------------------------

/**
 * Seed rows for the version-capture tables on top of the ATF footprint, with
 * the interesting edge rows built in: an SN-5 `latest_version` trap, a
 * scopeless app, a versionless app, a plugin keyed by `source`, and a
 * versionless plugin.
 */
function versionSeedRows() {
  return {
    ...seedRows(),
    sys_properties: [
      { sys_id: "p1", name: "glide.buildname", value: "Xanadu" },
      { sys_id: "p2", name: "glide.war", value: "glide-xanadu-07-02-2026" },
      // Unrelated property — must never leak into the identity.
      { sys_id: "p3", name: "glide.installation.name", value: "Dev" },
    ],
    sys_store_app: [
      {
        sys_id: "sa1",
        scope: "x_store_app",
        name: "Store App",
        version: "2.0.0",
        // SN-5 trap: the store's newest AVAILABLE version — must never be read.
        latest_version: "9.9.9",
      },
    ],
    sys_app: [
      {
        sys_id: "a1",
        scope: "x_custom_app",
        name: "Custom App",
        version: "1.5.0",
      },
      // No scope — cannot be keyed by id, dropped.
      { sys_id: "a2", scope: "", name: "Scopeless" },
      // No version — still recorded: presence drives missing-on-target (OPP-5).
      { sys_id: "a3", scope: "x_versionless", name: "Versionless App" },
    ],
    sys_plugins: [
      {
        active: "true",
        sys_id: "pl1",
        id: "com.snc.incident",
        name: "Incident",
        version: "10.0.1",
      },
      // No `id` value; the capture must fall back to `source`.
      {
        active: "true",
        sys_id: "pl2",
        source: "com.snc.source_only",
        name: "Source Only",
        version: "1.1",
      },
      // No version — a plugin carries no comparable signal without one, dropped.
      { sys_id: "pl3", id: "com.snc.no_version", name: "No Version" },
    ],
  };
}

function versionSeededClient() {
  return createFakeSnClient({
    tables: versionSeedRows(),
  });
}

test("pullManifest captures the platform identity from sys_properties (OPP-1)", async () => {
  const m = await pullManifest(versionSeededClient(), "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, {
    buildName: "Xanadu",
    war: "glide-xanadu-07-02-2026",
  });
});

test("syncManifest still records the same identity after the readBuildInfo extraction (F-C-19)", async () => {
  const merged = await syncManifest(
    versionSeededClient(),
    "dev",
    undefined,
    undefined,
    { scope: "x_acme_app" },
  );
  assert.deepEqual(merged.identity, {
    buildName: "Xanadu",
    war: "glide-xanadu-07-02-2026",
  });
});

test("readBuildInfo returns the non-blank build properties and the raw read", async () => {
  const info = await readBuildInfo(versionSeededClient());
  assert.equal(info.buildName, "Xanadu");
  assert.equal(info.war, "glide-xanadu-07-02-2026");
  assert.ok(Array.isArray(info.read.rows));
  const blank = await readBuildInfo(
    createFakeSnClient({
      tables: {
        sys_properties: [
          { name: "glide.buildname", value: "  " },
          { name: "other.prop", value: "x" },
        ],
      },
    }),
  );
  assert.equal(blank.buildName, undefined);
  assert.equal(blank.war, undefined);
  await assert.rejects(
    readBuildInfo(createFakeSnClient({ fail: { auth: true } })),
    SnAuthError,
  );
});

test("identity read goes through the validated IN builder and pins its fields (SR-1)", async () => {
  const { client, calls } = tracked(versionSeededClient());
  await pullManifest(client, "dev", undefined, { scope: "x_acme_app" });
  const propCalls = calls.filter((c) => c.table === "sys_properties");
  assert.equal(propCalls.length, 1);
  assert.equal(
    propCalls[0].params.sysparm_query,
    "nameINglide.buildname,glide.war",
  );
  assert.equal(propCalls[0].params.sysparm_fields, "name,value");
});

test("pullManifest captures the installed app/plugin inventory (OPP-5)", async () => {
  const m = await pullManifest(versionSeededClient(), "dev", undefined, {
    scope: "x_acme_app",
  });
  const byId = new Map(m.apps.map((a) => [a.id, a]));
  assert.deepEqual(byId.get("x_store_app"), {
    id: "x_store_app",
    name: "Store App",
    version: "2.0.0",
  });
  assert.deepEqual(byId.get("x_custom_app"), {
    id: "x_custom_app",
    name: "Custom App",
    version: "1.5.0",
  });
  // Recorded WITHOUT a version: presence alone drives missing-on-target.
  assert.deepEqual(byId.get("x_versionless"), {
    id: "x_versionless",
    name: "Versionless App",
  });
  assert.deepEqual(byId.get("com.snc.incident"), {
    id: "com.snc.incident",
    name: "Incident",
    version: "10.0.1",
  });
  // Plugin with a blank `id` is keyed by `source`.
  assert.deepEqual(byId.get("com.snc.source_only"), {
    id: "com.snc.source_only",
    name: "Source Only",
    version: "1.1",
  });
  // Scopeless app and versionless plugin are dropped.
  assert.equal(byId.has("com.snc.no_version"), false);
  assert.equal(byId.size, 5);
});

test("app capture reads the INSTALLED version column, never latest_version (SN-5)", async () => {
  const rows = versionSeedRows();
  rows.sys_store_app.push({
    sys_id: "sa2",
    scope: "x_not_yet_upgraded",
    name: "Not Yet Upgraded",
    // Only the store's newest available version exists; the installed
    // `version` column is blank → the entry must carry NO version at all.
    latest_version: "4.0.0",
  });
  const client = createFakeSnClient({
    tables: rows,
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(
    m.apps.find((a) => a.id === "x_not_yet_upgraded"),
    { id: "x_not_yet_upgraded", name: "Not Yet Upgraded" },
  );
  // And the seeded installed version is captured as-is, not the 9.9.9 trap.
  assert.equal(m.apps.find((a) => a.id === "x_store_app").version, "2.0.0");
});

test("app capture dedupes by id with store > scoped app > plugin precedence (OPP-5)", async () => {
  const rows = versionSeedRows();
  rows.sys_store_app.push({
    sys_id: "d1",
    scope: "x_dup",
    name: "Store Wins",
    version: "2.0.0",
  });
  rows.sys_app.push({
    sys_id: "d2",
    scope: "x_dup",
    name: "App Loses",
    version: "1.0.0",
  });
  rows.sys_plugins.push({
    sys_id: "d3",
    id: "x_dup",
    name: "Plugin Loses",
    version: "0.5",
  });
  rows.sys_plugins.push({
    sys_id: "d4",
    id: "x_custom_app",
    name: "Plugin Loses Too",
    version: "0.1",
  });
  const client = createFakeSnClient({
    tables: rows,
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  const dup = m.apps.filter((a) => a.id === "x_dup");
  assert.equal(dup.length, 1);
  assert.deepEqual(dup[0], {
    id: "x_dup",
    name: "Store Wins",
    version: "2.0.0",
  });
  // The sys_app row wins over the plugin carrying the same id.
  assert.equal(m.apps.find((a) => a.id === "x_custom_app").version, "1.5.0");
});

test("a security-trimmed app read drops the whole inventory — partial would mis-gate (SN-1/OPP-5)", async () => {
  const client = createFakeSnClient({
    tables: versionSeedRows(),
    // More matching rows than visible ones on ONE of the three app tables.
    totalCounts: { sys_store_app: 10 },
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.equal(m.apps, undefined);
  // The identity is captured independently of the app inventory.
  assert.deepEqual(m.identity, {
    buildName: "Xanadu",
    war: "glide-xanadu-07-02-2026",
  });
});

test("a failing capture read records absence but the sync still succeeds (OPP-1/OPP-5)", async () => {
  const client = createFakeSnClient({
    tables: versionSeedRows(),
    fail: {
      table: {
        sys_properties: { http: 403, message: "ACL denies sys_properties" },
        sys_plugins: { http: 403, message: "ACL denies sys_plugins" },
      },
    },
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.equal(m.identity, undefined);
  // ONE of the three app reads failing drops the whole inventory.
  assert.equal(m.apps, undefined);
  // The ATF snapshot itself is unaffected — the sync did not abort.
  assert.equal(m.tests.length, 2);
});

test("blank property values are recorded as absent, never fabricated (OPP-1)", async () => {
  const rows = versionSeedRows();
  rows.sys_properties = [
    { sys_id: "p1", name: "glide.buildname", value: "" },
    { sys_id: "p2", name: "glide.war", value: "glide-only.war" },
  ];
  const client = createFakeSnClient({
    tables: rows,
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  // The blank value reads as an absent VALUE — never fabricated. Part (b)
  // attaches no reason here: the fake carries no pre-trim count, and a blank
  // visible row alone is not proof (a valued row could be hidden beside it).
  assert.deepEqual(m.identity, { war: "glide-only.war" });
});

// ---------------------------------------------------------------------------
// OPP-1 part (b) — classifying WHY an identity property is missing.
// The fake client's `totalCounts` is static per table, so per-query pre-trim
// counts are scripted by routing sys_properties reads through a handler.
// ---------------------------------------------------------------------------

function withPropertyReads(client, handler) {
  const calls = [];
  const wrapped = {
    ...client,
    table(name) {
      const t = client.table(name);
      if (name !== "sys_properties") return t;
      return {
        ...t,
        queryWithMeta: (params) => {
          calls.push(params);
          return Promise.resolve(handler(params));
        },
      };
    },
  };
  return { client: wrapped, calls };
}

const IDENTITY_QUERY = "nameINglide.buildname,glide.war";

const metaResult = (rows, totalCount) => ({
  rows,
  totalCount,
  securityTrimmed: totalCount !== undefined && totalCount > rows.length,
});

test("an untrimmed pre-trim count proves a missing property absent without a re-read (OPP-1)", async () => {
  const { client, calls } = withPropertyReads(versionSeededClient(), () =>
    metaResult([{ name: "glide.war", value: "glide-war-x" }], 1),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, {
    war: "glide-war-x",
    buildNameMissing: "absent",
  });
  // The count proved every matching row was visible — no follow-up issued.
  assert.deepEqual(
    calls.map((c) => c.sysparm_query),
    [IDENTITY_QUERY],
  );
});

test("a trimmed combined read triggers a per-name re-read that proves ACL trimming (OPP-1)", async () => {
  const { client, calls } = withPropertyReads(versionSeededClient(), (p) =>
    p.sysparm_query === IDENTITY_QUERY
      ? metaResult([{ name: "glide.war", value: "glide-war-x" }], 2)
      : metaResult([], 1),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, {
    war: "glide-war-x",
    buildNameMissing: "trimmed",
  });
  assert.deepEqual(
    calls.map((c) => c.sysparm_query),
    [IDENTITY_QUERY, "name=glide.buildname"],
  );
  // The re-read goes through the validated builder and pins its fields (SR-1).
  assert.equal(calls[1].sysparm_fields, "name,value");
});

test("a per-name re-read reporting zero matching rows proves absence (OPP-1)", async () => {
  const { client } = withPropertyReads(versionSeededClient(), (p) =>
    p.sysparm_query === IDENTITY_QUERY
      ? metaResult([{ name: "glide.war", value: "glide-war-x" }], 2)
      : metaResult([], 0),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, {
    war: "glide-war-x",
    buildNameMissing: "absent",
  });
});

test("no pre-trim count anywhere leaves the miss unclassified (OPP-1)", async () => {
  const { client } = withPropertyReads(versionSeededClient(), (p) =>
    p.sysparm_query === IDENTITY_QUERY
      ? metaResult([{ name: "glide.war", value: "glide-war-x" }], undefined)
      : metaResult([], undefined),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  // Never fabricate: without metadata the reason field must stay off.
  assert.deepEqual(m.identity, { war: "glide-war-x" });
});

test("a throwing per-name re-read never fabricates a classification (OPP-1)", async () => {
  const { client } = withPropertyReads(versionSeededClient(), (p) => {
    if (p.sysparm_query === IDENTITY_QUERY) {
      return metaResult([{ name: "glide.war", value: "glide-war-x" }], 2);
    }
    throw new Error("boom");
  });
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, { war: "glide-war-x" });
});

test("a per-name re-read that sees a live value is contradictory and stays unclassified (OPP-1)", async () => {
  const { client } = withPropertyReads(versionSeededClient(), (p) =>
    p.sysparm_query === IDENTITY_QUERY
      ? metaResult([{ name: "glide.war", value: "glide-war-x" }], 2)
      : metaResult([{ name: "glide.buildname", value: "Xanadu" }], 1),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, { war: "glide-war-x" });
});

test("a per-name re-read seeing only blank rows proves the property is not set (OPP-1)", async () => {
  const { client } = withPropertyReads(versionSeededClient(), (p) =>
    p.sysparm_query === IDENTITY_QUERY
      ? metaResult([{ name: "glide.war", value: "glide-war-x" }], 2)
      : // Count 1 with 1 visible blank row: nothing else is hidden — proof.
        metaResult([{ name: "glide.buildname", value: "" }], 1),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, {
    war: "glide-war-x",
    buildNameMissing: "absent",
  });
});

test("a blank visible row under a trimmed read is re-read, never trusted as proof (OPP-1)", async () => {
  // Trap: one blank glide.buildname row is VISIBLE, but the combined read is
  // security-trimmed — a second, valued row could be the hidden one. The
  // narrowed re-read still shows hidden matching rows → "trimmed", so drift
  // sends the user to fix ACLs (a privileged re-sync would capture the value).
  const { client, calls } = withPropertyReads(versionSeededClient(), (p) =>
    p.sysparm_query === IDENTITY_QUERY
      ? metaResult(
          [
            { name: "glide.buildname", value: "" },
            { name: "glide.war", value: "glide-war-x" },
          ],
          3,
        )
      : metaResult([{ name: "glide.buildname", value: "" }], 2),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, {
    war: "glide-war-x",
    buildNameMissing: "trimmed",
  });
  assert.deepEqual(
    calls.map((c) => c.sysparm_query),
    [IDENTITY_QUERY, "name=glide.buildname"],
  );
});

test("all-blank re-read rows without a count prove nothing (OPP-1)", async () => {
  const { client } = withPropertyReads(versionSeededClient(), (p) =>
    p.sysparm_query === IDENTITY_QUERY
      ? metaResult([{ name: "glide.war", value: "glide-war-x" }], 2)
      : metaResult([{ name: "glide.buildname", value: "" }], undefined),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  // A blank row with no pre-trim count cannot rule out a hidden valued row.
  assert.deepEqual(m.identity, { war: "glide-war-x" });
});

test("war misses are classified symmetrically to buildName misses (OPP-1)", async () => {
  const { client, calls } = withPropertyReads(versionSeededClient(), () =>
    metaResult([{ name: "glide.buildname", value: "Xanadu" }], 1),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.deepEqual(m.identity, {
    buildName: "Xanadu",
    warMissing: "absent",
  });
  assert.equal(calls.length, 1);
});

test("both values missing short-circuits before any classification read (OPP-1)", async () => {
  const { client, calls } = withPropertyReads(versionSeededClient(), () =>
    metaResult([], 2),
  );
  const m = await pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
  });
  // Existing semantics kept: no identity block at all, and no wasted re-reads.
  assert.equal(m.identity, undefined);
  assert.deepEqual(
    calls.map((c) => c.sysparm_query),
    [IDENTITY_QUERY],
  );
});

test("an all-empty, untrimmed inventory reads as never captured (OPP-1/OPP-5)", async () => {
  // The base seeded client has no version tables at all: every capture read
  // returns zero rows with no trim signal. A real instance always has plugins,
  // so all-empty is treated as unproven ACL trimming → absent, not [].
  const m = await pullManifest(seededClient(), "dev", undefined, {
    scope: "x_acme_app",
  });
  assert.equal(m.identity, undefined);
  assert.equal(m.apps, undefined);
});

test("syncManifest carries identity and apps from the fresh snapshot through the merge (OPP-1/OPP-5)", async () => {
  const committed = {
    instance: "dev",
    tests: [{ id: "x_acme_app/login-works", name: "Login Works" }],
    suites: [],
  };
  const m = await syncManifest(
    versionSeededClient(),
    "dev",
    undefined,
    committed,
    { scope: "x_acme_app" },
  );
  assert.deepEqual(m.identity, {
    buildName: "Xanadu",
    war: "glide-xanadu-07-02-2026",
  });
  assert.ok(m.apps.some((a) => a.id === "x_store_app"));
});
