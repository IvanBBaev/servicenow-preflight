// The release seal (N-23): the canonical digest, the read (fake client
// only), fail-closed reads, the report parser (untrusted input) and the
// `run` / `verify` CLI wiring against a local 127.0.0.1 instance.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  readReleaseSeal,
  SEAL_ALGORITHM,
  sealDigest,
  verifySeal,
  withSeal,
} from "../build/seal.js";
import {
  MAX_REPORT_BYTES,
  parseSealedRun,
  readSealedRun,
  SealReportError,
} from "../build/seal-report.js";
import {
  MIN_SEAL_KEY_LENGTH,
  sealKeyFrom,
  signatureState,
  signRun,
} from "../build/seal-signature.js";
import { toEnvelope } from "../build/report/json.js";
import { UsageError } from "../build/config.js";
import { createFakeSnClient } from "../build/http/fake.js";
import { evaluate } from "../build/index.js";
import { summarizeResults } from "../build/summary.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const SET = "0123456789abcdef0123456789abcdef";
const CHILD = "11111111111111111111111111111111";
const OTHER = "22222222222222222222222222222222";
const SCOPE_ID = "33333333333333333333333333333333";
const id = (n) => String(n).padStart(32, "a");
const DIGEST = /^[0-9a-f]{64}$/;

// --- pure: the canonical digest ------------------------------------------------

const ROWS = [
  [id(1), SET, "2026-12-01 10:00:00", "3", "h1"],
  [id(2), SET, "2026-12-01 11:00:00", "1", ""],
  [id(3), CHILD, "2026-12-02 09:00:00", "7", "h3"],
];
const INPUT = {
  source: "update set",
  target: SET,
  sets: [SET, CHILD],
  rows: ROWS,
};

test("the digest is hex SHA-256 and ignores row and set order", () => {
  const digest = sealDigest(INPUT);
  assert.match(digest, DIGEST);
  assert.equal(
    sealDigest({ ...INPUT, rows: [...ROWS].reverse(), sets: [CHILD, SET] }),
    digest,
  );
});

test("every field, the set list, the source and the target change the digest", () => {
  const digest = sealDigest(INPUT);
  for (let field = 0; field < 5; field++) {
    const rows = ROWS.map((r) => [...r]);
    rows[1][field] = `${rows[1][field]}x`;
    assert.notEqual(sealDigest({ ...INPUT, rows }), digest, `field ${field}`);
  }
  assert.notEqual(sealDigest({ ...INPUT, rows: ROWS.slice(1) }), digest);
  assert.notEqual(sealDigest({ ...INPUT, sets: [SET] }), digest, "a set");
  assert.notEqual(sealDigest({ ...INPUT, target: CHILD }), digest);
  assert.notEqual(sealDigest({ ...INPUT, source: "scope" }), digest);
});

test("fields cannot run into each other when joined", () => {
  const a = { ...INPUT, sets: [], rows: [["ab", "c", "1", "2", ""]] };
  const b = { ...INPUT, sets: [], rows: [["a", "bc", "1", "2", ""]] };
  const c = { ...INPUT, sets: [], rows: [["a|b", "c", "1", "2", ""]] };
  const d = { ...INPUT, sets: [], rows: [["a", "b|c", "1", "2", ""]] };
  assert.notEqual(sealDigest(a), sealDigest(b));
  assert.notEqual(sealDigest(c), sealDigest(d));
  // A newline inside a value cannot forge a second row.
  const one = { ...INPUT, sets: [], rows: [["x", 'y\n["row","z"]']] };
  const two = {
    ...INPUT,
    sets: [],
    rows: [["x", "y"], ["z"]],
  };
  assert.notEqual(sealDigest(one), sealDigest(two));
});

test("scope mode digests the app version", () => {
  const scope = {
    source: "scope",
    target: SCOPE_ID,
    version: "1.0.0",
    rows: [],
  };
  assert.notEqual(
    sealDigest(scope),
    sealDigest({ ...scope, version: "1.0.1" }),
  );
});

// --- the read (fake client) ----------------------------------------------------------

function xml(n, set, extra = {}) {
  return {
    sys_id: id(n),
    update_set: set,
    sys_updated_on: `2026-12-0${n} 10:00:00`,
    sys_mod_count: String(n),
    payload_hash: n % 2 ? `hash${n}` : "",
    payload: "<record_update>secret value</record_update>",
    ...extra,
  };
}

function setCtx(fixtures = {}) {
  const reads = [];
  const http = createFakeSnClient({
    totalCounts: {
      sys_update_set: 0,
      sys_update_xml: 0,
      ...fixtures.totalCounts,
    },
    tables: {
      sys_update_set: [{ sys_id: SET }, { sys_id: CHILD, parent: SET }],
      sys_update_xml: [xml(1, SET), xml(2, SET), xml(3, CHILD), xml(4, OTHER)],
      ...fixtures.tables,
    },
    ...(fixtures.fail ? { fail: fixtures.fail } : {}),
    ...(fixtures.maxRows ? { maxRows: fixtures.maxRows } : {}),
  });
  const spy = {
    ...http,
    table: (name) => {
      const table = http.table(name);
      const log = (params) => reads.push({ table: name, params });
      return {
        ...table,
        query: (params, opts) => (log(params), table.query(params, opts)),
        queryWithMeta: (params, opts) => (
          log(params),
          table.queryWithMeta(params, opts)
        ),
      };
    },
  };
  return {
    reads,
    ctx: {
      instanceUrl: "https://x.service-now.com",
      http: spy,
      updateSetId: SET,
      ...fixtures.ctx,
    },
  };
}

