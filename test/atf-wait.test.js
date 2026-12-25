// `options.atfWait`: how long `atf-run` waits for each suite. The wait
// travels with the `cicd.runTestSuite` call (no client state), is checked by
// the options schema and by the check itself, and stays inside the run's
// other limits: `--timeout`, `--run-timeout` and `--max-requests`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLOCK,
  createSnClient,
  REQUEST_BUDGET,
  SnBudgetError,
  TRANSPORT_WRAP,
  withSignal,
} from "../build/http/client.js";
import { RequestBudget } from "../build/http/budget.js";
import { atfRun, ATF_WAIT } from "../build/checks/atf-run.js";
import { createFakeSnClient } from "../build/http/fake.js";
import { parse } from "../build/options/dsl.js";
import { runPreflight } from "../build/index.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const INSTANCE = "https://dev12345.service-now.com";
const RUNNING = {
  result: {
    status: 1,
    links: { progress: { id: "p1", url: "/api/sn_cicd/progress/p1" } },
  },
};

/** A clock that records its sleeps; `hang` leaves them to an abort. */
function fakeClock({ hang = false } = {}) {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const sleeps = [];
  return {
    sleeps,
    now: () => now,
    sleep(ms, signal) {
      sleeps.push(ms);
      if (!hang) {
        now += ms;
        return Promise.resolve();
      }
      return new Promise((_, reject) => {
        const onAbort = () => reject(new Error("aborted"));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

/** A real client whose every suite keeps running; `seen` logs the requests. */
function neverSettling(extra = {}) {
  const seen = [];
  const clock = extra[CLOCK] ?? fakeClock();
  const http = createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "basic", user: "ci.user", pass: "secret" },
    [TRANSPORT_WRAP]: () => async (url, init) => {
      seen.push({ url, method: init.method });
      return {
        status: 200,
        statusText: "",
        headers: { "content-type": "application/json" },
        text: async () => JSON.stringify(RUNNING),
      };
    },
    [CLOCK]: clock,
    ...extra,
  });
  return { http, seen, clock };
}

// --- the client: a wait per call ------------------------------------------------

test("runTestSuite waits waitMs for that call only; the client's budget is unchanged", async () => {
  const { http, clock } = neverSettling({ cicdMaxPolls: 3 });
  // 45 min at the default 2 s interval: 1350 polls.
  const long = await http.cicd.runTestSuite("s1", { waitMs: 45 * 60_000 });
  assert.equal(long.status, "running");
  assert.equal(clock.sleeps.length, 1350);
  assert.ok(clock.sleeps.every((ms) => ms === 2_000));
  // The next call, without a wait, has the client's own budget again.
  clock.sleeps.length = 0;
  await http.cicd.runTestSuite("s2");
  assert.equal(clock.sleeps.length, 3);
  assert.deepEqual(http.cicd.pollBudget, { maxPolls: 3, intervalMs: 2_000 });
  // A wait that is not a whole number of polls is rounded up; one below the
  // interval is still one poll.
  clock.sleeps.length = 0;
  await http.cicd.runTestSuite("s3", { waitMs: 4_001 });
  assert.equal(clock.sleeps.length, 3);
  clock.sleeps.length = 0;
  await http.cicd.runTestSuite("s4", { waitMs: 1 });
  assert.equal(clock.sleeps.length, 1);
});

test("runTestSuite keeps waitMs through withSignal and refuses an invalid one", async () => {
  const { http, clock } = neverSettling();
  const bound = withSignal(http, new AbortController().signal);
  await bound.cicd.runTestSuite("s1", { waitMs: 10_000 });
  assert.equal(clock.sleeps.length, 5);
  for (const waitMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "45m"]) {
    await assert.rejects(
      http.cicd.runTestSuite("s1", { waitMs }),
      /waitMs must be a positive number of milliseconds/,
      String(waitMs),
    );
  }
});

test("the request budget counts every poll of a longer wait", async () => {
  const budget = new RequestBudget(5);
  const { http, seen } = neverSettling({ [REQUEST_BUDGET]: budget });
  await assert.rejects(
    http.cicd.runTestSuite("s1", { waitMs: 45 * 60_000 }),
    SnBudgetError,
  );
  // The kickoff and four polls were sent; the fifth poll was refused.
  assert.equal(seen.length, 5);
  assert.equal(budget.spent, true);
});

// --- the option -----------------------------------------------------------------

test("the options schema accepts a duration from 2s to 6h and rejects anything else", () => {
  const schema = atfRun.optionsSchema;
  for (const atfWait of ["45m", "15m", "2s", "2000ms", "6h", "1.5h", " 30m "]) {
    assert.equal(parse(schema, { atfWait }).ok, true, atfWait);
  }
  for (const atfWait of [
    "1s",
    "1999ms",
    "7h",
    "1d",
    "45",
    "",
    "abc",
    "-5m",
    45,
  ]) {
    const res = parse(schema, { atfWait });
    assert.equal(res.ok, false, String(atfWait));
    assert.match(
      res.issues[0].message,
      /^expected a duration from 2s to 6h \(e\.g\. "45m"\), got /,
    );
    assert.equal(res.issues[0].path, "atfWait");
  }
  assert.deepEqual(ATF_WAIT, {
    defaultMs: 900_000,
    minMs: 2_000,
    maxMs: 21_600_000,
  });
  assert.match(
    schema.toJsonSchema().properties.atfWait.description,
    /per suite.*Default 15m.*2s.*6h/s,
  );
});

/** A fake client that records the options of each `runTestSuite` call. */
function recording(result) {
  const calls = [];
  const fake = createFakeSnClient({ cicd: { runTestSuite: result } });
  return {
    calls,
    http: {
      ...fake,
      cicd: {
        runTestSuite(id, opts) {
          calls.push({ id, opts });
          return fake.cicd.runTestSuite(id, opts);
        },
      },
    },
  };
}

test("atf-run passes options.atfWait to each suite's run, and nothing by default", async () => {
  const { http, calls } = recording({ status: "pending" });
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    http,
    options: { atfSuites: ["a", "b"], atfWait: "45m" },
  });
  assert.deepEqual(calls, [
    { id: "a", opts: { waitMs: 2_700_000 } },
    { id: "b", opts: { waitMs: 2_700_000 } },
  ]);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /still pending for 2 of 2 suite\(s\) after waiting 45 min for each \(options\.atfWait\); nothing was verified — raise options\.atfWait or re-run once it settles\./,
  );

  // Default: no wait is passed, so the client's own budget (15 min) applies.
  const plain = recording({ status: "pending" });
  const byDefault = await atfRun.run({
    instanceUrl: INSTANCE,
    http: plain.http,
    options: { atfSuiteId: "a" },
  });
  assert.deepEqual(plain.calls, [{ id: "a", opts: undefined }]);
  assert.match(byDefault.message, /default 450 × 2 s ≈ 15 min/);
  assert.match(byDefault.message, /raise options\.atfWait/);
});

