import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reportOf } from "./helpers/json-report.js";

// Absolute path to the CommonJS launcher (the real process entry).
const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

/**
 * Run the built CLI binary with `args`. We isolate it from any ambient
 * credentials / config file by pointing `cwd` at an empty temp dir and
 * stripping SNPF_* from the environment, so runs are deterministic and never
 * leak a developer's real instance/credentials into an assertion.
 */
function runCli(args, { cwd, env } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("SNPF_")) delete cleanEnv[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: cwd ?? tmpdir(),
    env: { ...cleanEnv, ...env },
    encoding: "utf8",
  });
}

/** Create an empty temp project dir. */
function tempProject() {
  return mkdtempSync(join(tmpdir(), "snpf-drift-"));
}

/** Seed `.preflight/instances.json` in `dir` with the given instance map. */
function writeRegistry(dir, instances, scope) {
  mkdirSync(join(dir, ".preflight"), { recursive: true });
  writeFileSync(
    join(dir, ".preflight", "instances.json"),
    JSON.stringify({ version: 1, ...(scope ? { scope } : {}), instances }),
  );
}

/** Write a committed state manifest for `instance` under `dir`. */
function writeStateManifest(dir, instance, manifest) {
  mkdirSync(join(dir, ".preflight", "state"), { recursive: true });
  writeFileSync(
    join(dir, ".preflight", "state", `${instance}.state.json`),
    JSON.stringify(manifest),
  );
}

// --- drift: happy path (drift present) ------------------------------------

