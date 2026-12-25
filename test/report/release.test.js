// The release content summary (N-24): the read (fake client only), the
// Markdown reporter (snapshot on a fake set), incomplete reads, scope mode,
// and the reporter's escaping of instance text.
//
// The same content as a JSON document (`release-json`): the fail-closed
// statuses, hostile strings and a snapshot of one document.
//
// Update the snapshots on purpose with:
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
import {
  formatReleaseJson,
  releaseDocument,
} from "../../build/report/release-json.js";
import { withPartial } from "../../build/report/partial.js";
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

// --- release-json: the same facts as a document ------------------------------------

const JSON_SNAPSHOT = fileURLToPath(
  new URL("../fixtures/release-summary.json.snap", import.meta.url),
);
const DOC_OPTS = { version: "9.9.9", now: new Date("2026-12-01T10:00:00Z") };
const one = (run, opts = DOC_OPTS) => {
  const text = formatReleaseJson(releaseDocument([run], opts));
  return { text, doc: JSON.parse(text), run: JSON.parse(text).runs[0] };
};

test("release-json snapshot: a fake update set, every section", async () => {
  const release = await readReleaseContent(setCtx().ctx);
  const { text, doc, run } = one({ report: passing(), release });
  if (process.env.UPDATE_RELEASE_SNAPSHOT === "1") {
    writeFileSync(JSON_SNAPSHOT, text);
  }
  assert.equal(text, readFileSync(JSON_SNAPSHOT, "utf8"));
  assert.deepEqual(Object.keys(doc), [
    "schemaVersion",
    "tool",
    "generatedAt",
    "runs",
  ]);
  assert.equal(doc.schemaVersion, 1);
  assert.deepEqual(doc.tool, { name: "holdshort", version: "9.9.9" });
  assert.equal(run.instance, null);
  assert.deepEqual(run.verdict, {
    gate: "passed",
    ok: true,
    failOn: "fail",
    summary: { pass: 1, warn: 1, fail: 0, error: 0 },
    partial: false,
    partialReasons: [],
    partialNote: null,
  });
  // No coverage summary on the report is null, never "all examined".
  assert.equal(run.coverage, null);
  assert.equal(run.release.status, "complete");
  assert.equal(run.release.reason, null);
  assert.equal(run.release.source, "update set");
  assert.equal(run.release.target, SET);
  assert.equal(run.release.sets, 2);
  const c = run.release.content;
  assert.equal(c.records, 10);
  assert.equal(c.artifacts.records.length, 10);
  assert.deepEqual(
    c.deletes.records.map((r) => [r.name, r.action, r.deletedBy]),
    [["Old rule", "DELETE", "carol"]],
  );
  assert.equal(c.deletes.status, "complete");
  assert.deepEqual(
    c.schemaChanges.records.map((r) => r.class),
    ["sys_db_object", "sys_db_object", "sys_db_object", "sys_dictionary"],
  );
  // Data records: untraced and unclassified records make the list incomplete.
  assert.equal(c.dataRecords.status, "incomplete");
  assert.match(c.dataRecords.reason, /could not be traced to sys_metadata/);
  assert.match(c.dataRecords.reason, /could not be classified/);
  assert.deepEqual(
    c.dataRecords.records.map((r) => [r.class, r.access]),
    [
      ["sys_user", null],
      ["sys_user_has_role", "grants"],
    ],
  );
  assert.deepEqual(c.dataRecords.untraced, {
    records: 1,
    classes: ["sys_hub_flow"],
  });
  assert.deepEqual(c.dataRecords.unclassified, { records: 1 });
  // Custom tables: the unresolved definition may be a custom table.
  assert.equal(c.customTables.status, "incomplete");
  assert.equal(c.customTables.definitions, 3);
  assert.deepEqual(c.customTables.custom, [
    {
      table: "u_custom_table",
      name: "Custom table",
      action: "INSERT_OR_UPDATE",
    },
  ]);
  assert.deepEqual(c.customTables.other, ["incident"]);
  assert.deepEqual(c.customTables.unresolved, [`sys_db_object_${id("c")}`]);
  assert.equal(c.customTables.newOnTarget, "unknown");
  // Authors: an empty name is null, never "".
  assert.deepEqual(c.authors.authors.at(-1), {
    author: null,
    created: 1,
    lastUpdated: 1,
  });
  const weird = c.artifacts.records.find((r) => r.record === "weird name");
  assert.deepEqual(weird, {
    class: null,
    record: "weird name",
    name: "",
    action: "INSERT_OR_UPDATE",
    createdBy: null,
    updatedBy: null,
  });
  assert.deepEqual(c.byClass.classes[0], {
    class: "sys_db_object",
    records: 3,
    actions: [{ action: "INSERT_OR_UPDATE", records: 3 }],
  });
  // The same facts as the Markdown, no more: no payload, no URL of ours.
  assert.doesNotMatch(text, /secret payload text|outsider|x\.service-now/);
});

