/* eslint-disable no-control-regex -- the assertions look for control characters. */
// The commit-order planner (N-26): the pure plan (chain, batch, cycle, tie),
// the read against a fake client (fail closed), and the `order` CLI against
// a local 127.0.0.1 instance that evaluates the encoded queries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  formatOrderPlan,
  parseRecordedAt,
  planCommitOrder,
  readCommitPlan,
} from "../build/order.js";
import { createFakeSnClient } from "../build/http/fake.js";
import { applyEncodedQuery } from "../build/http/fake-query.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "cccccccccccccccccccccccccccccccc";
const D = "dddddddddddddddddddddddddddddddd";
const KID = "11111111111111111111111111111111";
const rec = (n) => `sys_script_include_${String(n).padStart(32, "0")}`;

/** Every permutation of `items`. */
function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((p) => [
      x,
      ...p,
    ]),
  );
}

const ids = (plan) => plan.order.map((s) => s.sysId);

// --- pure ------------------------------------------------------------------------

test("sys_recorded_at parses as a hexadecimal counter, else not at all", () => {
  assert.equal(parseRecordedAt("18f2b2c3a1a0000001"), 0x18f2b2c3a1a0000001n);
  assert.equal(parseRecordedAt(" 1A "), 26n);
  assert.ok(parseRecordedAt("9") < parseRecordedAt("10"));
  for (const bad of ["", " ", "2026-12-01 10:00:00", "0x1f", "-1", "1.5"]) {
    assert.equal(parseRecordedAt(bad), undefined, bad);
  }
  assert.equal(parseRecordedAt("f".repeat(33)), undefined);
});

test("a chain: the set with the newer version commits later, whatever the input order", () => {
  const sets = [
    { sysId: A, name: "Base" },
    { sysId: B, name: "Fix" },
    { sysId: C, name: "Hotfix" },
  ];
  // r1: A older than B; r2: B older than C; r3 only in C.
  const records = [
    { set: B, name: rec(1), recordedAt: 20n },
    { set: A, name: rec(1), recordedAt: 10n },
    { set: C, name: rec(2), recordedAt: 40n },
    { set: B, name: rec(2), recordedAt: 30n },
    { set: C, name: rec(3), recordedAt: 1n },
  ];
  const first = planCommitOrder({ sets, records });
  assert.equal(first.status, "ordered");
  assert.deepEqual(ids(first), [A, B, C]);
  assert.deepEqual(
    first.edges.map((e) => [e.before, e.after, e.records]),
    [
      [A, B, [rec(1)]],
      [B, C, [rec(2)]],
    ],
  );
  assert.deepEqual(
    first.order.map((s) => s.records),
    [1, 2, 2],
  );
  for (const s of permutations(sets)) {
    for (const r of [records, [...records].reverse()]) {
      assert.deepEqual(planCommitOrder({ sets: s, records: r }), first);
    }
  }
  const text = formatOrderPlan(first);
  assert.match(text, /^Commit order for 3 update sets:\n/);
  assert.match(text, /1\. Base \(a{32}\), 1 record\n/);
  assert.match(
    text,
    /2\. Fix \(b{32}\), 2 records — after #1 \(newer versions of 1 shared record\)/,
  );
});

test("the newest version inside a set counts, and a record in three sets orders every pair", () => {
  const plan = planCommitOrder({
    sets: [
      { sysId: A, name: "" },
      { sysId: B, name: "" },
      { sysId: C, name: "" },
    ],
    records: [
      { set: A, name: rec(1), recordedAt: 50n },
      { set: A, name: rec(1), recordedAt: 5n },
      { set: B, name: rec(1), recordedAt: 30n },
      { set: C, name: rec(1), recordedAt: 40n },
    ],
  });
  assert.equal(plan.status, "ordered");
  assert.deepEqual(ids(plan), [B, C, A]);
  assert.equal(plan.edges.length, 3);
  // A blank name shows the sys_id.
  assert.equal(plan.order[0].name, B);
});

test("independent sets are ordered by sys_id", () => {
  const plan = planCommitOrder({
    sets: [
      { sysId: D, name: "d" },
      { sysId: B, name: "b" },
      { sysId: C, name: "c" },
    ],
    records: [{ set: D, name: rec(1), recordedAt: 1n }],
  });
  assert.deepEqual(ids(plan), [B, C, D]);
  assert.deepEqual(plan.edges, []);
});

