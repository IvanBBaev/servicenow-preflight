// N-27: the control mapping file (`--controls`): parsing, the bounded read
// and the control states.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_CONTROLS_BYTES,
  controlStates,
  parseControlMapping,
  readControlMapping,
} from "../build/controls.js";
import { UsageError } from "../build/config.js";
import * as api from "../build/api/report.js";

const KNOWN = ["table-crud-acl", "ui-page-acl", "cors-rules"];

/** Assert `fn` throws a UsageError whose message matches `re`. */
function usage(fn, re) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof UsageError, `not a UsageError: ${err}`);
    assert.match(err.message, re);
    return true;
  });
}

test("parseControlMapping keeps controls and checks in file order", () => {
  const mapping = parseControlMapping(
    JSON.stringify({
      "CM-3": ["ui-page-acl", "table-crud-acl"],
      "CC8.1": ["cors-rules"],
    }),
    KNOWN,
  );
  assert.deepEqual(mapping, [
    { name: "CM-3", checks: ["ui-page-acl", "table-crud-acl"] },
    { name: "CC8.1", checks: ["cors-rules"] },
  ]);
});

test("parseControlMapping defaults to the default suite's check names", () => {
  assert.deepEqual(parseControlMapping('{"C":["role-containment"]}'), [
    { name: "C", checks: ["role-containment"] },
  ]);
  // test-drift runs only under drift, so a run mapping cannot use it.
  usage(
    () => parseControlMapping('{"C":["test-drift"]}'),
    /unknown check\(s\): test-drift/,
  );
});

test("parseControlMapping refuses an unknown check name with suggestions", () => {
  usage(
    () => parseControlMapping('{"C":["table-crud-acls","nope"]}', KNOWN),
    /^The control mapping names unknown check\(s\): table-crud-acls, nope\. Run "holdshort list"\. Did you mean: "table-crud-acls" → table-crud-acl\?$/,
  );
});