test("release-json: instance text passes through as JSON strings, control characters escaped", async () => {
  const hostile = '\u001b[31mred\u0007\r\n::error::x </script> \u2028 "q"';
  const { ctx } = setCtx({
    tables: {
      sys_update_xml: [
        xml(SET, `sys_script_${id("a")}`, {
          target_name: hostile,
          sys_created_by: hostile,
          sys_updated_by: "[click](https://evil.example)",
        }),
      ],
    },
  });
  const release = await readReleaseContent(ctx);
  const { text, run } = one({ report: passing(), name: hostile, release });
  // No raw control character reaches the output: JSON escapes them all.
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text.replace(/\n/g, ""), /[\u0000-\u001f]/);
  assert.match(text, /\\u001b\[31mred\\u0007\\r\\n::error::x/);
  // The values round-trip unchanged: nothing is Markdown-escaped.
  const [rec] = run.release.content.artifacts.records;
  assert.equal(rec.name, hostile);
  assert.equal(rec.createdBy, hostile);
  assert.equal(rec.updatedBy, "[click](https://evil.example)");
  assert.equal(run.instance, hostile);
});

test("release-json: scope mode cannot see deletes or data records", async () => {
  const release = await readReleaseContent(scopeCtx());
  const { run } = one({ report: passing(), name: "dev", release });
  assert.equal(run.instance, "dev");
  assert.equal(run.release.status, "complete");
  assert.equal(run.release.source, "scope");
  assert.equal(run.release.target, "x_app");
  assert.equal(run.release.sets, null);
  const c = run.release.content;
  assert.equal(c.records, 2);
  assert.equal(c.deletes.status, "unknown");
  assert.equal(c.deletes.records, null);
  assert.match(c.deletes.reason, /not visible in scope mode/);
  assert.equal(c.dataRecords.status, "unknown");
  assert.equal(c.dataRecords.records, null);
  assert.equal(c.dataRecords.untraced, null);
  assert.equal(c.dataRecords.unclassified, null);
  assert.match(c.dataRecords.reason, /not visible in scope mode/);
  // No action in scope mode: null, on records and per class.
  for (const r of c.artifacts.records) assert.equal(r.action, null);
  for (const k of c.byClass.classes) assert.equal(k.actions, null);
  assert.deepEqual(c.customTables.custom, [
    { table: "x_app_table", name: "x_app_table", action: null },
  ]);
  assert.equal(c.customTables.status, "complete");
  assert.deepEqual(c.authors.authors[0], {
    author: "dana",
    created: 2,
    lastUpdated: 1,
  });
});

