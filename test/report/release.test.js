// The release content summary (N-24): the read (fake client only), the
// Markdown reporter (snapshot on a fake set), incomplete reads, scope mode,
// and the reporter's escaping of instance text.
//
// Update the snapshot on purpose with:
//   npm run build && UPDATE_RELEASE_SNAPSHOT=1 node --test --import ./test/setup/hermetic-env.js test/report/release.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  readReleaseContent,
  unreadRelease,
} from "../../build/release-content.js";
import { formatRelease, formatReleaseAll } from "../../build/report/release.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { summarizeResults } from "../../build/summary.js";
import { evaluate } from "../../build/index.js";

const SNAPSHOT = fileURLToPath(
  new URL("../fixtures/release-summary.snap", import.meta.url),
);

const SET = "0123456789abcdef0123456789abcdef";
const CHILD = "11111111111111111111111111111111";
const OTHER = "22222222222222222222222222222222";
const SCOPE_ID = "33333333333333333333333333333333";
const id = (c) => c.repeat(32);
const SECRET = "<record_update>secret payload text</record_update>";

const META = id("1");
const CLASSES = [
  { sys_id: META, name: "sys_metadata", super_class: "" },
  { sys_id: id("2"), name: "sys_script", super_class: META },
  { sys_id: id("3"), name: "sys_dictionary", super_class: META },
  { sys_id: id("4"), name: "sys_db_object", super_class: META },
  { sys_id: id("5"), name: "sys_user", super_class: "" },
  { sys_id: id("6"), name: "sys_user_has_role", super_class: "" },
  { sys_id: id("7"), name: "u_custom_table", super_class: "" },
  { sys_id: id("8"), name: "incident", super_class: "" },
  { sys_id: id("9"), name: "sys_hub_flow", super_class: id("0") },
];

function xml(set, name, extra = {}) {
  return {
    sys_id: `${name.length}${name}`.slice(0, 32).padEnd(32, "0"),
    update_set: set,
    name,
    action: "INSERT_OR_UPDATE",
    target_name: "",
    sys_created_by: "alice",
    sys_updated_by: "alice",
    payload: SECRET,
    ...extra,
  };
}

const ROWS = [
  xml(SET, `sys_script_${id("a")}`, {
    target_name: "Set priority [click](https://evil.example) *now*",
    sys_updated_by: "bob",
  }),
  xml(SET, `sys_script_${id("b")}`, {
    action: "DELETE",
    target_name: "Old rule",
    sys_updated_by: "carol",
  }),
  xml(CHILD, "sys_dictionary_u_custom_table_u_size", {
    target_name: "u_custom_table.u_size",
  }),
  xml(SET, `sys_db_object_${id("7")}`, { target_name: "Custom table" }),
  xml(SET, `sys_db_object_${id("8")}`, { target_name: "Incident" }),
  xml(SET, `sys_db_object_${id("c")}`, { target_name: "Gone table" }),
  xml(SET, `sys_user_has_role_${id("d")}`, {
    target_name: "admin",
    sys_created_by: "@org/team",
  }),
  xml(SET, `sys_user_${id("e")}`, {
    target_name: "Jane | Doe",
    sys_updated_by: "mallory|x`y",
  }),
  xml(SET, `sys_hub_flow_${id("f")}`, { target_name: "A flow" }),
  xml(SET, "weird name", { sys_created_by: "", sys_updated_by: "" }),
  xml(OTHER, `sys_script_${id("9")}`, { sys_created_by: "outsider" }),
];

