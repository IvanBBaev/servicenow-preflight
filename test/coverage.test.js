// The gate coverage summary (N-22): grouping, the one-line summary, the read
// (fake client only), the skip rule, the reporters and the CLI wiring.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  coverageLine,
  examinedTables,
  gateCoverage,
  readGateCoverage,
  rowExamines,
  withCoverage,
} from "../build/coverage.js";
import { defaultChecks } from "../build/checks/index.js";
import { createFakeSnClient } from "../build/http/fake.js";
import { evaluate, runPreflight } from "../build/index.js";
import { summarizeResults } from "../build/summary.js";
import { formatMarkdown } from "../build/report/markdown.js";
import { formatJson, toEnvelope } from "../build/report/json.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const SET = "0123456789abcdef0123456789abcdef";
const CHILD = "11111111111111111111111111111111";
const SCOPE_ID = "33333333333333333333333333333333";
const HEX = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const check = (name, tables, optionalTables) => ({
  name,
  description: name,
  meta: { tables, ...(optionalTables ? { optionalTables } : {}) },
  run: () => ({ name, status: "pass", message: "ok" }),
});
const row = (name, status, extra = {}) => ({
  name,
  status,
  message: "m",
  ...extra,
});
const records = (counts, extra = {}) => ({
  source: "update set",
  counts: new Map(Object.entries(counts)),
  unclassified: 0,
  ...extra,
});

const CHECKS = [
  check("scripts", ["sys_script", "sys_script_include"]),
  check("acls", ["sys_security_acl"], ["sys_ux_macroponent"]),
  check("pages", ["sys_ui_page"]),
  check("policies", ["sys_ui_policy"]),
];

// --- pure: which rows examine -------------------------------------------------

test("only rows of a check that executed its reads examine", () => {
  assert.equal(rowExamines(row("a", "pass")), true);
  assert.equal(rowExamines(row("a", "warn")), true);
  assert.equal(rowExamines(row("a", "fail")), true);
  assert.equal(rowExamines(row("a", "pass", { kind: "check" })), true);
  assert.equal(rowExamines(row("a", "error")), false, "a failed read");
  assert.equal(rowExamines(row("a", "fail", { kind: "runner" })), false);
  assert.equal(rowExamines(row("a", "warn", { kind: "baseline" })), false);
  assert.equal(rowExamines(row("a", "warn", { needs: "scope" })), false);
  for (const message of [
    "Skipped the ACL check: a table it reads was not found (HTTP 404).",
    "No source and target manifests to compare, so the test drift check was skipped.",
    "No ATF suite configured (set options.atfSuites); skipping.",
    "No translatable strings found; nothing to verify.",
    "No credentials configured; cannot verify authentication.",
    "Reachable, but the account has insufficient rights (HTTP 403).",
  ]) {
    assert.equal(rowExamines({ name: "a", status: "warn", message }), false);
  }
  assert.equal(rowExamines(row("a", "bogus")), false);
  assert.equal(
    rowExamines(row("a", "warn", { examined: false, message: "Any wording." })),
    false,
    "the marker decides, whatever the message says",
  );
  const off =
    "X check not configured — set options.x to enable it; nothing was read.";
  assert.equal(
    rowExamines({ name: "a", status: "pass", message: off }),
    false,
    "an opt-in check that is off",
  );
  const notApplicable =
    "Run authenticates with oauth; the basic-auth restriction does not apply — nothing was read.";
  assert.equal(
    rowExamines({ name: "a", status: "pass", message: notApplicable }),
    false,
    "a check that does not apply to the run",
  );
  const absent =
    "X tables not installed on the instance (x_table not found) — skipped; nothing was read.";
  assert.equal(
    rowExamines({ name: "a", status: "pass", message: absent }),
    false,
    "a check whose plugin is not installed",
  );
});

