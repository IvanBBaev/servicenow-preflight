import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeDrift,
  stalenessResults,
  versionParityResults,
  FRESHNESS_CHECK,
  DEFAULT_STALE_WARN_MS,
  INSTANCE_VERSION_CHECK,
  APP_VERSION_CHECK,
  PROMOTION_ORDER_CHECK,
  promotionOrderResult,
} from "../../build/state/drift.js";

/**
 * Build a `StateManifest` fixture. `tests` is a list of `[id, name, active?]`
 * tuples; `active` is omitted from the entry when left undefined so we can
 * exercise both the "active field present" and "active field absent" branches
 * of `isActive` (which treats only an explicit `active: false` as inactive).
 */
function manifest(instance, tests) {
  return {
    instance,
    tests: tests.map(([id, name, active]) => ({
      id,
      name,
      ...(active === undefined ? {} : { active }),
    })),
    suites: [],
  };
}

test("identical manifests produce no drift and a clean promote", () => {
  const source = manifest("staging", [
    ["x/a", "A"],
    ["x/b", "B"],
  ]);
  const target = manifest("prod", [
    ["x/a", "A"],
    ["x/b", "B"],
  ]);
  const drift = computeDrift(source, target);

  assert.equal(drift.ok, true);
  assert.deepEqual(drift.missingOnTarget, []);
  assert.deepEqual(drift.extraOnTarget, []);
  assert.equal(drift.sourceActiveCount, 2);
  assert.equal(drift.targetCount, 2);
  assert.equal(drift.source, "staging");
  assert.equal(drift.target, "prod");
});

test("drift can reassign a chain of alias matches to cover every active test", () => {
  const source = manifest("staging", [
    ["x/a", "A"],
    ["x/b", "B"],
    ["x/c", "C"],
  ]);
  source.tests[0].aliases = ["x/spare"];
  source.tests[1].aliases = ["x/old-b"];
  source.tests[2].aliases = ["x/old-c"];
  const target = manifest("prod", [
    ["x/first", "First"],
    ["x/second", "Second"],
    ["x/spare", "Spare"],
  ]);
  target.tests[0].aliases = ["x/a", "x/old-b"];
  target.tests[1].aliases = ["x/b", "x/old-c"];

  // C needs Second, so B has to move to First and A to Spare.
  for (const tests of [source.tests, [...source.tests].reverse()]) {
    const report = computeDrift({ ...source, tests }, target);
    assert.equal(report.ok, true);
    assert.deepEqual(report.missingOnTarget, []);
    assert.deepEqual(report.extraOnTarget, []);
  }

  target.tests[2].active = false;
  for (const tests of [source.tests, [...source.tests].reverse()]) {
    const report = computeDrift({ ...source, tests }, target);
    assert.equal(report.ok, false);
    assert.deepEqual(report.missingOnTarget, [{ id: "x/c", name: "C" }]);
  }
});

test("drift never moves an exact match to satisfy an alias", () => {
  const source = manifest("staging", [
    ["x/b", "B"],
    ["x/a", "A"],
  ]);
  source.tests[1].aliases = ["x/old-a"];
  const target = manifest("prod", [
    ["x/a", "A"],
    ["x/old-a", "Old A"],
  ]);
  target.tests[0].aliases = ["x/b"];
  const report = computeDrift(source, target);
  assert.equal(report.ok, false);
  assert.deepEqual(report.missingOnTarget, [{ id: "x/b", name: "B" }]);
});

test("an active source test missing on the target is the blocking drift", () => {
  const source = manifest("staging", [
    ["x/a", "A"],
    ["x/b", "B"],
  ]);
  const target = manifest("prod", [["x/a", "A"]]);
  const drift = computeDrift(source, target);

  // x/b is validated upstream but absent downstream -> blocks the promote.
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.missingOnTarget, [{ id: "x/b", name: "B" }]);
  assert.deepEqual(drift.extraOnTarget, []);
  assert.equal(drift.sourceActiveCount, 2);
  assert.equal(drift.targetCount, 1);
});

test("a target-only test is informational (extraOnTarget), not blocking", () => {
  const source = manifest("staging", [["x/a", "A"]]);
  const target = manifest("prod", [
    ["x/a", "A"],
    ["x/legacy", "Legacy"],
  ]);
  const drift = computeDrift(source, target);

  assert.equal(drift.ok, true);
  assert.deepEqual(drift.missingOnTarget, []);
  assert.deepEqual(drift.extraOnTarget, [{ id: "x/legacy", name: "Legacy" }]);
  assert.equal(drift.sourceActiveCount, 1);
  assert.equal(drift.targetCount, 2);
});

test("direction matters: swapping source and target flips the buckets", () => {
  const staging = manifest("staging", [
    ["x/a", "A"],
    ["x/b", "B"],
  ]);
  const prod = manifest("prod", [["x/a", "A"]]);

  // staging -> prod: x/b is missing downstream (blocks).
  const forward = computeDrift(staging, prod);
  assert.equal(forward.ok, false);
  assert.deepEqual(forward.missingOnTarget, [{ id: "x/b", name: "B" }]);
  assert.deepEqual(forward.extraOnTarget, []);

  // prod -> staging: x/b is now extra on the target (informational only).
  const reverse = computeDrift(prod, staging);
  assert.equal(reverse.ok, true);
  assert.deepEqual(reverse.missingOnTarget, []);
  assert.deepEqual(reverse.extraOnTarget, [{ id: "x/b", name: "B" }]);
});

