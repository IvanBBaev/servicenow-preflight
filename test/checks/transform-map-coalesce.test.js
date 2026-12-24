import { test } from "node:test";
import assert from "node:assert/strict";

import { transformMapCoalesce } from "../../build/checks/transform-map-coalesce.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { rowExamines } from "../../build/coverage.js";
import { counted, inScope, tracked } from "../helpers/seed.js";

const INSTANCE = "https://dev12345.service-now.com";
const SCOPE = "x_acme_app";
const SENTINEL = "SENTINEL_9f3a";
const MAP = "sys_transform_map";
const ENTRY = "sys_transform_entry";
const DICT = "sys_dictionary";
const DBO = "sys_db_object";
const TARGET = "x_acme_app_task";

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

const TASK_ID = sid(0xd00);
const TARGET_ID = sid(0xd01);

let nextEntry = 0x5000;

function map(n, name, extra = {}) {
  return {
    sys_id: sid(0x100 + n),
    name,
    target_table: TARGET,
    script: "",
    run_script: "false",
    active: "true",
    ...extra,
  };
}

function entry(mapRow, field, extra = {}) {
  nextEntry += 1;
  return {
    sys_id: sid(nextEntry),
    map: mapRow.sys_id,
    coalesce: "false",
    choice_action: "create",
    target_field: field,
    ...extra,
  };
}

/** The target table extends `task`, where the inherited fields live. */
const CLASSES = [
  { sys_id: TASK_ID, name: "task", super_class: "" },
  { sys_id: TARGET_ID, name: TARGET, super_class: TASK_ID },
];

const DICTIONARY = [
  {
    sys_id: sid(0xe01),
    name: TARGET,
    element: "u_key",
    internal_type: "string",
    choice: "0",
  },
  {
    sys_id: sid(0xe02),
    name: TARGET,
    element: "u_note",
    internal_type: "string",
    choice: "",
  },
  {
    sys_id: sid(0xe03),
    name: "task",
    element: "assigned_to",
    internal_type: "reference",
    choice: "0",
  },
  {
    sys_id: sid(0xe04),
    name: "task",
    element: "state",
    internal_type: "integer",
    choice: "3",
  },
  {
    sys_id: sid(0xe05),
    name: TARGET,
    element: "u_kind",
    internal_type: "choice",
    choice: "",
  },
];

/**
 * A fake instance with `maps` in scope and `entries`, plus the class and
 * dictionary rows. `count` (default true) reports an honest pre-trim count
 * on every read, so a zero-row read is a real zero.
 */
function makeHttp(
  { maps = [], entries = [], classes = CLASSES, dictionary = DICTIONARY },
  { count = true, ...opts } = {},
) {
  const http = createFakeSnClient({
    tables: {
      [MAP]: inScope(maps, SCOPE),
      [ENTRY]: entries,
      [DBO]: classes,
      [DICT]: dictionary,
    },
    ...opts,
  });
  return count ? counted(http) : http;
}