test("examinedTables unions tables and optional tables of executed checks", () => {
  const tables = examinedTables(CHECKS, [
    row("scripts", "fail"),
    row("acls", "pass"),
    row("pages", "error"),
    row("policies", "warn", { needs: "scope" }),
    row("not-in-pool", "pass"),
  ]);
  assert.deepEqual([...tables].sort(), [
    "sys_script",
    "sys_script_include",
    "sys_security_acl",
    "sys_ux_macroponent",
  ]);
});

// --- pure: grouping -------------------------------------------------------------

test("gateCoverage groups records by type and sorts the biggest first", () => {
  const c = gateCoverage(
    records(
      {
        sys_script: 5,
        sys_ui_policy: 7,
        sys_ui_page: 2,
        sys_hub_flow: 2,
        sys_security_acl: 1,
        empty: 0,
      },
      { unclassified: 3 },
    ),
    CHECKS,
    [row("scripts", "pass"), row("acls", "warn"), row("pages", "error")],
  );
  assert.deepEqual(c, {
    source: "update set",
    complete: true,
    records: 20,
    examinedRecords: 6,
    notExaminedRecords: 11,
    notExaminedTypes: 3,
    unclassified: 3,
    types: [
      { table: "sys_ui_policy", records: 7, examined: false },
      { table: "sys_script", records: 5, examined: true },
      { table: "sys_hub_flow", records: 2, examined: false },
      { table: "sys_ui_page", records: 2, examined: false },
      { table: "sys_security_acl", records: 1, examined: true },
    ],
  });
});

test("an incomplete read keeps its note and is never complete", () => {
  const c = gateCoverage(
    records({ sys_script: 1 }, { note: "the read was ACL-trimmed" }),
    CHECKS,
    [row("scripts", "pass")],
  );
  assert.equal(c.complete, false);
  assert.equal(c.note, "the read was ACL-trimmed");
});

// --- pure: the line -------------------------------------------------------------

test("the line names the counts and the top three not-examined types", () => {
  const c = gateCoverage(
    records(
      { a: 9, b: 4, c: 3, d: 2, e: 1, sys_script: 10 },
      { unclassified: 2 },
    ),
    CHECKS,
    [row("scripts", "pass")],
  );
  assert.equal(
    coverageLine(c),
    "Coverage (update set): examined 10 of 31 records; 19 records of 5 types were not examined by any check (a 9, b 4, c 3, +2 more types); 2 records unclassified.",
  );
  const one = gateCoverage(records({ a: 1, sys_script: 1 }), CHECKS, [
    row("scripts", "pass"),
  ]);
  assert.equal(
    coverageLine(one),
    "Coverage (update set): examined 1 of 2 records; 1 record of 1 type was not examined by any check (a 1).",
  );
});

test("full coverage, a zero-record release and incomplete reads", () => {
  const all = gateCoverage(
    records({ sys_script: 3 }, { source: "scope" }),
    CHECKS,
    [row("scripts", "pass")],
  );
  assert.equal(coverageLine(all), "Coverage (scope): examined all 3 records.");
  const none = gateCoverage(records({}), CHECKS, [row("scripts", "pass")]);
  assert.equal(coverageLine(none), undefined, "zero records: no line");
  assert.equal(coverageLine(undefined), undefined);
  const failed = gateCoverage(
    records({}, { note: "the record read was refused (HTTP 403)" }),
    CHECKS,
    [],
  );
  assert.equal(
    coverageLine(failed),
    "Coverage (update set): not available, the record read was refused (HTTP 403).",
  );
  const trimmed = gateCoverage(
    records(
      { sys_script: 2, a: 1 },
      { note: "the read was ACL-trimmed on sys_update_xml" },
    ),
    CHECKS,
    [row("scripts", "pass")],
  );
  assert.equal(
    coverageLine(trimmed),
    "Coverage (update set): incomplete, the read was ACL-trimmed on sys_update_xml; examined 2 of 3 records; 1 record of 1 type was not examined by any check (a 1) of those read.",
  );
  assert.doesNotMatch(coverageLine(trimmed), /examined all/);
});

// --- the read (fake client) -------------------------------------------------------