test("an inactive source test missing downstream does not block the promote", () => {
  const source = manifest("staging", [
    ["x/a", "A"],
    ["x/b", "B", false],
  ]);
  const target = manifest("prod", [["x/a", "A"]]);
  const drift = computeDrift(source, target);

  // The deactivated x/b is intentionally missing; not a regression.
  assert.equal(drift.ok, true);
  assert.equal(drift.sourceActiveCount, 1);
  assert.deepEqual(drift.missingOnTarget, []);
});

test("a test with active === true is treated as active", () => {
  const source = manifest("staging", [["x/a", "A", true]]);
  const target = manifest("prod", []);
  const drift = computeDrift(source, target);

  assert.equal(drift.sourceActiveCount, 1);
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.missingOnTarget, [{ id: "x/a", name: "A" }]);
});

test("an inactive source test present on the target is neither missing nor extra", () => {
  // x/b is inactive on the source but exists on the target: it is filtered out
  // of the source-active set (so not missing) and, because it exists on the
  // source index, is not extra either.
  const source = manifest("staging", [
    ["x/a", "A"],
    ["x/b", "B", false],
  ]);
  const target = manifest("prod", [
    ["x/a", "A"],
    ["x/b", "B"],
  ]);
  const drift = computeDrift(source, target);

  assert.equal(drift.ok, true);
  assert.equal(drift.sourceActiveCount, 1);
  assert.equal(drift.targetCount, 2);
  assert.deepEqual(drift.missingOnTarget, []);
  assert.deepEqual(drift.extraOnTarget, []);
});

test("an active source test whose only target copy is inactive is MISSING (CC-3)", () => {
  // The target still carries a row for x/b, but it is deactivated there. A
  // deactivated test does not run, so for drift purposes it is *absent*: the
  // active source coverage x/b has no live counterpart downstream and must
  // block the promote. (Against the old code, which indexed target.tests
  // unfiltered, x/b would match the dead row and drift would wrongly pass.)
  const source = manifest("staging", [
    ["x/a", "A"],
    ["x/b", "B"],
  ]);
  const target = manifest("prod", [
    ["x/a", "A"],
    ["x/b", "B", false],
  ]);
  const drift = computeDrift(source, target);

  assert.equal(drift.ok, false);
  assert.deepEqual(drift.missingOnTarget, [{ id: "x/b", name: "B" }]);
  assert.deepEqual(drift.extraOnTarget, []);
  assert.equal(drift.sourceActiveCount, 2);
  // targetCount reflects only the ACTIVE target tests now (x/a); x/b is dead.
  assert.equal(drift.targetCount, 1);
});

test("drift buckets are sorted by logical id", () => {
  const source = manifest("staging", [
    ["x/z", "Z"],
    ["x/a", "A"],
    ["x/m", "M"],
  ]);
  const target = manifest("prod", [
    ["x/y", "Y"],
    ["x/b", "B"],
  ]);
  const drift = computeDrift(source, target);

  assert.deepEqual(
    drift.missingOnTarget.map((e) => e.id),
    ["x/a", "x/m", "x/z"],
  );
  assert.deepEqual(
    drift.extraOnTarget.map((e) => e.id),
    ["x/b", "x/y"],
  );
});

test("empty manifests on both sides yield an empty report that is not ok (RR-48)", () => {
  const drift = computeDrift(manifest("staging", []), manifest("prod", []));

  // Zero active source tests compared nothing, so nothing is proven.
  assert.equal(drift.ok, false);
  assert.equal(drift.sourceActiveCount, 0);
  assert.equal(drift.targetCount, 0);
  assert.deepEqual(drift.missingOnTarget, []);
  assert.deepEqual(drift.extraOnTarget, []);
  assert.equal(drift.source, "staging");
  assert.equal(drift.target, "prod");
});

test("an all-inactive source is not ok even when nothing is missing (RR-48)", () => {
  const drift = computeDrift(
    manifest("staging", [["x/a", "A", false]]),
    manifest("prod", [["x/a", "A"]]),
  );
  assert.equal(drift.sourceActiveCount, 0);
  assert.deepEqual(drift.missingOnTarget, []);
  assert.equal(drift.ok, false);
});

test("computeDrift rejects a duplicate logical id on either side (RR-48)", () => {
  const dup = (instance) => ({
    instance,
    tests: [
      { id: "x/a", name: "A", active: true },
      { id: "x/a", name: "Other A", sysId: "s2", active: true },
    ],
    suites: [],
  });
  // Old behaviour: the Map collapsed the pair and the promote passed.
  assert.throws(
    () => computeDrift(dup("staging"), manifest("prod", [["x/a", "A"]])),
    (err) => {
      assert.match(err.message, /Drift source manifest "staging"/);
      assert.match(
        err.message,
        /tests\[0\] \("A"\) and tests\[1\] \("Other A", sysId s2\)/,
      );
      assert.match(err.message, /share the logical id "x\/a"/);
      return true;
    },
  );
  assert.throws(
    () => computeDrift(manifest("staging", [["x/a", "A"]]), dup("prod")),
    /Drift target manifest "prod"/,
  );
});

test("simultaneous missing and extra drift are reported in their own buckets", () => {
  const source = manifest("staging", [
    ["x/a", "A"],
    ["x/only-source", "OnlySource"],
  ]);
  const target = manifest("prod", [
    ["x/a", "A"],
    ["x/only-target", "OnlyTarget"],
  ]);
  const drift = computeDrift(source, target);

  assert.equal(drift.ok, false);
  assert.deepEqual(drift.missingOnTarget, [
    { id: "x/only-source", name: "OnlySource" },
  ]);
  assert.deepEqual(drift.extraOnTarget, [
    { id: "x/only-target", name: "OnlyTarget" },
  ]);
});

