import { test } from "node:test";
import assert from "node:assert/strict";

import { atfRun } from "../../build/checks/atf-run.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { parse } from "../../build/options/dsl.js";
import { formatSarif } from "../../build/report/sarif.js";
import { summarizeResults } from "../../build/summary.js";

const INSTANCE = "https://dev12345.service-now.com";

/** Build a context around a fake client with the given fixtures + options. */
function ctx({ fixtures = {}, options } = {}) {
  // Test rows hang off the run the single-suite fixture reports.
  const resultId = fixtures.cicd?.runTestSuite?.resultId;
  const results = fixtures.tables?.sys_atf_test_result?.map((row) => ({
    parent: resultId,
    ...row,
  }));
  return {
    instanceUrl: INSTANCE,
    http: createFakeSnClient({
      ...fixtures,
      tables: {
        ...fixtures.tables,
        ...(results ? { sys_atf_test_result: results } : {}),
      },
    }),
    options,
  };
}

test("atfRun name is stable", () => {
  assert.equal(atfRun.name, "atf-run");
});

test("warns when no ATF suite is configured", async () => {
  const result = await atfRun.run(ctx());
  assert.equal(result.name, "atf-run");
  assert.equal(result.status, "warn");
  assert.match(result.message, /no atf suite configured/i);
});

test("a success with warnings is a pass, for the suite and for a test", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: {
          runTestSuite: { status: "success_with_warnings", resultId: "run-1" },
        },
        tables: {
          sys_atf_test_result: [
            { sys_id: "t1", test: "Create", status: "success_with_warnings" },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("passes when the suite settles green with no red tests", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: {
          runTestSuite: { status: "success", resultId: "run-1" },
        },
        tables: {
          sys_atf_test_result: [
            { sys_id: "t1", test: "Create incident", status: "success" },
            { sys_id: "t2", test: "Close incident", status: "success" },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "pass");
  assert.match(result.message, /all atf tests passed/i);
});

test("RR-66 DEL-1 — a green suite with no per-test rows fails (nothing proved)", async () => {
  // A "success" suite whose result tree holds zero test rows proved nothing:
  // it must never be counted as a passed suite.
  const result = await atfRun.run(
    ctx({
      options: { atfSuites: ["suite-1"] },
      fixtures: {
        cicd: { runTestSuite: { status: "success", resultId: "run-empty" } },
        tables: { sys_atf_test_result: [] },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /could not be verified/);
  assert.match(result.message, /no test result row/);
  assert.ok(result.findings?.some((f) => f.kind === "no-tests"));
});

test("RR-66 DEL-1 — a green suite with no resultId fails (results unreadable)", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "success" } },
        tables: {
          sys_atf_test_result: [
            { sys_id: "t1", test: "T1", status: "success" },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /could not be verified/);
  assert.ok(result.findings?.some((f) => f.kind === "no-result-id"));
});

test("RR-66 DEL-2 — cancelled / running / unknown test rows fail closed", async () => {
  for (const status of ["cancelled", "running", "waiting", "mystery"]) {
    const result = await atfRun.run(
      ctx({
        options: { atfSuiteId: "suite-1" },
        fixtures: {
          cicd: { runTestSuite: { status: "success", resultId: "run-1" } },
          tables: {
            sys_atf_test_result: [
              { sys_id: "t1", test: "Green", status: "success" },
              { sys_id: "t2", test: "Odd one", status },
            ],
          },
        },
      }),
    );
    assert.equal(result.status, "fail", status);
    assert.match(result.message, /did not settle green, red or skipped/);
    assert.match(result.message, /Odd one/);
    assert.ok(result.findings?.some((f) => f.kind === "test-unverified"));
  }
});

test("RR-66 DEL-7 — a security-trimmed test-result read fails (rows hidden)", async () => {
  // Visible rows are green, but the pre-trim count says more exist.
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "success", resultId: "run-1" } },
        tables: {
          sys_atf_test_result: [
            { sys_id: "t1", test: "T1", status: "success" },
          ],
        },
        totalCounts: { sys_atf_test_result: 3 },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.ok(result.findings?.some((f) => f.kind === "results-trimmed"));
});

test("RR-66 DEL-7 — a security-trimmed child-suite read fails (nested suite hidden)", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "success", resultId: "run-1" } },
        tables: {
          sys_atf_test_result: [
            { sys_id: "t1", test: "T1", status: "success" },
          ],
          sys_atf_test_suite_result: [],
        },
        totalCounts: { sys_atf_test_suite_result: 2 },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.ok(result.findings?.some((f) => f.kind === "results-trimmed"));
});

