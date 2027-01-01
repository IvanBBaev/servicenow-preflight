// RR-65: drift/sync accuracy. Each test pins one audit finding (ST-12, ST-13,
// ST-14, ST-18, ST-25, ST-26, ST-27, ST-28, CFG-19) and is red on the pre-fix
// build. The state API is imported as a namespace so a name the pre-fix build
// does not export fails only the tests that use it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFakeSnClient } from "../../build/http/fake.js";
import { compareVersions } from "../../build/versions.js";
import { compareFamilies, releaseFamily } from "../../build/releases.js";
import * as state from "../../build/api/state.js";

const NOW = Date.parse("2026-11-20T12:00:00Z");
const BASE_WAR = "glide-yokohama-12-18-2024.war";
const PATCH1_WAR = "glide-yokohama-12-18-2024__patch1-01-15-2025.war";
const PATCH2_WAR = "glide-yokohama-12-18-2024__patch2-02-20-2025.war";

function manifest(instance, extra = {}) {
  return {
    instance,
    scope: "x_acme",
    syncedAt: new Date(NOW - 60_000).toISOString(),
    identity: { buildName: "Yokohama", war: PATCH1_WAR },
    tests: [{ id: "x/a", name: "A", active: true }],
    suites: [],
    ...extra,
  };
}

function instanceRow(source, target) {
  return state
    .versionParityResults(source, target)
    .find((r) => r.name === state.INSTANCE_VERSION_CHECK);
}

function appRow(source, target) {
  return state
    .versionParityResults(source, target)
    .find((r) => r.name === state.APP_VERSION_CHECK);
}

function tmp() {
  return mkdtempSync(join(tmpdir(), "snpf-rr65-"));
}

// ---------------------------------------------------------------------------
// ST-12: the build is compared as a tuple, not as raw text.
// ---------------------------------------------------------------------------

test("ST-12: a build name differing only in case/whitespace is the same build", () => {
  const row = instanceRow(
    manifest("staging"),
    manifest("prod", {
      identity: { buildName: "yokohama ", war: PATCH1_WAR },
    }),
  );
  assert.equal(row.status, "pass", row.message);
});

test("ST-12: a target on an older patch of the same family fails patch-behind", () => {
  const row = instanceRow(
    manifest("staging", {
      identity: { buildName: "Yokohama", war: PATCH2_WAR },
    }),
    manifest("prod", { identity: { buildName: "Yokohama", war: PATCH1_WAR } }),
  );
  assert.equal(row.status, "fail", row.message);
  assert.match(row.message, /older build/);
  assert.ok(
    JSON.stringify(row.findings ?? []).includes("patch-behind"),
    JSON.stringify(row.findings),
  );
});

test("ST-12: a target on a newer patch still only warns", () => {
  const row = instanceRow(
    manifest("staging", { identity: { buildName: "Yokohama", war: BASE_WAR } }),
    manifest("prod", { identity: { buildName: "Yokohama", war: PATCH1_WAR } }),
  );
  assert.equal(row.status, "warn", row.message);
});

test("ST-12: war-only parity fails when the target war is an older patch", () => {
  const row = instanceRow(
    manifest("staging", { identity: { war: PATCH2_WAR } }),
    manifest("prod", { identity: { war: BASE_WAR } }),
  );
  assert.equal(row.status, "fail", row.message);
});

test("ST-12: a war family prefix cannot prove a mismatch or downgrade", () => {
  const fields = ["yokohama-preview", "xanadu-yokohama", "glide-yokohama"];
  for (const field of fields) {
    const war = PATCH2_WAR.replace("yokohama", field);
    for (const identity of [{}, { buildName: "Yokohama" }]) {
      const row = instanceRow(
        manifest("staging", { identity: { ...identity, war } }),
        manifest("prod", { identity: { ...identity, war: PATCH1_WAR } }),
      );
      assert.equal(row.status, "warn", row.message);
      assert.equal(row.findings[0].kind, "patch-mismatch");
    }
  }
});

test("ST-12: multi-word war families and aliases still prove a downgrade", () => {
  for (const [family, alias] of [
    ["san-diego", "SanDiego"],
    ["washington-dc", "Washington"],
    ["new-york", "NewYork"],
  ]) {
    const row = instanceRow(
      manifest("staging", {
        identity: { war: PATCH2_WAR.replace("yokohama", family) },
      }),
      manifest("prod", {
        identity: { war: PATCH1_WAR.replace("yokohama", alias) },
      }),
    );
    assert.equal(row.status, "fail", row.message);
    assert.equal(row.findings[0].kind, "patch-behind");
  }
});