// ---------------------------------------------------------------------------
// stalenessResults — manifest freshness (drift --max-age gate)
// ---------------------------------------------------------------------------

/** A fixed reference "now" so age assertions are deterministic. */
const NOW = Date.parse("2026-07-10T00:00:00.000Z");
const DAY_MS = 86_400_000;

/** Build a manifest tagged with a `syncedAt` (`undefined` omits the field). */
function synced(instance, syncedAt) {
  return {
    instance,
    tests: [],
    suites: [],
    ...(syncedAt === undefined ? {} : { syncedAt }),
  };
}

/** An ISO timestamp `days` before {@link NOW}. */
function daysAgo(days) {
  return new Date(NOW - days * DAY_MS).toISOString();
}

test("DEFAULT_STALE_WARN_MS is 30 days", () => {
  assert.equal(DEFAULT_STALE_WARN_MS, 30 * DAY_MS);
});

test("stalenessResults returns nothing when every manifest is fresh", () => {
  const refs = [
    { role: "source", manifest: synced("staging", daysAgo(1)) },
    { role: "target", manifest: synced("prod", daysAgo(2)) },
  ];
  assert.deepEqual(stalenessResults(refs, { now: NOW }), []);
});

test("stalenessResults warns when a manifest is older than the warn threshold", () => {
  const refs = [{ role: "source", manifest: synced("staging", daysAgo(40)) }];
  const results = stalenessResults(refs, { now: NOW });
  assert.equal(results.length, 1);
  assert.equal(results[0].name, FRESHNESS_CHECK);
  assert.equal(results[0].status, "warn");
  assert.match(results[0].message, /source "staging"/);
  assert.match(results[0].message, /older than/);
});

test("stalenessResults fails a manifest older than --max-age", () => {
  const refs = [{ role: "source", manifest: synced("staging", daysAgo(10)) }];
  const results = stalenessResults(refs, {
    now: NOW,
    warnAfterMs: DEFAULT_STALE_WARN_MS,
    maxAgeMs: 7 * DAY_MS,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].name, FRESHNESS_CHECK);
  assert.equal(results[0].status, "fail");
  assert.match(results[0].message, /--max-age/);
  assert.match(results[0].message, /exceeding/);
});

test("stalenessResults warns on a missing syncedAt when no --max-age is set (RR-54)", () => {
  const refs = [{ role: "source", manifest: synced("staging", undefined) }];
  // Without a hard age gate an unknown freshness still never passes silently.
  const results = stalenessResults(refs, { now: NOW });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "warn");
  assert.match(results[0].message, /no readable syncedAt/);
});

test("stalenessResults fails closed on a missing syncedAt under --max-age", () => {
  const refs = [{ role: "source", manifest: synced("staging", undefined) }];
  const results = stalenessResults(refs, { now: NOW, maxAgeMs: 7 * DAY_MS });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "fail");
  assert.match(results[0].message, /no recorded syncedAt/);
});

test("stalenessResults fails closed on an unparseable syncedAt under --max-age", () => {
  const refs = [{ role: "source", manifest: synced("staging", "not-a-date") }];
  const results = stalenessResults(refs, { now: NOW, maxAgeMs: 7 * DAY_MS });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "fail");
  assert.match(results[0].message, /no recorded syncedAt/);
});

test("stalenessResults formats a sub-second age as 0s and defaults now to Date.now", () => {
  const refs = [
    {
      role: "source",
      manifest: synced("staging", new Date(Date.now() - 500).toISOString()),
    },
  ];
  // warnAfterMs: 0 makes any positive age warn; omitting `now` exercises the
  // Date.now() default, and a ~500 ms age renders as the "0s" sub-second floor.
  const results = stalenessResults(refs, { warnAfterMs: 0 });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "warn");
  assert.match(results[0].message, /0s/);
});

// --- versionParityResults (OPP-1 / OPP-5) ------------------------------------

/** Build a manifest fixture with optional version-capture fields. */
function versioned(instance, { identity, apps } = {}) {
  return {
    instance,
    ...(identity ? { identity } : {}),
    ...(apps ? { apps } : {}),
    tests: [],
    suites: [],
  };
}

/** Split parity results by check name for targeted assertions. */
function byCheck(results) {
  return {
    instance: results.filter((r) => r.name === INSTANCE_VERSION_CHECK),
    apps: results.filter((r) => r.name === APP_VERSION_CHECK),
  };
}

const FULL_IDENTITY = { buildName: "Xanadu", war: "glide-xanadu-07-02-2026" };

test("version-parity check names are stable", () => {
  assert.equal(INSTANCE_VERSION_CHECK, "instance-version-parity");
  assert.equal(APP_VERSION_CHECK, "app-version-parity");
});

test("manifests that predate version capture yield exactly two advisory warns", () => {
  // Both sides written before OPP-1/OPP-5 existed: no identity, no apps. Drift
  // must degrade to an advisory — never crash, never fail purely for absence.
  const results = versionParityResults(versioned("staging"), versioned("prod"));
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.status, "warn");
    assert.match(r.message, /predates version capture/);
    assert.match(r.message, /re-run sync/);
  }
  const { instance, apps } = byCheck(results);
  assert.equal(instance.length, 1);
  assert.equal(apps.length, 1);
});

test("a single side lacking identity is named in the advisory warn", () => {
  const results = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps: [] }),
    versioned("prod", { apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance.length, 1);
  assert.equal(instance[0].status, "warn");
  assert.match(instance[0].message, /target "prod"/);
  assert.doesNotMatch(instance[0].message, /source "staging"/);
});