test("atf-run refuses an invalid options.atfWait without running a suite", async () => {
  for (const atfWait of ["1s", "7h", "45", 45, "", null]) {
    const { http, calls } = recording({ status: "success", resultId: "r" });
    const result = await atfRun.run({
      instanceUrl: INSTANCE,
      http,
      options: { atfSuiteId: "a", atfWait },
    });
    assert.equal(result.status, "fail", String(atfWait));
    assert.match(
      result.message,
      /options\.atfWait must be a duration from 2s to 6h \(e\.g\. "45m"\); no ATF suite was run\./,
    );
    assert.deepEqual(calls, []);
  }
});

test("the wait is per suite: two suites that never settle are each polled for the whole wait", async () => {
  const { http, clock, seen } = neverSettling();
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    http,
    options: { atfSuites: ["a", "b"], atfWait: "1m" },
  });
  assert.equal(result.status, "fail");
  assert.equal(clock.sleeps.length, 60);
  assert.equal(seen.filter((r) => r.method === "POST").length, 2);
});

// --- the run's other limits still win -----------------------------------------------

test("--timeout cuts a longer wait short, with the timeout row", async () => {
  const { http, clock } = neverSettling({ [CLOCK]: fakeClock({ hang: true }) });
  const report = await runPreflight(
    {
      instanceUrl: INSTANCE,
      http,
      options: { atfSuiteId: "a", atfWait: "45m" },
    },
    [atfRun],
    { timeoutMs: 50 },
  );
  assert.deepEqual(clock.sleeps, [2_000]);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].status, "fail");
  assert.equal(
    report.results[0].message,
    "Check timed out after 50 ms (--timeout).",
  );
});

test("--run-timeout cuts a longer wait short, with the run timeout row", async () => {
  const { http, clock } = neverSettling({ [CLOCK]: fakeClock({ hang: true }) });
  const report = await runPreflight(
    {
      instanceUrl: INSTANCE,
      http,
      options: { atfSuiteId: "a", atfWait: "45m" },
    },
    [atfRun],
    { runTimeoutMs: 50 },
  );
  assert.deepEqual(clock.sleeps, [2_000]);
  assert.equal(report.ok, false);
  assert.match(
    report.results.map((r) => r.message).join("\n"),
    /Run timed out after 50 ms \(--run-timeout\)/,
  );
});

// --- the config file ------------------------------------------------------------------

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

test("config validate and explain know options.atfWait", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-atf-wait-"));
  try {
    const write = (config) =>
      writeFileSync(join(dir, "preflight.config.json"), JSON.stringify(config));
    write({
      instanceUrl: "https://dev1.service-now.com",
      checks: { "atf-run": { atfSuites: ["s"], atfWait: "45m" } },
    });
    const ok = runCli(["config", "validate"], dir);
    assert.equal(ok.status, 0, ok.stderr);
    write({
      instanceUrl: "https://dev1.service-now.com",
      checks: { "atf-run": { atfWait: "7h" } },
      options: { atfWait: 45 },
    });
    const bad = runCli(["config", "validate"], dir);
    assert.equal(bad.status, 2);
    assert.match(
      bad.stderr,
      /checks\.atf-run\.atfWait: expected a duration from 2s to 6h \(e\.g\. "45m"\), got "7h"/,
    );
    assert.match(
      bad.stderr,
      /options\.atfWait: expected a duration from 2s to 6h \(e\.g\. "45m"\), got 45/,
    );
    const explain = runCli(["explain", "atf-run"], dir);
    assert.equal(explain.status, 0, explain.stderr);
    assert.match(explain.stdout, /atfWait/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