test("ST-12: ambiguous patch levels cannot prove a downgrade", () => {
  for (const suffix of [
    "__patch1__patch2-hotfix3",
    "__patch1-hotfix3-hotfix4",
    "__patch2beta",
    "__patch2.5",
    "__patch1-hotfix3b",
    "__patch9007199254740993",
    "__patch1-hotfix9007199254740993",
  ]) {
    const war = `glide-yokohama-12-18-2024${suffix}.war`;
    for (const identity of [{}, { buildName: "Yokohama" }]) {
      const row = instanceRow(
        manifest("staging", { identity: { ...identity, war } }),
        manifest("prod", { identity: { ...identity, war: PATCH1_WAR } }),
      );
      assert.equal(row.status, "warn", row.message);
      assert.equal(row.findings[0].kind, "patch-mismatch");
    }
  }
  const mismatch = instanceRow(
    manifest("staging"),
    manifest("prod", {
      identity: { buildName: "Xanadu", war: "glide-xanadu-07-02-2024__patchX" },
    }),
  );
  assert.equal(mismatch.status, "fail");
  assert.equal(mismatch.findings[0].kind, "build-mismatch");
});

test("ST-12: valid hotfixes still compare numerically in both directions", () => {
  const source = manifest("staging", {
    identity: { war: "glide-yokohama-12-18-2024__patch1-hotfix10.zip" },
  });
  const target = manifest("prod", {
    identity: {
      war: "glide-yokohama-12-18-2024__PATCH1-HOTFIX2-01-15-2025.war",
    },
  });
  const older = instanceRow(source, target);
  assert.equal(older.status, "fail", older.message);
  assert.equal(older.findings[0].kind, "patch-behind");
  assert.equal(instanceRow(target, source).status, "warn");
});

// ---------------------------------------------------------------------------
// CFG-19: version and release-family semantics.
// ---------------------------------------------------------------------------

test("CFG-19: a leading v, a pre-release and a build suffix compare by semver", () => {
  assert.equal(compareVersions("v1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("1.2.3-rc.1", "1.2.3"), -1);
  assert.equal(compareVersions("1.2.3-rc.2", "1.2.3-rc.10"), -1);
  assert.equal(compareVersions("1.2.3+42", "1.2.3"), 0);
  assert.equal(compareVersions("1.x", "1.2"), null);
});

test("CFG-19: an unknown release family does not compare; a glide- prefix and case do not matter", () => {
  assert.equal(compareFamilies("Zurich", "Atlantis"), null);
  assert.equal(compareFamilies("Atlantis", "Zurich"), null);
  assert.equal(compareFamilies("glide-yokohama", "YOKOHAMA"), 0);
  assert.equal(releaseFamily(" glide-yokohama "), "Yokohama");
});

// ---------------------------------------------------------------------------
// ST-13: Unicode slugs; colliding names get sys_id suffixes.
// ---------------------------------------------------------------------------

test("ST-13: a non-Latin name keeps its letters in the logical id", () => {
  assert.equal(state.logicalId("x", "Вход работи"), "x/вход-работи");
  assert.notEqual(state.logicalId("x", "Вход"), state.logicalId("x", "Изход"));
});

test("ST-13: two tests with one name sync to distinct, sys_id-suffixed ids", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "AAAAAAAA1111",
          name: "Login Works",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
        {
          sys_id: "bbbbbbbb2222",
          name: "Login Works",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
      ],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
    },
  });
  const m = await state.syncManifest(client, "dev", undefined, undefined, {
    scope: "x_acme_app",
    now: "2026-11-20T12:00:00.000Z",
  });
  assert.deepEqual(m.tests.map((t) => t.id).sort(), [
    "x_acme_app/login-works-aaaaaaaa",
    "x_acme_app/login-works-bbbbbbbb",
  ]);
});

// ---------------------------------------------------------------------------
// ST-14: a rename keeps the old id as an alias, and drift matches by it.
// ---------------------------------------------------------------------------