test("a glide.buildname mismatch fails the promote gate (OPP-1)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { buildName: "Xanadu", war: "w1" },
      apps: [],
    }),
    versioned("prod", {
      identity: { buildName: "Washington", war: "w1" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance.length, 1);
  assert.equal(instance[0].status, "fail");
  assert.match(instance[0].message, /Xanadu/);
  assert.match(instance[0].message, /Washington/);
  assert.match(instance[0].message, /mismatch/i);
});

test("matching buildnames with differing glide.war warn on patch-level skew", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { buildName: "Xanadu", war: "glide-a" },
      apps: [],
    }),
    versioned("prod", {
      identity: { buildName: "Xanadu", war: "glide-b" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.match(instance[0].message, /patch levels differ/);
  assert.match(instance[0].message, /glide-a/);
  assert.match(instance[0].message, /glide-b/);
});

test("identical platform identities pass with explicit positive evidence", () => {
  const results = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps: [] }),
    versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "pass");
  assert.match(instance[0].message, /Xanadu/);
});

test("an unreadable buildname on one side warns as unverified (fail-closed)", () => {
  // Identity captured, but glide.buildname itself was ACL-hidden at sync time.
  const results = versionParityResults(
    versioned("staging", { identity: { war: "glide-a" }, apps: [] }),
    versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.match(instance[0].message, /unverified/);
  assert.match(instance[0].message, /source "staging"/);
});

test("matching buildnames with an unreadable war on one side warn as unverified", () => {
  const results = versionParityResults(
    versioned("staging", { identity: { buildName: "Xanadu" }, apps: [] }),
    versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.match(instance[0].message, /patch-level parity is unverified/);
});

test("an unreadable buildname on the TARGET side is named in the unverified warn", () => {
  // Mirror of the source-side case: only the target lacks glide.buildname.
  const results = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps: [] }),
    versioned("prod", { identity: { war: "glide-a" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.match(instance[0].message, /unverified/);
  assert.match(instance[0].message, /target "prod"/);
  assert.doesNotMatch(instance[0].message, /source "staging"/);
});

test("both sides lacking glide.buildname pass when glide.war is identical (OPP-1 war fallback)", () => {
  // Some instances genuinely never set glide.buildname; glide.war alone still
  // pins the patch level, so an identical war on both is a legitimate pass.
  const results = versionParityResults(
    versioned("staging", { identity: { war: "glide-a" }, apps: [] }),
    versioned("prod", { identity: { war: "glide-a" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "pass");
  assert.match(instance[0].message, /not set on either instance/);
  assert.match(instance[0].message, /glide\.war/);
  assert.match(instance[0].message, /glide-a/);
});

test("both sides lacking glide.buildname warn when glide.war differs (OPP-1 war fallback)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: { war: "glide-a" }, apps: [] }),
    versioned("prod", { identity: { war: "glide-b" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.match(instance[0].message, /not set on either instance/);
  assert.match(instance[0].message, /patch levels differ/);
  assert.match(instance[0].message, /glide-a/);
  assert.match(instance[0].message, /glide-b/);
});

test("both sides lacking glide.buildname warn as unverified when glide.war is unreadable", () => {
  const results = versionParityResults(
    versioned("staging", { identity: {}, apps: [] }),
    versioned("prod", { identity: { war: "glide-a" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.match(instance[0].message, /not set on either instance/);
  assert.match(instance[0].message, /unverified/);
  assert.match(instance[0].message, /source "staging"/);
});

test("a glide.buildname mismatch still FAILS even when one war is identical (fail beats war fallback)", () => {
  // Guard: the war fallback only applies when buildname is absent on BOTH sides.
  // A present-but-differing buildname must still hard-fail regardless of war.
  const results = versionParityResults(
    versioned("staging", {
      identity: { buildName: "Xanadu", war: "glide-a" },
      apps: [],
    }),
    versioned("prod", {
      identity: { buildName: "Washington", war: "glide-a" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "fail");
});

// --- OPP-1 part (b): missing-reason wording. Statuses never change with the
// reason; only the message follows the sync-time classification, and every
// unknown-reason message stays byte-identical to the pre-(b) wording.

test("a proven-absent buildname says not-set with no ACL hint (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { war: "glide-a", buildNameMissing: "absent" },
      apps: [],
    }),
    versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'glide.buildname is not set on source "staging"; instance-version parity is unverified at the release-family level.',
  );
});

test("a proven-trimmed buildname names the ACL cause and keeps the re-run hint (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps: [] }),
    versioned("prod", {
      identity: { war: "glide-a", buildNameMissing: "trimmed" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'glide.buildname was ACL-hidden at sync time on target "prod"; instance-version parity is unverified — re-run sync with an account that can read sys_properties.',
  );
});

test("an unclassified buildname miss keeps the pre-(b) wording byte-identical (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: { war: "glide-a" }, apps: [] }),
    versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(
    instance[0].message,
    'glide.buildname was unreadable at sync time on source "staging"; instance-version parity is unverified — re-run sync with an account that can read sys_properties.',
  );
});

test("a proven-absent war says not-set with no ACL hint (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { buildName: "Xanadu", warMissing: "absent" },
      apps: [],
    }),
    versioned("prod", {
      identity: { buildName: "Xanadu", war: "glide-a" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'Build names match (Xanadu), but glide.war is not set on source "staging"; patch-level parity is unverified.',
  );
});

test("a proven-trimmed war names the ACL cause and adds the re-run hint (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { buildName: "Xanadu", war: "glide-a" },
      apps: [],
    }),
    versioned("prod", {
      identity: { buildName: "Xanadu", warMissing: "trimmed" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'Build names match (Xanadu), but glide.war was ACL-hidden at sync time on target "prod"; patch-level parity is unverified — re-run sync with an account that can read sys_properties.',
  );
});

test("two unclassified war misses fold into one phrase, byte-identical to pre-(b) (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: { buildName: "Xanadu" }, apps: [] }),
    versioned("prod", { identity: { buildName: "Xanadu" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(
    instance[0].message,
    'Build names match (Xanadu), but glide.war was unreadable at sync time on source "staging" and target "prod"; patch-level parity is unverified.',
  );
});

test("mixed war reasons keep per-side phrases and the hint follows the trimmed side (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { buildName: "Xanadu", warMissing: "absent" },
      apps: [],
    }),
    versioned("prod", {
      identity: { buildName: "Xanadu", warMissing: "trimmed" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'Build names match (Xanadu), but glide.war is not set on source "staging" and glide.war was ACL-hidden at sync time on target "prod"; patch-level parity is unverified — re-run sync with an account that can read sys_properties.',
  );
});

test("war-only fallback: an unclassified miss keeps the pre-(b) wording byte-identical (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: {}, apps: [] }),
    versioned("prod", { identity: { war: "glide-a" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(
    instance[0].message,
    'glide.buildname is not set on either instance and glide.war was unreadable at sync time on source "staging"; instance-version parity is unverified.',
  );
});

test("war-only fallback: a proven-absent war says not-set with no ACL hint (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: { warMissing: "absent" }, apps: [] }),
    versioned("prod", { identity: { war: "glide-a" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'glide.buildname is not set on either instance and glide.war is not set on source "staging"; instance-version parity is unverified.',
  );
});

test("war-only fallback: trimmed misses on both sides fold and add the re-run hint (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: { warMissing: "trimmed" }, apps: [] }),
    versioned("prod", { identity: { warMissing: "trimmed" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'glide.buildname is not set on either instance and glide.war was ACL-hidden at sync time on source "staging" and target "prod"; instance-version parity is unverified — re-run sync with an account that can read sys_properties.',
  );
});

test("a proven-absent buildname on the TARGET side says not-set there (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps: [] }),
    versioned("prod", {
      identity: { war: "glide-a", buildNameMissing: "absent" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'glide.buildname is not set on target "prod"; instance-version parity is unverified at the release-family level.',
  );
});

// The war-only lead claims "not set on either instance" — provably false when
// a side recorded buildNameMissing: "trimmed". A trimmed proof replaces the
// lead with per-side wording in all three variants; absent/unknown sides keep
// the shipped text byte-identical. Statuses never change.

test("war-only fallback: a trimmed buildname replaces the lead in the missing-war warn (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { buildNameMissing: "trimmed" },
      apps: [],
    }),
    versioned("prod", {
      identity: { war: "glide-a", buildNameMissing: "trimmed" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  // The hint rides the buildname trimming even though the war miss is unknown.
  assert.equal(
    instance[0].message,
    'glide.buildname was ACL-hidden at sync time on source "staging" and target "prod" and glide.war was unreadable at sync time on source "staging"; instance-version parity is unverified — re-run sync with an account that can read sys_properties.',
  );
});

test("war-only fallback: a trimmed buildname replaces the lead in the differing-war warn (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { war: "glide-a", buildNameMissing: "trimmed" },
      apps: [],
    }),
    versioned("prod", { identity: { war: "glide-b" }, apps: [] }),
  );
  const { instance } = byCheck(results);
  assert.equal(instance[0].status, "warn");
  assert.equal(
    instance[0].message,
    'glide.buildname was ACL-hidden at sync time on source "staging" and glide.buildname was unreadable at sync time on target "prod"; patch levels differ: source glide.war is "glide-a" while target is "glide-b". Confirm both instances are on the same release before promoting — re-run sync with an account that can read sys_properties.',
  );
});

test("war-only fallback: a trimmed buildname replaces the lead in the matching-war pass (OPP-1b)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: { war: "glide-a", buildNameMissing: "trimmed" },
      apps: [],
    }),
    versioned("prod", {
      identity: { war: "glide-a", buildNameMissing: "trimmed" },
      apps: [],
    }),
  );
  const { instance } = byCheck(results);
  // Still a pass — patch parity IS verified via glide.war — and no hint.
  assert.equal(instance[0].status, "pass");
  assert.equal(
    instance[0].message,
    'glide.buildname was ACL-hidden at sync time on source "staging" and target "prod"; platform patch levels match (verified via glide.war "glide-a").',
  );
});

test("war-only fallback: absent/unknown buildname sides keep the differing-war text byte-identical (OPP-1b)", () => {
  const expected =
    'glide.buildname is not set on either instance; patch levels differ: source glide.war is "glide-a" while target is "glide-b". Confirm both instances are on the same release before promoting.';
  const absent = versionParityResults(
    versioned("staging", {
      identity: { war: "glide-a", buildNameMissing: "absent" },
      apps: [],
    }),
    versioned("prod", {
      identity: { war: "glide-b", buildNameMissing: "absent" },
      apps: [],
    }),
  );
  assert.equal(byCheck(absent).instance[0].status, "warn");
  assert.equal(byCheck(absent).instance[0].message, expected);
  const unknown = versionParityResults(
    versioned("staging", { identity: { war: "glide-a" }, apps: [] }),
    versioned("prod", { identity: { war: "glide-b" }, apps: [] }),
  );
  assert.equal(byCheck(unknown).instance[0].message, expected);
});

test("war-only fallback: absent/unknown buildname sides keep the matching-war pass text byte-identical (OPP-1b)", () => {
  const expected =
    'glide.buildname is not set on either instance; platform patch levels match (verified via glide.war "glide-a").';
  const absent = versionParityResults(
    versioned("staging", {
      identity: { war: "glide-a", buildNameMissing: "absent" },
      apps: [],
    }),
    versioned("prod", {
      identity: { war: "glide-a", buildNameMissing: "absent" },
      apps: [],
    }),
  );
  assert.equal(byCheck(absent).instance[0].status, "pass");
  assert.equal(byCheck(absent).instance[0].message, expected);
  const unknown = versionParityResults(
    versioned("staging", { identity: { war: "glide-a" }, apps: [] }),
    versioned("prod", { identity: { war: "glide-a" }, apps: [] }),
  );
  assert.equal(byCheck(unknown).instance[0].message, expected);
});

test("an app recorded on the source but missing on the target fails (RR-54, ST-10)", () => {
  // The documented contract: a promote that drops an app the source validated
  // blocks (the earlier OPP-5 advisory let it through).
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_acme_app", name: "Acme App", version: "1.2.3" }],
    }),
    versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].status, "fail");
  assert.match(apps[0].message, /blocks the promote/);
  assert.match(apps[0].message, /not installed on target "prod"/);
  assert.match(apps[0].message, /x_acme_app \(Acme App\)/);
});

test("a target version below the source version fails (downgrade)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_acme_app", version: "2.1.0" }],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_acme_app", version: "2.0.5" }],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps[0].status, "fail");
  assert.match(apps[0].message, /lower version/);
  assert.match(apps[0].message, /2\.0\.5/);
  assert.match(apps[0].message, /2\.1\.0/);
});