test("parseControlMapping refuses malformed and wrongly shaped mappings", () => {
  const cases = [
    ["{", /is not valid JSON/],
    ["", /is not valid JSON/],
    ["[]", /must be a JSON object/],
    ["null", /must be a JSON object/],
    ['"x"', /must be a JSON object/],
    ["42", /must be a JSON object/],
    ["{}", /maps no controls/],
    ['{"C":[]}', /control #1 must map to a non-empty list/],
    ['{"C":"table-crud-acl"}', /control #1 must map to a non-empty list/],
    ['{"C":{"a":1}}', /control #1 must map to a non-empty list/],
    ['{"A":["cors-rules"],"B":[1]}', /control #2 lists a value that is not/],
    ['{"C":[""]}', /control #1 lists a value that is not a check name/],
    ['{"C":["Table CRUD"]}', /control #1 lists a value that is not a check/],
    ['{"C":["cors-rules","cors-rules"]}', /control #1 lists cors-rules twice/],
    ['{"  ":["cors-rules"]}', /control #1 has an empty name/],
    [JSON.stringify({ ["x".repeat(201)]: ["cors-rules"] }), /longer than 200/],
  ];
  for (const [text, re] of cases) {
    usage(() => parseControlMapping(text, KNOWN), re);
  }
  const many = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`C${i}`, ["cors-rules"]]),
  );
  usage(
    () => parseControlMapping(JSON.stringify(many), KNOWN),
    /maps 1001 controls; at most 1000/,
  );
});

test("parseControlMapping never echoes a value that is not a check name", () => {
  const secret = "PAYLOAD-SENTINEL https://example.test/p?q=1";
  for (const text of [
    JSON.stringify({ C: [secret] }),
    JSON.stringify({ [secret]: [] }),
    `{"${secret}": [`,
  ]) {
    assert.throws(
      () => parseControlMapping(text, KNOWN),
      (err) => {
        assert.ok(!err.message.includes("PAYLOAD-SENTINEL"), err.message);
        assert.ok(!err.message.includes("example.test"), err.message);
        return true;
      },
    );
  }
});

test("readControlMapping reads a file and refuses bad files before parsing", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-controls-"));
  try {
    const ok = join(dir, "controls.json");
    writeFileSync(ok, '\uFEFF{"C":["cors-rules"]}\n');
    assert.deepEqual(readControlMapping(ok, KNOWN), [
      { name: "C", checks: ["cors-rules"] },
    ]);

    const missing = join(dir, "missing.json");
    usage(
      () => readControlMapping(missing, KNOWN),
      /^Cannot read the control mapping .*missing\.json \(ENOENT\)\.$/,
    );
    const folder = join(dir, "folder");
    mkdirSync(folder);
    usage(() => readControlMapping(folder, KNOWN), /is not a regular file/);
    const empty = join(dir, "empty.json");
    writeFileSync(empty, " \n");
    usage(() => readControlMapping(empty, KNOWN), /empty\.json is empty\./);
    const big = join(dir, "big.json");
    writeFileSync(big, " ".repeat(MAX_CONTROLS_BYTES + 1));
    usage(() => readControlMapping(big, KNOWN), /is larger than 1 MiB/);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ nope");
    usage(
      () => readControlMapping(bad, KNOWN),
      /^The control mapping .*bad\.json is not valid JSON\.$/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("controlStates passes a control only when every mapped check passed", () => {
  const report = {
    ok: false,
    summary: { pass: 1, warn: 1, fail: 0, error: 0 },
    results: [
      { name: "table-crud-acl", status: "pass", message: "ok" },
      { name: "ui-page-acl", status: "warn", message: "Skipped: no scope" },
    ],
  };
  const states = controlStates(
    report,
    parseControlMapping(
      '{"A":["table-crud-acl"],"B":["table-crud-acl","ui-page-acl"],"C":["cors-rules","ui-page-acl"]}',
      KNOWN,
    ),
  );
  assert.deepEqual(
    states.map((s) => [s.name, s.status]),
    [
      ["A", "pass"],
      ["B", "warn"],
      ["C", "not run"],
    ],
  );
  assert.deepEqual(states[2].checks, [
    { name: "cors-rules", status: "not run" },
    { name: "ui-page-acl", status: "warn" },
  ]);
});

test("a check that passed without examining anything is no evidence", () => {
  const mapping = parseControlMapping('{"A":["table-crud-acl"]}', KNOWN);
  const row = { name: "table-crud-acl", status: "pass", message: "n/a" };
  const report = (extra) => ({
    ok: true,
    summary: { pass: 1, warn: 0, fail: 0, error: 0 },
    results: [{ ...row, ...extra }],
  });
  const off = { examined: false, skipReason: "notApplicable" };
  assert.equal(controlStates(report(off), mapping)[0].status, "warn");
  assert.equal(controlStates(report({}), mapping)[0].status, "pass");
});

test("N-29: no control passes in a run whose request budget ran out", () => {
  const report = {
    ok: false,
    partial: true,
    partialReasons: ["max-requests"],
    summary: { pass: 1, warn: 0, fail: 0, error: 1 },
    results: [
      { name: "table-crud-acl", status: "pass", message: "ok" },
      {
        name: "preflight:max-requests",
        status: "error",
        kind: "runner",
        message: "spent",
      },
    ],
  };
  const mapping = parseControlMapping('{"A":["table-crud-acl"]}', KNOWN);
  const [state] = controlStates(report, mapping);
  assert.equal(state.status, "not run");
  assert.deepEqual(state.checks, [
    { name: "table-crud-acl", status: "not run" },
  ]);
  // The same row in a full run passes.
  const full = { ...report, partial: undefined, partialReasons: undefined };
  assert.equal(controlStates(full, mapping)[0].status, "pass");
});

test("the control mapping is part of the public report API", () => {
  assert.equal(api.parseControlMapping, parseControlMapping);
  assert.equal(api.controlStates, controlStates);
});
