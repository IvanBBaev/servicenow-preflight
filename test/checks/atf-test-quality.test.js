import { test } from "node:test";
import assert from "node:assert/strict";

import { atfTestQuality } from "../../build/checks/atf-test-quality.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { rowExamines } from "../../build/coverage.js";
import { STATE_TABLES } from "../../build/incremental.js";

const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const SUITE = "sys_atf_test_suite";
const MEMBER = "sys_atf_test_suite_test";
const TEST = "sys_atf_test";
const STEP = "sys_atf_step";
const FIELDS = {
  [SUITE]: "sys_id,name,active,parent",
  [MEMBER]: "sys_id,test_suite,test",
  [TEST]: "sys_id,name,active,fail_on_server_error",
  [STEP]: "sys_id,test,active,step_config",
};

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

const S1 = sid(0x100);
const S2 = sid(0x101);
const T1 = sid(0x200);
const T2 = sid(0x201);
const VALIDATE = sid(0x900);
const OTHER_CONFIG = sid(0x901);

function suite(n, name, { active = "true", parent = "" } = {}) {
  return {
    sys_id: typeof n === "string" ? n : sid(n),
    name,
    active,
    parent,
    description: SENTINEL,
  };
}

function member(n, testSuite, testId) {
  return { sys_id: sid(n), test_suite: testSuite, test: testId };
}

function atfTest(n, name, { active = "true", fose = "true" } = {}) {
  const row = {
    sys_id: typeof n === "string" ? n : sid(n),
    name,
    active,
    description: SENTINEL,
  };
  if (fose !== null) row.fail_on_server_error = fose;
  return row;
}

function step(n, testId, { active = "true", config = VALIDATE } = {}) {
  return {
    sys_id: sid(n),
    test: testId,
    active,
    step_config: config,
    // Step inputs the check never requests: must never reach a message.
    inputs: `gs.info("${SENTINEL}")`,
    notes: SENTINEL,
  };
}

/** One clean suite: S1 → T1 with one active step. */
function clean() {
  return {
    [SUITE]: [suite(S1, "Smoke")],
    [MEMBER]: [member(0x400, S1, T1)],
    [TEST]: [atfTest(T1, "Login works")],
    [STEP]: [step(0x300, T1)],
  };
}

/** Which read a request is: the suite table is read for roots and children. */
function readOf(table, params) {
  if (table === SUITE) {
    return params.sysparm_query.startsWith("parentIN") ? "children" : "suites";
  }
  return { [MEMBER]: "members", [TEST]: "tests", [STEP]: "steps" }[table];
}

/**
 * Fake client with a request log. Every read carries its true pre-trim count
 * unless `trim` (read → hidden rows) or `ambiguous` (reads with no count)
 * names it.
 */
function makeHttp(
  tables,
  { fail, trim = {}, ambiguous = [], queryFilter } = {},
) {
  const http = createFakeSnClient({
    tables,
    fail,
    queryFilter,
    referenceFields: {
      [SUITE]: ["parent"],
      [MEMBER]: ["test_suite", "test"],
      [STEP]: ["test", "step_config"],
    },
  });
  const calls = [];
  return {
    calls,
    http: {
      ...http,
      table(name) {
        const t = http.table(name);
        return {
          ...t,
          query: (params) => {
            calls.push({ table: name, params });
            return t.query(params);
          },
          queryWithMeta: async (params) => {
            calls.push({ table: name, params });
            const meta = await t.queryWithMeta(params);
            const read = readOf(name, params);
            if (trim[read] !== undefined) {
              return {
                ...meta,
                totalCount: meta.rows.length + trim[read],
                securityTrimmed: true,
              };
            }
            if (ambiguous.includes(read)) {
              return { ...meta, totalCount: undefined, securityTrimmed: false };
            }
            return {
              ...meta,
              totalCount: meta.rows.length,
              securityTrimmed: false,
            };
          },
        };
      },
    },
  };
}

function run(http, extra = {}) {
  return atfTestQuality.run({
    instanceUrl: INSTANCE,
    http,
    options: { atfSuites: [S1] },
    ...extra,
  });
}

function assertNoSentinel(result) {
  assert.ok(!result.message.includes(SENTINEL), result.message);
  assert.ok(!result.message.includes("gs.info"), result.message);
  for (const f of result.findings ?? []) {
    assert.ok(!JSON.stringify(f).includes(SENTINEL));
  }
}