function run(http, extra = {}) {
  return transformMapCoalesce.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

/** One map that coalesces on a string key — the clean case. */
function clean() {
  const m = map(1, "Import tasks");
  return {
    maps: [m],
    entries: [entry(m, "u_key", { coalesce: "true" }), entry(m, "u_note")],
  };
}

test("transform-map-coalesce is registered in the default suite", () => {
  assert.ok(defaultChecks.includes(transformMapCoalesce));
  assert.equal(transformMapCoalesce.name, "transform-map-coalesce");
});

test("meta declares rule 5.2, blocker severity, tables and verdicts", () => {
  const meta = transformMapCoalesce.meta;
  assert.equal(meta.rule, "5.2");
  assert.equal(meta.severity, "blocker");
  assert.equal(meta.requires, "scope");
  assert.deepEqual(meta.tables, [MAP, ENTRY, DICT, DBO]);
  for (const v of ["pass", "warn", "fail"]) {
    assert.ok(meta.verdicts[v].length > 0);
  }
  assert.equal(
    RULE_TITLES["5.2"],
    "Transform Maps have a Coalesce and safe choice actions",
  );
});

test("no scope: warns as a skip that examines nothing", async () => {
  const result = await transformMapCoalesce.run({
    instanceUrl: INSTANCE,
    http: makeHttp(clean()),
  });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(rowExamines(result), false);
});

test("reads active in-scope maps and their field maps with the card's fields and no limit", async () => {
  const { http, calls } = tracked(makeHttp(clean()));
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  const maps = calls.filter((c) => c.table === MAP);
  assert.equal(maps.length, 1);
  assert.equal(
    maps[0].params.sysparm_query,
    `sys_scope.scope=${SCOPE}^active=true`,
  );
  assert.equal(
    maps[0].params.sysparm_fields,
    "sys_id,name,target_table,script,run_script",
  );
  const entries = calls.filter((c) => c.table === ENTRY);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].params.sysparm_query, `mapIN${sid(0x101)}`);
  assert.equal(
    entries[0].params.sysparm_fields,
    "sys_id,map,coalesce,choice_action,target_field",
  );
  for (const { params } of calls) {
    assert.equal(params.sysparm_limit, undefined);
  }
  const dict = calls.filter((c) => c.table === DICT);
  assert.equal(dict.length, 1);
  assert.equal(
    dict[0].params.sysparm_fields,
    "sys_id,name,element,internal_type,choice",
  );
});

test("a map that coalesces, with create only on non-reference fields, passes", async () => {
  const result = await run(makeHttp(clean()));
  assert.equal(result.status, "pass", result.message);
  assert.match(
    result.message,
    /Every in-scope transform map coalesces \(1 map\)/,
  );
  assert.equal(result.findings, undefined);
  assert.equal(rowExamines(result), true);
});

test("no active map in scope (a real zero) passes with nothing to check", async () => {
  const { http, calls } = tracked(makeHttp({}));
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /No active transform maps/);
  assert.equal(calls.filter((c) => c.table === ENTRY).length, 0);
});

test("a map whose field maps all read coalesce=false fails", async () => {
  const m = map(1, "Import people");
  const result = await run(
    makeHttp({ maps: [m], entries: [entry(m, "u_key"), entry(m, "u_note")] }),
  );
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^1 transform map has no coalesce field, so every import inserts new target records: Import people\./,
  );
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.location.recordName]),
    [["no-coalesce", "Import people"]],
  );
});

test("a map with no field map at all (complete read) fails", async () => {
  const result = await run(makeHttp({ maps: [map(1, "Empty map")] }));
  assert.equal(result.status, "fail");
  assert.match(result.message, /no coalesce field.*Empty map/);
});