test("fails and carries the failing assertion text when a test is red", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: {
          runTestSuite: { status: "success", resultId: "run-1" },
        },
        tables: {
          sys_atf_test_result: [
            { sys_id: "t1", test: "Create incident", status: "success" },
            {
              sys_id: "t2",
              test: "Assert field value",
              status: "failure",
              output: "Expected 'closed' but was 'open'",
            },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /1 atf test/i);
  assert.match(result.message, /Assert field value/);
  // The failing assertion detail must be carried through.
  assert.match(result.message, /Expected 'closed' but was 'open'/);
});

test("treats an 'error' status test as red (fail)", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: {
          runTestSuite: { status: "success", resultId: "run-1" },
        },
        tables: {
          sys_atf_test_result: [
            {
              sys_id: "t1",
              test: "Run script step",
              status: "error",
              output: "TypeError: x is not a function",
            },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /TypeError: x is not a function/);
});

test("fails a suite that settled red even with no per-test rows to scope", async () => {
  // A failed terminal status must never be masked as a pass just because we
  // could not enumerate its per-test rows (e.g. no result id was exposed).
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "failure" } },
        tables: { sys_atf_test_result: [] },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /suite suite-1/);
});

test("RR-6 — a suite still pending after the poll budget fails by default", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "pending" } },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /pending/i);
  assert.match(result.message, /poll budget/);
  assert.match(result.message, /cicdMaxPolls/);
});

test("RR-6 — the pending message quotes the default budget when the client reports none", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: { cicd: { runTestSuite: { status: "pending" } } },
    }),
  );
  assert.match(result.message, /default 450 × 2 s ≈ 15 min/);
});

test("RR-6 — the pending message quotes the client's real poll budget", async () => {
  const c = ctx({
    options: { atfSuiteId: "suite-1" },
    fixtures: { cicd: { runTestSuite: { status: "pending" } } },
  });
  c.http = {
    ...c.http,
    cicd: {
      runTestSuite: c.http.cicd.runTestSuite,
      pollBudget: { maxPolls: 90, intervalMs: 5_000 },
    },
  };
  const result = await atfRun.run(c);
  assert.equal(result.status, "fail");
  assert.match(result.message, /cicdPollIntervalMs = 90 × 5 s ≈ 7\.5 min\)/);
  assert.doesNotMatch(result.message, /default/);
});

test('RR-6 — atfPending: "fail" is the explicit default', async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1", atfPending: "fail" },
      fixtures: {
        cicd: { runTestSuite: { status: "running" } },
      },
    }),
  );
  assert.equal(result.status, "fail");
});

test('RR-6 — atfPending: "warn" downgrades a pending suite to warn', async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1", atfPending: "warn" },
      fixtures: {
        cicd: { runTestSuite: { status: "pending" } },
      },
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /pending/i);
  assert.match(result.message, /poll budget/);
});

test('RR-6 — atfPending: "warn" never hides a red suite next to a pending one', async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuites: ["red", "slow"], atfPending: "warn" },
      fixtures: {
        cicd: {
          runTestSuite: {
            red: { status: "failed" },
            slow: { status: "pending" },
          },
        },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(result.message, /1 suite\(s\) still pending/);
});

test("RR-6 — the options schema accepts fail/warn and rejects anything else", () => {
  const schema = atfRun.optionsSchema;
  assert.ok(schema);
  assert.equal(parse(schema, { atfPending: "warn" }).ok, true);
  assert.equal(parse(schema, { atfPending: "fail" }).ok, true);
  assert.equal(parse(schema, { atfPending: "ignore" }).ok, false);
});

