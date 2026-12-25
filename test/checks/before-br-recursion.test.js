import { test } from "node:test";
import assert from "node:assert/strict";

import { beforeBrRecursion } from "../../build/checks/before-br-recursion.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { inScope, tracked } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";

/** A before business rule in scope; `row` overrides any column. */
function br(row) {
  return { when: "before", ...row };
}

/** Fake client over `rows` of sys_script; the pre-trim count defaults to the rows the query selects. */
function makeHttp({ rows = [], totalCount, fail, queryFilter } = {}) {
  const seeded = inScope(rows, SCOPE, { active: "true" });
  const selected = seeded.filter(
    (r) => r.when === "before" && r.active === "true",
  ).length;
  const counts =
    totalCount === null ? {} : { sys_script: totalCount ?? selected };
  return createFakeSnClient({
    tables: { sys_script: seeded },
    totalCounts: counts,
    fail,
    queryFilter,
  });
}

function run(http, extra = {}) {
  return beforeBrRecursion.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

test("before-br-recursion is registered with blocker rule 1.5 metadata", () => {
  assert.ok(defaultChecks.some((c) => c.name === "before-br-recursion"));
  const { meta } = beforeBrRecursion;
  assert.equal(meta.requires, "scope");
  assert.equal(meta.rule, "1.5");
  assert.equal(meta.severity, "blocker");
  assert.equal(RULE_TITLES["1.5"], "No recursive before business rules");
  assert.deepEqual(meta.tables, ["sys_script"]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.remediation, /after or async/);
});

test("warns when no scope is set", async () => {
  const result = await beforeBrRecursion.run({
    instanceUrl: INSTANCE,
    http: makeHttp(),
    scope: "  ",
  });
  assert.equal(result.name, "before-br-recursion");
  assert.equal(result.status, "warn");
  assert.match(result.message, /No scope set/);
});

test("reads only active before rules in scope, asking for the when column", async () => {
  const { http, calls } = tracked(makeHttp());
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /nothing to scan/);
  const reads = calls.filter((c) => c.table === "sys_script");
  assert.equal(reads.length, 1);
  const { sysparm_query: query, sysparm_fields: fields } = reads[0].params;
  assert.match(query, /\^active=true\^when=before$/);
  assert.match(query, /x_acme_app/);
  assert.deepEqual(fields.split(",").sort(), [
    "name",
    "script",
    "sys_id",
    "when",
  ]);
  assert.equal(reads[0].params.sysparm_limit, undefined);
});