test("ST-14: a renamed test keeps its id and records the fresh id as an alias", () => {
  const existing = manifest("staging", {
    tests: [{ id: "x/old-name", name: "Old Name", sysId: "s1", active: true }],
  });
  const incoming = manifest("staging", {
    tests: [{ id: "x/new-name", name: "New Name", sysId: "s1", active: true }],
  });
  const merged = state.mergeManifest(existing, incoming);
  assert.equal(merged.tests.length, 1);
  assert.equal(merged.tests[0].id, "x/old-name");
  assert.deepEqual(merged.tests[0].aliases, ["x/new-name"]);
});

test("ST-14: aliases survive a write/load round trip and malformed ones are refused", async () => {
  const dir = tmp();
  try {
    const m = manifest("staging", {
      tests: [
        {
          id: "x/old-name",
          aliases: ["x/new-name"],
          name: "New Name",
          active: true,
        },
      ],
    });
    const path = await state.writeManifest(m, dir);
    const loaded = await state.loadManifest("staging", dir);
    assert.deepEqual(loaded.tests[0].aliases, ["x/new-name"]);

    const bad = JSON.parse(readFileSync(path, "utf8"));
    bad.tests[0].aliases = [""];
    writeFileSync(path, JSON.stringify(bad));
    await assert.rejects(state.loadManifest("staging", dir), /aliases/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ST-14: drift matches a renamed test through its alias", () => {
  const source = manifest("staging", {
    tests: [
      {
        id: "x/old-name",
        aliases: ["x/new-name"],
        name: "New Name",
        active: true,
      },
    ],
  });
  const target = manifest("prod", {
    tests: [{ id: "x/new-name", name: "New Name", active: true }],
  });
  const report = state.computeDrift(source, target);
  assert.deepEqual(report.missingOnTarget, []);
  assert.deepEqual(report.extraOnTarget, []);
  assert.equal(report.ok, true);
});

// ---------------------------------------------------------------------------
// ST-18: the source tests' recorded last runs are judged.
// ---------------------------------------------------------------------------

test("ST-18: a source test whose last run failed warns, or fails under requirePassingRuns", async () => {
  const source = manifest("staging", {
    tests: [
      {
        id: "x/a",
        name: "A",
        active: true,
        lastRun: { at: "2026-11-20T10:00:00Z", status: "pass" },
      },
      {
        id: "x/b",
        name: "B",
        active: true,
        lastRun: { at: "2026-11-20T10:00:00Z", status: "fail" },
      },
    ],
  });
  const [row] = state.lastRunResults(source);
  assert.equal(row.name, state.SOURCE_RUNS_CHECK);
  assert.equal(row.status, "warn");
  assert.match(row.message, /x\/b \(fail\)/);
  const [strict] = state.lastRunResults(source, { requirePassingRuns: true });
  assert.equal(strict.status, "fail");

  const report = await state.runDrift({
    source: { name: "staging", manifest: source },
    target: {
      name: "prod",
      manifest: manifest("prod", { tests: source.tests }),
    },
    now: NOW,
    requirePassingRuns: true,
  });
  const gateRow = report.results.find(
    (r) => r.name === state.SOURCE_RUNS_CHECK,
  );
  assert.equal(gateRow?.status, "fail");
  assert.equal(report.ok, false);
});

test("ST-18: no recorded runs adds no row, unless passing runs are required", () => {
  assert.deepEqual(state.lastRunResults(manifest("staging")), []);
  const [row] = state.lastRunResults(manifest("staging"), {
    requirePassingRuns: true,
  });
  assert.equal(row.status, "fail");
  assert.match(row.message, /--with-last-run/);
});

// ---------------------------------------------------------------------------
// ST-25: datetimes carry a zone.
// ---------------------------------------------------------------------------

test("ST-25: a zone-less syncedAt is not read as host-local time", () => {
  const results = state.stalenessResults(
    [
      {
        role: "source",
        manifest: manifest("staging", { syncedAt: "2026-11-20 11:59:00" }),
      },
    ],
    { now: NOW },
  );
  assert.ok(results.length > 0);
  assert.ok(
    results.every((r) => r.status !== "pass"),
    JSON.stringify(results),
  );
});

test("ST-25: a synced lastRun.at is ISO UTC", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [
        {
          sys_id: "t1",
          name: "Login Works",
          active: "true",
          "sys_scope.scope": "x_acme_app",
        },
      ],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
      sys_atf_test_result: [
        {
          sys_id: "r1",
          test: "t1",
          status: "success",
          sys_created_on: "2026-06-30 08:15:00",
        },
      ],
    },
  });
  const m = await state.pullManifest(client, "dev", undefined, {
    scope: "x_acme_app",
    withLastRun: true,
    now: "2026-11-20T12:00:00.000Z",
  });
  assert.equal(m.tests[0].lastRun.at, "2026-06-30T08:15:00Z");
});