test("a batch: the base commits before a listed set batched under it", () => {
  const plan = planCommitOrder({
    sets: [
      { sysId: A, name: "Child", batchedUnder: D },
      { sysId: D, name: "Base" },
      { sysId: B, name: "Other" },
    ],
    records: [
      { set: B, name: rec(1), recordedAt: 1n },
      { set: D, name: rec(1), recordedAt: 2n },
    ],
  });
  assert.equal(plan.status, "ordered");
  assert.deepEqual(ids(plan), [B, D, A]);
  assert.deepEqual(plan.order[2], {
    sysId: A,
    name: "Child",
    records: 0,
    batchedUnder: D,
  });
  assert.deepEqual(
    plan.edges.find((e) => e.after === A),
    { before: D, after: A, batch: true, records: [] },
  );
  assert.match(
    formatOrderPlan(plan),
    /3\. Child .* — after #2 \(batched under it\)/,
  );
});

test("a cycle needs a merge and yields no order", () => {
  const plan = planCommitOrder({
    sets: [
      { sysId: B, name: "Two" },
      { sysId: A, name: "One" },
      { sysId: C, name: "Free" },
    ],
    records: [
      { set: A, name: rec(1), recordedAt: 1n },
      { set: B, name: rec(1), recordedAt: 2n },
      { set: B, name: rec(2), recordedAt: 3n },
      { set: A, name: rec(2), recordedAt: 4n },
    ],
  });
  assert.equal(plan.status, "blocked");
  assert.equal(plan.order, undefined);
  assert.deepEqual(plan.cycles, [[A, B]]);
  assert.deepEqual(plan.ties, []);
  assert.deepEqual(
    plan.sets.map((s) => s.sysId),
    [A, B, C],
  );
  const text = formatOrderPlan(plan);
  assert.match(text, /^Cannot order 3 update sets: no commit order is safe\./);
  assert.match(text, /Cycle — merge these sets into one: One \(a{32}\), Two/);
  assert.match(
    text,
    /Two \(b{32}\) after One \(a{32}\) \(newer versions of 1 shared record: sys_script_include_0+1\)/,
  );
  assert.doesNotMatch(text, /^\s+\d+\./m);
});

test("a batch link against the record order is a cycle, too", () => {
  const plan = planCommitOrder({
    sets: [
      { sysId: A, name: "Base" },
      { sysId: B, name: "Child", batchedUnder: A },
    ],
    records: [
      { set: B, name: rec(1), recordedAt: 1n },
      { set: A, name: rec(1), recordedAt: 2n },
    ],
  });
  assert.equal(plan.status, "blocked");
  assert.deepEqual(plan.cycles, [[A, B]]);
});

test("a tie on a shared record and a set batched under an unlisted set block", () => {
  const tie = planCommitOrder({
    sets: [
      { sysId: A, name: "One" },
      { sysId: B, name: "Two" },
    ],
    records: [
      { set: A, name: rec(1), recordedAt: 7n },
      { set: B, name: rec(1), recordedAt: 7n },
    ],
  });
  assert.equal(tie.status, "blocked");
  assert.deepEqual(tie.ties, [{ sets: [A, B], records: [rec(1)] }]);
  assert.deepEqual(tie.cycles, []);
  assert.match(
    formatOrderPlan(tie),
    /Tie — One .* and Two .* same sys_recorded_at/,
  );

  const outside = planCommitOrder({
    sets: [
      { sysId: A, name: "One", outside: true },
      { sysId: B, name: "Two" },
    ],
    records: [],
  });
  assert.equal(outside.status, "blocked");
  assert.deepEqual(outside.outside, [A]);
  assert.match(
    formatOrderPlan(outside),
    /Batch — One .* is batched under an update set that is not listed/,
  );
});