test("a missing app and a downgrade fail together in one row (RR-54)", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [
        { id: "x_missing", version: "1.0.0" },
        { id: "x_regressed", version: "2.0.0" },
      ],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_regressed", version: "1.5.0" }],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].status, "fail");
  assert.match(apps[0].message, /blocks the promote/);
  assert.match(apps[0].message, /lower version on target "prod": x_regressed/);
  assert.match(apps[0].message, /not installed on target "prod": x_missing/);
});

test("a target version equal or newer than the source passes", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [
        { id: "x_same", version: "1.0.0" },
        { id: "x_newer", version: "1.2" },
      ],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [
        { id: "x_same", version: "1.0.0" },
        // Newer on the target is fine; zero-padding makes 1.2.0 == 1.2 too.
        { id: "x_newer", version: "1.3.0" },
      ],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].status, "pass");
  assert.match(apps[0].message, /All 2 recorded app\(s\)/);
});

test("unparseable versions warn naming the app, never a silent pass", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_weird", version: "Madrid" }],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_weird", version: "1.0.0" }],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].status, "warn");
  assert.match(apps[0].message, /x_weird/);
  assert.match(apps[0].message, /cannot be compared/);
  assert.match(apps[0].message, /unverified/);
});

test("a source version the target cannot confirm warns as unverified", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_acme_app", version: "1.2.3" }],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_acme_app" }],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps[0].status, "warn");
  assert.match(apps[0].message, /x_acme_app/);
  assert.match(apps[0].message, /unknown/);
  assert.match(apps[0].message, /unverified/);
});