test("release-json: an incomplete read is never an empty list that reads as none", async () => {
  // Some rows were read: every list is marked incomplete.
  const trimmed = await readReleaseContent(
    setCtx({ totalCounts: { sys_update_xml: 50 } }).ctx,
  );
  const part = one({ report: passing(), release: trimmed }).run.release;
  assert.equal(part.status, "incomplete");
  assert.match(part.reason, /ACL-trimmed on sys_update_xml/);
  assert.match(part.reason, /not the whole release/);
  for (const key of [
    "byClass",
    "deletes",
    "schemaChanges",
    "dataRecords",
    "customTables",
    "authors",
    "artifacts",
  ]) {
    assert.equal(part.content[key].status, "incomplete", key);
    assert.match(part.content[key].reason, /ACL-trimmed/, key);
  }
  // Nothing was read: no content at all, with the reason.
  for (const [fixtures, note] of [
    [{ maxRows: 3 }, /release read hit the 3-row cap/],
    [
      { fail: { table: { sys_update_xml: { forbidden: true } } } },
      /release read was refused \(HTTP 403\)/,
    ],
    [{ tables: { sys_update_set: [] } }, /the update set was not found/],
  ]) {
    const release = await readReleaseContent(setCtx(fixtures).ctx);
    const out = one({ report: passing(), release }).run.release;
    assert.equal(out.status, "unavailable", String(note));
    assert.equal(out.content, null);
    assert.match(out.reason, note);
    assert.match(out.reason, /does not mean the release is empty/);
    assert.equal(out.source, "update set");
    assert.equal(out.target, SET);
  }
  // The run stopped before the read, or named no release.
  const stopped = one({ report: passing(), unread: "it stopped" }).run.release;
  assert.deepEqual(stopped, {
    status: "unavailable",
    reason: "it stopped",
    source: null,
    target: null,
    sets: null,
    content: null,
  });
  const none = one({ report: passing() }).run.release;
  assert.equal(none.status, "none");
  assert.equal(none.content, null);
  assert.match(none.reason, /named no update set/);
  // A complete, empty set is the one case where empty lists mean none.
  const empty = await readReleaseContent(
    setCtx({ tables: { sys_update_xml: [] } }).ctx,
  );
  const zero = one({ report: passing(), release: empty }).run.release;
  assert.equal(zero.status, "complete");
  assert.equal(zero.content.records, 0);
  assert.deepEqual(zero.content.deletes, {
    status: "complete",
    reason: null,
    records: [],
  });
});

test("release-json: a partial run has no gate verdict; --fail-on, coverage and replay are carried", async () => {
  const release = await readReleaseContent(setCtx().ctx);
  const partial = one({
    report: withPartial(passing(), ["max-requests"]),
    release,
  }).run.verdict;
  assert.equal(partial.gate, "unknown");
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.partialReasons, ["max-requests"]);
  assert.match(partial.partialNote, /not the gate's verdict/);

  const raw = summarizeResults([{ name: "a", status: "warn", message: "w" }]);
  const { report } = evaluate(raw, { failOn: "warn" });
  const coverage = {
    source: "update set",
    complete: false,
    records: 4,
    examinedRecords: 1,
    notExaminedRecords: 2,
    notExaminedTypes: 1,
    unclassified: 1,
    types: [{ table: "sys_script", records: 2, examined: false }],
    note: "the record read was refused (HTTP 403)",
  };
  const replay = { dir: "rec", recordedAt: "2026-12-01T09:00:00.000Z" };
  const text = formatReleaseJson(
    releaseDocument(
      [
        {
          name: "dev",
          report: { ...report, coverage },
          release,
          failOn: "warn",
        },
        { name: "prod", report: passing() },
      ],
      { ...DOC_OPTS, replay },
    ),
  );
  const [dev, prod] = JSON.parse(text).runs;
  assert.equal(dev.verdict.gate, "failed");
  assert.equal(dev.verdict.failOn, "warn");
  assert.deepEqual(dev.coverage, {
    source: "update set",
    complete: false,
    note: "the record read was refused (HTTP 403)",
    records: 4,
    examinedRecords: 1,
    notExaminedRecords: 2,
    notExaminedTypes: 1,
    unclassified: 1,
  });
  assert.deepEqual(dev.replay, replay);
  assert.equal(prod.instance, "prod");
  assert.equal(prod.verdict.gate, "passed");
  assert.equal(prod.release.status, "none");
});