test("passes on before rules that only set fields; quoted and commented saves are fine", async () => {
  const result = await run(
    makeHttp({
      rows: [
        br({
          sys_id: "b1",
          name: "Set cost",
          script: [
            "(function executeRule(current, previous) {",
            "  current.cost = current.estimate * 1.1;",
            "  // current.update();",
            "  /* current.insert(); */",
            `  var note = "do not call current.update() here ${SENTINEL}";`,
            "  var re = /current.update\\(/;",
            "  current.parent.update();",
            "  gr.current.update();",
            "  $current.update();",
            "  currentUser.update();",
            "  current.updated(1);",
            "  current.update_count = 1;",
            "  current.insertWithReferences;",
            "})(current, previous);",
          ].join("\n"),
        }),
      ],
    }),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /\(1 before business rule\(s\) in scope/);
  assert.equal(result.findings, undefined);
});

test("fails on current.update() / insert() in any spelling, never echoing the script", async () => {
  const result = await run(
    makeHttp({
      rows: [
        br({
          sys_id: "b1",
          name: "Recalc",
          script: `current.total = 1; // ${SENTINEL}\ncurrent.update();\nif (x) current .update ();`,
        }),
        br({
          sys_id: "b2",
          name: "Clone",
          script: `var a = "${SENTINEL}";\ncurrent.insert();\ncurrent?.update();\ncurrent["update"]();\ncurrent[ 'insert' ] ();\nvar s = 'current["update"]()';`,
        }),
      ],
    }),
  );
  assert.equal(result.status, "fail");
  assert.match(
    result.message,
    /^2 before business rule\(s\) save current: Recalc \(script:2, current-save\), Recalc \(script:3, current-save\), Clone \(script:2, current-save\), Clone \(script:3, current-save\), Clone \(script:4, current-save\), Clone \(script:5, current-save\)\. /,
  );
  assert.doesNotMatch(result.message, new RegExp(SENTINEL));
  assert.equal(result.findings.length, 6);
  for (const f of result.findings) {
    assert.equal(f.kind, "pattern:current-save");
    assert.equal(f.location.table, "sys_script");
    assert.doesNotMatch(f.message, new RegExp(SENTINEL));
  }
});

test("fails on a save split over several lines or spelled current?.[…]", async () => {
  const result = await run(
    makeHttp({
      rows: [
        br({
          sys_id: "b1",
          name: "Split",
          script: [
            "x();",
            "current",
            "  .update();",
            "current. // save",
            "  insert();",
            "current",
            "  ['update']();",
            "current?.['update']();",
          ].join("\n"),
        }),
      ],
    }),
  );
  assert.equal(result.status, "fail", result.message);
  assert.deepEqual(
    result.findings.map((f) => f.location.line),
    [2, 4, 6, 8],
  );
});

test("a split save of another record, or a quoted one, does not match", async () => {
  const result = await run(
    makeHttp({
      rows: [
        br({
          sys_id: "b1",
          name: "Other",
          script:
            "gr.\n  current.update();\ncurrent.parent\n  .update();\nvar s = `current\n.update()\ncurrent['update']()`;",
        }),
      ],
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("a non-before row that slips through the server filter is not scanned", async () => {
  const afterRule = inScope(
    [
      {
        sys_id: "a1",
        name: "After save",
        when: "after",
        active: "true",
        script: "current.update();",
      },
    ],
    SCOPE,
  );
  const http = makeHttp({
    rows: [br({ sys_id: "b1", name: "Clean", script: "current.x = 1;" })],
    totalCount: null,
    // A server that ignores the when filter returns the after rule too.
    queryFilter: (table, rows) =>
      table === "sys_script" ? [...rows, ...afterRule] : rows,
  });
  const result = await run(http);
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /\(1 before business rule\(s\) in scope/);
});

test("a row without a readable when or script is never a pass, and is not counted", async () => {
  const noWhen = await run(
    makeHttp({
      rows: [{ sys_id: "b1", name: "Hidden kind", script: "current.x = 1;" }],
      totalCount: null,
      queryFilter: (table, rows) =>
        table === "sys_script"
          ? inScope(
              [{ sys_id: "b1", name: "Hidden kind", script: "x();" }],
              SCOPE,
            )
          : rows,
    }),
  );
  assert.equal(noWhen.status, "warn", noWhen.message);
  assert.match(
    noWhen.message,
    /in 0 before business rule\(s\).*Hidden kind \(sys_script\.when: not returned\)/,
  );

  const noScript = await run(
    makeHttp({ rows: [br({ sys_id: "b2", name: "No script" })] }),
  );
  assert.equal(noScript.status, "warn", noScript.message);
  assert.match(
    noScript.message,
    /could not be confirmed.*No script \(sys_script\.script: not returned\)/,
  );
});

test("an unterminated literal that may hide code warns instead of passing", async () => {
  const result = await run(
    makeHttp({
      rows: [
        br({ sys_id: "b1", name: "Broken", script: 'var a = "open\nx();' }),
      ],
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /Broken \(sys_script\.script:1: unterminated/);
});

test("fails closed on a security-trimmed read, with or without findings", async () => {
  const bare = await run(makeHttp({ totalCount: 3 }));
  assert.equal(bare.status, "fail");
  assert.match(bare.message, /^Cannot fully scan before business rules/);
  assert.match(bare.message, /sys_script\.script was security-trimmed/);
  assert.doesNotMatch(bare.message, /Found so far/);

  const withHit = await run(
    makeHttp({
      rows: [br({ sys_id: "b1", name: "Saver", script: "current.update();" })],
      totalCount: 4,
    }),
  );
  assert.equal(withHit.status, "fail");
  assert.match(
    withHit.message,
    /security-trimmed.*Found so far: 1 before business rule\(s\) save current: Saver \(script:1, current-save\)/,
  );
});

test("a row whose when came back empty is unverified, not skipped", async () => {
  const blank = {
    sys_id: "b3",
    name: "Blanked",
    when: "",
    script: "current.update();",
  };
  // The server matched the filter but blanked the column for this account.
  const result = await run(
    makeHttp({
      rows: [blank],
      totalCount: 1,
      queryFilter: (table, rows) =>
        table === "sys_script" ? inScope([blank], SCOPE) : rows,
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /Blanked \(sys_script\.when: not returned\)/);
});

test("fails on updateWithReferences and insertWithReferences", async () => {
  for (const script of [
    "current.updateWithReferences();",
    'current["insertWithReferences"]();',
  ]) {
    const result = await run(
      makeHttp({ rows: [br({ sys_id: "b4", name: "Refs", script })] }),
    );
    assert.equal(result.status, "fail", script);
  }
});

test("warns when a zero-row read is ambiguous", async () => {
  const result = await run(makeHttp({ totalCount: null }));
  assert.equal(result.status, "warn");
  assert.match(result.message, /could not be confirmed.*sys_script\.script/);
});

test("maps auth, network and HTTP errors", async () => {
  const auth = await run(makeHttp({ fail: { auth: true } }));
  assert.equal(auth.status, "error");
  assert.match(auth.message, /Authentication failed/);

  const network = await run(
    makeHttp({ fail: { table: { sys_script: { network: true } } } }),
  );
  assert.equal(network.status, "error");
  assert.match(network.message, /Could not reach/);

  const http = await run(
    makeHttp({ fail: { table: { sys_script: { http: 500 } } } }),
  );
  assert.equal(http.status, "error");
  assert.match(http.message, /HTTP 500/);
});