test("evaluates every suite in a multi-suite list; one red => fail", async () => {
  const rowsBySuite = {
    "run-1": [
      {
        sys_id: "a",
        test: "T1",
        status: "success",
        parent: "run-1",
      },
    ],
    "run-2": [
      {
        sys_id: "b",
        test: "T2",
        status: "failure",
        output: "boom",
        parent: "run-2",
      },
    ],
  };
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    options: { atfSuites: ["suite-1", "suite-2"] },
    http: createFakeSnClient({
      cicd: {
        runTestSuite: {
          "suite-1": { status: "success", resultId: "run-1" },
          "suite-2": { status: "success", resultId: "run-2" },
        },
      },
      tables: {
        sys_atf_test_result: [...rowsBySuite["run-1"], ...rowsBySuite["run-2"]],
      },
    }),
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /boom/);
});

test("counts only the rows whose parent is the run's own suite result (GA-1)", async () => {
  // `parent` is the only column that ties a per-test row to its suite result.
  // A query on a column the table does not have is dropped by ServiceNow, and
  // every historical row on the instance comes back.
  const calls = [];
  const http = createFakeSnClient({
    cicd: { runTestSuite: { status: "success", resultId: "run-1" } },
    tables: {
      sys_atf_test_result: [
        { sys_id: "a", test: "Own", status: "success", parent: "run-1" },
        {
          sys_id: "b",
          test: "Foreign",
          status: "failure",
          output: "someone else's run",
          parent: "run-9",
        },
      ],
    },
  });
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    options: { atfSuiteId: "suite-1" },
    http: {
      ...http,
      table(name) {
        const t = http.table(name);
        return {
          ...t,
          queryWithMeta: (params) => {
            calls.push({ table: name, params });
            return t.queryWithMeta(params);
          },
        };
      },
    },
  });
  assert.equal(result.status, "pass", result.message);
  assert.doesNotMatch(result.message, /someone else/);
  const reads = calls.filter((c) => c.table === "sys_atf_test_result");
  assert.deepEqual(
    reads.map((c) => c.params.sysparm_query),
    ["parent=run-1"],
  );
  assert.equal(
    reads[0].params.sysparm_fields,
    "sys_id,status,output,test,test.name,parent",
  );
});

test("passes when every suite in a multi-suite list is green", async () => {
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    options: { atfSuites: ["suite-1", "suite-2"] },
    http: createFakeSnClient({
      cicd: {
        runTestSuite: {
          "suite-1": { status: "success", resultId: "run-1" },
          "suite-2": { status: "success", resultId: "run-2" },
        },
      },
      tables: {
        sys_atf_test_result: [
          {
            sys_id: "a",
            test: "T1",
            status: "success",
            parent: "run-1",
          },
          {
            sys_id: "b",
            test: "T2",
            status: "success",
            parent: "run-2",
          },
        ],
      },
    }),
  });
  assert.equal(result.status, "pass");
  assert.match(result.message, /2 suite/);
});

test("a later API error keeps findings from completed ATF suites", async () => {
  const context = ctx({
    options: { atfSuites: ["red", "empty", "interrupted", "later"] },
    fixtures: {
      cicd: {
        runTestSuite: {
          red: { status: "failure", resultId: "run-1" },
          empty: { status: "success", resultId: "run-2" },
        },
      },
      tables: {
        sys_atf_test_result: [
          {
            sys_id: "result-1",
            parent: "run-1",
            test: "Create",
            status: "failure",
            output: "Expected an open record",
          },
        ],
      },
    },
  });
  const completed = context.http.cicd.runTestSuite;
  const stopped = createFakeSnClient({ fail: { cicd: { http: 503 } } });
  const calls = [];
  context.http.cicd.runTestSuite = (id) => {
    calls.push(id);
    if (id === "interrupted") return stopped.cicd.runTestSuite(id);
    return completed(id);
  };
  const result = await atfRun.run(context);
  assert.deepEqual(calls, ["red", "empty", "interrupted"]);
  assert.equal(result.status, "error");
  assert.match(result.message, /HTTP 503/);
  assert.match(result.message, /Expected an open record/);
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status, f.location.sysId]),
    [
      ["test-failed", "fail", "Create"],
      ["no-tests", "fail", "empty"],
    ],
  );

  const report = summarizeResults([result]);
  assert.equal(report.ok, false);
  const [run] = JSON.parse(formatSarif(report)).runs;
  assert.equal(run.results.length, 3);
  assert.equal(
    run.results[0].partialFingerprints["findingId/v1"],
    result.findings[0].id,
  );
  assert.match(run.results[2].message.text, /HTTP 503/);
});