test("no update set and no scope: no seal and no read", async () => {
  const { ctx, reads } = setCtx({ ctx: { updateSetId: " ", scope: "" } });
  assert.equal(await readReleaseSeal(ctx), undefined);
  assert.deepEqual(reads, []);
});

test("update set mode seals the set and its batched children, never the payload", async () => {
  const { ctx, reads } = setCtx();
  const seal = await readReleaseSeal(ctx);
  assert.equal(seal.algorithm, SEAL_ALGORITHM);
  assert.equal(seal.source, "update set");
  assert.equal(seal.target, SET);
  assert.equal(seal.complete, true);
  assert.equal(seal.records, 3, "the other set's row is not sealed");
  assert.equal(seal.sets, 2);
  assert.match(seal.digest, DIGEST);
  assert.equal(seal.note, undefined);
  for (const { params } of reads) {
    assert.doesNotMatch(params.sysparm_fields ?? "", /(^|,)payload(,|$)/);
  }
  // Same rows read in another order: same digest.
  const reversed = setCtx({
    tables: {
      sys_update_xml: [xml(3, CHILD), xml(2, SET), xml(1, SET)],
    },
  });
  assert.equal((await readReleaseSeal(reversed.ctx)).digest, seal.digest);
});

test("one changed sys_mod_count, payload_hash or extra row changes the digest", async () => {
  const base = (await readReleaseSeal(setCtx().ctx)).digest;
  const variants = [
    [xml(1, SET, { sys_mod_count: "9" }), xml(2, SET), xml(3, CHILD)],
    [xml(1, SET), xml(2, SET, { payload_hash: "new" }), xml(3, CHILD)],
    [xml(1, SET), xml(2, SET), xml(3, CHILD), xml(5, CHILD)],
    [xml(1, SET), xml(2, SET)],
  ];
  for (const rows of variants) {
    const seal = await readReleaseSeal(
      setCtx({ tables: { sys_update_xml: rows } }).ctx,
    );
    assert.equal(seal.complete, true);
    assert.notEqual(seal.digest, base);
  }
  // A payload change that leaves the stamps and the hash alone is not seen:
  // the payload is never read.
  const same = await readReleaseSeal(
    setCtx({
      tables: {
        sys_update_xml: [
          xml(1, SET, { payload: "other" }),
          xml(2, SET),
          xml(3, CHILD),
        ],
      },
    }).ctx,
  );
  assert.equal(same.digest, base);
});

test("fail closed: trimmed, capped, failed, ambiguous and undigestible reads have no digest", async () => {
  const cases = [
    [{ totalCounts: { sys_update_xml: 50 } }, /ACL-trimmed on sys_update_xml/],
    [{ maxRows: 2 }, /hit the 2-row cap/],
    [
      { fail: { table: { sys_update_xml: { forbidden: true } } } },
      /seal read was refused \(HTTP 403\)/,
    ],
    [
      { fail: { table: { sys_update_set: { network: true } } } },
      /seal read failed \(network\)/,
    ],
    [
      {
        totalCounts: { sys_update_xml: undefined },
        tables: { sys_update_xml: [] },
      },
      /sys_update_xml returned no rows and no pre-trim count/,
    ],
    [{ tables: { sys_update_set: [] } }, /the update set was not found/],
    [
      {
        tables: {
          sys_update_xml: [xml(1, SET, { sys_mod_count: "" }), xml(2, SET)],
        },
      },
      /1 row of sys_update_xml had an empty sys_updated_on or sys_mod_count/,
    ],
    [
      { tables: { sys_update_xml: [xml(1, SET), xml(1, SET)] } },
      /sys_update_xml returned 1 duplicate row/,
    ],
    [
      { tables: { sys_update_xml: [xml(1, SET, { sys_id: "" })] } },
      /1 row of sys_update_xml had no sys_id/,
    ],
  ];
  for (const [fixtures, note] of cases) {
    const seal = await readReleaseSeal(setCtx(fixtures).ctx);
    assert.equal(seal.complete, false, String(note));
    assert.equal(seal.digest, undefined, String(note));
    assert.match(seal.note, note);
    assert.doesNotMatch(seal.note, /https?:|secret value|hash1/);
  }
});

function scopeCtx(tables = {}, totalCounts = {}) {
  return {
    instanceUrl: "https://x.service-now.com",
    scope: "x_app",
    http: createFakeSnClient({
      totalCounts: { sys_metadata: 0, ...totalCounts },
      tables: {
        sys_scope: [{ sys_id: SCOPE_ID, scope: "x_app", version: "1.2.0" }],
        sys_metadata: [
          {
            sys_id: id(1),
            sys_scope: SCOPE_ID,
            sys_updated_on: "2026-12-01 10:00:00",
            sys_mod_count: "2",
          },
          {
            sys_id: id(2),
            sys_scope: "elsewhere",
            sys_updated_on: "2026-12-01 10:00:00",
            sys_mod_count: "2",
          },
        ],
        ...tables,
      },
    }),
  };
}