const DB_OBJECTS = [
  ["m", "sys_metadata", ""],
  ["s", "sys_script", "m"],
  ["p", "sys_ui_policy", "m"],
  ["d", "sys_dictionary", "m"],
  ["u", "sys_user", ""],
  ["uhr", "sys_user_has_role", ""],
].map(([sys_id, name, super_class]) => ({ sys_id, name, super_class }));

function setCtx(fixtures = {}, extra = {}) {
  const reads = [];
  const http = createFakeSnClient({
    totalCounts: {
      sys_update_set: 0,
      sys_update_xml: 0,
      ...fixtures.totalCounts,
    },
    tables: {
      sys_update_set: [{ sys_id: SET }, { sys_id: CHILD, parent: SET }],
      sys_update_xml: [
        { sys_id: "1", update_set: SET, name: `sys_script_${HEX}` },
        {
          sys_id: "2",
          update_set: SET,
          name: `sys_script_${HEX.replace(/a/g, "b")}`,
        },
        { sys_id: "3", update_set: CHILD, name: `sys_user_has_role_${HEX}` },
        { sys_id: "4", update_set: SET, name: "sys_dictionary_x_app_t_u_note" },
        { sys_id: "5", update_set: SET, name: `x_unknown_${HEX}` },
        { sys_id: "6", update_set: "elsewhere", name: `sys_ui_policy_${HEX}` },
      ],
      sys_db_object: DB_OBJECTS,
      ...fixtures.tables,
    },
    ...(fixtures.fail ? { fail: fixtures.fail } : {}),
    ...(fixtures.maxRows ? { maxRows: fixtures.maxRows } : {}),
  });
  const spy = {
    ...http,
    table: (name) => {
      reads.push(name);
      return http.table(name);
    },
  };
  return {
    reads,
    ctx: {
      instanceUrl: "https://x.service-now.com",
      http: spy,
      updateSetId: SET,
      ...extra,
    },
  };
}

const RAN = [
  check("scripts", ["sys_script"]),
  check("dict", ["sys_dictionary"]),
];

test("readGateCoverage with no scope or update set reads nothing", async () => {
  const { ctx, reads } = setCtx({}, { updateSetId: undefined, scope: " " });
  assert.equal(await readGateCoverage(ctx, RAN, []), undefined);
  assert.deepEqual(reads, []);
});

test("update set mode: the set and its batched children, by resolved class", async () => {
  const { ctx, reads } = setCtx();
  const c = await readGateCoverage(ctx, RAN, [row("scripts", "pass")]);
  assert.deepEqual(c, {
    source: "update set",
    complete: true,
    records: 5,
    examinedRecords: 2,
    notExaminedRecords: 2,
    notExaminedTypes: 2,
    unclassified: 1,
    types: [
      { table: "sys_script", records: 2, examined: true },
      { table: "sys_dictionary", records: 1, examined: false },
      { table: "sys_user_has_role", records: 1, examined: false },
    ],
  });
  assert.equal(reads.filter((t) => t === "sys_db_object").length, 1);
});

test("the update set wins over the scope", async () => {
  const { ctx } = setCtx({}, { scope: "x_app" });
  assert.equal((await readGateCoverage(ctx, RAN, [])).source, "update set");
});

test("an empty update set reads no table list and has no line", async () => {
  const { ctx, reads } = setCtx({ tables: { sys_update_xml: [] } });
  const c = await readGateCoverage(ctx, RAN, []);
  assert.equal(c.complete, true);
  assert.equal(c.records, 0);
  assert.equal(coverageLine(c), undefined);
  assert.ok(!reads.includes("sys_db_object"));
});

test("an empty table list needs a count to confirm coverage", async () => {
  for (const count of [undefined, 0, 3]) {
    const { ctx, reads } = setCtx({
      tables: { sys_db_object: [] },
      totalCounts: { sys_db_object: count },
    });
    const c = await readGateCoverage(ctx, RAN, [row("scripts", "pass")]);
    assert.equal(c.complete, count === 0);
    assert.equal(c.records, 5);
    assert.equal(c.unclassified, 5);
    assert.equal(c.examinedRecords, 0);
    assert.equal(reads.filter((t) => t === "sys_db_object").length, 1);
    if (count === undefined) {
      assert.match(
        coverageLine(c),
        /incomplete, sys_db_object returned no rows and no pre-trim count/,
      );
    } else if (count > 0) {
      assert.match(c.note, /sys_db_object\) was ACL-trimmed/);
      assert.doesNotMatch(c.note, /no pre-trim count/);
    } else {
      assert.equal(c.note, undefined);
    }
  }
});