test("a versionless source app warns as unverified (RR-54)", () => {
  // The source recorded no version, so the target's version proves nothing.
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_acme_app" }],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_acme_app", version: "9.9.9" }],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps[0].status, "warn");
  assert.match(apps[0].message, /recorded no version — unverified/);
});

test("apps present only on the target are not a finding, just a count", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_shared", version: "1.0.0" }],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [
        { id: "x_shared", version: "1.0.0" },
        { id: "x_extra_one", version: "1.0.0" },
        { id: "x_extra_two", version: "2.0.0" },
      ],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].status, "pass");
  assert.match(apps[0].message, /2 app\(s\) present only on the target/);
});

test("an empty source app list warns: nothing was compared (RR-48)", () => {
  const results = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps: [] }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_whatever", version: "1.0.0" }],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].status, "warn");
  assert.match(apps[0].message, /records zero installed apps/);
});

test("hard failures and advisories are reported as separate app-parity results", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [
        { id: "x_downgrade", version: "2.0.0" },
        { id: "x_unverifiable", version: "1.0.0" },
      ],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [{ id: "x_downgrade", version: "1.0.0" }, { id: "x_unverifiable" }],
    }),
  );
  const { apps } = byCheck(results);
  assert.equal(apps.length, 2);
  const fail = apps.find((r) => r.status === "fail");
  const warn = apps.find((r) => r.status === "warn");
  assert.match(fail.message, /x_downgrade/);
  assert.match(warn.message, /x_unverifiable/);
});

test("long offender lists truncate to three names plus a (+N more) suffix", () => {
  const sourceApps = ["a", "b", "c", "d", "e"].map((s) => ({
    id: `x_${s}`,
    version: "1.0.0",
  }));
  const results = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps: sourceApps }),
    versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
  );
  const { apps } = byCheck(results);
  // Missing-on-target blocks (RR-54); the truncation logic is identical.
  assert.equal(apps[0].status, "fail");
  assert.match(apps[0].message, /5 app\(s\)/);
  assert.match(apps[0].message, /not installed on target/);
  assert.match(apps[0].message, /x_a, x_b, x_c \(\+2 more\)/);
  assert.doesNotMatch(apps[0].message, /x_d/);
});