test("scope mode seals the app version and its sys_metadata rows", async () => {
  const seal = await readReleaseSeal(scopeCtx());
  assert.equal(seal.source, "scope");
  assert.equal(seal.target, "x_app");
  assert.equal(seal.complete, true);
  assert.equal(seal.records, 1);
  assert.equal(seal.sets, undefined);
  const bySysId = await readReleaseSeal({ ...scopeCtx(), scope: SCOPE_ID });
  assert.equal(bySysId.digest, seal.digest, "name or sys_id: one release");
  const bumped = await readReleaseSeal(
    scopeCtx({
      sys_scope: [{ sys_id: SCOPE_ID, scope: "x_app", version: "1.3.0" }],
    }),
  );
  assert.notEqual(bumped.digest, seal.digest);
  const missing = await readReleaseSeal(scopeCtx({ sys_scope: [] }));
  assert.equal(missing.complete, false);
  assert.match(missing.note, /scope was not found/);
  const trimmed = await readReleaseSeal(scopeCtx({}, { sys_metadata: 9 }));
  assert.equal(trimmed.complete, false);
  assert.match(trimmed.note, /ACL-trimmed on sys_metadata/);
});

test("verifySeal: match, mismatch, unreadable and unsealed", async () => {
  const sealed = await readReleaseSeal(setCtx().ctx);
  // verify takes the target from the seal, not from ctx.
  const fresh = (fixtures) => ({
    ...setCtx(fixtures).ctx,
    updateSetId: undefined,
    scope: "x_ignored",
  });
  assert.equal((await verifySeal(fresh(), sealed)).status, "match");
  const changed = await verifySeal(
    fresh({
      tables: {
        sys_update_xml: [
          xml(1, SET, { sys_mod_count: "4" }),
          xml(2, SET),
          xml(3, CHILD),
        ],
      },
    }),
    sealed,
  );
  assert.equal(changed.status, "mismatch");
  assert.equal(changed.current.records, 3);
  const trimmed = await verifySeal(
    fresh({ totalCounts: { sys_update_xml: 99 } }),
    sealed,
  );
  assert.equal(trimmed.status, "unreadable");
  assert.match(trimmed.current.note, /ACL-trimmed/);
  for (const bad of [
    { ...sealed, complete: false, digest: undefined },
    { ...sealed, digest: "zz" },
    { ...sealed, algorithm: "other" },
  ]) {
    assert.equal((await verifySeal(fresh(), bad)).status, "unsealed");
  }
});

test("the seal rides through evaluate and never changes the verdict", () => {
  const seal = {
    algorithm: SEAL_ALGORITHM,
    source: "update set",
    target: SET,
    complete: true,
    digest: "a".repeat(64),
    records: 1,
    sets: 1,
  };
  const raw = summarizeResults([{ name: "a", status: "fail", message: "m" }]);
  const sealed = withSeal(raw, seal);
  assert.equal(withSeal(raw, undefined), raw);
  const plain = evaluate(raw);
  const withIt = evaluate(sealed);
  assert.deepEqual(withIt.report.seal, seal);
  assert.equal(withIt.ok, plain.ok);
  assert.deepEqual(withIt.report.summary, plain.report.summary);
});

// --- the report (untrusted input) --------------------------------------------------

const GOOD_SEAL = {
  algorithm: SEAL_ALGORITHM,
  source: "update set",
  target: SET,
  complete: true,
  digest: "b".repeat(64),
  records: 3,
  sets: 2,
};
function envelope(runs) {
  return JSON.stringify({
    schemaVersion: 1,
    tool: { name: "holdshort", version: "1.0.0" },
    generatedAt: "2026-12-01T00:00:00.000Z",
    ok: true,
    runs,
  });
}
const run = (extra = {}, seal = GOOD_SEAL) => ({
  url: "https://dev.example.com",
  report: { ok: true, results: [], summary: {}, ...(seal ? { seal } : {}) },
  ...extra,
});

test("parseSealedRun takes the url, the instance and the seal only", () => {
  const got = parseSealedRun(
    envelope([
      run({ instance: "dev", url: "https://dev.example.com/path?q=1" }),
    ]),
    undefined,
  );
  assert.deepEqual(got, {
    url: "https://dev.example.com",
    instance: "dev",
    seal: GOOD_SEAL,
    signature: "absent",
  });
  // Extra fields in the seal are dropped.
  const extra = parseSealedRun(
    envelope([run({}, { ...GOOD_SEAL, note: "x", url: "https://evil" })]),
    undefined,
  );
  assert.deepEqual(extra.seal, GOOD_SEAL);
});

test("a tampered or unusable report is refused without echoing its text", () => {
  const cases = [
    ["{not json", /not valid JSON/],
    [
      JSON.stringify({ schemaVersion: 2, runs: [] }),
      /not a holdshort JSON report/,
    ],
    [envelope([]), /holds 0 runs/],
    [envelope([run({}, null)]), /has no seal/],
    [
      envelope([run({}, { ...GOOD_SEAL, complete: false, digest: undefined })]),
      /is incomplete/,
    ],
    [
      envelope([run({}, { ...GOOD_SEAL, digest: "B".repeat(64) })]),
      /no valid digest/,
    ],
    [
      envelope([run({}, { ...GOOD_SEAL, algorithm: "md5" })]),
      /unknown algorithm/,
    ],
    [envelope([run({}, { ...GOOD_SEAL, source: "app" })]), /names no source/],
    [
      envelope([run({}, { ...GOOD_SEAL, target: `${SET}^ORsys_id!=x` })]),
      /target is not a valid/,
    ],
    [envelope([run({}, { ...GOOD_SEAL, target: "x".repeat(101) })]), /target/],
    [envelope([run({}, { ...GOOD_SEAL, records: -1 })]), /record counts/],
    [envelope([run({ url: undefined })]), /names no instance URL/],
    [envelope([run({ url: "file:///etc/passwd" })]), /names no instance URL/],
    [envelope(["x"]), /not an object/],
  ];
  for (const [text, message] of cases) {
    assert.throws(
      () => parseSealedRun(text, undefined),
      (err) => {
        assert.ok(err instanceof SealReportError, String(message));
        assert.match(err.message, message);
        assert.doesNotMatch(err.message, /ORsys_id|passwd|evil/);
        return true;
      },
    );
  }
});