test("trimmed reads are incomplete, with a note", async () => {
  const trimmedXml = await readGateCoverage(
    setCtx({ totalCounts: { sys_update_xml: 50 } }).ctx,
    RAN,
    [],
  );
  assert.equal(trimmedXml.complete, false);
  assert.match(trimmedXml.note, /ACL-trimmed on sys_update_xml/);
  const trimmedClasses = await readGateCoverage(
    setCtx({ totalCounts: { sys_db_object: 999 } }).ctx,
    RAN,
    [],
  );
  assert.equal(trimmedClasses.complete, false);
  assert.match(trimmedClasses.note, /sys_db_object\) was ACL-trimmed/);
  assert.equal(trimmedClasses.records, 5, "counts of what was visible");
});

test("a failed or capped read never throws and never claims coverage", async () => {
  const cases = [
    [
      { fail: { table: { sys_update_xml: { forbidden: true } } } },
      /refused \(HTTP 403\)/,
    ],
    [
      { fail: { table: { sys_db_object: { http: 500 } } } },
      /failed \(HTTP 500\)/,
    ],
    [
      { fail: { table: { sys_update_set: { network: true } } } },
      /failed \(network\)/,
    ],
    [{ maxRows: 2 }, /hit the 2-row cap/],
  ];
  for (const [fixtures, note] of cases) {
    const c = await readGateCoverage(setCtx(fixtures).ctx, RAN, [
      row("scripts", "pass"),
    ]);
    assert.equal(c.complete, false);
    assert.match(c.note, note);
    assert.equal(c.records, 0);
    assert.deepEqual(c.types, []);
    assert.match(coverageLine(c), /^Coverage \(update set\): not available, /);
    assert.doesNotMatch(coverageLine(c), /https?:|x\.service-now/);
  }
});

test("scope mode groups the scope's sys_metadata rows by sys_class_name", async () => {
  const http = createFakeSnClient({
    totalCounts: { sys_metadata: 0 },
    tables: {
      sys_scope: [{ sys_id: SCOPE_ID, scope: "x_app" }],
      sys_metadata: [
        { sys_id: "1", sys_scope: SCOPE_ID, sys_class_name: "sys_script" },
        { sys_id: "2", sys_scope: SCOPE_ID, sys_class_name: "sys_ui_policy" },
        { sys_id: "3", sys_scope: SCOPE_ID, sys_class_name: "sys_ui_policy" },
        { sys_id: "4", sys_scope: SCOPE_ID, sys_class_name: "bad^name" },
        { sys_id: "5", sys_scope: "other", sys_class_name: "sys_script" },
      ],
    },
  });
  const ctx = {
    instanceUrl: "https://x.service-now.com",
    http,
    scope: "x_app",
  };
  const c = await readGateCoverage(ctx, RAN, [row("scripts", "pass")]);
  assert.equal(c.source, "scope");
  assert.equal(c.complete, true);
  assert.equal(c.records, 4);
  assert.equal(c.unclassified, 1);
  assert.deepEqual(c.types, [
    { table: "sys_ui_policy", records: 2, examined: false },
    { table: "sys_script", records: 1, examined: true },
  ]);
  const missing = await readGateCoverage(
    { ...ctx, http: createFakeSnClient({}), scope: "x_none" },
    RAN,
    [],
  );
  assert.equal(missing.complete, false);
  assert.match(missing.note, /scope was not found/);
});

// --- skips never count as examined ----------------------------------------------

/**
 * A spy client that records the tables a check read successfully (Table API
 * helpers and raw `GET /api/now/table/<t>` requests).
 */