test("versionParityResults always emits at least one result per dimension", () => {
  // Clean pass on both dimensions still yields positive gate evidence — the
  // deliberate contrast with stalenessResults, which is silent when fresh.
  const apps = [{ id: "x_acme", version: "1.0.0" }];
  const clean = versionParityResults(
    versioned("staging", { identity: FULL_IDENTITY, apps }),
    versioned("prod", { identity: FULL_IDENTITY, apps }),
  );
  assert.equal(clean.length, 2);
  assert.deepEqual(
    clean.map((r) => r.status),
    ["pass", "pass"],
  );
});

// --- promotionOrderResult ---------------------------------------------------

/** A registry with a `dev → staging → test → prod` chain plus a fan-in dev. */
function pipelineRegistry() {
  const url = "https://x.service-now.com";
  return {
    version: 1,
    instances: {
      dev: { url, promotesTo: "staging" },
      hotfix: { url, promotesTo: "staging" },
      staging: { url, promotesTo: "test" },
      test: { url, promotesTo: "prod" },
      prod: { url, promotesTo: null },
      sandbox: { url },
    },
  };
}

test("promotionOrderResult passes a declared next-stage promote", () => {
  const r = promotionOrderResult(pipelineRegistry(), "staging", "test");
  assert.equal(r.name, PROMOTION_ORDER_CHECK);
  assert.equal(r.name, "promotion-order");
  assert.equal(r.status, "pass");
  assert.match(r.message, /"staging" → "test" is a declared promotion step/);
});

test("promotionOrderResult fails a promote that skips stages, naming each one", () => {
  const r = promotionOrderResult(pipelineRegistry(), "dev", "prod");
  assert.equal(r.status, "fail");
  assert.match(r.message, /skips "staging", "test"/);
  assert.match(r.message, /dev → staging → test → prod/);
  assert.match(
    r.message,
    /drift dev staging, drift staging test, drift test prod/,
  );
  assert.match(r.message, /--allow-stage-skip/);
});

test("promotionOrderResult downgrades a skip to warn under allowStageSkip", () => {
  const r = promotionOrderResult(pipelineRegistry(), "staging", "prod", {
    allowStageSkip: true,
  });
  assert.equal(r.status, "warn");
  assert.match(r.message, /skips "test" \(allowed by --allow-stage-skip\)/);
});

test("promotionOrderResult fails a reverse promote even under allowStageSkip", () => {
  for (const allowStageSkip of [false, true]) {
    const r = promotionOrderResult(pipelineRegistry(), "prod", "staging", {
      allowStageSkip,
    });
    assert.equal(r.status, "fail");
    assert.match(r.message, /runs against the declared pipeline/);
    assert.match(r.message, /gate "staging" → "prod"/);
  }
});

test("promotionOrderResult fails a pair on no shared chain", () => {
  // Two fan-in siblings: neither is downstream of the other.
  const siblings = promotionOrderResult(pipelineRegistry(), "dev", "hotfix", {
    allowStageSkip: true,
  });
  assert.equal(siblings.status, "fail");
  assert.match(siblings.message, /is not a declared promotion/);
  // An instance outside the pipeline entirely.
  const loose = promotionOrderResult(pipelineRegistry(), "sandbox", "prod");
  assert.equal(loose.status, "fail");
});

test("promotionOrderResult warns (unverified) without a registry", () => {
  const r = promotionOrderResult(undefined, "staging", "prod");
  assert.equal(r.status, "warn");
  assert.match(r.message, /not verified: no instance registry was found/);
});

test("promotionOrderResult fails when an instance is undeclared (RR-54, ST-24)", () => {
  const one = promotionOrderResult(pipelineRegistry(), "staging", "qa");
  assert.equal(one.status, "fail");
  assert.match(one.message, /"qa" is not declared in the instance registry/);
  const both = promotionOrderResult(pipelineRegistry(), "uat", "qa");
  assert.equal(both.status, "fail");
  assert.match(both.message, /"uat" and "qa" are not declared/);
  // A name that only exists on Object.prototype is not an instance.
  const proto = promotionOrderResult(pipelineRegistry(), "staging", "toString");
  assert.equal(proto.status, "fail");
});

test("promotionOrderResult warns (unverified) when no promotesTo is declared", () => {
  const url = "https://x.service-now.com";
  const r = promotionOrderResult(
    {
      version: 1,
      instances: { staging: { url }, prod: { url, promotesTo: null } },
    },
    "staging",
    "prod",
  );
  assert.equal(r.status, "warn");
  assert.match(r.message, /declares no promotesTo pipeline/);
});

// --- findings (F-R-5) -----------------------------------------------------------

const ID_FORMAT = /^f1:[0-9a-f]{16}$/;

test("staleness rows carry one instance finding keyed by condition and role", () => {
  const now = Date.parse("2026-10-29T00:00:00Z");
  const old = (instance) => ({
    instance,
    syncedAt: "2026-01-01T00:00:00Z",
    tests: [],
    suites: [],
  });
  const refs = [
    { role: "source", manifest: old("staging") },
    { role: "target", manifest: old("prod") },
  ];
  const warn = stalenessResults(refs, { now });
  assert.deepEqual(
    warn.map((r) => [r.findings.length, r.findings[0].kind]),
    [
      [1, "stale:source"],
      [1, "stale:target"],
    ],
  );
  for (const r of warn) {
    assert.equal(r.findings[0].location.logicalId, "instance");
    assert.match(r.findings[0].id, ID_FORMAT);
    assert.equal(r.findings[0].message, r.message);
  }
  assert.notEqual(warn[0].findings[0].id, warn[1].findings[0].id);
  // The id does not move with the age in the message.
  const later = stalenessResults(refs, { now: now + 86_400_000 });
  assert.notEqual(later[0].message, warn[0].message);
  assert.equal(later[0].findings[0].id, warn[0].findings[0].id);

  const failed = stalenessResults(refs, { now, maxAgeMs: 1000 });
  assert.equal(failed[0].findings[0].kind, "max-age-exceeded:source");
  const unsynced = stalenessResults(
    [{ role: "target", manifest: { instance: "prod", tests: [], suites: [] } }],
    { now, maxAgeMs: 1000 },
  );
  assert.equal(unsynced[0].findings[0].kind, "no-synced-at:target");
});

