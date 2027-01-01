import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatGitLabCodeQuality,
  formatSarif,
  formatSonarIssues,
} from "../../build/api/report.js";
import { storeReadiness } from "../../build/checks/store-readiness.js";
import { defaultChecks } from "../../build/checks/index.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { rowExamines } from "../../build/coverage.js";
import { counted, tracked } from "../helpers/seed.js";

const INSTANCE = "https://dev12345.service-now.com";
const SCOPE = "x_acme_app";
const SENTINEL = "SENTINEL_9f3a";
const MODULE = "sys_app_module";
const PAGE = "sys_ui_page";

function sysId(n) {
  return n.toString(16).padStart(32, "0");
}

/** An active navigator module in scope; `extra` overrides any column. */
function moduleRow(n, title, extra = {}) {
  return {
    sys_id: sysId(0x100 + n),
    title,
    active: "true",
    "sys_scope.scope": SCOPE,
    ...extra,
  };
}

/** A UI page in scope. */
function pageRow(n, name, extra = {}) {
  return { sys_id: sysId(0x200 + n), name, "sys_scope.scope": SCOPE, ...extra };
}

/**
 * A fake instance with `modules` and `pages`. `count` (default true) reports
 * an honest pre-trim count on every read, so a zero-row read is a real zero.
 */
function makeHttp(
  { modules = [], pages = [] } = {},
  { count = true, ...opts } = {},
) {
  const http = createFakeSnClient({
    tables: { [MODULE]: modules, [PAGE]: pages },
    ...opts,
  });
  return count ? counted(http) : http;
}

function run(http, extra = {}) {
  return storeReadiness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    ...extra,
  });
}

function ready() {
  return {
    modules: [
      moduleRow(1, "Requests"),
      moduleRow(2, "Privacy Policy"),
      moduleRow(3, "Contact Support"),
    ],
    pages: [pageRow(1, "x_acme_app_accessibility_statement")],
  };
}

test("store-readiness is registered in the default suite", () => {
  assert.ok(defaultChecks.includes(storeReadiness));
  assert.equal(storeReadiness.name, "store-readiness");
});

test("meta declares advisory severity, rule 7.1, both tables and verdicts", () => {
  const meta = storeReadiness.meta;
  assert.equal(meta.rule, "7.1");
  assert.equal(meta.severity, "advisory");
  assert.equal(meta.requires, "scope");
  assert.deepEqual(meta.tables, [MODULE, PAGE]);
  for (const rule of ["7.1", "7.2", "7.3"]) {
    assert.equal(typeof RULE_TITLES[rule], "string", rule);
    assert.match(meta.summary, new RegExp(`\\(${rule.replace(".", "\\.")}\\)`));
  }
  assert.match(meta.summary, /7\.5 .*rest-endpoint-security/);
  for (const v of ["pass", "warn", "fail"]) {
    assert.ok(meta.verdicts[v].length > 0);
  }
});

test("no scope: warns as a skip that examines nothing", async () => {
  const result = await storeReadiness.run({
    instanceUrl: INSTANCE,
    http: makeHttp(ready()),
  });
  assert.equal(result.status, "warn");
  assert.equal(result.needs, "scope");
  assert.match(result.message, /No scope set/);
  assert.equal(rowExamines(result), false);
});

test("reads active modules and UI pages by scope, with no limit", async () => {
  const { http, calls } = tracked(makeHttp(ready()));
  await run(http);
  assert.deepEqual(
    calls
      .filter((c) => c.table !== "sys_scope")
      .map((c) => [c.table, c.params.sysparm_query, c.params.sysparm_fields]),
    [
      [
        MODULE,
        `sys_scope.scope=${SCOPE}^active=true`,
        "sys_id,title,link_type",
      ],
      [PAGE, `sys_scope.scope=${SCOPE}`, "sys_id,name"],
    ],
  );
  for (const { params } of calls) assert.equal(params.sysparm_limit, undefined);
});

test("privacy, support and accessibility pieces present: pass", async () => {
  const result = await run(makeHttp(ready()));
  assert.equal(result.status, "pass", result.message);
  assert.equal(
    result.message,
    `Privacy policy (7.1), contact support (7.2) and accessibility statement (7.3) modules or UI pages found in scope "${SCOPE}".`,
  );
  assert.equal(result.findings, undefined);
  assert.equal(rowExamines(result), true);
});