test("an interrupted launch retains skip and pending counts", async () => {
  const context = ctx({
    options: { atfSuites: ["done", "pending", "interrupted"] },
    fixtures: {
      cicd: {
        runTestSuite: {
          done: { status: "success", resultId: "run-1" },
          pending: { status: "running" },
        },
      },
      tables: {
        sys_atf_test_result: [
          { sys_id: "a", parent: "run-1", status: "skipped" },
          { sys_id: "b", parent: "run-1", status: "not_run" },
        ],
      },
    },
  });
  const launch = context.http.cicd.runTestSuite;
  const stopped = createFakeSnClient({ fail: { cicd: { auth: true } } });
  context.http.cicd.runTestSuite = (id) =>
    id === "interrupted" ? stopped.cicd.runTestSuite(id) : launch(id);
  const result = await atfRun.run(context);
  assert.equal(result.status, "error");
  assert.equal(result.findings, undefined);
  assert.match(result.message, /Authentication failed/);
  assert.match(
    result.message,
    /1 suite\(s\) still pending; 2 test\(s\) skipped/,
  );
  const [run] = JSON.parse(formatSarif(summarizeResults([result]))).runs;
  assert.equal(run.results.length, 1);
  assert.match(run.results[0].message.text, /2 test\(s\) skipped/);
});

test("a child read error preserves skipped and failed tests", async () => {
  const { context } = resultTree(
    { "run-1": [{ sys_id: "child" }] },
    {
      "run-1": [
        { sys_id: "a", test: "Create", status: "failure" },
        { sys_id: "b", status: "ignored" },
        { sys_id: "b", status: "ignored" },
      ],
    },
  );
  const table = context.http.table;
  const stopped = createFakeSnClient({
    fail: { table: { sys_atf_test_result: { http: 503 } } },
  });
  context.http.table = (name) => ({
    queryWithMeta: (params) =>
      name === "sys_atf_test_result" && params.sysparm_query === "parent=child"
        ? stopped.table(name).queryWithMeta(params)
        : table(name).queryWithMeta(params),
  });
  const result = await atfRun.run(context);
  assert.equal(result.status, "error");
  assert.match(result.message, /HTTP 503/);
  assert.match(result.message, /1 test\(s\) skipped/);
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status, f.location.sysId]),
    [["test-failed", "fail", "Create"]],
  );
  const [run] = JSON.parse(formatSarif(summarizeResults([result]))).runs;
  assert.equal(run.results.length, 2);
  assert.match(run.results[0].message.text, /Create/);
  assert.match(run.results[1].message.text, /1 test\(s\) skipped/);
});

test("a failed suite remains a finding when its test details fail to load", async () => {
  const interrupted = (status) =>
    atfRun.run(
      ctx({
        options: { atfSuiteId: "suite-1" },
        fixtures: {
          cicd: { runTestSuite: { status, resultId: "run-1" } },
          fail: { table: { sys_atf_test_result: { http: 503 } } },
        },
      }),
    );

  const result = await interrupted("failure");
  assert.equal(result.status, "error");
  assert.match(result.message, /HTTP 503/);
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.status, f.location.sysId]),
    [["suite-failed", "fail", "suite-1"]],
  );
  const [run] = JSON.parse(formatSarif(summarizeResults([result]))).runs;
  assert.equal(run.results.length, 2);
  assert.match(run.results[0].message.text, /reported status "failure"/);
  assert.match(run.results[1].message.text, /HTTP 503/);

  const unknown = await interrupted("timed_out");
  assert.equal(unknown.status, "error");
  assert.deepEqual(
    unknown.findings.map((f) => [f.kind, f.status, f.location.sysId]),
    [["unrecognised-status", "fail", "suite-1"]],
  );
  const [unsettled] = JSON.parse(formatSarif(summarizeResults([unknown]))).runs;
  assert.equal(unsettled.results.length, 2);
  assert.match(
    unsettled.results[0].message.text,
    /unrecognized status "timed_out"/,
  );
  assert.match(unsettled.results[1].message.text, /HTTP 503/);

  const unproven = await interrupted("success");
  assert.equal(unproven.status, "error");
  assert.equal(unproven.findings, undefined);
});