test("non-pass instance-version rows carry one instance finding; pass rows none", () => {
  const apps = [];
  const parity = (src, tgt) =>
    byCheck(
      versionParityResults(
        versioned("staging", { identity: src, apps }),
        versioned("prod", { identity: tgt, apps }),
      ),
    ).instance[0];
  const mismatch = parity(FULL_IDENTITY, {
    ...FULL_IDENTITY,
    buildName: "Yokohama",
  });
  assert.equal(mismatch.status, "fail");
  assert.equal(mismatch.findings.length, 1);
  assert.equal(mismatch.findings[0].kind, "build-mismatch");
  assert.equal(mismatch.findings[0].location.logicalId, "instance");
  assert.match(mismatch.findings[0].id, ID_FORMAT);

  const patch = parity(FULL_IDENTITY, { ...FULL_IDENTITY, war: "other" });
  assert.equal(patch.findings[0].kind, "patch-mismatch");
  const unverified = parity(FULL_IDENTITY, { buildName: "Xanadu" });
  assert.equal(unverified.findings[0].kind, "unverified");
  const warOnly = parity({ war: "a" }, { war: "b" });
  assert.equal(warOnly.findings[0].kind, "patch-mismatch");
  const noCapture = byCheck(
    versionParityResults(versioned("staging"), versioned("prod")),
  );
  assert.equal(noCapture.instance[0].findings[0].kind, "no-capture");
  // The predates-capture app row has no per-app identity: implicit row finding.
  assert.equal("findings" in noCapture.apps[0], false);

  assert.equal("findings" in parity(FULL_IDENTITY, FULL_IDENTITY), false);
  assert.equal("findings" in parity({ war: "a" }, { war: "a" }), false);
});

test("app-version rows carry one app:<scope> finding per missing, downgraded or unverified app", () => {
  const results = versionParityResults(
    versioned("staging", {
      identity: FULL_IDENTITY,
      apps: [
        { id: "x_b", name: "B", version: "2.0.0" },
        { id: "x_a", version: "1.0.0" },
        { id: "x_c", version: "1.0.0" },
        { id: "x_d", version: "1.0.0" },
        { id: "x_e", version: "1.0.0" },
      ],
    }),
    versioned("prod", {
      identity: FULL_IDENTITY,
      apps: [
        { id: "x_b", version: "1.9.0" },
        { id: "x_c" },
        { id: "x_d", version: "1.0.x" },
        { id: "x_e", version: "1.0.0" },
      ],
    }),
  );
  const { apps } = byCheck(results);
  const fail = apps.find((r) => r.status === "fail");
  const warn = apps.find((r) => r.status === "warn");
  assert.deepEqual(
    fail.findings.map((f) => [f.kind, f.location.logicalId, f.status]),
    [
      ["downgraded", "app:x_b", "fail"],
      ["missing-on-target", "app:x_a", "fail"],
    ],
  );
  assert.deepEqual(
    warn.findings.map((f) => [f.kind, f.location.logicalId, f.status]),
    [
      ["unverified", "app:x_c", "warn"],
      ["unverified", "app:x_d", "warn"],
    ],
  );
  for (const f of [...fail.findings, ...warn.findings]) {
    assert.match(f.id, ID_FORMAT);
  }
  assert.match(fail.findings[1].message, /x_a is recorded on source "staging"/);
});

test("app-version finding ids are stable across manifest reordering", () => {
  const src = [
    { id: "x_a", version: "2.0.0" },
    { id: "x_b", version: "1.0.0" },
    { id: "x_m", version: "1.0.0" },
  ];
  const tgt = [
    { id: "x_a", version: "1.0.0" },
    { id: "x_b", version: "0.5.0" },
  ];
  const ids = (s, t) =>
    byCheck(
      versionParityResults(
        versioned("staging", { identity: FULL_IDENTITY, apps: s }),
        versioned("prod", { identity: FULL_IDENTITY, apps: t }),
      ),
    )
      .apps.flatMap((r) => r.findings.map((f) => f.id))
      .sort();
  assert.deepEqual(ids(src, tgt), ids([...src].reverse(), [...tgt].reverse()));
  assert.equal(ids(src, tgt).length, 3);
});

test("passing app-version rows carry no findings", () => {
  const apps = [{ id: "x_a", version: "1.0.0" }];
  const { apps: rows } = byCheck(
    versionParityResults(
      versioned("staging", { identity: FULL_IDENTITY, apps }),
      versioned("prod", { identity: FULL_IDENTITY, apps }),
    ),
  );
  assert.equal(rows[0].status, "pass");
  assert.equal("findings" in rows[0], false);
});

test("more than 500 missing apps are capped and counted", () => {
  const apps = Array.from({ length: 502 }, (_, i) => ({ id: `x_${i}` }));
  const { apps: rows } = byCheck(
    versionParityResults(
      versioned("staging", { identity: FULL_IDENTITY, apps }),
      versioned("prod", { identity: FULL_IDENTITY, apps: [] }),
    ),
  );
  assert.equal(rows[0].findings.length, 500);
  assert.equal(rows[0].findingsTruncated, 2);
});