test("set and record names are neutralised in the plan and its text", () => {
  const hostile = "x\n::error::pwned\u001b[2K##vso[task.setvariable]";
  const plan = planCommitOrder({
    sets: [
      { sysId: A, name: hostile },
      { sysId: B, name: "ok" },
    ],
    records: [
      { set: A, name: `${hostile}1`, recordedAt: 1n },
      { set: B, name: `${hostile}1`, recordedAt: 1n },
    ],
  });
  const out = `${formatOrderPlan(plan)}${JSON.stringify(plan)}`;
  assert.doesNotMatch(out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.doesNotMatch(out, /^\s*::/m);
  assert.doesNotMatch(out, /##vso\[/);
  assert.equal(formatOrderPlan(plan).split("\n").length, 3);
});

// --- the read (fake client) ----------------------------------------------------------

function xml(n, set, recordedAt, extra = {}) {
  return {
    sys_id: String(n).padStart(32, "e"),
    name: rec(n % 10),
    update_set: set,
    sys_recorded_at: recordedAt,
    payload: "<record_update>secret value</record_update>",
    ...extra,
  };
}

const SETS = [
  { sys_id: A, name: "Base", parent: "" },
  { sys_id: B, name: "Fix", parent: "" },
  { sys_id: KID, name: "Base child", parent: A },
];

function planCtx(fixtures = {}) {
  const reads = [];
  const http = createFakeSnClient({
    totalCounts: { sys_update_set: 0, sys_update_xml: 0, ...fixtures.totals },
    tables: {
      sys_update_set: SETS,
      // rec(1): the base's unlisted child is older than Fix; rec(2) only in A.
      sys_update_xml: [
        xml(1, KID, "18f0000000a0000001"),
        xml(11, B, "18f0000000b0000001"),
        xml(2, A, "18f0000000c0000001"),
      ],
      ...fixtures.tables,
    },
    ...(fixtures.fail ? { fail: fixtures.fail } : {}),
    ...(fixtures.maxRows ? { maxRows: fixtures.maxRows } : {}),
  });
  const spy = {
    ...http,
    table: (name) => {
      const table = http.table(name);
      return {
        ...table,
        queryWithMeta: (params, opts) => {
          reads.push({ table: name, ...params });
          return table.queryWithMeta(params, opts);
        },
      };
    },
  };
  return {
    reads,
    ctx: { instanceUrl: "https://x.service-now.com", http: spy },
  };
}

test("the read attributes a batched child to its listed base and never asks for the payload", async () => {
  const { ctx, reads } = planCtx();
  const plan = await readCommitPlan(ctx, [B, A]);
  assert.equal(plan.status, "ordered", JSON.stringify(plan));
  assert.deepEqual(ids(plan), [A, B]);
  assert.deepEqual(plan.edges, [
    { before: A, after: B, batch: false, records: [rec(1)] },
  ]);
  assert.equal(plan.order[0].records, 2);
  for (const r of reads) {
    assert.doesNotMatch(r.sysparm_fields, /payload/);
    assert.equal(r.sysparm_limit, undefined);
  }
  const xmlRead = reads.find((r) => r.table === "sys_update_xml");
  assert.equal(xmlRead.sysparm_query, `update_setIN${KID},${A},${B}`);
  // The argument order does not reach the instance either.
  const again = planCtx();
  assert.deepEqual(await readCommitPlan(again.ctx, [A, B]), plan);
  assert.deepEqual(again.reads, reads);
});

test("a listed set batched under another listed set, or under an unlisted one", async () => {
  const listedChild = await readCommitPlan(planCtx().ctx, [KID, A, B]);
  assert.equal(listedChild.status, "ordered");
  assert.equal(listedChild.order.find((s) => s.sysId === KID).batchedUnder, A);
  // KID (older rec(1)) must precede B, and follows A as its batch.
  assert.deepEqual(ids(listedChild), [A, KID, B]);

  const orphan = await readCommitPlan(planCtx().ctx, [KID, B]);
  assert.equal(orphan.status, "blocked");
  assert.deepEqual(orphan.outside, [KID]);
});

test("fail closed: a missing set, trimmed, ambiguous, failed and capped reads are unreadable", async () => {
  const cases = [
    [
      "missing set",
      planCtx(),
      [A, D],
      /1 listed update set was not found \(or cannot be read\): d{32}/,
    ],
    [
      "trimmed set read",
      planCtx({ totals: { sys_update_set: 9 } }),
      [A, B],
      /ACL-trimmed on sys_update_set/,
    ],
    [
      "trimmed xml read",
      planCtx({ totals: { sys_update_xml: 9 } }),
      [A, B],
      /ACL-trimmed on sys_update_xml/,
    ],
    [
      "ambiguous zero-row xml read",
      planCtx({
        totals: { sys_update_xml: undefined },
        tables: { sys_update_xml: [] },
      }),
      [A, B],
      /sys_update_xml returned no rows and no pre-trim count/,
    ],
    [
      "ambiguous child-set read",
      planCtx({ totals: { sys_update_set: undefined } }),
      [A, B],
      /sys_update_set returned no rows and no pre-trim count/,
    ],
    [
      "failed read",
      planCtx({ fail: { table: { sys_update_xml: { network: true } } } }),
      [A, B],
      /^a read failed \(network\)$/,
    ],
    [
      "refused read",
      planCtx({ fail: { table: { sys_update_set: { forbidden: true } } } }),
      [A, B],
      /^a read was refused \(HTTP 403\)$/,
    ],
    ["capped read", planCtx({ maxRows: 2 }), [A, B], /hit the 2-row cap/],
  ];
  for (const [label, { ctx }, sets, note] of cases) {
    const plan = await readCommitPlan(ctx, sets);
    assert.equal(plan.status, "unreadable", label);
    assert.match(plan.note, note, label);
    assert.doesNotMatch(plan.note, /secret|service-now\.com|Base/, label);
  }
});

test("fail closed: one count-less empty chunk of the record read is unreadable", async () => {
  // 1 + 120 sets need two sys_update_xml reads; the second returns no rows
  // and no pre-trim count, while the first returns rows.
  const kids = Array.from({ length: 120 }, (_, i) => ({
    sys_id: (i + 1).toString(16).padStart(32, "c"),
    name: "Child",
    parent: A,
  }));
  const { ctx } = planCtx({ tables: { sys_update_set: [...SETS, ...kids] } });
  let xmlReads = 0;
  const http = {
    ...ctx.http,
    table: (name) => ({
      ...ctx.http.table(name),
      queryWithMeta: async (params, opts) => {
        const read = await ctx.http.table(name).queryWithMeta(params, opts);
        if (name !== "sys_update_xml") return read;
        xmlReads += 1;
        return xmlReads === 2
          ? { rows: [], securityTrimmed: false, totalCount: undefined }
          : { ...read, rows: [xml(1, A, "18f0000000a0000001")] };
      },
    }),
  };
  const plan = await readCommitPlan({ ...ctx, http }, [A, B]);
  assert.equal(xmlReads, 2);
  assert.deepEqual(plan, {
    status: "unreadable",
    note: "sys_update_xml returned no rows and no pre-trim count",
  });
});

test("fail closed: a missing or unparsable sys_recorded_at, no name or no set is unreadable", async () => {
  const cases = [
    [
      xml(1, B, ""),
      /^1 row of sys_update_xml had a missing or unparsable sys_recorded_at$/,
    ],
    [xml(1, B, "2026-12-01 10:00:00"), /missing or unparsable sys_recorded_at/],
    [xml(1, B, "1", { name: "" }), /^1 row of sys_update_xml had no name$/],
  ];
  for (const [row, note] of cases) {
    const { ctx } = planCtx({
      tables: { sys_update_xml: [xml(2, A, "5"), row] },
    });
    const plan = await readCommitPlan(ctx, [A, B]);
    assert.equal(plan.status, "unreadable", JSON.stringify(row));
    assert.match(plan.note, note);
  }
  // A row whose owning set did not arrive (fault-injected: the query
  // selects by update_set, so seeding cannot express it).
  const stray = xml(1, B, "1", { update_set: "" });
  const http = createFakeSnClient({
    totalCounts: { sys_update_set: 0, sys_update_xml: 0 },
    tables: { sys_update_set: SETS, sys_update_xml: [xml(2, A, "5")] },
    queryFilter: (table, rows) =>
      table === "sys_update_xml" ? [...rows, stray] : rows,
  });
  const plan = await readCommitPlan(
    { instanceUrl: "https://x.service-now.com", http },
    [A, B],
  );
  assert.equal(plan.status, "unreadable");
  assert.match(plan.note, /^1 row of sys_update_xml had no listed update set$/);
});

test("an id that is not a sys_id throws before any read", async () => {
  const { ctx, reads } = planCtx();
  await assert.rejects(readCommitPlan(ctx, [A, "x^ORsys_id=1"]), /not a valid/);
  assert.deepEqual(reads, []);
});

// --- CLI ----------------------------------------------------------------------------

function runCli(args, { env = {} } = {}) {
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

const read = (row, field) => {
  const value = row[field];
  return typeof value === "string" ? value : value == null ? "" : String(value);
};

/**
 * A local instance answering the Table API from `state.tables`, with
 * `sysparm_query` evaluated. `state.total` overrides a table's
 * X-Total-Count; `state.requests` counts the requests.
 */
async function startInstance(tables) {
  const state = { tables, total: {}, requests: 0 };
  const server = createHttpServer((req, res) => {
    state.requests += 1;
    const url = new URL(req.url, "http://127.0.0.1");
    const table = url.pathname.replace("/api/now/table/", "");
    const query = url.searchParams.get("sysparm_query") ?? "";
    const all = state.tables[table] ?? [];
    const result = query
      ? applyEncodedQuery(query, all, read, Date.now())
      : all;
    res.writeHead(200, {
      "content-type": "application/json",
      "x-total-count": String(state.total[table] ?? result.length),
    });
    res.end(JSON.stringify({ result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

const cliTables = () => ({
  sys_update_set: [
    { sys_id: A, name: "Base", parent: "" },
    { sys_id: B, name: "Fix ::warning::x\u001b[2K", parent: "" },
    { sys_id: C, name: "Loop", parent: "" },
  ],
  sys_update_xml: [
    xml(1, A, "10"),
    xml(11, B, "20"),
    xml(3, C, "30"),
    xml(13, B, "40"),
  ],
});

test("CLI: order prints the plan, the same for any argument order, also as JSON", async () => {
  const instance = await startInstance(cliTables());
  try {
    const one = await runCli(["order", "-i", instance.url, C, A, B]);
    assert.equal(one.status, 0, one.stderr);
    assert.equal(one.stderr, "");
    assert.equal(
      one.stdout,
      [
        "Commit order for 3 update sets:",
        `  1. Base (${A}), 1 record`,
        `  2. Loop (${C}), 1 record`,
        `  3. Fix ::warning::x (${B}), 2 records — after #1 (newer versions of 1 shared record), #2 (newer versions of 1 shared record)`,
        "",
      ].join("\n"),
    );
    const two = await runCli([
      "order",
      "-i",
      instance.url,
      B,
      C,
      A.toUpperCase(),
    ]);
    assert.equal(two.stdout, one.stdout);

    const json = await runCli(["order", "-i", instance.url, A, B, C, "--json"]);
    assert.equal(json.status, 0, json.stderr);
    const plan = JSON.parse(json.stdout);
    assert.equal(plan.status, "ordered");
    assert.deepEqual(
      plan.order.map((s) => s.sysId),
      [A, C, B],
    );
    assert.doesNotMatch(json.stdout, /secret|\u001b/);
  } finally {
    await instance.stop();
  }
});

test("CLI: a cycle exits 1 with no order; an unreadable read exits 3", async () => {
  const tables = cliTables();
  // C also holds rec(1), newer than B's, while B holds the newer rec(3):
  // B and C each need the other first.
  tables.sys_update_xml.push(xml(21, C, "50"));
  const instance = await startInstance(tables);
  try {
    const cycle = await runCli(["order", "-i", instance.url, A, B, C]);
    assert.equal(cycle.status, 1, cycle.stderr);
    assert.match(cycle.stdout, /^Cannot order 3 update sets/);
    assert.match(cycle.stdout, /Cycle — merge these sets into one: Fix/);
    assert.doesNotMatch(cycle.stdout, /^\s+\d+\./m);
    const json = await runCli(["order", "-i", instance.url, A, B, C, "--json"]);
    assert.equal(json.status, 1);
    assert.deepEqual(JSON.parse(json.stdout).cycles, [[B, C]]);

    instance.state.total.sys_update_xml = 99;
    const trimmed = await runCli(["order", "-i", instance.url, A, B]);
    assert.equal(trimmed.status, 3);
    assert.equal(trimmed.stdout, "");
    assert.equal(
      trimmed.stderr,
      "holdshort: cannot plan the commit order: the read was ACL-trimmed on sys_update_xml.\n",
    );
    const missing = await runCli(["order", "-i", instance.url, A, D, "--json"]);
    assert.equal(missing.status, 3);
    assert.equal(JSON.parse(missing.stdout).status, "unreadable");
    assert.doesNotMatch(missing.stdout + missing.stderr, /127\.0\.0\.1|secret/);
  } finally {
    await instance.stop();
  }
});

test("CLI: order usage errors exit 2 before any request", async () => {
  const instance = await startInstance(cliTables());
  try {
    const cases = [
      [[A], /at least two update sets/],
      [[A, A.toUpperCase()], /the same update set more than once/],
      [[A, "nope", B], /not a sys_id: nope/],
      [[A, B, "--all"], /drop --all/],
      [[A, B, "--format", "sarif"], /order supports --format pretty or json/],
      [
        [A, B, "--only", "update-set-state"],
        /--only \/ --skip does not apply to order/,
      ],
      [[A, B, "--update-set", A], /--update-set applies to run only/],
      [["dev", A, B, "--env", "prod"], /two different instance names/],
    ];
    for (const [args, message] of cases) {
      const res = await runCli(["order", "-i", instance.url, ...args]);
      assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
      assert.match(res.stderr, message);
    }
    const none = await runCli(["order", A, B]);
    assert.equal(none.status, 2);
    assert.match(none.stderr, /order needs the instance to read/);
    assert.equal(instance.state.requests, 0);
  } finally {
    await instance.stop();
  }
});