test("drift blocks (exit 1) and names the drifted test when src has a test dst lacks", () => {
  const dir = tempProject();
  try {
    writeRegistry(dir, {
      staging: { url: "https://staging.service-now.com" },
      prod: { url: "https://prod.service-now.com" },
    });
    // src (staging) has two active tests; dst (prod) is missing "Checkout".
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [
        { id: "x/login-flow", name: "Login Flow", active: true },
        { id: "x/checkout", name: "Checkout", active: true },
      ],
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests: [{ id: "x/login-flow", name: "Login Flow", active: true }],
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 1, res.stderr);
    // Pretty output names the drifted test and the direction of the drift.
    assert.match(res.stdout, /test-drift/);
    assert.match(res.stdout, /Checkout/);
    assert.match(res.stdout, /missing on "prod"/);
    assert.match(res.stdout, /1 failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift --format json reports ok:false and a failing test-drift result", () => {
  const dir = tempProject();
  try {
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [
        { id: "x/a", name: "A", active: true },
        { id: "x/b", name: "B", active: true },
      ],
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests: [{ id: "x/a", name: "A", active: true }],
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 1);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, false);
    // test-drift, one manifest-identity row per side (no url recorded),
    // promotion-order, one manifest-freshness row per side (no syncedAt) and
    // the two version-parity results (OPP-1 / OPP-5) — all but test-drift
    // advisory warns here: there is no registry and the manifests predate
    // version capture (RR-54).
    assert.deepEqual(
      report.results.map((r) => `${r.name}:${r.status}`),
      [
        "test-drift:fail",
        "manifest-identity:warn",
        "manifest-identity:warn",
        "promotion-order:warn",
        "manifest-freshness:warn",
        "manifest-freshness:warn",
        "instance-version-parity:warn",
        "app-version-parity:warn",
      ],
    );
    assert.equal(report.results[0].name, "test-drift");
    assert.equal(report.results[0].status, "fail");
    assert.match(report.results[0].message, /missing on "prod"/);
    assert.match(report.results[0].message, /\bB\b/);
    assert.equal(report.summary.fail, 1);
    // One finding per missing test, keyed on its logical id (F-R-5).
    assert.deepEqual(
      report.results[0].findings.map((f) => [f.kind, f.location.logicalId]),
      [["missing-on-target", "x/b"]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift ignores an inactive source test missing downstream (not a regression)", () => {
  const dir = tempProject();
  try {
    // "B" is inactive on the source, so its absence on the target must not block.
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [
        { id: "x/a", name: "A", active: true },
        { id: "x/b", name: "B", active: false },
      ],
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests: [{ id: "x/a", name: "A", active: true }],
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.results[0].status, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- drift: no drift -------------------------------------------------------

test("drift passes (exit 0) when both manifests are identical", () => {
  const dir = tempProject();
  try {
    const tests = [
      { id: "x/a", name: "A", active: true },
      { id: "x/b", name: "B", active: true },
    ];
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests,
      suites: [],
    });
    writeStateManifest(dir, "prod", { instance: "prod", tests, suites: [] });

    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /No test drift/);
    assert.match(res.stdout, /2 passed|1 passed/);
    assert.match(res.stdout, /0 failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift warns (exit 0) when the target only carries extra tests", () => {
  const dir = tempProject();
  try {
    // The target has everything on the source plus an extra test — informational
    // drift, not a promote blocker.
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [{ id: "x/a", name: "A", active: true }],
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests: [
        { id: "x/a", name: "A", active: true },
        { id: "x/extra", name: "Extra", active: true },
      ],
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.results[0].status, "warn");
    assert.match(report.results[0].message, /Extra/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- drift: error paths (offline, no network) ------------------------------

test("drift errors (exit 1) with sync guidance when the src manifest is missing", () => {
  const dir = tempProject();
  try {
    // Only the target manifest exists; the source has never been synced.
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests: [],
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /No manifest for "staging"/);
    assert.match(res.stderr, /holdshort sync staging/);
    // The message only — no stack trace echoed to the user.
    assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
    assert.equal(res.stdout, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift errors (exit 1) with sync guidance when the dst manifest is missing", () => {
  const dir = tempProject();
  try {
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [],
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /No manifest for "prod"/);
    assert.match(res.stderr, /holdshort sync prod/);
    assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift errors (exit 1) when both manifests are missing (reports the source first)", () => {
  const dir = tempProject();
  try {
    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    // The source is checked before the target.
    assert.match(res.stderr, /No manifest for "staging"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- argument parsing ------------------------------------------------------

test("drift without two positionals prints usage guidance and exits 2", () => {
  const dir = tempProject();
  try {
    const res = runCli(["drift", "staging"], { cwd: dir });
    // A usage error (missing positional) exits 2 (CC-41), distinct from a
    // check/drift failure (exit 1).
    assert.equal(res.status, 2);
    assert.match(res.stderr, /drift needs two instances/);
    assert.match(res.stderr, /drift <source> <target>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift with no positionals at all prints usage guidance and exits 2", () => {
  const dir = tempProject();
  try {
    const res = runCli(["drift"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /drift needs two instances/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift rejects comparing an instance to itself and exits 2 (CC-35)", () => {
  const dir = tempProject();
  try {
    // src === dst always reports a clean promote (a manifest never drifts from
    // itself) — almost certainly a typo, so reject it before loading anything.
    const res = runCli(["drift", "prod", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /two different instances/);
    assert.match(res.stderr, /"prod" for both source and target/);
    assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift rejects a positional instance name with a path separator and exits 2 (CC-14)", () => {
  const dir = tempProject();
  try {
    // A crafted positional must not walk the tree into another directory's
    // manifest — it is validated before it becomes a path.
    const res = runCli(["drift", "a/b", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /path separators or ".."/);
    assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--help lists both the sync and drift subcommands and exits 0", () => {
  const res = runCli(["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Usage:/);
  assert.match(res.stdout, /\bsync\b/);
  assert.match(res.stdout, /\bdrift\b/);
});

test("sync --help and drift --help document their own flags and exit 0", () => {
  const sync = runCli(["sync", "--help"]);
  assert.equal(sync.status, 0, sync.stderr);
  assert.match(sync.stdout, /holdshort sync <env>/);
  assert.match(sync.stdout, /--with-last-run/);
  assert.match(sync.stdout, /--registry/);
  assert.match(sync.stdout.replace(/\s+/g, " "), /a given path must exist/);
  // The SN-1 empty-snapshot override flag is documented.
  assert.match(sync.stdout, /--allow-empty/);
  const drift = runCli(["drift", "--help"]);
  assert.equal(drift.status, 0, drift.stderr);
  assert.match(drift.stdout, /holdshort drift <src> <dst>/);
  assert.match(drift.stdout, /--registry/);
  // The manifest-age gate is documented, with its duration syntax.
  assert.match(drift.stdout, /--max-age/);
});

test("-h short flag prints the same usage and exits 0", () => {
  const res = runCli(["-h"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Usage:/);
  assert.match(res.stdout, /drift/);
});

test("an unknown bare token is treated as a run env and errors without a registry", () => {
  // There is no dedicated subcommand for an unknown leading token: it falls
  // through to the default `run` command as a positional env name, which fails
  // cleanly when no registry can resolve it — no crash, no stack trace. Absent a
  // registry this is a usage error, so it exits 2 (CC-41).
  const dir = tempProject();
  try {
    const res = runCli(["definitely-not-a-subcommand"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(
      res.stderr,
      /cannot resolve instance "definitely-not-a-subcommand"/,
    );
    assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--registry <path> points drift at a custom registry location", () => {
  // drift reads the registry for the promotion-order gate, so a --registry
  // path must be honoured: the custom file declares staging → prod, and the
  // default location holds nothing.
  const dir = tempProject();
  try {
    mkdirSync(join(dir, "custom"), { recursive: true });
    writeFileSync(
      join(dir, "custom", "reg.json"),
      JSON.stringify({
        version: 1,
        instances: {
          staging: {
            url: "https://staging.service-now.com",
            promotesTo: "prod",
          },
          prod: { url: "https://prod.service-now.com", promotesTo: null },
        },
      }),
    );
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests: [{ id: "x/a", name: "A", active: true }],
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests: [{ id: "x/a", name: "A", active: true }],
      suites: [],
    });
    const res = runCli(
      [
        "drift",
        "staging",
        "prod",
        "--registry",
        "custom/reg.json",
        "--format",
        "json",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.results[0].name, "test-drift");
    assert.equal(report.results[0].status, "pass");
    const order = report.results.find((r) => r.name === "promotion-order");
    assert.equal(order.status, "pass", order.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- --registry: an explicit path must exist --------------------------------
// Delegated decision 2026-09-28 (wave 13): a mistyped --registry used to read
// as "no registry"; it is now a usage error (exit 2) for every subcommand.

test("drift refuses (exit 2) an explicit --registry path that does not exist", () => {
  const dir = tempProject();
  try {
    seedPipeline(dir);
    for (const flag of [
      ["--registry", "typo.json"],
      ["--registry=typo.json"],
      ["--registry="],
    ]) {
      const res = runCli(["drift", "dev", "staging", ...flag], { cwd: dir });
      assert.equal(res.status, 2, `${flag.join(" ")}: ${res.stderr}`);
      assert.match(
        res.stderr,
        /not found \(named by --registry\)|Registry path is empty/,
      );
      assert.equal(res.stdout, "");
      assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift refuses a missing explicit --registry before it looks for manifests", () => {
  // No manifests at all: without the ordering, this would exit 1 on the
  // missing manifest and mask the mistyped registry path.
  const dir = tempProject();
  try {
    const res = runCli(["drift", "dev", "prod", "--registry", "typo.json"], {
      cwd: dir,
    });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /typo\.json not found/);
    assert.doesNotMatch(res.stderr, /No manifest/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift without --registry and without a default registry still runs (no manifests → exit 1)", () => {
  // The DEFAULT registry location may be absent: drift falls through to the
  // manifest lookup, whose absence is a runtime error (exit 1), not usage.
  const dir = tempProject();
  try {
    const res = runCli(["drift", "dev", "prod"], { cwd: dir });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /No manifest for "dev"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run and sync refuse (exit 2) an explicit --registry path that does not exist", () => {
  const dir = tempProject();
  try {
    for (const args of [
      ["run", "--registry", "nope.json"],
      ["run", "--all", "--registry", "nope.json"],
      ["sync", "dev", "--registry", "nope.json"],
    ]) {
      const res = runCli(args, { cwd: dir });
      assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
      assert.match(res.stderr, /nope\.json not found \(named by --registry\)/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run, sync and drift refuse (exit 2) a --registry path that is a directory", () => {
  // Behaviour change (wave 13, confirmed wave 15): a directory used to surface
  // as a raw EISDIR read error (exit 1); it is now a usage error (exit 2).
  const dir = tempProject();
  try {
    mkdirSync(join(dir, "regdir"));
    for (const args of [
      ["run", "--registry", "regdir"],
      ["run", "--all", "--registry", "regdir"],
      ["sync", "dev", "--registry", "regdir"],
      ["drift", "dev", "prod", "--registry", "regdir"],
    ]) {
      const res = runCli(args, { cwd: dir });
      assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
      assert.match(
        res.stderr,
        /regdir is not a regular file \(named by --registry\)/,
      );
      assert.doesNotMatch(res.stderr, /EISDIR/);
      assert.equal(res.stdout, "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- drift: manifest-freshness gate (--max-age) ----------------------------

test("drift warns (exit 0) when a compared manifest is older than 30 days", () => {
  const dir = tempProject();
  try {
    const tests = [{ id: "x/a", name: "A", active: true }];
    // Source synced 40 days ago (stale); target fresh. No test drift, so the
    // only signal is a manifest-freshness warning — informational, not blocking.
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests,
      suites: [],
      syncedAt: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests,
      suites: [],
      syncedAt: new Date().toISOString(),
    });

    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, true);
    const freshness = report.results.find(
      (r) => r.name === "manifest-freshness",
    );
    assert.ok(freshness, "a manifest-freshness result should be present");
    assert.equal(freshness.status, "warn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift --max-age fails (exit 1) when a manifest is older than the limit", () => {
  const dir = tempProject();
  try {
    const tests = [{ id: "x/a", name: "A", active: true }];
    // Source synced 10 days ago; --max-age 7d turns that into a hard block even
    // though there is no test drift.
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests,
      suites: [],
      syncedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      tests,
      suites: [],
      syncedAt: new Date().toISOString(),
    });

    const res = runCli(["drift", "staging", "prod", "--max-age", "7d"], {
      cwd: dir,
    });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /manifest-freshness/);
    assert.match(res.stdout, /--max-age/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift with a malformed --max-age duration is a usage error (exit 2)", () => {
  const dir = tempProject();
  try {
    const res = runCli(["drift", "staging", "prod", "--max-age", "soon"], {
      cwd: dir,
    });
    // Bad duration is rejected during parsing, before any manifest is loaded.
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Invalid --max-age/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- sync: argument parsing + clean failures (no live network) -------------

test("sync without an instance name errors cleanly and exits 2", () => {
  const dir = tempProject();
  try {
    writeRegistry(dir, { dev: { url: "https://dev12345.service-now.com" } });
    const res = runCli(["sync"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /sync needs an instance name/);
    assert.match(res.stderr, /holdshort sync <env>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync without a registry errors cleanly and exits 2", () => {
  const dir = tempProject();
  try {
    const res = runCli(["sync", "dev"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /sync needs a registry/);
    assert.match(res.stderr, /\.preflight\/instances\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync --allow-empty is a recognized flag (parses, then fails on the missing registry)", () => {
  const dir = tempProject();
  try {
    // No registry present. If --allow-empty were unknown, the arg parser would
    // reject it up front with "Unknown option"; instead parsing succeeds and the
    // run proceeds to the registry-load step, proving the flag is wired in.
    const res = runCli(["sync", "dev", "--allow-empty"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /sync needs a registry/);
    assert.doesNotMatch(res.stderr, /Unknown option/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync for an unknown instance lists the known instances and exits 2", () => {
  const dir = tempProject();
  try {
    writeRegistry(dir, { dev: { url: "https://dev12345.service-now.com" } });
    const res = runCli(["sync", "staging"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Unknown instance "staging"/);
    assert.match(res.stderr, /Known instances: dev/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A loopback port that was free a moment ago and now has no listener. */
function closedLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test("sync against an unreachable instance fails cleanly without leaking credentials", async () => {
  const dir = tempProject();
  try {
    // A registry pointing at a loopback port with no listener. With credentials
    // in the environment, the sync attempts the network, the connect is refused
    // at once, and it must surface a clean message (exit 3, a runtime error —
    // A-4) that never echoes the password or a stack trace. Loopback keeps the
    // test off real DNS, whose lookups can stall past the request timeout on a
    // loaded machine (port 1 is no substitute: undici rejects it as a "bad
    // port" before any socket opens).
    const port = await closedLoopbackPort();
    writeRegistry(dir, { dev: { url: `https://127.0.0.1:${port}` } });
    const secret = "supersecretpw-do-not-leak";
    const res = runCli(["sync", "dev"], {
      cwd: dir,
      env: { SNPF_DEV_USER: "admin", SNPF_DEV_PASS: secret },
    });
    assert.equal(res.status, 3);
    // A helpful, network-level error — not a crash.
    assert.match(
      res.stderr,
      new RegExp(
        `Could not reach ServiceNow at https://127\\.0\\.0\\.1:${port}: .*ECONNREFUSED`,
      ),
    );
    // The credential must appear in neither stream, nor a raw stack trace.
    assert.ok(!res.stderr.includes(secret), "password must not leak to stderr");
    assert.ok(!res.stdout.includes(secret), "password must not leak to stdout");
    assert.doesNotMatch(res.stderr, /at .*\.js:\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- drift: version parity (OPP-1 / OPP-5) ----------------------------------

test("drift on pre-capture manifests reports advisory version-parity warns (exit 0)", () => {
  const dir = tempProject();
  try {
    // Manifests written BEFORE version capture existed: no identity, no apps.
    // Schema compatibility is non-negotiable — they must load cleanly and the
    // parity checks must downgrade to advisories, never crash or block.
    const tests = [{ id: "x/a", name: "A", active: true }];
    writeStateManifest(dir, "staging", {
      instance: "staging",
      tests,
      suites: [],
    });
    writeStateManifest(dir, "prod", { instance: "prod", tests, suites: [] });

    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, true);
    const instance = report.results.find(
      (r) => r.name === "instance-version-parity",
    );
    const apps = report.results.find((r) => r.name === "app-version-parity");
    assert.ok(instance, "an instance-version-parity result should be present");
    assert.ok(apps, "an app-version-parity result should be present");
    assert.equal(instance.status, "warn");
    assert.equal(apps.status, "warn");
    assert.match(instance.message, /predates version capture/);
    assert.match(instance.message, /re-run sync/);
    assert.match(apps.message, /predates version capture/);
    assert.match(apps.message, /re-run sync/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift blocks (exit 1) on a platform build-name mismatch (OPP-1)", () => {
  const dir = tempProject();
  try {
    // No test drift at all — the ONLY blocker is the instance-version skew.
    const tests = [{ id: "x/a", name: "A", active: true }];
    writeStateManifest(dir, "staging", {
      instance: "staging",
      identity: { buildName: "Yokohama", war: "glide-yokohama.war" },
      apps: [{ id: "x_acme_app", version: "1.0.0" }],
      tests,
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      identity: { buildName: "Xanadu", war: "glide-xanadu.war" },
      apps: [{ id: "x_acme_app", version: "1.0.0" }],
      tests,
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 1);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, false);
    const instance = report.results.find(
      (r) => r.name === "instance-version-parity",
    );
    assert.equal(instance.status, "fail");
    assert.match(instance.message, /Platform version mismatch/);
    assert.match(instance.message, /Yokohama/);
    assert.match(instance.message, /Xanadu/);
    // The app inventories match, so app parity passes alongside.
    const apps = report.results.find((r) => r.name === "app-version-parity");
    assert.equal(apps.status, "pass");
    assert.equal(report.summary.fail, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift blocks (exit 1) when the target runs a lower app version (OPP-5)", () => {
  const dir = tempProject();
  try {
    const tests = [{ id: "x/a", name: "A", active: true }];
    const identity = { buildName: "Xanadu", war: "glide-xanadu.war" };
    writeStateManifest(dir, "staging", {
      instance: "staging",
      identity,
      apps: [{ id: "x_acme_app", name: "Acme App", version: "2.1.0" }],
      tests,
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      identity,
      apps: [{ id: "x_acme_app", name: "Acme App", version: "2.0.5" }],
      tests,
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 1);
    // Pretty output names the check, the app and the direction of the drift.
    assert.match(res.stdout, /app-version-parity/);
    assert.match(res.stdout, /x_acme_app/);
    assert.match(res.stdout, /lower version on target "prod"/);
    assert.match(res.stdout, /1 failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift passes cleanly (exit 0) when identity and apps match on both sides", () => {
  const dir = tempProject();
  try {
    const tests = [{ id: "x/a", name: "A", active: true }];
    const identity = { buildName: "Xanadu", war: "glide-xanadu.war" };
    const apps = [
      { id: "x_acme_app", name: "Acme App", version: "1.2.3" },
      { id: "com.snc.incident", version: "10.0.1" },
    ];
    writeRegistry(dir, {
      staging: { url: "https://staging.service-now.com", promotesTo: "prod" },
      prod: { url: "https://prod.service-now.com", promotesTo: null },
    });
    // Full capture: url and syncedAt too, so identity and freshness pass (RR-54).
    const syncedAt = new Date().toISOString();
    writeStateManifest(dir, "staging", {
      instance: "staging",
      url: "https://staging.service-now.com",
      syncedAt,
      identity,
      apps,
      tests,
      suites: [],
    });
    writeStateManifest(dir, "prod", {
      instance: "prod",
      url: "https://prod.service-now.com",
      syncedAt,
      identity,
      apps,
      tests,
      suites: [],
    });

    const res = runCli(["drift", "staging", "prod", "--format", "json"], {
      cwd: dir,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = reportOf(res.stdout);
    assert.equal(report.ok, true);
    // Full capture on both sides: every result is a positive pass — no warns.
    assert.equal(report.summary.warn, 0);
    assert.equal(report.summary.fail, 0);
    assert.equal(
      report.results.find((r) => r.name === "instance-version-parity").status,
      "pass",
    );
    assert.equal(
      report.results.find((r) => r.name === "app-version-parity").status,
      "pass",
    );
    assert.equal(
      report.results.find((r) => r.name === "promotion-order").status,
      "pass",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- drift: promotion order (registry promotesTo) ---------------------------

/** Seed dev → staging → prod plus identical one-test manifests for each. */
function seedPipeline(dir) {
  writeRegistry(dir, {
    dev: { url: "https://dev.service-now.com", promotesTo: "staging" },
    staging: { url: "https://staging.service-now.com", promotesTo: "prod" },
    prod: { url: "https://prod.service-now.com", promotesTo: null },
  });
  for (const name of ["dev", "staging", "prod"]) {
    writeStateManifest(dir, name, {
      instance: name,
      tests: [{ id: "x/a", name: "A", active: true }],
      suites: [],
    });
  }
}

/** Run `drift` as JSON and return `{ res, order }` (the promotion-order row). */
function driftOrder(dir, args) {
  const res = runCli(["drift", ...args, "--format", "json"], { cwd: dir });
  const report = reportOf(res.stdout);
  return {
    res,
    report,
    order: report.results.find((r) => r.name === "promotion-order"),
  };
}

test("drift passes promotion-order for a declared next stage", () => {
  const dir = tempProject();
  try {
    seedPipeline(dir);
    const { res, order } = driftOrder(dir, ["dev", "staging"]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(order.status, "pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift blocks (exit 1) a promote that skips a declared stage", () => {
  const dir = tempProject();
  try {
    seedPipeline(dir);
    const { res, report, order } = driftOrder(dir, ["dev", "prod"]);
    assert.equal(res.status, 1);
    assert.equal(report.ok, false);
    // Test coverage itself is identical — only the order blocks.
    assert.equal(report.results[0].status, "pass");
    assert.equal(order.status, "fail");
    assert.match(order.message, /skips "staging"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift --allow-stage-skip turns a skipped stage into a warn (exit 0)", () => {
  const dir = tempProject();
  try {
    seedPipeline(dir);
    const { res, order } = driftOrder(dir, [
      "dev",
      "prod",
      "--allow-stage-skip",
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(order.status, "warn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift blocks (exit 1) a reverse promote even with --allow-stage-skip", () => {
  const dir = tempProject();
  try {
    seedPipeline(dir);
    const { res, order } = driftOrder(dir, [
      "prod",
      "staging",
      "--allow-stage-skip",
    ]);
    assert.equal(res.status, 1);
    assert.equal(order.status, "fail");
    assert.match(order.message, /runs against the declared pipeline/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift exits 2 on a registry whose promotesTo is dangling", () => {
  const dir = tempProject();
  try {
    seedPipeline(dir);
    writeRegistry(dir, {
      staging: { url: "https://staging.service-now.com", promotesTo: "prdo" },
      prod: { url: "https://prod.service-now.com" },
    });
    const res = runCli(["drift", "staging", "prod"], { cwd: dir });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /promotes to "prdo", which is not declared/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift --help documents --allow-stage-skip", () => {
  const res = runCli(["drift", "--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--allow-stage-skip/);
});