function spyClient(http, reads) {
  const ok = (name) => (value) => {
    reads.add(name);
    return value;
  };
  return {
    ...http,
    table(name) {
      const t = http.table(name);
      return {
        get: (...a) => t.get(...a).then(ok(name)),
        query: (...a) => t.query(...a).then(ok(name)),
        queryWithMeta: (...a) => t.queryWithMeta(...a).then(ok(name)),
      };
    },
    request(method, path, opts) {
      const m = /^\/api\/now\/table\/([^/?]+)/.exec(path);
      const p = http.request(method, path, opts);
      return m ? p.then(ok(m[1])) : p;
    },
  };
}

const AUTH = { kind: "basic", user: "ci.user", pass: "secret" };
const SCENARIOS = {
  "no inputs, no credentials": { fixtures: {}, ctx: {} },
  "credentials, no scope or update set": { fixtures: {}, ctx: { auth: AUTH } },
  "every table missing (404)": {
    fixtures: { fail: { http: 404 } },
    ctx: { auth: AUTH, scope: "x_app", updateSetId: SET },
  },
  "every table forbidden (403)": {
    fixtures: { fail: { forbidden: true } },
    ctx: { auth: AUTH, scope: "x_app", updateSetId: SET },
  },
  "inputs set, tables empty, no options": {
    fixtures: {
      tables: {
        sys_scope: [{ sys_id: SCOPE_ID, scope: "x_app" }],
        sys_update_set: [{ sys_id: SET, state: "complete" }],
      },
    },
    ctx: { auth: AUTH, scope: "x_app", updateSetId: SET },
  },
};

test("a default check's row counts as examined only after it read one of its tables", async () => {
  let examined = 0;
  let notExamined = 0;
  const offenders = [];
  const unmarked = [];
  for (const [label, scenario] of Object.entries(SCENARIOS)) {
    for (const c of defaultChecks) {
      const declared = [
        ...(c.meta?.tables ?? []),
        ...(c.meta?.optionalTables ?? []),
      ];
      if (declared.length === 0) continue;
      const reads = new Set();
      const http = spyClient(createFakeSnClient(scenario.fixtures), reads);
      const report = await runPreflight(
        { instanceUrl: "https://x.service-now.com", http, ...scenario.ctx },
        [c],
        { timeoutMs: 20_000 },
      );
      const own = report.results.find((r) => r.name === c.name);
      const counted = own !== undefined && rowExamines(own);
      if (counted) examined += 1;
      else notExamined += 1;
      // The marker, not the wording, says that a built-in check read nothing.
      if (own !== undefined && own.status !== "error") {
        const marked = own.examined === false;
        if (marked === counted || marked !== (own.skipReason !== undefined)) {
          unmarked.push(`${label}: ${c.name} [${own.status}] ${own.message}`);
        }
        // A pass is right only where the check has nothing to judge.
        if (
          marked &&
          own.status !== "warn" &&
          own.skipReason !== "notApplicable"
        )
          unmarked.push(`not warn: ${c.name}`);
      }
      if (counted && !declared.some((t) => reads.has(t))) {
        offenders.push(`${label}: ${c.name} [${own.status}] ${own.message}`);
      }
    }
  }
  assert.deepEqual(offenders, [], "a skip was counted as examined");
  assert.deepEqual(unmarked, [], "a skip row without its marker");
  // Not vacuous: both outcomes occur across the scenarios.
  assert.ok(examined > 0, "some rows examine");
  assert.ok(notExamined > 0, "some rows skip");
});

// --- verdict and reporters --------------------------------------------------------

const SAMPLE = gateCoverage(
  records({ sys_ui_policy: 3, sys_script: 2 }, { unclassified: 1 }),
  CHECKS,
  [row("scripts", "pass")],
);