function setCtx(fixtures = {}) {
  const reads = [];
  const http = createFakeSnClient({
    totalCounts: {
      sys_update_set: 0,
      sys_update_xml: 0,
      sys_db_object: 0,
      ...fixtures.totalCounts,
    },
    tables: {
      sys_update_set: [{ sys_id: SET }, { sys_id: CHILD, parent: SET }],
      sys_update_xml: ROWS,
      sys_db_object: CLASSES,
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

const passing = () =>
  summarizeResults([
    { name: "update-set-state", status: "pass", message: "ok" },
    { name: "update-set-data-records", status: "warn", message: "data" },
  ]);

test("snapshot: a fake update set, every section", async () => {
  const { ctx, reads } = setCtx();
  const release = await readReleaseContent(ctx);
  assert.equal(release.complete, true, release.note);
  assert.equal(release.sets, 2);
  assert.equal(release.artifacts.length, 10, "the other set's row is out");
  const out = formatRelease({ report: passing(), release });
  if (process.env.UPDATE_RELEASE_SNAPSHOT === "1") {
    writeFileSync(SNAPSHOT, out);
  }
  assert.equal(out, readFileSync(SNAPSHOT, "utf8"));
  // TM-1: the payload is never requested, nor printed.
  for (const { params } of reads) {
    assert.doesNotMatch(params.sysparm_fields ?? "", /payload/);
  }
  assert.doesNotMatch(out, /secret payload text|outsider/);
});

test("instance text is escaped: no link, emphasis, mention or broken cell", async () => {
  const release = await readReleaseContent(setCtx().ctx);
  const out = formatRelease({ report: passing(), release });
  assert.doesNotMatch(out, /\[click\]\(https/);
  assert.match(
    out,
    /\\\[click\\\]\\\(https:<!-- -->\/\/evil\.example\\\) \\\*now\\\*/,
  );
  assert.doesNotMatch(out, /(^|[^\\])@org/m);
  assert.match(out, /@<!-- -->org\/team/);
  assert.match(out, /Jane \\\| Doe/);
  assert.match(out, /mallory\\\|x'y/);
  // Every table row has the same number of cells as its header.
  for (const table of out.split("\n\n").filter((b) => b.startsWith("| "))) {
    const lines = table.split("\n");
    const cells = (line) => line.replace(/\\\|/g, "").split("|").length;
    for (const line of lines) assert.equal(cells(line), cells(lines[0]), line);
  }
});

test("the verdict, --fail-on warn and coverage line come from the report", async () => {
  const release = await readReleaseContent(setCtx().ctx);
  const raw = summarizeResults([{ name: "a", status: "warn", message: "w" }]);
  const { report } = evaluate(raw, { failOn: "warn" });
  const out = formatRelease({ report, release, failOn: "warn" });
  assert.match(
    out,
    /\*\*Gate verdict: ❌ failed\*\* — 0 passed, 1 warning, 0 failed \(`--fail-on warn`: warnings fail the gate\)/,
  );
  const covered = formatRelease({
    report: {
      ...passing(),
      coverage: {
        source: "update set",
        complete: false,
        records: 0,
        examinedRecords: 0,
        notExaminedRecords: 0,
        notExaminedTypes: 0,
        unclassified: 0,
        types: [],
        note: "the record read was refused (HTTP 403)",
      },
    },
    release,
  });
  assert.match(covered, /⚠️ Coverage \\\(update set\\\): not available/);
});

test("incomplete reads are said before any list, never shown as the whole release", async () => {
  const cases = [
    [
      { totalCounts: { sys_update_xml: 50 } },
      /ACL-trimmed on sys_update_xml/,
      true,
    ],
    [
      { totalCounts: { sys_db_object: 99 } },
      /table list \(sys_db_object\) was ACL-trimmed/,
      true,
    ],
    [{ maxRows: 3 }, /release read hit the 3-row cap/, false],
    [
      { fail: { table: { sys_update_xml: { forbidden: true } } } },
      /release read was refused \(HTTP 403\)/,
      false,
    ],
    [
      { fail: { table: { sys_update_set: { network: true } } } },
      /release read failed \(network\)/,
      false,
    ],
    [
      {
        totalCounts: { sys_update_xml: undefined },
        tables: { sys_update_xml: [] },
      },
      /sys_update_xml returned no rows and no pre-trim count/,
      false,
    ],
    [{ tables: { sys_update_set: [] } }, /the update set was not found/, false],
  ];
  for (const [fixtures, note, partial] of cases) {
    const release = await readReleaseContent(setCtx(fixtures).ctx);
    assert.equal(release.complete, false, String(note));
    assert.match(release.note, note);
    const out = formatRelease({ report: passing(), release });
    assert.doesNotMatch(out, /carries no records/, String(note));
    assert.doesNotMatch(out, /x\.service-now|secret payload/);
    if (partial) {
      assert.match(out, /⚠️ \*\*Incomplete: /, String(note));
      assert.match(out, /not the whole release/);
      // The warning comes before the first section.
      assert.ok(out.indexOf("Incomplete") < out.indexOf("####"));
    } else {
      assert.equal(release.artifacts.length, 0);
      assert.match(out, /⚠️ \*\*Release content not available for update set/);
      assert.match(out, /does not mean the release is empty/);
      assert.doesNotMatch(out, /####/);
    }
  }
});

test("a complete, empty set says so; no update set or scope reads nothing", async () => {
  const empty = await readReleaseContent(
    setCtx({ tables: { sys_update_xml: [] } }).ctx,
  );
  assert.equal(empty.complete, true);
  assert.match(
    formatRelease({ report: passing(), release: empty }),
    /The release \(update set `0123456789abcdef0123456789abcdef` and 1 batched child set\) carries no records\./,
  );
  const { ctx, reads } = setCtx({ ctx: { updateSetId: " ", scope: "" } });
  assert.equal(await readReleaseContent(ctx), undefined);
  assert.deepEqual(reads, []);
  assert.equal(unreadRelease(ctx, "x"), undefined);
  const out = formatRelease({ report: passing() });
  assert.match(
    out,
    /_No release to describe: the run named no update set \(`--update-set`\) and no scope \(`--scope`\)\._/,
  );
  assert.match(out, /Gate verdict: ✅ passed/);
  const stopped = formatRelease({ report: passing(), unread: "it stopped" });
  assert.match(
    stopped,
    /⚠️ \*\*Release content not available: it stopped\.\*\*/,
  );
});

function scopeCtx(tables = {}, totalCounts = {}) {
  return {
    instanceUrl: "https://x.service-now.com",
    scope: "x_app",
    http: createFakeSnClient({
      totalCounts: { sys_metadata: 0, sys_db_object: 0, ...totalCounts },
      tables: {
        sys_scope: [{ sys_id: SCOPE_ID, scope: "x_app" }],
        sys_metadata: [
          {
            sys_id: id("7"),
            sys_scope: SCOPE_ID,
            sys_class_name: "sys_db_object",
            sys_name: "x_app_table",
            sys_created_by: "dana",
            sys_updated_by: "erin",
          },
          {
            sys_id: id("a"),
            sys_scope: SCOPE_ID,
            sys_class_name: "sys_script_include",
            sys_name: "Util",
            sys_created_by: "dana",
            sys_updated_by: "dana",
          },
          {
            sys_id: id("b"),
            sys_scope: "elsewhere",
            sys_class_name: "sys_script",
            sys_name: "Not ours",
            sys_created_by: "outsider",
            sys_updated_by: "outsider",
          },
        ],
        sys_db_object: [
          { sys_id: id("7"), name: "x_app_table", super_class: "" },
        ],
        ...tables,
      },
    }),
  };
}

test("an unconfirmed empty table list keeps visible records and warns before the lists", async () => {
  const tables = { sys_db_object: [] };
  const totalCounts = { sys_db_object: undefined };
  const contexts = [
    setCtx({ tables, totalCounts }).ctx,
    scopeCtx(tables, totalCounts),
  ];
  for (const ctx of contexts) {
    const release = await readReleaseContent(ctx);
    assert.equal(release.complete, false);
    assert.equal(
      release.note,
      "sys_db_object returned no rows and no pre-trim count",
    );
    assert.equal(release.artifacts.length, ctx.scope ? 2 : 10);
    const out = formatRelease({ report: passing(), release });
    assert.match(out, /Gate verdict: ✅ passed/);
    assert.match(out, /⚠️ \*\*Incomplete: /);
    assert.ok(out.indexOf("Incomplete") < out.indexOf("####"));
    assert.match(out, /#### Authors per artifact/);
  }
  const confirmed = await readReleaseContent(scopeCtx(tables));
  assert.equal(confirmed.complete, true);
  assert.equal(confirmed.note, undefined);
});

test("scope mode lists application files; deletes and data are stated as not visible", async () => {
  const release = await readReleaseContent(scopeCtx());
  assert.equal(release.source, "scope");
  assert.equal(release.complete, true, release.note);
  assert.equal(release.artifacts.length, 2);
  const out = formatRelease({ report: passing(), name: "dev", release });
  assert.match(out, /^### holdshort release content — dev\n/);
  assert.match(out, /\*\*Release:\*\* scope `x_app` — 2 application files\./);
  assert.match(out, /Not visible in scope mode/);
  assert.match(out, /None in scope mode/);
  assert.match(out, /\| `x_app_table` \| x\\_app\\_table \|/);
  assert.match(out, /\| dana \| 2 \| 1 \|/);
  assert.doesNotMatch(out, /outsider|Action/);
  const missing = await readReleaseContent(scopeCtx({ sys_scope: [] }));
  assert.equal(missing.complete, false);
  assert.match(missing.note, /scope was not found/);
  const trimmed = await readReleaseContent(scopeCtx({}, { sys_metadata: 9 }));
  assert.equal(trimmed.complete, false);
  assert.match(trimmed.note, /ACL-trimmed on sys_metadata/);
});

test("release distinguishes an unexamined ATF pass from a confirmed outcome", () => {
  const row = { name: "atf-run", status: "pass", message: "Suite" };
  const unexamined = summarizeResults([{ ...row, examined: false }]);
  const confirmed = summarizeResults([{ ...row, examined: true }]);
  const out = formatReleaseAll([
    { name: "dev", report: confirmed },
    { name: "prod", report: { ...unexamined, partial: true } },
  ]);
  const [rollup, dev, prod] = out.split("### holdshort release content");
  assert.equal(
    rollup.trim(),
    "**dev** ✅ · **prod** ✅ (partial) (ATF pass unconfirmed)",
  );
  assert.doesNotMatch(dev, /ATF pass unconfirmed/);
  assert.match(prod, /Partial run, not the gate verdict/);
  assert.match(prod, /1 passed, 0 warnings, 0 failed/);
  assert.match(prod, /> ⚠️ ATF pass unconfirmed/);
  const failed = summarizeResults([{ ...row, status: "fail" }]);
  assert.doesNotMatch(
    formatRelease({ report: failed }),
    /ATF pass unconfirmed/,
  );
});

test("release flags missing ATF evidence once without changing the threshold verdict", () => {
  const raw = summarizeResults([
    { name: "atf-run", status: "warn", message: "Skipped suite" },
    { name: "atf-run", status: "error", message: "Read failed" },
  ]);
  const { report } = evaluate(raw, { failOn: "warn" });
  const out = formatRelease({ report, failOn: "warn" });
  assert.equal(out.match(/ATF pass unconfirmed/g)?.length, 1);
  assert.match(out, /Gate verdict: ❌ failed/);
  assert.match(out, /1 warning, 0 failed, 1 error/);
  assert.match(out, /--fail-on warn/);
});

test("--all: a roll-up of verdicts, then one block per instance", async () => {
  const release = await readReleaseContent(setCtx().ctx);
  const failed = summarizeResults([
    { name: "a", status: "fail", message: "f" },
  ]);
  const out = formatReleaseAll([
    { name: "dev", report: passing(), release },
    { name: "prod[x]", report: failed },
  ]);
  assert.match(
    out,
    /^\*\*dev\*\* ✅ · \*\*prod\\\[x\\\]\*\* ❌\n\n### holdshort release content — dev\n/,
  );
  assert.match(
    out,
    /### holdshort release content — prod\\\[x\\\]\n\n\*\*Gate verdict: ❌ failed\*\*/,
  );
  assert.match(out, /_No release to describe/);
});