test("matching is case-insensitive over module titles and UI page names", async () => {
  const result = await run(
    makeHttp({
      modules: [moduleRow(1, "APP PRIVACY")],
      pages: [pageRow(1, "x_acme_app_contact"), pageRow(2, "Accessible use")],
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("each missing piece warns and names its rule", async () => {
  const cases = [
    ["Privacy Policy", "a privacy policy (7.1)", "missing-privacy-policy"],
    ["Contact Support", "contact support (7.2)", "missing-contact-support"],
    [
      "Accessibility",
      "an accessibility statement (7.3)",
      "missing-accessibility-statement",
    ],
  ];
  for (const [drop, named, kind] of cases) {
    const modules = [
      moduleRow(1, "Privacy Policy"),
      moduleRow(2, "Contact Support"),
      moduleRow(3, "Accessibility"),
    ].filter((row) => row.title !== drop);
    const result = await run(makeHttp({ modules }));
    assert.equal(result.status, "warn", drop);
    assert.equal(
      result.message,
      `Store readiness: no active module or UI page in scope "${SCOPE}" names ${named}.`,
    );
    assert.deepEqual(
      result.findings.map((f) => [f.kind, f.status]),
      [[kind, "warn"]],
    );
    assert.equal(rowExamines(result), true);
  }
});

test("an app with none of the pieces warns on all three rules", async () => {
  const result = await run(
    makeHttp({ modules: [moduleRow(1, "Requests")], pages: [] }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /names a privacy policy \(7\.1\), contact support \(7\.2\) or an accessibility statement \(7\.3\)\./,
  );
  assert.equal(result.findings.length, 3);
});

test("an inactive module does not count", async () => {
  const { modules, pages } = ready();
  modules[1] = moduleRow(2, "Privacy Policy", { active: "false" });
  const result = await run(makeHttp({ modules, pages }));
  assert.equal(result.status, "warn");
  assert.match(result.message, /a privacy policy \(7\.1\)\.$/);
});

test("a module outside the scope does not count", async () => {
  const { modules, pages } = ready();
  modules[1] = moduleRow(2, "Privacy Policy", {
    "sys_scope.scope": "x_other",
  });
  const result = await run(makeHttp({ modules, pages }));
  assert.equal(result.status, "warn");
});

test("an unreadable title or name never matches and is called out", async () => {
  const result = await run(
    makeHttp({
      modules: [
        moduleRow(1, undefined),
        moduleRow(2, "Contact Support"),
        moduleRow(3, "Accessibility"),
      ],
      pages: [pageRow(1, undefined)],
    }),
  );
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /1 module with no readable title and 1 UI page with no readable name could not be matched, so they may be the missing piece\./,
  );
});

test("a security-trimmed read warns, per table, and never passes", async () => {
  for (const table of [MODULE, PAGE]) {
    const result = await run(
      makeHttp(
        { modules: [moduleRow(1, "Requests")] },
        {
          count: false,
          totalCounts: { [MODULE]: 1, [PAGE]: 0, [table]: 9 },
        },
      ),
    );
    assert.equal(result.status, "warn", table);
    assert.match(
      result.message,
      new RegExp(`The ${table} read was security-trimmed`),
    );
  }
});

test("a trimmed read does not hide pieces that were found", async () => {
  const result = await run(
    makeHttp(ready(), {
      count: false,
      totalCounts: { [MODULE]: 9, [PAGE]: 1 },
    }),
  );
  assert.equal(result.status, "pass", result.message);
});

test("per-finding reports retain Store read limitations on each rule", async () => {
  const seed = {
    modules: [moduleRow(1, SENTINEL)],
    pages: [pageRow(1, undefined)],
  };
  const result = await run(
    makeHttp(seed, {
      count: false,
      totalCounts: { [MODULE]: 2, [PAGE]: 1 },
    }),
  );
  const report = {
    ok: true,
    results: [result],
    summary: { pass: 0, warn: 1, fail: 0, error: 0 },
  };
  const gitlab = JSON.parse(formatGitLabCodeQuality(report));
  const sonar = JSON.parse(formatSonarIssues(report));
  const [sarif] = JSON.parse(formatSarif(report)).runs;
  for (const messages of [
    gitlab.map((item) => item.description),
    sonar.issues.map((item) => item.primaryLocation.message),
    sarif.results.map((item) => item.message.text),
  ]) {
    assert.equal(messages.length, 3);
    for (const [i, text] of messages.entries()) {
      assert.ok(text.includes(`(7.${i + 1})`));
      assert.match(text, /sys_app_module read was security-trimmed/);
      assert.match(text, /1 UI page with no readable name/);
      assert.ok(!text.includes(SENTINEL));
    }
  }
});

test("ambiguous Store reads add context without changing finding IDs", async () => {
  const confirmed = await run(makeHttp());
  const unknown = await run(makeHttp({}, { count: false }));
  assert.equal(unknown.findings.length, 3);
  for (const [i, finding] of unknown.findings.entries()) {
    assert.equal(finding.id, confirmed.findings[i].id);
    assert.equal(finding.status, "warn");
    assert.match(finding.message, /no rows and no pre-trim count/);
    assert.doesNotMatch(confirmed.findings[i].message, /pre-trim/);
  }
});

test("a zero-row read without a pre-trim count warns", async () => {
  const result = await run(makeHttp({}, { count: false }));
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /The sys_app_module and sys_ui_page reads returned no rows and no pre-trim count/,
  );
});

test("auth, network and HTTP failures are error rows", async () => {
  for (const fail of [
    { auth: true },
    { network: true },
    { table: { [PAGE]: { http: 403 } } },
    { table: { [MODULE]: { http: 500 } } },
  ]) {
    const result = await run(makeHttp(ready(), { fail }));
    assert.equal(result.status, "error", JSON.stringify(fail));
    assert.equal(rowExamines(result), false);
  }
});

test("messages never echo titles or page names", async () => {
  const result = await run(
    makeHttp({
      modules: [moduleRow(1, `Requests ${SENTINEL}`)],
      pages: [pageRow(1, `page_${SENTINEL}`)],
    }),
  );
  assert.equal(result.status, "warn");
  assert.ok(!result.message.includes(SENTINEL));
  for (const finding of result.findings) {
    assert.ok(!finding.message.includes(SENTINEL));
  }
});

test("a separator titled Support is a heading, not a support page", async () => {
  const seed = ready();
  seed.modules[2] = moduleRow(3, "Support", { link_type: "SEPARATOR" });
  const result = await run(makeHttp(seed));
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["missing-contact-support"],
  );
});