const kinds = (result) => (result.findings ?? []).map((f) => f.kind).sort();

test("atf-test-quality is registered as a blocker without a certification rule", () => {
  assert.equal(atfTestQuality.name, "atf-test-quality");
  assert.ok(defaultChecks.includes(atfTestQuality));
  const { meta } = atfTestQuality;
  assert.equal(meta.requires, "atfSuites");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "blocker");
  assert.equal(meta.serial, undefined);
  assert.deepEqual(meta.tables, [SUITE, MEMBER, TEST, STEP]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /active steps/);
  assert.ok(
    !Object.values(RULE_TITLES).some((t) => /ATF test quality/i.test(t)),
  );
  assert.deepEqual(Object.keys(atfTestQuality.optionsSchema.shape), [
    "atfTestQuality",
    "atfSuites",
    "atfSuiteId",
    "atfSuiteNames",
  ]);
  // Tests travel in update sets as app files, so an incremental run keeps the
  // check whenever one of its tables changed; none of them is run state.
  for (const t of meta.tables) assert.ok(!STATE_TABLES.includes(t));
});

test("warns with a 'not configured' note and reads nothing without a suite", async () => {
  const { http, calls } = makeHttp(clean());
  for (const options of [
    undefined,
    {},
    { atfSuites: [] },
    { atfSuiteId: " " },
  ]) {
    const result = await run(http, { options });
    assert.equal(result.status, "warn");
    assert.equal(result.examined, false);
    assert.equal(result.skipReason, "notConfigured");
    assert.match(result.message, /not configured/);
    assert.match(result.message, /nothing was read\.$/);
    assert.equal(rowExamines(result), false);
  }
  assert.equal(calls.length, 0);
});

test("a clean suite passes and every read is filtered and projected", async () => {
  const { http, calls } = makeHttp(clean());
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /1 configured ATF suite checked/);
  assert.match(result.message, /1 active test, each with an active step/);
  assert.equal(rowExamines(result), true);
  assert.deepEqual(
    calls.map((c) => [
      c.table,
      c.params.sysparm_query,
      c.params.sysparm_fields,
    ]),
    [
      [SUITE, `sys_idIN${S1}`, FIELDS[SUITE]],
      [SUITE, `parentIN${S1}`, FIELDS[SUITE]],
      [MEMBER, `test_suiteIN${S1}`, FIELDS[MEMBER]],
      [TEST, `sys_idIN${T1}`, FIELDS[TEST]],
      [STEP, `testIN${T1}`, FIELDS[STEP]],
    ],
  );
  for (const c of calls) assert.equal(c.params.sysparm_limit, undefined);
});

test("uses the same suites as atf-run: atfSuiteId and the state manifest", async () => {
  const { http, calls } = makeHttp(clean());
  const byId = await run(http, { options: { atfSuiteId: S1 } });
  assert.equal(byId.status, "pass", byId.message);
  calls.length = 0;
  const byManifest = await run(http, {
    options: { atfSuiteNames: ["smoke"] },
    manifest: {
      suites: [
        { id: "smoke", name: "Smoke", sysId: S1, testIds: [] },
        { id: "other", name: "Other", sysId: S2, testIds: [] },
      ],
    },
  });
  assert.equal(byManifest.status, "pass", byManifest.message);
  assert.equal(calls[0].params.sysparm_query, `sys_idIN${S1}`);
});

test("fails on an empty suite", async () => {
  const tables = { ...clean(), [MEMBER]: [] };
  const { http } = makeHttp(tables);
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /1 configured ATF suite has no test, nested suites included: Smoke\./,
  );
  assert.deepEqual(kinds(result), ["suite-empty"]);
  assert.equal(result.findings[0].location.sysId, S1);
  assertNoSentinel(result);
});

test("a configured suite that is not found fails, never passes", async () => {
  const { http } = makeHttp(clean());
  const result = await run(http, { options: { atfSuites: [S1, S2] } });
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    new RegExp(`1 configured ATF suite was not found in ${SUITE}: ${S2}\\.`),
  );
  assert.deepEqual(kinds(result), ["suite-not-found"]);
});