test("a run script that mentions coalesce in code warns instead of failing", async () => {
  const m = map(1, "Scripted", {
    run_script: "true",
    script: `// manual key\nvar coalesce = source.u_key; // ${SENTINEL}`,
  });
  const result = await run(
    makeHttp({ maps: [m], entries: [entry(m, "u_key")] }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /coalesces only in script — confirm manually: Scripted/,
  );
  assert.equal(result.findings[0].kind, "coalesce-in-script");
  assert.equal(result.findings[0].status, "warn");
  assert.ok(!result.message.includes(SENTINEL));
});

test("the script hint needs code: a comment, a string or a script that does not run still fails", async () => {
  for (const extra of [
    { run_script: "true", script: "// coalesce on u_key" },
    { run_script: "true", script: 'var note = "coalesce";' },
    { run_script: "false", script: "var coalesce = true;" },
    { script: "var coalesce = true;", run_script: "" },
  ]) {
    const m = map(1, "Hinted", extra);
    const result = await run(
      makeHttp({ maps: [m], entries: [entry(m, "u_key")] }),
    );
    assert.equal(result.status, "fail", JSON.stringify(extra));
  }
});

test("choice_action=create on a reference field inherited from the parent table warns", async () => {
  const m = map(1, "Import tasks");
  const result = await run(
    makeHttp({
      maps: [m],
      entries: [
        entry(m, "u_key", { coalesce: "true" }),
        entry(m, "assigned_to"),
      ],
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(
    result.message,
    /^1 field map creates referenced\/choice records \(choice_action=create\): Import tasks\.assigned_to\./,
  );
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.location.table, f.status]),
    [["choice-action-create", ENTRY, "warn"]],
  );
});

test("choice_action=create on a choice list (choice setting or choice type) warns", async () => {
  const m = map(1, "Import tasks");
  const result = await run(
    makeHttp({
      maps: [m],
      entries: [
        entry(m, "u_key", { coalesce: "true" }),
        entry(m, "state"),
        entry(m, "u_kind", { choice_action: "CREATE" }),
      ],
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 field maps create .*Import tasks\.state, Import tasks\.u_kind/,
  );
});

test("ignore and reject on reference and choice fields pass", async () => {
  const m = map(1, "Import tasks");
  const result = await run(
    makeHttp({
      maps: [m],
      entries: [
        entry(m, "u_key", { coalesce: "true" }),
        entry(m, "assigned_to", { choice_action: "ignore" }),
        entry(m, "state", { choice_action: "reject" }),
      ],
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("an unreadable target type never passes: dictionary uncounted, field missing, chain broken", async () => {
  const m = map(1, "Import tasks");
  const data = {
    maps: [m],
    entries: [
      entry(m, "u_key", { coalesce: "true", choice_action: "ignore" }),
      entry(m, "assigned_to"),
    ],
  };
  // No sys_dictionary rows and no pre-trim count: the type is unknown.
  const uncounted = createFakeSnClient({
    tables: {
      [MAP]: inScope(data.maps, SCOPE),
      [ENTRY]: data.entries,
      [DBO]: CLASSES,
      [DICT]: [],
    },
    totalCounts: { [MAP]: 1, [ENTRY]: 2 },
  });
  const blind = await run(uncounted);
  assert.equal(blind.status, "warn");
  assert.match(
    blind.message,
    /The choice action of 1 field map could not be confirmed .*an uncounted read.*Import tasks\.assigned_to/,
  );
  assert.equal(blind.findings[0].kind, "choice-action-unverified");

  // The parent table's row is missing: the inherited field cannot be typed.
  const broken = await run(makeHttp({ ...data, classes: [CLASSES[1]] }));
  assert.equal(broken.status, "warn");
  assert.match(broken.message, /could not be confirmed/);

  // An unreadable internal_type is unknown, not "other".
  const stripped = await run(
    makeHttp({
      ...data,
      dictionary: [
        { sys_id: sid(0xe03), name: "task", element: "assigned_to" },
      ],
    }),
  );
  assert.equal(stripped.status, "warn");
});

test("an empty or unknown choice_action on a reference field is unverified, its value never shown", async () => {
  const m = map(1, "Import tasks");
  const result = await run(
    makeHttp({
      maps: [m],
      entries: [
        entry(m, "u_key", { coalesce: "true" }),
        entry(m, "assigned_to", { choice_action: SENTINEL }),
        entry(m, "state", { choice_action: "" }),
        // An empty value on a plain field does not matter.
        entry(m, "u_note", { choice_action: "" }),
      ],
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /The choice action of 2 field maps could not be confirmed .*Import tasks\.assigned_to, Import tasks\.state\./,
  );
  assert.ok(!result.message.includes(SENTINEL));
});

test("field maps are read in chunks of 100 maps; a map in the second chunk without coalesce fails", async () => {
  const maps = [];
  const entries = [];
  for (let i = 0; i < 150; i++) {
    const m = map(i, `Map ${i}`);
    maps.push(m);
    if (i !== 120) entries.push(entry(m, "u_key", { coalesce: "true" }));
  }
  const { http, calls } = tracked(makeHttp({ maps, entries }));
  const result = await run(http);
  const reads = calls.filter((c) => c.table === ENTRY);
  assert.equal(reads.length, 2);
  assert.equal(reads[0].params.sysparm_query.split(",").length, 100);
  assert.equal(reads[1].params.sysparm_query.split(",").length, 50);
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^1 transform map has no coalesce field.*: Map 120\./,
  );
});

test("a security-trimmed field map read fails and never calls a map 'no coalesce'", async () => {
  const m1 = map(1, "Visible");
  const m2 = map(2, "Hidden entries");
  const result = await run(
    makeHttp(
      { maps: [m1, m2], entries: [entry(m1, "u_key", { coalesce: "true" })] },
      { count: false, totalCounts: { [MAP]: 2, [ENTRY]: 5 } },
    ),
  );
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /The sys_transform_entry read was security-trimmed/,
  );
  assert.doesNotMatch(result.message, /has no coalesce field/);
  assert.match(
    result.message,
    /coalesce of 1 transform map could not be confirmed .*Hidden entries/,
  );
});

test("an uncounted zero-row field map read warns: the coalesce cannot be confirmed", async () => {
  const m = map(1, "No entries visible");
  const result = await run(
    makeHttp({ maps: [m] }, { count: false, totalCounts: { [MAP]: 1 } }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /could not be confirmed .*No entries visible/);
});

test("a field map whose coalesce came back unreadable is unconfirmed, not 'no coalesce'", async () => {
  const m = map(1, "Stripped");
  const stripped = [
    {
      sys_id: sid(0x6001),
      map: m.sys_id,
      choice_action: "ignore",
      target_field: "u_key",
    },
  ];
  const result = await run(makeHttp({ maps: [m], entries: stripped }));
  assert.equal(result.status, "warn");
  assert.match(result.message, /could not be confirmed .*Stripped/);
});

test("a visible coalesce still counts on a trimmed field map read, but the trim fails the run", async () => {
  const result = await run(
    makeHttp(clean(), {
      count: false,
      totalCounts: { [MAP]: 1, [ENTRY]: 9 },
    }),
  );
  assert.equal(result.status, "fail");
  assert.doesNotMatch(result.message, /could not be confirmed/);
  assert.match(result.message, /security-trimmed/);
});

test("the map read: trimmed fails, uncounted zero warns", async () => {
  const trimmed = await run(
    makeHttp({}, { count: false, totalCounts: { [MAP]: 3 } }),
  );
  assert.equal(trimmed.status, "fail");
  assert.match(trimmed.message, /security-trimmed/);

  const ambiguous = await run(makeHttp({}, { count: false }));
  assert.equal(ambiguous.status, "warn");
  assert.match(ambiguous.message, /no pre-trim count/);

  const partial = await run(
    makeHttp(clean(), {
      count: false,
      totalCounts: { [MAP]: 4, [ENTRY]: 2 },
    }),
  );
  assert.equal(partial.status, "fail");
  assert.match(
    partial.message,
    /The sys_transform_map read was security-trimmed/,
  );
});

test("auth, network and HTTP failures are error rows", async () => {
  for (const fail of [
    { auth: true },
    { network: true },
    { table: { [ENTRY]: { http: 500 } } },
    { table: { [DICT]: { http: 500 } } },
  ]) {
    const result = await run(makeHttp(clean(), { fail }));
    assert.equal(result.status, "error", JSON.stringify(fail));
    assert.equal(rowExamines(result), false);
  }
});

test("messages never carry script text or option values", async () => {
  const m1 = map(1, "Plain", {
    script: `gs.info("${SENTINEL}");`,
    run_script: "true",
  });
  const m2 = map(2, "Hinted", {
    run_script: "true",
    script: `var coalesce = "${SENTINEL}";`,
  });
  const result = await run(
    makeHttp({
      maps: [m1, m2],
      entries: [
        entry(m1, "u_key"),
        entry(m2, "assigned_to", { choice_action: SENTINEL }),
      ],
    }),
  );
  assert.equal(result.status, "fail");
  assert.ok(!result.message.includes(SENTINEL));
  for (const f of result.findings) assert.ok(!f.message.includes(SENTINEL));
});