// ---------------------------------------------------------------------------
// ST-26: app ids fold case; duplicates and huge versions are exact.
// ---------------------------------------------------------------------------

test("ST-26: app ids differing only in case are the same app", () => {
  const row = appRow(
    manifest("staging", {
      apps: [{ id: "x_acme_app", version: "1.2.3" }],
    }),
    manifest("prod", { apps: [{ id: "X_ACME_APP", version: "1.2.3" }] }),
  );
  assert.equal(row.status, "pass", row.message);
});

test("ST-26: a manifest recording one app id twice fails the compare", () => {
  const rows = state
    .versionParityResults(
      manifest("staging", {
        apps: [
          { id: "x_a", version: "2.0.0" },
          { id: "X_A", version: "1.0.0" },
        ],
      }),
      manifest("prod", { apps: [{ id: "x_a", version: "1.0.0" }] }),
    )
    .filter((r) => r.name === state.APP_VERSION_CHECK);
  assert.ok(
    rows.some((r) => r.status === "fail" && /more than once/.test(r.message)),
    JSON.stringify(rows),
  );
});

test("ST-26: version segments above 2^53 compare exactly", () => {
  assert.equal(compareVersions("1.9007199254740993", "1.9007199254740992"), 1);
  const row = appRow(
    manifest("staging", {
      apps: [{ id: "x_a", version: "1.9007199254740993" }],
    }),
    manifest("prod", { apps: [{ id: "x_a", version: "1.9007199254740992" }] }),
  );
  assert.equal(row.status, "fail", row.message);
});

test("ST-26: sync records a scope once whatever its case", async () => {
  const client = createFakeSnClient({
    tables: {
      sys_atf_test: [],
      sys_atf_test_suite: [],
      sys_atf_test_suite_test: [],
      sys_store_app: [{ sys_id: "a1", scope: "x_acme_app", version: "1.0.0" }],
      sys_app: [{ sys_id: "a2", scope: "X_ACME_APP", version: "0.9.0" }],
    },
  });
  const m = await state.pullManifest(client, "dev", undefined, {
    now: "2026-11-20T12:00:00.000Z",
  });
  assert.deepEqual(m.apps, [{ id: "x_acme_app", version: "1.0.0" }]);
});

// ---------------------------------------------------------------------------
// ST-27: order is by code unit, not by host locale.
// ---------------------------------------------------------------------------

test("ST-27: a written manifest and a drift report sort by code unit", async () => {
  const ids = ["x/b", "x/ä", "x/B", "x/a"];
  const tests = ids.map((id) => ({ id, name: id, active: true }));
  const dir = tmp();
  try {
    const path = await state.writeManifest(manifest("staging", { tests }), dir);
    const written = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(
      written.tests.map((t) => t.id),
      ["x/B", "x/a", "x/b", "x/ä"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const report = state.computeDrift(
    manifest("staging", { tests }),
    manifest("prod", { tests: [] }),
  );
  assert.deepEqual(
    report.missingOnTarget.map((e) => e.id),
    ["x/B", "x/a", "x/b", "x/ä"],
  );
});

// ---------------------------------------------------------------------------
// ST-28: one sync per manifest at a time.
// ---------------------------------------------------------------------------

test("ST-28: a second sync of a locked manifest is refused, and the lock is released", async () => {
  const dir = tmp();
  try {
    const lock = `${state.manifestPath("staging", dir)}.lock`;
    let inner;
    const outer = await state.withManifestLock(
      "staging",
      async () => {
        assert.ok(existsSync(lock));
        inner = await state
          .withManifestLock("staging", async () => "second", { cwd: dir })
          .catch((err) => err);
        return "first";
      },
      { cwd: dir },
    );
    assert.equal(outer, "first");
    assert.ok(inner instanceof Error, String(inner));
    assert.match(inner.message, /locked by another sync/);
    assert.ok(inner.message.includes(lock));
    assert.equal(existsSync(lock), false);
    // Released on a throw too.
    await assert.rejects(
      state.withManifestLock(
        "staging",
        async () => {
          throw new Error("boom");
        },
        { cwd: dir },
      ),
      /boom/,
    );
    assert.equal(existsSync(lock), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