test("coverage never changes ok, the summary or the rows", () => {
  const raw = summarizeResults([row("scripts", "pass"), row("pages", "warn")]);
  const withIt = withCoverage(raw, SAMPLE);
  assert.equal(withIt.ok, raw.ok);
  assert.deepEqual(withIt.summary, raw.summary);
  assert.deepEqual(withIt.results, raw.results);
  assert.equal(withCoverage(raw, undefined), raw);
  for (const failOn of ["fail", "warn"]) {
    const a = evaluate(raw, { failOn });
    const b = evaluate(withIt, { failOn });
    assert.equal(b.ok, a.ok, failOn);
    assert.deepEqual(b.report.results, a.report.results);
    assert.deepEqual(b.report.coverage, SAMPLE, "evaluate keeps it");
  }
  const failing = withCoverage(summarizeResults([row("x", "fail")]), {
    ...SAMPLE,
    complete: false,
    note: "the record read failed",
  });
  assert.equal(evaluate(failing).ok, false);
  assert.equal(evaluate(withCoverage(raw, failing.coverage)).ok, true);
});

test("markdown shows the line and every record type", () => {
  const md = formatMarkdown(
    withCoverage(summarizeResults([row("scripts", "pass")]), SAMPLE),
  );
  assert.match(
    md,
    /\*\*Coverage \\\(update set\\\): examined 2 of 6 records; 3 records of 1 type were not examined by any check \\\(sys\\_ui\\_policy 3\\\); 1 record unclassified\.\*\*/,
  );
  assert.match(md, /\| `sys_ui_policy` \| 3 \| no \|/);
  assert.match(md, /\| `sys_script` \| 2 \| yes \|/);
  assert.match(md, /\| _unclassified_ \| 1 \| no \|/);
  const incomplete = formatMarkdown(
    withCoverage(summarizeResults([]), {
      ...SAMPLE,
      complete: false,
      note: "the read was ACL-trimmed on sys_update_xml",
    }),
  );
  assert.match(incomplete, /_No checks ran\._/);
  assert.match(incomplete, /⚠️ \*\*Coverage \\\(update set\\\): incomplete, /);
  const none = formatMarkdown(summarizeResults([row("scripts", "pass")]));
  assert.doesNotMatch(none, /Coverage/);
});

test("the json envelope carries the full coverage object", () => {
  const report = withCoverage(
    summarizeResults([row("scripts", "pass")]),
    SAMPLE,
  );
  const parsed = JSON.parse(
    formatJson(toEnvelope([{ report }], { version: "0" })),
  );
  assert.deepEqual(parsed.runs[0].report.coverage, SAMPLE);
});

// --- CLI ------------------------------------------------------------------------