test("reports error on an auth error from the CI/CD API", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: { fail: { cicd: { auth: true } } },
    }),
  );
  assert.equal(result.status, "error");
  assert.match(result.message, /authentication failed/i);
});

test("reports error on a network error", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: { fail: { cicd: { network: true } } },
    }),
  );
  assert.equal(result.status, "error");
  assert.match(result.message, /could not reach/i);
});

test("reports error on an HTTP error from the CI/CD API", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: { fail: { cicd: { http: 500 } } },
    }),
  );
  assert.equal(result.status, "error");
  assert.match(result.message, /HTTP 500/);
});

test("derives the suite sys_ids from ctx.manifest when no suite is configured", async () => {
  // No options.atfSuites/atfSuiteId — the suites come from the resolved
  // instance manifest, using *that instance's* sys_ids.
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    manifest: {
      instance: "dev",
      tests: [],
      suites: [
        { id: "x_acme_app/smoke", sysId: "su1", name: "Smoke", testIds: [] },
        {
          id: "x_acme_app/regression",
          sysId: "su2",
          name: "Regression",
          testIds: [],
        },
      ],
    },
    http: createFakeSnClient({
      cicd: {
        runTestSuite: {
          su1: { status: "success", resultId: "run-1" },
          su2: { status: "success", resultId: "run-2" },
        },
      },
      tables: {
        sys_atf_test_result: [
          {
            sys_id: "a",
            test: "T1",
            status: "success",
            parent: "run-1",
          },
          {
            sys_id: "b",
            test: "T2",
            status: "success",
            parent: "run-2",
          },
        ],
      },
    }),
  });
  assert.equal(result.status, "pass");
  assert.match(result.message, /2 suite/);
});

test("narrows the manifest suites by options.atfSuiteNames (logical id or name)", async () => {
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    options: { atfSuiteNames: ["x_acme_app/smoke"] },
    manifest: {
      instance: "dev",
      tests: [],
      suites: [
        { id: "x_acme_app/smoke", sysId: "su1", name: "Smoke", testIds: [] },
        {
          id: "x_acme_app/regression",
          sysId: "su2",
          name: "Regression",
          testIds: [],
        },
      ],
    },
    http: createFakeSnClient({
      cicd: {
        runTestSuite: {
          su1: { status: "success", resultId: "run-1" },
          su2: { status: "success", resultId: "run-2" },
        },
      },
      tables: {
        sys_atf_test_result: [
          {
            sys_id: "a",
            test: "T1",
            status: "success",
            parent: "run-1",
          },
          {
            sys_id: "b",
            test: "T2",
            status: "success",
            parent: "run-2",
          },
        ],
      },
    }),
  });
  assert.equal(result.status, "pass");
  // Only the one selected suite ran.
  assert.match(result.message, /1 suite/);
});

test("skips manifest suites that have no sys_id", async () => {
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    manifest: {
      instance: "dev",
      tests: [],
      suites: [{ id: "x_acme_app/smoke", name: "Smoke", testIds: [] }],
    },
    http: createFakeSnClient(),
  });
  // No runnable suite id → the same "no suite configured" warning.
  assert.equal(result.status, "warn");
  assert.match(result.message, /no atf suite configured/i);
});

test("explicit options.atfSuiteId wins over the manifest suites", async () => {
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    options: { atfSuiteId: "explicit-suite" },
    manifest: {
      instance: "dev",
      tests: [],
      suites: [
        { id: "x_acme_app/smoke", sysId: "su1", name: "Smoke", testIds: [] },
      ],
    },
    http: createFakeSnClient({
      cicd: {
        runTestSuite: {
          "explicit-suite": { status: "success", resultId: "run-x" },
          // If the manifest suite were (wrongly) chosen, it would fail the run.
          su1: { status: "failure" },
        },
      },
      tables: {
        sys_atf_test_result: [
          {
            sys_id: "x",
            test: "TX",
            status: "success",
            parent: "run-x",
          },
        ],
      },
    }),
  });
  // The explicit suite resolved (mapped success), not the manifest's failing su1.
  assert.equal(result.status, "pass");
  assert.match(result.message, /1 suite/);
});