test("an id that is not a sys_id fails, is counted and never shown", async () => {
  const { http, calls } = makeHttp(clean());
  const result = await run(http, {
    options: { atfSuites: [S1, `${SENTINEL}^ORactive=true`, "Smoke"] },
  });
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /2 configured ATF suite ids are not a 32-character sys_id/,
  );
  assert.deepEqual(kinds(result), ["suite-id-invalid"]);
  assertNoSentinel(result);
  // The valid id is still checked, and the invalid ones never reach a query.
  assert.equal(calls[0].params.sysparm_query, `sys_idIN${S1}`);
  for (const c of calls) assert.ok(!c.params.sysparm_query.includes(SENTINEL));
});

test("nested suites count: a parent whose tests sit in a child suite passes", async () => {
  const tables = {
    [SUITE]: [suite(S1, "Regression"), suite(S2, "Login", { parent: S1 })],
    [MEMBER]: [member(0x400, S2, T1)],
    [TEST]: [atfTest(T1, "Login works")],
    [STEP]: [step(0x300, T1)],
  };
  const { http, calls } = makeHttp(tables);
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /\(1 nested suite\)/);
  assert.deepEqual(
    calls.filter((c) => c.table === SUITE).map((c) => c.params.sysparm_query),
    [`sys_idIN${S1}`, `parentIN${S1}`, `parentIN${S2}`],
  );
  assert.equal(
    calls.find((c) => c.table === MEMBER).params.sysparm_query,
    `test_suiteIN${S1},${S2}`,
  );
});

test("an inactive nested suite warns and its tests do not count for the parent", async () => {
  const tables = {
    [SUITE]: [
      suite(S1, "Regression"),
      suite(S2, "Login", { parent: S1, active: "false" }),
    ],
    [MEMBER]: [member(0x400, S2, T1)],
    [TEST]: [atfTest(T1, "Login works")],
    [STEP]: [step(0x300, T1)],
  };
  const { http, calls } = makeHttp(tables);
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(result.message, /Regression/);
  assert.match(
    result.message,
    /1 ATF suite in the configured set is inactive.*: Login\./,
  );
  assert.deepEqual(kinds(result), ["suite-empty", "suite-inactive"]);
  // The inactive suite is not followed further.
  assert.ok(!calls.some((c) => c.params.sysparm_query === `parentIN${S2}`));
});

test("a suite cycle terminates", async () => {
  const tables = {
    [SUITE]: [suite(S1, "A", { parent: S2 }), suite(S2, "B", { parent: S1 })],
    [MEMBER]: [member(0x400, S2, T1)],
    [TEST]: [atfTest(T1, "Login works")],
    [STEP]: [step(0x300, T1)],
  };
  const { http, calls } = makeHttp(tables);
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.ok(calls.length < 10);
});

test("an inactive member test warns; a suite with only inactive tests fails", async () => {
  const two = {
    ...clean(),
    [MEMBER]: [member(0x400, S1, T1), member(0x401, S1, T2)],
    [TEST]: [
      atfTest(T1, "Login works"),
      atfTest(T2, "Old flow", { active: "false" }),
    ],
  };
  const warned = await run(makeHttp(two).http);
  assert.equal(warned.status, "warn");
  assert.match(
    warned.message,
    /1 member test is inactive and does not run: Old flow\./,
  );
  assert.deepEqual(kinds(warned), ["test-inactive"]);

  const none = {
    ...clean(),
    [TEST]: [atfTest(T1, "Login works", { active: "false" })],
  };
  const failed = await run(makeHttp(none).http);
  assert.equal(failed.status, "fail");
  assert.match(
    failed.message,
    /1 configured ATF suite has no active test, so it runs nothing: Smoke\./,
  );
  assert.deepEqual(kinds(failed), ["suite-no-active-test", "test-inactive"]);
});

test("an active test with no active step fails", async () => {
  for (const steps of [[], [step(0x300, T1, { active: "false" })]]) {
    const { http } = makeHttp({ ...clean(), [STEP]: steps });
    const result = await run(http);
    assert.equal(result.status, "fail");
    assert.match(
      result.message,
      new RegExp(
        `1 active ATF test has no active step in ${STEP}, so it asserts nothing: Login works\\.`,
      ),
    );
    assert.deepEqual(kinds(result), ["test-no-active-steps"]);
    assertNoSentinel(result);
  }
});

