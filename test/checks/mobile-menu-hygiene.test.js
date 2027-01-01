import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatGitLabCodeQuality,
  formatSarif,
  formatSonarIssues,
} from "../../build/api/report.js";
import { mobileMenuHygiene } from "../../build/checks/mobile-menu-hygiene.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { summarizeResults } from "../../build/summary.js";
import { inScope } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";

/** Assemble a fake client from menu / module fixtures plus options. */
function makeHttp({ menus = [], modules = [], fail, totalCounts } = {}) {
  return createFakeSnClient({
    tables: {
      sys_app_application: inScope(menus, SCOPE),
      sys_app_module: inScope(modules, SCOPE),
    },
    totalCounts,
    fail,
  });
}

function run(http, extra = {}) {
  return mobileMenuHygiene.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

/** Both zero-row reads proven genuinely empty by the instance. */
const PROVEN_EMPTY = { sys_app_application: 0, sys_app_module: 0 };

test("mobile-menu-hygiene keeps its registered name", async () => {
  const result = await run(makeHttp({ totalCounts: PROVEN_EMPTY }));
  assert.equal(result.name, "mobile-menu-hygiene");
});

test("warns when no scope is set", async () => {
  const result = await mobileMenuHygiene.run({
    instanceUrl: INSTANCE,
    http: makeHttp(),
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /scope/i);
});

test("passes when the instance proves the scope ships no mobile records", async () => {
  // A browser-device menu is seeded and must NOT count as a finding.
  const menus = [
    { sys_id: "m1", title: "Acme Desktop", device_type: "browser" },
  ];
  const result = await run(makeHttp({ menus, totalCounts: PROVEN_EMPTY }));
  assert.equal(result.status, "pass");
  assert.equal(result.findings, undefined); // F-R-3
  assert.match(result.message, /No mobile Application Menus/);
});

test("warns (never passes) on an ambiguous zero-row read (SN-1)", async () => {
  const result = await run(makeHttp());
  assert.equal(result.status, "warn");
  assert.match(result.message, /could not prove/i);
});

test("a proven-empty menu read still cannot vouch for an unproven module read", async () => {
  const result = await run(
    makeHttp({ totalCounts: { sys_app_application: 0 } }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /sys_app_module/);
});

test("warns (advisory rule) on a security-trimmed zero-row read", async () => {
  const result = await run(
    makeHttp({ totalCounts: { sys_app_application: 2, sys_app_module: 0 } }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /could not prove/i);
  assert.match(result.message, /sys_app_application/);
});

test("warns on a mobile Application Menu left in the app", async () => {
  const menus = [{ sys_id: "m1", title: "Acme Mobile", device_type: "mobile" }];
  const result = await run(
    makeHttp({ menus, totalCounts: { sys_app_module: 0 } }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /menu "Acme Mobile"/);
  assert.match(result.message, /remove or deactivate/i);
});

test("warns on a mobile Module left in the app", async () => {
  const modules = [
    { sys_id: "mod1", title: "Acme Mobile List", device_type: "mobile" },
  ];
  const result = await run(
    makeHttp({ modules, totalCounts: { sys_app_application: 0 } }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /module "Acme Mobile List"/);
});

test("counts menus and modules together and labels each kind", async () => {
  const menus = [{ sys_id: "m1", title: "Acme Mobile", device_type: "mobile" }];
  const modules = [
    { sys_id: "mod1", title: "Acme Mobile List", device_type: "mobile" },
  ];
  const result = await run(makeHttp({ menus, modules }));
  assert.equal(result.status, "warn");
  assert.match(result.message, /2 mobile Application Menu\/Module record/);
  assert.match(result.message, /menu "Acme Mobile"/);
  assert.match(result.message, /module "Acme Mobile List"/);
});

test("findings on a trimmed read carry the incomplete-view note", async () => {
  const menus = [{ sys_id: "m1", title: "Acme Mobile", device_type: "mobile" }];
  const result = await run(
    makeHttp({
      menus,
      totalCounts: { sys_app_application: 6, sys_app_module: 0 },
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(result.message, /menu "Acme Mobile"/);
  assert.match(result.message, /may be incomplete/i);
});

test("a visible mobile record does not vouch for a count-less sibling read", async () => {
  const record = { sys_id: "r1", title: "Acme Mobile", device_type: "mobile" };
  for (const [seed, sibling] of [
    [{ menus: [record] }, "sys_app_module"],
    [{ modules: [record] }, "sys_app_application"],
  ]) {
    const known = await run(
      makeHttp({ ...seed, totalCounts: { [sibling]: 0 } }),
    );
    const unknown = await run(makeHttp(seed));
    assert.equal(known.status, "warn");
    assert.equal(unknown.status, "warn");
    assert.equal(known.findings.length, 1);
    assert.equal(unknown.findings.length, 1);
    assert.equal(known.findings[0].id, unknown.findings[0].id);
    for (const text of [known.message, known.findings[0].message]) {
      assert.doesNotMatch(text, /incomplete|pre-trim/);
    }
    for (const text of [unknown.message, unknown.findings[0].message]) {
      assert.ok(
        text.includes(`${sibling} read returned no rows and no pre-trim count`),
      );
      assert.match(text, /may be incomplete/);
    }
  }
});

test("the mobile inventory keeps its read limits ahead of a long record list", async () => {
  const menus = Array.from({ length: 80 }, (_, i) => ({
    sys_id: `menu-${i}`,
    title: `Menu ${i} ${"a".repeat(50)}`,
    device_type: "mobile",
  }));
  const result = await run(
    makeHttp({ menus, totalCounts: { sys_app_application: 81 } }),
  );
  const [row] = summarizeResults([result]).results;
  assert.equal(row.findings.length, menus.length);
  assert.match(row.message, /…$/);
  assert.match(row.message, /unless the app intentionally targets mobile/);
  assert.match(row.message, /sys_app_application read was security-trimmed/);
  assert.match(row.message, /sys_app_module read returned no rows/);
});

test("issue-only reports explain mobile warnings and both read limitations", async () => {
  const title = "Acme Mobile " + "x".repeat(1000);
  const result = await run(
    makeHttp({
      menus: [{ sys_id: "m1", title, device_type: "mobile" }],
      totalCounts: { sys_app_application: 2 },
    }),
  );
  const report = summarizeResults([result]);
  assert.match(report.results[0].findings[0].message, /…$/);
  for (const messages of [
    JSON.parse(formatGitLabCodeQuality(report)).map((item) => item.description),
    JSON.parse(formatSonarIssues(report)).issues.map(
      (item) => item.primaryLocation.message,
    ),
    JSON.parse(formatSarif(report)).runs[0].results.map(
      (item) => item.message.text,
    ),
  ]) {
    assert.equal(messages.length, 1);
    const [text] = messages;
    assert.match(text, /Acme Mobile/);
    assert.match(text, /unless the app intentionally targets mobile/);
    assert.match(text, /sys_app_application read was security-trimmed/);
    assert.match(
      text,
      /sys_app_module read returned no rows and no pre-trim count/,
    );
  }
});

test("falls back to the name when a record has no title", async () => {
  const menus = [{ sys_id: "m1", name: "acme_mobile", device_type: "mobile" }];
  const result = await run(makeHttp({ menus }));
  assert.equal(result.status, "warn");
  assert.match(result.message, /menu "acme_mobile"/);
});

test("reports error (not passes) when authentication is rejected", async () => {
  const result = await run(makeHttp({ fail: { auth: true } }));
  assert.equal(result.status, "error");
  assert.match(result.message, /authentication failed/i);
});

test("reports error when the instance is unreachable", async () => {
  const result = await run(makeHttp({ fail: { network: true } }));
  assert.equal(result.status, "error");
  assert.match(result.message, /could not reach/i);
});

test("reports error on an HTTP error from the table read", async () => {
  const result = await run(
    makeHttp({ fail: { table: { sys_app_module: { http: 500 } } } }),
  );
  assert.equal(result.status, "error");
  assert.match(result.message, /500/);
});

test("emits one finding per mobile menu and module (F-R-3)", async () => {
  const menus = [{ sys_id: "m1", title: "Acme Mobile", device_type: "mobile" }];
  const modules = [
    { sys_id: "mod1", title: "Acme Mobile List", device_type: "mobile" },
  ];
  const result = await run(makeHttp({ menus, modules }));
  assert.equal(result.status, "warn");
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.location.table, f.location.sysId]),
    [
      ["mobile-menu", "sys_app_application", "m1"],
      ["mobile-module", "sys_app_module", "mod1"],
    ],
  );
});