test("CC-2 — an unrecognized suite status fails closed (never counted green)", async () => {
  // A suite that settled on a status we do not recognise as a pass must fail,
  // never be silently counted as a passed suite.
  for (const status of ["unknown", "not_found", "skipped", "timed_out"]) {
    const result = await atfRun.run(
      ctx({
        options: { atfSuiteId: "suite-1" },
        fixtures: {
          cicd: { runTestSuite: { status, resultId: "run-1" } },
          tables: { sys_atf_test_result: [] },
        },
      }),
    );
    assert.equal(result.status, "fail", `status "${status}" must fail`);
    assert.match(result.message, /unrecognized status/i);
    assert.match(result.message, new RegExp(status));
  }
});

test('an empty/blank terminal suite status fails closed as ("empty")', async () => {
  // A suite that settles with a blank status string must never be counted as a
  // pass: it falls into the terminal-but-unrecognised branch and is surfaced as
  // ("empty") in the message.
  const blank = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "", resultId: "run-1" } },
        tables: { sys_atf_test_result: [] },
      },
    }),
  );
  assert.equal(blank.status, "fail");
  assert.match(blank.message, /unrecognized status/i);
  assert.match(blank.message, /\("empty"\)/);

  // Same path when the CI/CD payload carries no `status` field at all. The fake
  // only treats a single canned result with a string `status` as one suite, so
  // to reach a status-less payload it must be keyed by suite id.
  const missing = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { "suite-1": { resultId: "run-1" } } },
        tables: { sys_atf_test_result: [] },
      },
    }),
  );
  assert.equal(missing.status, "fail");
  assert.match(missing.message, /unrecognized status/i);
  assert.match(missing.message, /\("empty"\)/);
});

test("SN-8 — a red test in a nested child suite fails the run", async () => {
  // The root suite result is green and its own tests pass, but a nested child
  // suite (linked via sys_atf_test_suite_result.parent) holds a red test. The
  // run must union the child result ids, not scope only to the root.
  const testRows = {
    "run-root": [
      {
        sys_id: "t-root",
        test: "Root smoke",
        status: "success",
        parent: "run-root",
      },
    ],
    "run-child": [
      {
        sys_id: "t-child",
        test: "Nested assertion",
        status: "failure",
        output: "nested boom",
        parent: "run-child",
      },
    ],
  };
  const result = await atfRun.run({
    instanceUrl: INSTANCE,
    options: { atfSuiteId: "suite-1" },
    http: createFakeSnClient({
      cicd: { runTestSuite: { status: "success", resultId: "run-root" } },
      tables: {
        sys_atf_test_suite_result: [
          { sys_id: "run-child", parent: "run-root" },
        ],
        sys_atf_test_result: [
          ...testRows["run-root"],
          ...testRows["run-child"],
        ],
      },
    }),
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /Nested assertion/);
  assert.match(result.message, /nested boom/);
});

test("SN-9 — a skipped test downgrades a green suite to warn", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "success", resultId: "run-1" } },
        tables: {
          sys_atf_test_result: [
            { sys_id: "t1", test: "Create incident", status: "success" },
            { sys_id: "t2", test: "Optional check", status: "skipped" },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /skipped/i);
});

test("never throws — always returns a well-formed CheckResult", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: { fail: { cicd: { http: 500 } } },
    }),
  );
  assert.equal(typeof result.name, "string");
  assert.ok(["pass", "warn", "fail", "error"].includes(result.status));
  assert.equal(typeof result.message, "string");
});

test("F-R-4: one test-failed finding per red test, output capped at 200 chars", async () => {
  const longOutput = "x".repeat(1000);
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: {
          runTestSuite: { status: "success", resultId: "run-1" },
        },
        tables: {
          sys_atf_test_result: [
            { sys_id: "r0", test: "t_ok", status: "success" },
            {
              sys_id: "r1",
              test: "t_red_1",
              status: "failure",
              output: longOutput,
            },
            {
              sys_id: "r2",
              test: "t_red_2",
              status: "error",
              output: "boom",
            },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.equal(result.findings.length, 2);
  for (const f of result.findings) {
    assert.match(f.id, /^f1:[0-9a-f]{16}$/);
    assert.equal(f.kind, "test-failed");
    assert.equal(f.location.table, "sys_atf_test");
  }
  assert.deepEqual(result.findings.map((f) => f.location.sysId).sort(), [
    "t_red_1",
    "t_red_2",
  ]);
  const long = result.findings.find((f) => f.location.sysId === "t_red_1");
  const quoted = long.message.slice(long.message.indexOf(": ") + 2);
  assert.ok(quoted.length <= 200, `quoted output is ${quoted.length} chars`);
  assert.ok(quoted.endsWith("…"));
});

test("F-R-4: a suite that settled red without test rows emits a suite-failed finding", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: { runTestSuite: { status: "failure" } },
        tables: { sys_atf_test_result: [] },
      },
    }),
  );
  assert.equal(result.status, "fail");
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.location.table, f.location.sysId]),
    [["suite-failed", "sys_atf_test_suite", "suite-1"]],
  );
});