test("fail_on_server_error=false warns, and so does an unreadable value", async () => {
  const off = await run(
    makeHttp({
      ...clean(),
      [TEST]: [atfTest(T1, "Login works", { fose: "false" })],
    }).http,
  );
  assert.equal(off.status, "warn");
  assert.match(
    off.message,
    /1 active ATF test has fail_on_server_error=false, so a server error does not fail it: Login works\./,
  );
  assert.deepEqual(kinds(off), ["fail-on-server-error-off"]);

  // The column is not returned at all (absent from every row).
  const unknown = await run(
    makeHttp({
      ...clean(),
      [TEST]: [atfTest(T1, "Login works", { fose: null })],
    }).http,
  );
  assert.equal(unknown.status, "warn");
  assert.match(unknown.message, /no readable fail_on_server_error/);
  assert.deepEqual(kinds(unknown), ["fail-on-server-error-unknown"]);
});

test("a member link to no readable test warns", async () => {
  const tables = {
    ...clean(),
    [MEMBER]: [
      member(0x400, S1, T1),
      member(0x401, S1, T2),
      member(0x402, S1, ""),
    ],
  };
  const result = await run(makeHttp(tables).http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    new RegExp(
      `2 suite member links in ${MEMBER} point to no readable ${TEST} record\\.`,
    ),
  );
  assert.deepEqual(kinds(result), ["member-test-not-found"]);
});

test("the validation-step rule is opt-in and fails a test without a curated step", async () => {
  const tables = {
    ...clean(),
    [STEP]: [step(0x300, T1, { config: OTHER_CONFIG })],
  };
  // Off by default: any active step will do.
  assert.equal((await run(makeHttp(tables).http)).status, "pass");

  const on = {
    atfSuites: [S1],
    atfTestQuality: { validationStepConfigs: [VALIDATE] },
  };
  const failed = await run(makeHttp(tables).http, { options: on });
  assert.equal(failed.status, "fail");
  assert.match(
    failed.message,
    /1 active ATF test has no active step whose step_config is in options\.atfTestQuality\.validationStepConfigs, so it validates nothing: Login works\./,
  );
  assert.deepEqual(kinds(failed), ["test-no-validation-step"]);

  // An inactive validation step does not count.
  const inactive = {
    ...clean(),
    [STEP]: [
      step(0x300, T1, { config: OTHER_CONFIG }),
      step(0x301, T1, { active: "false" }),
    ],
  };
  assert.equal(
    (await run(makeHttp(inactive).http, { options: on })).status,
    "fail",
  );

  const passed = await run(makeHttp(clean()).http, { options: on });
  assert.equal(passed.status, "pass", passed.message);
  assert.match(passed.message, /and a validation step/);
});

test("invalid validation step ids are counted and ignored, never shown", async () => {
  const options = {
    atfSuites: [S1],
    atfTestQuality: { validationStepConfigs: [VALIDATE, SENTINEL, 7] },
  };
  const result = await run(makeHttp(clean()).http, { options });
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 entries of options\.atfTestQuality\.validationStepConfigs are not a 32-character sys_id and were ignored/,
  );
  assertNoSentinel(result);
  // The rules still ran on the reads, so the row examined the suites.
  assert.equal(rowExamines(result), true);
});

for (const [label, value] of [
  ["a string", SENTINEL],
  ["null", null],
  ["an array", [VALIDATE]],
  ["a list that is not an array", { validationStepConfigs: SENTINEL }],
  ["a list without a sys_id", { validationStepConfigs: [SENTINEL] }],
]) {
  test(`a malformed atfTestQuality (${label}) warns and the other rules still run`, async () => {
    const options = { atfSuites: [S1], atfTestQuality: value };
    const clear = await run(makeHttp(clean()).http, { options });
    assert.equal(clear.status, "warn");
    assert.match(clear.message, /validation-step rule was not applied/);
    assert.equal(rowExamines(clear), true);
    assertNoSentinel(clear);
    const empty = await run(makeHttp({ ...clean(), [MEMBER]: [] }).http, {
      options,
    });
    assert.equal(empty.status, "fail");
    assert.match(empty.message, /no test/);
  });
}

for (const read of ["suites", "children", "members", "tests", "steps"]) {
  test(`a security-trimmed ${read} read fails`, async () => {
    const { http } = makeHttp(clean(), { trim: { [read]: 2 } });
    const result = await run(http);
    assert.equal(result.status, "fail");
    assert.match(result.message, /security-trimmed/);
    assertNoSentinel(result);
  });
}