test("a multi-instance report needs the instance name and uses that run", () => {
  const text = envelope([
    run({ instance: "dev", url: "https://dev.example.com" }),
    run(
      { instance: "prod", url: "https://prod.example.com" },
      {
        ...GOOD_SEAL,
        digest: "c".repeat(64),
      },
    ),
  ]);
  assert.throws(
    () => parseSealedRun(text, undefined),
    /holds 2 runs \(dev, prod\); name the instance/,
  );
  const prod = parseSealedRun(text, "prod");
  assert.equal(prod.url, "https://prod.example.com");
  assert.equal(prod.seal.digest, "c".repeat(64));
  assert.throws(
    () => parseSealedRun(text, "test"),
    /no run for instance "test"/,
  );
  // A one-run report for another named instance is refused too.
  assert.throws(
    () => parseSealedRun(envelope([run({ instance: "dev" })]), "prod"),
    /for instance "dev", not "prod"/,
  );
});

test("readSealedRun bounds the file and refuses what is not a regular file", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-"));
  try {
    const file = join(dir, "gate.json");
    writeFileSync(file, envelope([run()]));
    assert.equal(readSealedRun(file, undefined).seal.digest, GOOD_SEAL.digest);
    assert.throws(() => readSealedRun(join(dir, "missing.json")), /ENOENT/);
    assert.throws(() => readSealedRun(dir), /not a regular file/);
    const big = join(dir, "big.json");
    writeFileSync(big, Buffer.alloc(MAX_REPORT_BYTES + 1, 0x20));
    assert.throws(() => readSealedRun(big), /larger than 32 MiB/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- CLI ----------------------------------------------------------------------------

function runCli(args, { cwd = tmpdir(), env = {} } = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_")) delete clean[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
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
 * ignored). `state.tables` may be changed between requests; `state.total`
 * overrides a table's X-Total-Count; `state.requests` counts the requests.
 */
async function startInstance(tables) {
  const state = { tables, total: {}, requests: 0, auth: [] };
  const server = createHttpServer((req, res) => {
    state.requests += 1;
    state.auth.push(req.headers.authorization ?? "");
    const url = new URL(req.url, "http://127.0.0.1");
    const table = url.pathname.replace("/api/now/table/", "");
    const result = state.tables[table] ?? [];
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

const releaseRows = () => ({
  sys_update_set: [{ sys_id: SET, state: "complete" }],
  sys_update_xml: [
    xml(1, SET, { name: `sys_ui_page_${id(1)}` }),
    xml(2, SET, { name: `sys_ui_page_${id(2)}` }),
  ],
});

async function gate(instance, cwd, extra = []) {
  const res = await runCli(
    [
      "run",
      "-i",
      instance.url,
      "--update-set",
      SET,
      "--only",
      "update-set-state",
      "--format",
      "json",
      ...extra,
    ],
    { cwd },
  );
  assert.ok(res.stdout.length > 0, res.stderr);
  return res;
}

test("CLI: run seals the update set; verify matches, then catches a changed row", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-cli-"));
  try {
    const res = await gate(instance, dir);
    const report = JSON.parse(res.stdout).runs[0].report;
    assert.equal(report.seal.complete, true);
    assert.equal(report.seal.records, 2);
    assert.equal(report.seal.sets, 1);
    assert.match(report.seal.digest, DIGEST);
    const file = join(dir, "gate.json");
    writeFileSync(file, res.stdout);

    const ok = await runCli(["verify", "-i", instance.url, "--report", file], {
      cwd: dir,
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(
      ok.stdout,
      `Seal verified: update set ${SET} is unchanged since the gate (2 records in 1 update set).\n`,
    );
    // The instance from SNPF_INSTANCE works the same way.
    const fromEnv = await runCli(["verify", `--report=${file}`], {
      cwd: dir,
      env: { SNPF_INSTANCE: instance.url },
    });
    assert.equal(fromEnv.status, 0, fromEnv.stderr);

    // One row's sys_mod_count changes after the gate.
    instance.state.tables.sys_update_xml[1] = {
      ...instance.state.tables.sys_update_xml[1],
      sys_mod_count: "3",
    };
    const changed = await runCli(
      ["verify", "-i", instance.url, "--report", file],
      { cwd: dir },
    );
    assert.equal(changed.status, 1, changed.stderr);
    assert.match(
      changed.stdout,
      /^Seal mismatch: update set \w+ changed after the gate \(sealed 2 records in 1 update set, now 2 records in 1 update set\)\./,
    );
    assert.doesNotMatch(changed.stdout + changed.stderr, /127\.0\.0\.1|secret/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI: a tampered digest fails, a trimmed re-read exits 3, never 0", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-cli-"));
  try {
    const res = await gate(instance, dir);
    const env = JSON.parse(res.stdout);
    const file = join(dir, "gate.json");
    const digest = env.runs[0].report.seal.digest;
    env.runs[0].report.seal.digest = `${digest[0] === "0" ? "1" : "0"}${digest.slice(1)}`;
    writeFileSync(file, JSON.stringify(env));
    const tampered = await runCli(
      ["verify", "-i", instance.url, "--report", file],
      { cwd: dir },
    );
    assert.equal(tampered.status, 1);

    writeFileSync(file, res.stdout);
    instance.state.total.sys_update_xml = 5;
    const trimmed = await runCli(
      ["verify", "-i", instance.url, "--report", file],
      { cwd: dir },
    );
    assert.equal(trimmed.status, 3);
    assert.equal(trimmed.stdout, "");
    assert.match(
      trimmed.stderr,
      /cannot verify update set \w+: the read was ACL-trimmed on sys_update_xml\./,
    );

    // A run whose read is trimmed writes an incomplete seal; verify exits 2.
    const partial = await gate(instance, dir);
    const seal = JSON.parse(partial.stdout).runs[0].report.seal;
    assert.equal(seal.complete, false);
    assert.equal(seal.digest, undefined);
    assert.match(seal.note, /ACL-trimmed on sys_update_xml/);
    writeFileSync(file, partial.stdout);
    delete instance.state.total.sys_update_xml;
    const unsealed = await runCli(
      ["verify", "-i", instance.url, "--report", file],
      { cwd: dir },
    );
    assert.equal(unsealed.status, 2);
    assert.match(unsealed.stderr, /seal of update set \w+ is incomplete/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI: verify never contacts an instance other than the configured one", async () => {
  const gated = await startInstance(releaseRows());
  const other = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-cli-"));
  try {
    const res = await gate(gated, dir);
    const file = join(dir, "gate.json");
    writeFileSync(file, res.stdout);
    const before = gated.state.requests;
    const refused = await runCli(
      ["verify", "-i", other.url, "--report", file],
      { cwd: dir },
    );
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /written for another instance/);
    assert.equal(other.state.requests, 0, "no request to the other instance");
    assert.equal(gated.state.requests, before, "nor to the report's URL");

    // With no instance configured, the report's URL is never used.
    const none = await runCli(["verify", "--report", file], { cwd: dir });
    assert.equal(none.status, 2);
    assert.match(none.stderr, /verify needs the instance to read/);
    assert.equal(gated.state.requests, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await gated.stop();
    await other.stop();
  }
});

test("CLI: verify usage errors, a report without a seal and a scope run", async () => {
  const instance = await startInstance({
    ...releaseRows(),
    sys_scope: [{ sys_id: SCOPE_ID, scope: "x_app", version: "1.0.0" }],
    sys_metadata: [
      {
        sys_id: id(7),
        sys_scope: SCOPE_ID,
        sys_updated_on: "2026-12-01 10:00:00",
        sys_mod_count: "1",
      },
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-cli-"));
  try {
    const file = join(dir, "gate.json");
    for (const [args, message] of [
      [["verify", "-i", instance.url], /verify needs the gate's JSON report/],
      [
        ["verify", "--report", file, "--format", "sarif"],
        /verify supports --format pretty or json, not sarif/,
      ],
      [
        ["verify", "--report", file, "--json", "--output", "json=v.json"],
        /--fail-on \/ --output apply to run and drift only, not verify/,
      ],
      [
        ["verify", "--report", file, "--update-set", SET],
        /--update-set applies to run only/,
      ],
      [
        ["verify", "--report", file, "--replay", dir],
        /--replay does not apply to verify/,
      ],
      [["run", "--report", file], /--report applies to verify only/],
      [
        ["verify", "-i", instance.url, "--report", file],
        /Cannot read the report/,
      ],
    ]) {
      const res = await runCli(args, { cwd: dir });
      assert.equal(res.status, 2, args.join(" "));
      assert.match(res.stderr, message);
    }

    // A run without an update set or scope writes no seal.
    const bare = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--only",
        "instance-url-configured",
        "--json",
      ],
      { cwd: dir },
    );
    assert.equal(JSON.parse(bare.stdout).runs[0].report.seal, undefined);
    writeFileSync(file, bare.stdout);
    const noSeal = await runCli(
      ["verify", "-i", instance.url, "--report", file],
      { cwd: dir },
    );
    assert.equal(noSeal.status, 2);
    assert.match(noSeal.stderr, /The report has no seal/);

    // Scope mode: the app's sys_metadata rows.
    const scoped = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--scope",
        "x_app",
        "--only",
        "instance-url-configured",
        "--output",
        `json=${file}`,
      ],
      { cwd: dir },
    );
    assert.equal(scoped.status, 0, scoped.stderr);
    const ok = await runCli(["verify", "-i", instance.url, "--report", file], {
      cwd: dir,
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(
      ok.stdout,
      /^Seal verified: scope x_app is unchanged since the gate \(1 record\)\.\n$/,
    );
    instance.state.tables.sys_scope = [
      { sys_id: SCOPE_ID, scope: "x_app", version: "1.0.1" },
    ];
    const bumped = await runCli(
      ["verify", "-i", instance.url, "--report", file],
      { cwd: dir },
    );
    assert.equal(bumped.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI: an --all report is verified one named instance at a time", async () => {
  const dev = await startInstance(releaseRows());
  const prod = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-cli-"));
  try {
    mkdirSync(join(dir, ".preflight"), { recursive: true });
    writeFileSync(
      join(dir, ".preflight", "instances.json"),
      JSON.stringify({
        version: 1,
        instances: { dev: { url: dev.url }, prod: { url: prod.url } },
      }),
    );
    const file = join(dir, "gate.json");
    const all = await runCli(
      [
        "run",
        "--all",
        "--update-set",
        SET,
        "--only",
        "update-set-state",
        "--output",
        `json=${file}`,
      ],
      { cwd: dir },
    );
    assert.ok(all.status === 0 || all.status === 1, all.stderr);
    const unnamed = await runCli(["verify", "--report", file], { cwd: dir });
    assert.equal(unnamed.status, 2);
    assert.match(
      unnamed.stderr,
      /holds 2 runs \(dev, prod\); name the instance/,
    );
    assert.equal(dev.state.requests + prod.state.requests > 0, true);
    const before = dev.state.requests;
    const onlyProd = await runCli(["verify", "prod", "--report", file], {
      cwd: dir,
    });
    assert.equal(onlyProd.status, 0, onlyProd.stderr);
    assert.equal(dev.state.requests, before, "dev is not read for prod");
    prod.state.tables.sys_update_xml =
      prod.state.tables.sys_update_xml.slice(1);
    assert.equal(
      (await runCli(["verify", "prod", "--report", file], { cwd: dir })).status,
      1,
    );
    assert.equal(
      (await runCli(["verify", "--all", "--report", file], { cwd: dir }))
        .status,
      2,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await dev.stop();
    await prod.stop();
  }
});

// --- verify --json ------------------------------------------------------------

test("CLI: verify --json prints each outcome as a document, exit codes unchanged", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-json-"));
  const verify = (file, extra = ["--json"]) =>
    runCli(["verify", "-i", instance.url, "--report", file, ...extra], {
      cwd: dir,
    });
  try {
    const res = await gate(instance, dir);
    const sealedDigest = JSON.parse(res.stdout).runs[0].report.seal.digest;
    const file = join(dir, "gate.json");
    writeFileSync(file, res.stdout);

    // match: exit 0.
    const ok = await verify(file);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stderr, "");
    const match = JSON.parse(ok.stdout);
    assert.deepEqual(Object.keys(match), [
      "schemaVersion",
      "tool",
      "outcome",
      "instance",
      "release",
      "sealed",
      "current",
      "signature",
      "reason",
    ]);
    assert.equal(match.signature, "absent");
    assert.equal(match.schemaVersion, 1);
    assert.equal(match.tool.name, "holdshort");
    assert.match(match.tool.version, /^\d+\.\d+\.\d+/);
    assert.equal(match.outcome, "match");
    assert.deepEqual(match.instance, { url: instance.url, name: null });
    assert.deepEqual(match.release, { source: "update set", target: SET });
    assert.deepEqual(match.sealed, {
      algorithm: SEAL_ALGORITHM,
      digest: sealedDigest,
      records: 2,
      sets: 1,
    });
    assert.deepEqual(match.current, match.sealed);
    assert.equal(match.reason, null);
    // --format json is the same document.
    assert.equal((await verify(file, ["--format", "json"])).stdout, ok.stdout);

    // mismatch: exit 1, both digests.
    const before = instance.state.tables.sys_update_xml;
    instance.state.tables.sys_update_xml = before.slice(1);
    const changed = await verify(file);
    assert.equal(changed.status, 1, changed.stderr);
    assert.equal(changed.stderr, "");
    const mismatch = JSON.parse(changed.stdout);
    assert.equal(mismatch.outcome, "mismatch");
    assert.equal(mismatch.sealed.digest, sealedDigest);
    assert.match(mismatch.current.digest, DIGEST);
    assert.notEqual(mismatch.current.digest, sealedDigest);
    assert.equal(mismatch.sealed.records, 2);
    assert.equal(mismatch.current.records, 1);
    assert.match(mismatch.reason, /changed after the gate/);
    instance.state.tables.sys_update_xml = before;

    // unreadable: exit 3, no current digest, the read's note as the reason.
    instance.state.total.sys_update_xml = 5;
    const trimmed = await verify(file);
    assert.equal(trimmed.status, 3, trimmed.stderr);
    assert.equal(trimmed.stderr, "");
    const unreadable = JSON.parse(trimmed.stdout);
    assert.equal(unreadable.outcome, "unreadable");
    assert.equal(unreadable.sealed.digest, sealedDigest);
    assert.equal(unreadable.current.digest, null);
    assert.equal(unreadable.current.records, 2);
    assert.match(unreadable.reason, /ACL-trimmed on sys_update_xml/);

    // unsealed: the run could not seal the release; exit 2, no request made.
    const partial = await gate(instance, dir);
    writeFileSync(file, partial.stdout);
    delete instance.state.total.sys_update_xml;
    const requests = instance.state.requests;
    const incomplete = await verify(file);
    assert.equal(incomplete.status, 2, incomplete.stderr);
    assert.equal(instance.state.requests, requests);
    const unsealed = JSON.parse(incomplete.stdout);
    assert.equal(unsealed.outcome, "unsealed");
    assert.deepEqual(unsealed.instance, { url: instance.url, name: null });
    assert.deepEqual(unsealed.release, { source: "update set", target: SET });
    assert.equal(unsealed.sealed.digest, null);
    assert.equal(unsealed.current, null);
    assert.match(unsealed.reason, /seal of update set \w+ is incomplete/);
    // Pretty mode is as before: one line on stderr, nothing on stdout.
    const pretty = await verify(file, []);
    assert.equal(pretty.status, 2);
    assert.equal(pretty.stdout, "");
    assert.match(pretty.stderr, /seal of update set \w+ is incomplete/);

    // unsealed: a report with no seal at all names no release.
    const bare = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--only",
        "instance-url-configured",
        "--json",
      ],
      { cwd: dir },
    );
    writeFileSync(file, bare.stdout);
    const none = await verify(file);
    assert.equal(none.status, 2, none.stderr);
    const noSeal = JSON.parse(none.stdout);
    assert.equal(noSeal.outcome, "unsealed");
    assert.equal(noSeal.release, null);
    assert.equal(noSeal.sealed, null);
    assert.equal(noSeal.current, null);
    assert.match(noSeal.reason, /The report has no seal/);

    // A report that is no holdshort report stays a usage error: no document.
    writeFileSync(file, "{}");
    const junk = await verify(file);
    assert.equal(junk.status, 2);
    assert.equal(junk.stdout, "");
    assert.match(junk.stderr, /not a holdshort JSON report/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI: verify --json carries the report's instance name and escapes hostile text", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-json-"));
  try {
    const res = await gate(instance, dir);
    const env = JSON.parse(res.stdout);
    const file = join(dir, "gate.json");
    env.runs[0].instance = "prod";
    writeFileSync(file, JSON.stringify(env));
    const named = await runCli(
      ["verify", "-i", instance.url, "--report", file, "--json"],
      { cwd: dir },
    );
    assert.equal(named.status, 0, named.stderr);
    assert.equal(JSON.parse(named.stdout).instance.name, "prod");

    // A name that is not a plain word is never echoed, in either mode.
    env.runs[0].instance = "\u001b[31mprod\n::error::x";
    writeFileSync(file, JSON.stringify(env));
    const hostile = await runCli(
      ["verify", "-i", instance.url, "--report", file, "--json"],
      { cwd: dir },
    );
    assert.equal(hostile.status, 0, hostile.stderr);
    assert.equal(JSON.parse(hostile.stdout).instance.name, null);
    assert.equal(hostile.stdout.includes("\u001b"), false);
    assert.equal(hostile.stdout.includes("::error::"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

// --- signature (SNPF_SEAL_KEY) -------------------------------------------------

const KEY = "k".repeat(32);
const OTHER_KEY = "o".repeat(32);

/** A one-run envelope as `run --format json` writes it, signed with `key`. */
function signedEnvelope(key, extra = {}) {
  const report = {
    ok: true,
    results: [{ name: "update-set-state", status: "pass", message: "ok" }],
    summary: { pass: 1, warn: 0, fail: 0, error: 0 },
    seal: GOOD_SEAL,
  };
  return toEnvelope([{ url: "https://dev.example.com", report, ...extra }], {
    version: "1.0.0",
    ...(key !== undefined ? { sealKey: key } : {}),
  });
}

test("sealKeyFrom: unset or empty is no key, a short key is a usage error", () => {
  assert.equal(sealKeyFrom({}), undefined);
  assert.equal(sealKeyFrom({ SNPF_SEAL_KEY: "" }), undefined);
  assert.equal(sealKeyFrom({ SNPF_SEAL_KEY: KEY }), KEY);
  const short = "s3cr3t-value";
  assert.throws(
    () => sealKeyFrom({ SNPF_SEAL_KEY: short }),
    (err) => {
      assert.ok(err instanceof UsageError);
      assert.match(err.message, /SNPF_SEAL_KEY is shorter than 32 characters/);
      // The message never holds the key.
      assert.ok(!err.message.includes(short));
      return true;
    },
  );
  assert.equal(MIN_SEAL_KEY_LENGTH, 32);
});

test("toEnvelope signs a sealed run only with a key, and leaves its input alone", () => {
  assert.equal(
    signedEnvelope(undefined).runs[0].report.seal.signature,
    undefined,
  );
  const { signature } = signedEnvelope(KEY).runs[0].report.seal;
  assert.equal(signature.algorithm, "hmac-sha256");
  assert.match(signature.value, /^[0-9a-f]{64}$/);
  assert.equal(GOOD_SEAL.signature, undefined);
  // A run without a seal has nothing to sign.
  const bare = toEnvelope(
    [{ url: "https://dev.example.com", report: { ok: true, results: [] } }],
    { version: "1.0.0", sealKey: KEY },
  );
  assert.equal(bare.runs[0].report.seal, undefined);
});

test("signRun: key order and an existing signature do not matter, any value does", () => {
  const base = signedEnvelope(KEY).runs[0];
  const value = base.report.seal.signature.value;
  assert.equal(signRun(base, KEY), value);
  // The same run with its members in another order.
  const reordered = {
    report: Object.fromEntries(Object.entries(base.report).reverse()),
    url: base.url,
  };
  assert.equal(signRun(reordered, KEY), value);
  assert.notEqual(signRun(base, OTHER_KEY), value);
  for (const change of [
    (r) => (r.report.ok = false),
    (r) => (r.report.results[0].status = "fail"),
    (r) => (r.report.summary.fail = 1),
    (r) => (r.report.seal.digest = "c".repeat(64)),
    (r) => (r.report.seal.records = 4),
    (r) => (r.url = "https://prod.example.com"),
    (r) => (r.instance = "prod"),
    (r) => r.report.results.push({ name: "x", status: "pass" }),
    (r) => (r.report.partial = true),
  ]) {
    const edited = structuredClone(base);
    change(edited);
    assert.notEqual(signRun(edited, KEY), value, String(change));
    assert.equal(signatureState(edited, KEY), "mismatch", String(change));
  }
});

test("signatureState: absent, unchecked, verified and every malformed signature", () => {
  const signed = JSON.parse(JSON.stringify(signedEnvelope(KEY).runs[0]));
  const unsigned = JSON.parse(
    JSON.stringify(signedEnvelope(undefined).runs[0]),
  );
  assert.equal(signatureState(unsigned, undefined), "absent");
  assert.equal(signatureState(unsigned, KEY), "absent");
  assert.equal(signatureState(signed, undefined), "unchecked");
  assert.equal(signatureState(signed, KEY), "verified");
  assert.equal(signatureState(signed, OTHER_KEY), "mismatch");
  for (const bad of [
    null,
    "abc",
    7,
    [],
    {},
    { algorithm: "hmac-sha256" },
    { algorithm: "none", value: signed.report.seal.signature.value },
    { algorithm: "hmac-sha256", value: "A".repeat(64) },
    { algorithm: "hmac-sha256", value: "ab" },
    { algorithm: "hmac-sha256", value: 5 },
  ]) {
    const edited = structuredClone(signed);
    edited.report.seal.signature = bad;
    assert.equal(signatureState(edited, KEY), "mismatch", JSON.stringify(bad));
  }
  // A run nested too deep to encode is a mismatch, not a crash.
  const deep = structuredClone(signed);
  let node = (deep.report.extra = {});
  for (let i = 0; i < 200; i += 1) node = node.next = {};
  assert.equal(signatureState(deep, KEY), "mismatch");
});

test("parseSealedRun with a key: verified, and an unsigned or edited run is refused", () => {
  const text = JSON.stringify(signedEnvelope(KEY));
  assert.equal(parseSealedRun(text, undefined, KEY).signature, "verified");
  assert.equal(parseSealedRun(text, undefined).signature, "unchecked");
  const plain = JSON.stringify(signedEnvelope(undefined));
  assert.equal(parseSealedRun(plain, undefined).signature, "absent");
  assert.throws(
    () => parseSealedRun(plain, undefined, KEY),
    (err) =>
      err instanceof SealReportError && /is not signed/.test(err.message),
  );
  const edited = JSON.parse(text);
  edited.runs[0].report.ok = false;
  for (const key of [KEY, OTHER_KEY]) {
    assert.throws(
      () =>
        parseSealedRun(
          JSON.stringify(key === KEY ? edited : JSON.parse(text)),
          undefined,
          key,
        ),
      (err) => {
        assert.ok(err instanceof SealReportError);
        assert.match(err.message, /signature does not match/);
        assert.ok(!err.message.includes(key));
        return true;
      },
    );
  }
  // An edited signed run is refused without a key only where the seal is.
  assert.equal(
    parseSealedRun(JSON.stringify(edited), undefined).signature,
    "unchecked",
  );
});

test("CLI: run signs with SNPF_SEAL_KEY and verify checks the signature", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-seal-sign-"));
  const args = [
    "run",
    "-i",
    instance.url,
    "--update-set",
    SET,
    "--only",
    "update-set-state",
    "--format",
    "json",
  ];
  const verify = (file, env, extra = []) =>
    runCli(["verify", "-i", instance.url, "--report", file, ...extra], {
      cwd: dir,
      env,
    });
  try {
    const signedRun = await runCli(args, {
      cwd: dir,
      env: { SNPF_SEAL_KEY: KEY },
    });
    assert.ok(
      !signedRun.stdout.includes(KEY) && !signedRun.stderr.includes(KEY),
    );
    const doc = JSON.parse(signedRun.stdout);
    assert.match(doc.runs[0].report.seal.signature.value, /^[0-9a-f]{64}$/);
    const file = join(dir, "signed.json");
    writeFileSync(file, signedRun.stdout);

    // The key set: verified, in text and in the JSON document.
    const ok = await verify(file, { SNPF_SEAL_KEY: KEY });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(
      ok.stdout,
      /^Seal verified: .* Report signature verified\.\n$/,
    );
    const json = await verify(file, { SNPF_SEAL_KEY: KEY }, ["--json"]);
    assert.equal(JSON.parse(json.stdout).signature, "verified");

    // No key: the seal is still compared, and the output says what was not.
    const unchecked = await verify(file, {});
    assert.equal(unchecked.status, 0, unchecked.stderr);
    assert.match(
      unchecked.stdout,
      /signature was not checked \(SNPF_SEAL_KEY is not set\)/,
    );

    // Another key, or an edited report: exit 2 before any request.
    const before = instance.state.requests;
    const wrongKey = await verify(file, { SNPF_SEAL_KEY: OTHER_KEY });
    assert.equal(wrongKey.status, 2, wrongKey.stdout);
    assert.match(wrongKey.stderr, /signature does not match/);
    doc.runs[0].report.ok = !doc.runs[0].report.ok;
    const editedFile = join(dir, "edited.json");
    writeFileSync(editedFile, JSON.stringify(doc));
    const edited = await verify(editedFile, { SNPF_SEAL_KEY: KEY }, ["--json"]);
    assert.equal(edited.status, 2);
    assert.equal(edited.stdout, "");
    assert.match(edited.stderr, /signature does not match/);
    assert.equal(instance.state.requests, before, "refused before any request");

    // An unsigned report with the key set is refused too.
    const plainRun = await runCli(args, { cwd: dir });
    assert.equal(
      JSON.parse(plainRun.stdout).runs[0].report.seal.signature,
      undefined,
    );
    const plainFile = join(dir, "plain.json");
    writeFileSync(plainFile, plainRun.stdout);
    const afterPlain = instance.state.requests;
    const unsigned = await verify(plainFile, { SNPF_SEAL_KEY: KEY });
    assert.equal(unsigned.status, 2);
    assert.match(unsigned.stderr, /is not signed, and SNPF_SEAL_KEY is set/);
    assert.equal(instance.state.requests, afterPlain);

    // A short key is a usage error for run and for verify.
    for (const res of [
      await runCli(args, { cwd: dir, env: { SNPF_SEAL_KEY: "short" } }),
      await verify(file, { SNPF_SEAL_KEY: "short" }),
    ]) {
      assert.equal(res.status, 2, res.stdout);
      assert.match(res.stderr, /SNPF_SEAL_KEY is shorter than 32 characters/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});