test("F-R-4: a green run carries no findings", async () => {
  const result = await atfRun.run(
    ctx({
      options: { atfSuiteId: "suite-1" },
      fixtures: {
        cicd: {
          runTestSuite: { status: "success", resultId: "run-1" },
        },
        tables: {
          sys_atf_test_result: [
            { sys_id: "r0", test: "t1", status: "success" },
          ],
        },
      },
    }),
  );
  assert.equal(result.status, "pass");
  assert.equal(result.findings, undefined);
});

// Supply raw Table API rows, including shapes a well-behaved fake filters out.
function resultTree(children, tests, suites = { "suite-1": "run-1" }) {
  const reads = [];
  const context = ctx({
    options: { atfSuites: Object.keys(suites) },
    fixtures: {
      cicd: {
        runTestSuite: Object.fromEntries(
          Object.entries(suites).map(([id, resultId]) => [
            id,
            { status: "success", resultId },
          ]),
        ),
      },
    },
  });
  context.http.table = (name) => ({
    async queryWithMeta({ sysparm_query: query }) {
      const parent = query.slice("parent=".length);
      reads.push([name, parent]);
      const rows = name === "sys_atf_test_suite_result" ? children : tests;
      return { rows: rows[parent] ?? [], securityTrimmed: false };
    },
  });
  return { context, reads };
}

const greenRow = { sys_id: "t1", test: "Visible", status: "success" };

test("a green root cannot hide an unreadable or cyclic child branch", async () => {
  for (const child of [
    {},
    { sys_id: " " },
    { sys_id: { value: 17 } },
    { sys_id: "run-1" },
    { sys_id: "run-2", parent: { value: "another" } },
    { sys_id: "run-2", parent: "" },
  ]) {
    const { context, reads } = resultTree(
      { "run-1": [child] },
      { "run-1": [greenRow] },
    );
    const result = await atfRun.run(context);
    assert.equal(result.status, "fail");
    assert.ok(result.findings.some((f) => f.kind === "inconsistent-results"));
    assert.deepEqual(reads, [
      ["sys_atf_test_suite_result", "run-1"],
      ["sys_atf_test_result", "run-1"],
    ]);
  }
});

test("repeated child sys_ids are reported once without hiding a nested failure", async () => {
  const id = "a".repeat(32);
  const { context, reads } = resultTree(
    {
      "run-1": [
        { sys_id: { value: id }, parent: "run-1" },
        { sys_id: id.toUpperCase(), parent: "run-1" },
      ],
    },
    {
      "run-1": [greenRow],
      [id]: [
        { sys_id: "t2", test: "Nested", status: "failure", output: "boom" },
      ],
    },
  );
  const result = await atfRun.run(context);
  assert.equal(result.status, "fail");
  assert.match(result.message, /boom/);
  assert.ok(result.findings.some((f) => f.kind === "inconsistent-results"));
  assert.equal(reads.filter(([, parent]) => parent === id).length, 2);
  assert.equal(reads.length, 4);
});

test("a green result does not certify conflicting or missing test identities", async () => {
  for (const extra of [
    { ...greenRow, sys_id: undefined },
    { ...greenRow, sys_id: { value: 12 } },
    { ...greenRow, sys_id: " t1 " },
    { ...greenRow, sys_id: "t2", parent: "" },
    {
      sys_id: "t2",
      status: "failure",
      parent: { value: "different-run" },
      output: "foreign assertion",
    },
  ]) {
    const { context } = resultTree({}, { "run-1": [greenRow, extra] });
    const result = await atfRun.run(context);
    assert.equal(result.status, "fail");
    const kinds = result.findings.map((f) => f.kind);
    assert.deepEqual(kinds, ["inconsistent-results"]);
    assert.doesNotMatch(result.message, /foreign assertion/);
  }
});