test("a trimmed zero-row read reports no absence findings it cannot prove", async () => {
  const { http } = makeHttp(
    { ...clean(), [MEMBER]: [] },
    { trim: { members: 3 } },
  );
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    new RegExp(`The ${MEMBER} read was security-trimmed`),
  );
  assert.doesNotMatch(result.message, /no test/);
  assert.deepEqual(kinds(result), []);
});

test("an ambiguous zero-row suite read warns, never passes or claims not found", async () => {
  const { http } = makeHttp(
    { ...clean(), [SUITE]: [] },
    { ambiguous: ["suites"] },
  );
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count/);
  assert.doesNotMatch(result.message, /not found/);
});

test("an ambiguous zero-row member read warns instead of failing as empty", async () => {
  const { http } = makeHttp(
    { ...clean(), [MEMBER]: [] },
    { ambiguous: ["members"] },
  );
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    new RegExp(`The ${MEMBER} read returned no rows and no pre-trim count`),
  );
  assert.doesNotMatch(result.message, /no test,/);
});

test("an ambiguous zero-row step read warns instead of failing as stepless", async () => {
  const { http } = makeHttp(
    { ...clean(), [STEP]: [] },
    { ambiguous: ["steps"] },
  );
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.doesNotMatch(result.message, /asserts nothing/);
});

test("an ambiguous zero-row child read keeps a suite with direct tests judged", async () => {
  const { http } = makeHttp(clean(), { ambiguous: ["children"] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /nested suites\) read returned no rows/);
});

test("rows the instance returns outside the filter are dropped", async () => {
  // An instance that ignored the filter would hand back unrelated rows.
  const queryFilter = (table, rows) =>
    table === STEP
      ? [
          ...rows,
          {
            sys_id: sid(0x3ff),
            test: T2,
            active: "true",
            step_config: VALIDATE,
          },
        ]
      : rows;
  const { http } = makeHttp({ ...clean(), [STEP]: [] }, { queryFilter });
  const result = await run(http);
  assert.equal(result.status, "fail");
  assert.deepEqual(kinds(result), ["test-no-active-steps"]);
});

test("suite ids are read in chunks of at most 100", async () => {
  const ids = Array.from({ length: 150 }, (_, i) => sid(0x1000 + i));
  const { http, calls } = makeHttp(clean());
  const result = await run(http, { options: { atfSuites: [S1, ...ids] } });
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /150 configured ATF suites were not found .* and 130 more\./,
  );
  const reads = calls.filter(
    (c) => c.table === SUITE && c.params.sysparm_query.startsWith("sys_idIN"),
  );
  assert.equal(reads.length, 2);
  for (const c of reads) {
    assert.ok(
      c.params.sysparm_query.slice("sys_idIN".length).split(",").length <= 100,
    );
  }
  // The listing names at most 20 suites; the findings carry every one.
  assert.equal(result.findings.length, 150);
});

for (const [label, mode] of [
  ["auth", { auth: true }],
  ["network", { network: true }],
  ["HTTP", { http: 500 }],
]) {
  test(`reports error on an ${label} error`, async () => {
    const { http } = makeHttp(clean(), { fail: { table: { [STEP]: mode } } });
    const result = await run(http);
    assert.equal(result.status, "error");
    assert.equal(rowExamines(result), false);
    assertNoSentinel(result);
  });
}

test("a missing ATF table skips with a warn, never a pass", async () => {
  const { http } = makeHttp(clean(), {
    fail: { table: { [SUITE]: { http: 404 } } },
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /not found/);
  assert.equal(rowExamines(result), false);
});

test("messages carry names and counts, never unrequested columns or step inputs", async () => {
  const tables = {
    [SUITE]: [suite(S1, "Smoke")],
    [MEMBER]: [member(0x400, S1, T1), member(0x401, S1, T2)],
    [TEST]: [
      atfTest(T1, "Login works", { fose: "false" }),
      atfTest(T2, "Old flow", { active: "false" }),
    ],
    [STEP]: [step(0x300, T1, { config: OTHER_CONFIG })],
  };
  const result = await run(makeHttp(tables).http, {
    options: {
      atfSuites: [S1, SENTINEL],
      atfTestQuality: { validationStepConfigs: [VALIDATE, SENTINEL] },
    },
  });
  assert.equal(result.status, "fail");
  assertNoSentinel(result);
  assert.ok(!result.message.includes(INSTANCE));
  assert.ok(!result.message.includes(OTHER_CONFIG));
});