function runCli(args, env = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_")) delete clean[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: tmpdir(),
    env: { ...clean, SNPF_USER: "ci.user", SNPF_PASS: "secret", ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * A local instance answering every table with its seeded rows (the query is
 * ignored). `refuse` tables answer 403.
 */
async function startInstance(tables, refuse = []) {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const table = url.pathname.replace("/api/now/table/", "");
    if (refuse.includes(table)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: "denied" }, status: "failure" }),
      );
      return;
    }
    const result = tables[table] ?? [];
    res.writeHead(200, {
      "content-type": "application/json",
      "x-total-count": String(result.length),
    });
    res.end(JSON.stringify({ result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

const RELEASE = {
  sys_scope: [{ sys_id: SCOPE_ID, scope: "x_app" }],
  sys_update_set: [{ sys_id: SET, state: "complete" }],
  sys_update_xml: [
    { sys_id: "1", name: `sys_ui_page_${HEX}` },
    { sys_id: "2", name: `sys_ui_policy_${HEX}` },
    { sys_id: "3", name: `sys_ui_policy_${HEX.replace(/a/g, "c")}` },
  ],
  sys_db_object: [
    { sys_id: "m", name: "sys_metadata", super_class: "" },
    { sys_id: "pg", name: "sys_ui_page", super_class: "m" },
    { sys_id: "po", name: "sys_ui_policy", super_class: "m" },
  ],
};

test("CLI run: --only leaves the skipped checks' tables not examined", async () => {
  const instance = await startInstance(RELEASE);
  try {
    // The update set is the release; the scope lets scoped checks run.
    const base = [
      "run",
      "-i",
      instance.url,
      "--update-set",
      SET,
      "--scope",
      "x_app",
    ];
    const pretty = await runCli([...base, "--only", "update-set-state"]);
    assert.match(
      pretty.stdout,
      /\nCoverage \(update set\): examined 0 of 3 records; 3 records of 2 types were not examined by any check \(sys_ui_policy 2, sys_ui_page 1\)\.\n$/,
    );
    const json = await runCli([
      ...base,
      "--only",
      "update-set-state,ui-page-acl",
      "--format",
      "json",
    ]);
    const { coverage } = JSON.parse(json.stdout).runs[0].report;
    assert.equal(coverage.complete, true);
    assert.deepEqual(coverage.types, [
      { table: "sys_ui_policy", records: 2, examined: false },
      { table: "sys_ui_page", records: 1, examined: true },
    ]);
    assert.doesNotMatch(
      json.stderr,
      /Coverage/,
      "json carries it in the document",
    );
  } finally {
    await instance.stop();
  }
});

test("CLI run: a failing coverage read is a warn note and keeps the exit code", async () => {
  // No sys_scope row: the scope cannot be resolved.
  const release = { ...RELEASE };
  delete release.sys_scope;
  const healthy = await startInstance(release);
  const broken = await startInstance(release, ["sys_update_xml"]);
  try {
    for (const format of ["pretty", "json", "junit"]) {
      const args = (url) => [
        "run",
        "-i",
        url,
        "--scope",
        "x_none",
        "--only",
        "instance-url-configured",
        "--format",
        format,
      ];
      // Scope mode with an unknown scope: the coverage read cannot resolve it.
      const a = await runCli(args(healthy.url));
      const b = await runCli(args(broken.url));
      assert.equal(a.status, b.status, format);
      if (format !== "json") {
        // pretty: in the report on stdout; junit: one line on stderr.
        assert.match(
          format === "pretty" ? a.stdout : a.stderr,
          /^! Coverage \(scope\): not available, the scope was not found/m,
          format,
        );
      }
      if (format === "json") {
        const report = JSON.parse(a.stdout).runs[0].report;
        assert.equal(report.coverage.complete, false);
        assert.match(report.coverage.note, /scope was not found/);
        assert.doesNotMatch(a.stderr, /Coverage/);
        assert.equal(
          report.summary.warn +
            report.summary.fail +
            report.summary.pass +
            report.summary.error,
          report.results.length,
        );
      }
      if (format === "junit") {
        assert.match(a.stdout, /^<\?xml/, "stdout stays parseable");
        assert.doesNotMatch(a.stdout, /Coverage/);
      }
    }
    // Update set mode with sys_update_xml refused: same exit, a warn note.
    const args = (url) => [
      "run",
      "-i",
      url,
      "--update-set",
      SET,
      "--only",
      "instance-url-configured",
    ];
    const ok = await runCli(args(healthy.url));
    const refused = await runCli(args(broken.url));
    assert.equal(refused.status, ok.status);
    assert.match(
      refused.stdout,
      /\n! Coverage \(update set\): not available, the record read was refused \(HTTP 403\)\.\n$/,
    );
    assert.doesNotMatch(refused.stdout + refused.stderr, /127\.0\.0\.1/);
  } finally {
    await healthy.stop();
    await broken.stop();
  }
});

test("CLI run: a zero-record release, or no scope or update set, prints no line", async () => {
  const instance = await startInstance({ ...RELEASE, sys_update_xml: [] });
  try {
    const empty = await runCli([
      "run",
      "-i",
      instance.url,
      "--update-set",
      SET,
      "--only",
      "update-set-state",
    ]);
    assert.doesNotMatch(empty.stdout + empty.stderr, /Coverage/);
    const noInput = await runCli([
      "run",
      "-i",
      instance.url,
      "--only",
      "instance-url-configured",
      "--format",
      "json",
    ]);
    assert.equal(JSON.parse(noInput.stdout).runs[0].report.coverage, undefined);
  } finally {
    await instance.stop();
  }
});