test("a test may run twice, but a test result belongs to only one branch", async () => {
  const branch = "b".repeat(32);
  const id = "c".repeat(32);
  for (const duplicate of [true, false]) {
    const { context } = resultTree(
      { "run-1": [{ sys_id: branch }] },
      {
        "run-1": [{ ...greenRow, sys_id: id }],
        [branch]: [
          {
            ...greenRow,
            sys_id: { value: duplicate ? id.toUpperCase() : "other-id" },
            parent: { value: branch.toUpperCase() },
          },
        ],
      },
    );
    const result = await atfRun.run(context);
    assert.equal(result.status, duplicate ? "fail" : "pass", result.message);
  }
});

test("one result tree cannot certify two different suite launches", async () => {
  const id = "e".repeat(32);
  for (const nested of [false, true]) {
    const first = nested ? "run-1" : id;
    const { context, reads } = resultTree(
      nested ? { "run-1": [{ sys_id: id }] } : {},
      { [id]: [greenRow], [id.toUpperCase()]: [greenRow] },
      { "suite-1": first, "suite-2": id.toUpperCase() },
    );
    const result = await atfRun.run(context);
    assert.equal(result.status, "fail");
    assert.match(result.message, /suite-2/);
    assert.ok(result.findings.some((f) => f.kind === "inconsistent-results"));
    assert.ok(!reads.some(([, parent]) => parent === id.toUpperCase()));
  }
});

test("test row identity is unique across launches but local to a check", async () => {
  for (const repeated of [false, true]) {
    const { context } = resultTree(
      {},
      {
        "run-1": [greenRow],
        "run-2": [{ ...greenRow, sys_id: repeated ? "t1" : "t2" }],
      },
      { "suite-1": "run-1", "suite-2": "run-2" },
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await atfRun.run(context);
      assert.equal(result.status, repeated ? "fail" : "pass", result.message);
    }
  }
});

test("suite selection launches a sys_id just once across option spellings", async () => {
  const id = "f".repeat(32);
  for (const manifestOnly of [false, true]) {
    const planned = manifestOnly ? [id] : [id, "Run", "run"];
    const { context, reads } = resultTree(
      {},
      Object.fromEntries(
        planned.map((suite) => [
          suite,
          [{ ...greenRow, sys_id: "result-" + suite }],
        ]),
      ),
      Object.fromEntries(planned.map((suite) => [suite, suite])),
    );
    context.options = manifestOnly
      ? {}
      : { atfSuites: [id, "Run", "run"], atfSuiteId: id.toUpperCase() };
    context.manifest = {
      instance: "dev",
      tests: [],
      suites: ["  ", " " + id + " ", id.toUpperCase()].map((sysId, i) => ({
        id: "suite" + i,
        name: "Suite " + i,
        sysId,
        testIds: [],
      })),
    };
    const result = await atfRun.run(context);
    assert.equal(result.status, "pass", result.message);
    const results = reads.filter(([name]) => name === "sys_atf_test_result");
    assert.deepEqual(
      results.map(([, parent]) => parent),
      planned,
    );
  }
});

test("broken evidence names the table and a repair without leaking foreign rows", async () => {
  for (const [children, rows, expected] of [
    [
      { "run-1": [{}] },
      [greenRow],
      /sys_atf_test_suite_result\. Check read access/,
    ],
    [
      {},
      [greenRow, greenRow],
      /sys_atf_test_result\. Check for duplicate rows/,
    ],
    [
      {},
      [{ ...greenRow, parent: "unrelated-private-result" }],
      /sys_atf_test_result\. Check the parent reference/,
    ],
  ]) {
    const { context } = resultTree(children, { "run-1": rows });
    const result = await atfRun.run(context);
    assert.equal(result.status, "fail");
    assert.match(result.message, expected);
    assert.match(result.findings[0].message, expected);
    assert.doesNotMatch(JSON.stringify(result), /unrelated-private-result/);
  }
});
