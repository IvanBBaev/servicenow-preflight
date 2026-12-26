import { test } from "node:test";
import assert from "node:assert/strict";

import { formatSarif } from "../../build/report/sarif.js";
import { defaultChecks, testDrift } from "../../build/checks/index.js";

/** Build a PreflightReport from a list of results (summary derived). */
function report(results) {
  const summary = { pass: 0, warn: 0, fail: 0, error: 0 };
  for (const r of results) summary[r.status] += 1;
  return { ok: summary.fail === 0, results, summary };
}

const MIXED = report([
  { name: "instanceUrlConfigured", status: "pass", message: "URL ok" },
  { name: "authResolves", status: "warn", message: "using basic auth" },
  { name: "updateSetOpen", status: "fail", message: "no open update set" },
  { name: "scopeExists", status: "fail", message: "scope not found" },
]);

test("formatSarif returns a valid SARIF 2.1.0 log skeleton", () => {
  const log = JSON.parse(formatSarif(MIXED));

  assert.equal(log.version, "2.1.0");
  assert.equal(typeof log.$schema, "string");
  assert.match(log.$schema, /sarif-schema-2\.1\.0\.json$/);
  assert.ok(Array.isArray(log.runs));
  assert.equal(log.runs.length, 1);

  const [run] = log.runs;
  assert.equal(run.tool.driver.name, "holdshort");
  assert.ok(Array.isArray(run.results));
});

test("formatSarif emits one result per non-pass check (pass omitted)", () => {
  const { runs } = JSON.parse(formatSarif(MIXED));
  const { results } = runs[0];

  // 1 warn + 2 fail = 3; the single pass is dropped.
  assert.equal(results.length, 3);
  assert.ok(
    results.every((r) => r.ruleId !== "instanceUrlConfigured"),
    "passing check must not appear in results[]",
  );
});

test("formatSarif maps fail -> error and warn -> warning", () => {
  const { runs } = JSON.parse(formatSarif(MIXED));
  const byRule = Object.fromEntries(runs[0].results.map((r) => [r.ruleId, r]));

  assert.equal(byRule.authResolves.level, "warning");
  assert.equal(byRule.updateSetOpen.level, "error");
  assert.equal(byRule.scopeExists.level, "error");
});

test("formatSarif carries ruleId (check name) and message.text (check message)", () => {
  const { runs } = JSON.parse(formatSarif(MIXED));
  const result = runs[0].results.find((r) => r.ruleId === "updateSetOpen");

  assert.ok(result, "expected a result for the failing check");
  assert.equal(result.ruleId, "updateSetOpen");
  assert.equal(result.message.text, "no open update set");
});

test("formatSarif advertises one driver rule per distinct non-pass check", () => {
  const { runs } = JSON.parse(formatSarif(MIXED));
  const rules = runs[0].tool.driver.rules;

  assert.ok(Array.isArray(rules), "driver.rules must be an array");
  const ids = rules.map((r) => r.id);
  // 1 warn + 2 fail = 3 distinct rule ids; the pass check is not advertised.
  assert.deepEqual(ids, ["authResolves", "updateSetOpen", "scopeExists"]);
  assert.ok(!ids.includes("instanceUrlConfigured"));
});

test("formatSarif de-duplicates driver rules by check name", () => {
  const dup = report([
    { name: "atfRun", status: "fail", message: "suite A red" },
    { name: "atfRun", status: "fail", message: "suite B red" },
  ]);
  const { runs } = JSON.parse(formatSarif(dup));

  // Two results, but a single rule descriptor for the shared ruleId.
  assert.equal(runs[0].results.length, 2);
  assert.deepEqual(
    runs[0].tool.driver.rules.map((r) => r.id),
    ["atfRun"],
  );
});

test("formatSarif gives every result a well-formed physical location", () => {
  const { runs } = JSON.parse(formatSarif(MIXED));
  for (const result of runs[0].results) {
    assert.ok(Array.isArray(result.locations), "result.locations must exist");
    assert.equal(result.locations.length, 1);
    const uri = result.locations[0].physicalLocation.artifactLocation.uri;
    assert.equal(typeof uri, "string");
    assert.ok(uri.length > 0);
  }
});

test("formatSarif produces an empty results[] when all checks pass", () => {
  const allPass = report([
    { name: "a", status: "pass", message: "ok" },
    { name: "b", status: "pass", message: "ok" },
  ]);
  const { runs } = JSON.parse(formatSarif(allPass));

  assert.deepEqual(runs[0].results, []);
});

test("formatSarif returns syntactically valid, pretty-printed JSON", () => {
  const out = formatSarif(MIXED);

  assert.doesNotThrow(() => JSON.parse(out));
  // Pretty-printed (2-space indent) => contains newlines.
  assert.ok(out.includes("\n"));
});

test("formatSarif enriches rules[] for known checks only", () => {
  const log = JSON.parse(
    formatSarif(
      report([
        {
          name: "table-crud-acl",
          status: "fail",
          message: "2 tables lack ACLs",
        },
        { name: "not-a-check", status: "warn", message: "unknown" },
      ]),
    ),
  );
  const [known, unknown] = log.runs[0].tool.driver.rules;
  assert.equal(known.id, "table-crud-acl");
  assert.match(known.shortDescription.text, /CRUD|create, read, write/);
  assert.equal(typeof known.fullDescription.text, "string");
  assert.equal(known.properties.rule, "1.1");
  assert.equal(known.properties.severity, "blocker");
  assert.deepEqual(known.properties.tables, [
    "sys_db_object",
    "sys_security_acl",
  ]);
  assert.deepEqual(unknown, { id: "not-a-check" });

  const bare = { name: "bare", description: "Bare check.", run: () => ({}) };
  const [rule] = JSON.parse(
    formatSarif(report([{ name: "bare", status: "fail", message: "x" }]), [
      bare,
    ]),
  ).runs[0].tool.driver.rules;
  assert.deepEqual(rule, {
    id: "bare",
    shortDescription: { text: "Bare check." },
  });
});

test("formatSarif carries a synthetic row's kind in result properties (F-R-17)", () => {
  const { runs } = JSON.parse(
    formatSarif(
      report([
        { name: "preflight", status: "fail", message: "dup", kind: "runner" },
        { name: "updateSetOpen", status: "fail", message: "none" },
      ]),
    ),
  );
  const byRule = Object.fromEntries(runs[0].results.map((r) => [r.ruleId, r]));
  assert.deepEqual(byRule.preflight.properties, { kind: "runner" });
  assert.equal(Object.hasOwn(byRule.updateSetOpen, "properties"), false);
});

// --- N-27: CWE taxonomies ---------------------------------------------------
//
// The SARIF 2.1.0 schema is not vendored (and no validator is a dependency),
// so these assert the structure the spec and its schema require: run
// `taxonomies` is an array of toolComponent objects (`name` required), taxa
// are reportingDescriptors (`id` required), a rule relationship has a
// `target` reportingDescriptorReference (`id` / `index` / `guid`, at least
// one) whose `toolComponent` names the taxonomy, every object carries only
// properties the schema defines (additionalProperties is false), and guids
// match the schema's pattern.

const GUID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

/** Assert `obj` has only `allowed` keys (the schema's additionalProperties: false). */
function onlyKeys(obj, allowed, what) {
  for (const key of Object.keys(obj)) {
    assert.ok(allowed.includes(key), `${what} has unexpected property ${key}`);
  }
}

const TOOL_COMPONENT_KEYS = [
  "guid",
  "name",
  "organization",
  "product",
  "productSuite",
  "shortDescription",
  "fullDescription",
  "fullName",
  "version",
  "semanticVersion",
  "dottedQuadFileVersion",
  "releaseDateUtc",
  "downloadUri",
  "informationUri",
  "globalMessageStrings",
  "notifications",
  "rules",
  "taxa",
  "locations",
  "language",
  "contents",
  "isComprehensive",
  "localizedDataSemanticVersion",
  "minimumRequiredLocalizedDataSemanticVersion",
  "associatedComponent",
  "translationMetadata",
  "supportedTaxonomies",
  "properties",
];
const DESCRIPTOR_KEYS = [
  "id",
  "deprecatedIds",
  "guid",
  "deprecatedGuids",
  "name",
  "deprecatedNames",
  "shortDescription",
  "fullDescription",
  "messageStrings",
  "defaultConfiguration",
  "helpUri",
  "help",
  "relationships",
  "properties",
];

/** Validate one SARIF run's taxonomies and rule relationships structurally. */
function assertTaxonomyStructure(run) {
  assert.ok(Array.isArray(run.taxonomies), "run.taxonomies is an array");
  const names = run.taxonomies.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, "taxonomies are unique");
  for (const t of run.taxonomies) {
    onlyKeys(t, TOOL_COMPONENT_KEYS, "taxonomy");
    assert.equal(typeof t.name, "string");
    assert.match(t.guid, GUID);
    assert.equal(typeof t.version, "string");
    assert.ok(URL.canParse(t.informationUri), "informationUri is a URI");
    assert.equal(typeof t.shortDescription.text, "string");
    assert.ok(Array.isArray(t.taxa) && t.taxa.length > 0);
    const ids = t.taxa.map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length, "taxa are unique");
    for (const taxon of t.taxa) {
      onlyKeys(taxon, DESCRIPTOR_KEYS, "taxon");
      assert.match(taxon.id, /^[1-9][0-9]*$/);
      assert.ok(taxon.shortDescription.text.length > 0);
      assert.ok(URL.canParse(taxon.helpUri), "helpUri is a URI");
    }
  }
  for (const rule of run.tool.driver.rules) {
    onlyKeys(rule, DESCRIPTOR_KEYS, "rule");
    if (rule.relationships === undefined) continue;
    assert.ok(Array.isArray(rule.relationships));
    for (const rel of rule.relationships) {
      onlyKeys(rel, ["target", "kinds", "description", "properties"], "rel");
      onlyKeys(
        rel.target,
        ["id", "index", "guid", "toolComponent", "properties"],
        "target",
      );
      onlyKeys(
        rel.target.toolComponent,
        ["name", "index", "guid", "properties"],
        "toolComponent",
      );
      assert.ok(Array.isArray(rel.kinds));
      assert.equal(new Set(rel.kinds).size, rel.kinds.length);
      const taxonomy = run.taxonomies.find(
        (t) =>
          t.name === rel.target.toolComponent.name &&
          t.guid === rel.target.toolComponent.guid,
      );
      assert.ok(taxonomy, `${rule.id} references a taxonomy of the run`);
      assert.ok(Number.isInteger(rel.target.index));
      assert.equal(taxonomy.taxa[rel.target.index]?.id, rel.target.id);
    }
    const tags = rule.properties?.tags;
    if (tags !== undefined) assert.equal(new Set(tags).size, tags.length);
  }
}

const SECURITY = report([
  {
    name: "table-crud-acl",
    status: "fail",
    message: "1 table lacks ACLs",
    findings: [
      {
        id: "f1:0123456789abcdef",
        kind: "acl-missing:create",
        message: "x_t has no create ACL",
        location: { table: "sys_db_object", sysId: "a".repeat(32) },
      },
    ],
  },
  { name: "rest-endpoint-security", status: "warn", message: "opted out" },
  { name: "ui-page-acl", status: "fail", message: "1 page lacks a read ACL" },
  { name: "update-set-state", status: "fail", message: "in progress" },
  { name: "cors-rules", status: "pass", message: "ok" },
]);

test("formatSarif emits a CWE taxonomy that the rules reference (N-27)", () => {
  const log = JSON.parse(formatSarif(SECURITY));
  assert.equal(log.version, "2.1.0");
  const [run] = log.runs;
  assertTaxonomyStructure(run);
  const [cwe] = run.taxonomies;
  assert.equal(run.taxonomies.length, 1);
  assert.equal(cwe.name, "CWE");
  assert.equal(cwe.organization, "MITRE");
  assert.equal(cwe.isComprehensive, false);
  // Only the ids the log's rules reference, first-seen order, deduplicated:
  // table-crud-acl (862), rest-endpoint-security (306, 862), ui-page-acl (862).
  assert.deepEqual(
    cwe.taxa.map((t) => [t.id, t.shortDescription.text]),
    [
      ["862", "Missing Authorization"],
      ["306", "Missing Authentication for Critical Functionality"],
    ],
  );
  assert.equal(
    cwe.taxa[0].helpUri,
    "https://cwe.mitre.org/data/definitions/862.html",
  );
  // cors-rules passed, so it has no rule and its CWE-942 is not listed.
  assert.ok(!cwe.taxa.some((t) => t.id === "942"));

  const byId = Object.fromEntries(run.tool.driver.rules.map((r) => [r.id, r]));
  assert.deepEqual(
    byId["rest-endpoint-security"].relationships.map((r) => [
      r.target.id,
      r.target.index,
      r.target.toolComponent.name,
      r.kinds,
    ]),
    [
      ["306", 1, "CWE", ["relevant"]],
      ["862", 0, "CWE", ["relevant"]],
    ],
  );
  assert.deepEqual(byId["rest-endpoint-security"].properties.tags, [
    "external/cwe/cwe-306",
    "external/cwe/cwe-862",
  ]);
  assert.deepEqual(byId["table-crud-acl"].properties.tags, [
    "external/cwe/cwe-862",
  ]);
  // A check without CWE keeps its descriptor as before.
  assert.equal(Object.hasOwn(byId["update-set-state"], "relationships"), false);
  assert.equal(
    Object.hasOwn(byId["update-set-state"].properties ?? {}, "tags"),
    false,
  );
});

test("formatSarif keeps rule ids, results and fingerprints when CWE is added (N-27)", () => {
  const withCwe = JSON.parse(formatSarif(SECURITY)).runs[0];
  const stripped = [...defaultChecks, testDrift].map((c) => {
    if (!c.meta?.cwe) return c;
    const meta = { ...c.meta };
    delete meta.cwe;
    return { ...c, meta };
  });
  const without = JSON.parse(formatSarif(SECURITY, stripped)).runs[0];
  assert.deepEqual(withCwe.results, without.results);
  assert.deepEqual(
    withCwe.tool.driver.rules.map((r) => r.id),
    without.tool.driver.rules.map((r) => r.id),
  );
  assert.equal(
    withCwe.results.find((r) => r.ruleId === "table-crud-acl")
      .partialFingerprints["findingId/v1"],
    "f1:0123456789abcdef",
  );
  // Without any CWE rule the run has no taxonomies at all.
  assert.equal(Object.hasOwn(without, "taxonomies"), false);
  assert.equal(
    Object.hasOwn(JSON.parse(formatSarif(MIXED)).runs[0], "taxonomies"),
    false,
  );
});

test("formatSarif ignores malformed cwe entries of a library check (N-27)", () => {
  const odd = {
    name: "odd",
    description: "Odd check.",
    meta: { cwe: [862, 862, 0, -1, 1.5, "79"] },
    run: () => ({}),
  };
  const run = JSON.parse(
    formatSarif(report([{ name: "odd", status: "fail", message: "x" }]), [odd]),
  ).runs[0];
  assertTaxonomyStructure(run);
  assert.deepEqual(
    run.tool.driver.rules[0].relationships.map((r) => r.target.id),
    ["862"],
  );
  const none = {
    ...odd,
    meta: { cwe: [0, "x"] },
  };
  const bare = JSON.parse(
    formatSarif(report([{ name: "odd", status: "fail", message: "x" }]), [
      none,
    ]),
  ).runs[0];
  assert.equal(Object.hasOwn(bare, "taxonomies"), false);
  assert.deepEqual(bare.tool.driver.rules[0], {
    id: "odd",
    shortDescription: { text: "Odd check." },
  });
});

/** A finding of the `acl` check for one table, optionally marked baselined. */
function aclFinding(n, baselined) {
  return {
    id: `f1:${String(n).padStart(16, "0")}`,
    kind: "acl-missing:create",
    message: `x_t${n} has no create ACL`,
    location: { table: "sys_db_object", sysId: String(n).repeat(32) },
    ...(baselined ? { baselined: true } : {}),
  };
}

test("formatSarif suppresses the findings a baseline accepted", () => {
  const accepted = report([
    {
      name: "acl",
      status: "warn",
      kind: "baseline",
      message: "Baselined (accepted until revoked): 2 tables",
      findings: [aclFinding(1, true), aclFinding(2, true)],
    },
  ]);
  const { results } = JSON.parse(formatSarif(accepted)).runs[0];
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.level, "warning");
    assert.deepEqual(r.suppressions, [{ kind: "external" }]);
  }
});

test("formatSarif leaves the new findings of a mismatch row open", () => {
  const mismatch = report([
    {
      name: "acl",
      status: "fail",
      message: "Baseline does not match (changed since x; 1 new finding(s)): 2",
      findings: [aclFinding(1, true), aclFinding(2)],
    },
  ]);
  const { results } = JSON.parse(formatSarif(mismatch)).runs[0];
  assert.equal(results.length, 2);
  // Levels are unchanged: only the suppression tells the two apart.
  assert.deepEqual(
    results.map((r) => r.level),
    ["error", "error"],
  );
  assert.deepEqual(results[0].suppressions, [{ kind: "external" }]);
  assert.equal(Object.hasOwn(results[1], "suppressions"), false);
});

test("formatSarif suppresses nothing without a baselined mark", () => {
  const rows = report([
    {
      name: "acl",
      status: "warn",
      kind: "baseline",
      message: "Baselined (accepted until revoked): 1 table",
      findings: [aclFinding(1), { ...aclFinding(2), baselined: "yes" }],
    },
    {
      name: "bare",
      status: "warn",
      kind: "baseline",
      message: "Baselined (accepted until revoked): no findings",
    },
  ]);
  const { results } = JSON.parse(formatSarif(rows)).runs[0];
  assert.equal(results.length, 3);
  for (const r of results) {
    assert.equal(Object.hasOwn(r, "suppressions"), false);
  }
});

test("sarif: a failing row whose findings are all baselined keeps an open result", () => {
  const sarif = JSON.parse(
    formatSarif({
      ok: false,
      summary: { pass: 0, warn: 0, fail: 1, error: 0 },
      results: [
        {
          name: "x",
          status: "fail",
          message: "Baseline does not match (changed since t): 2 things",
          findings: [
            {
              id: "f1:00000000000000aa",
              kind: "k",
              message: "a",
              baselined: true,
            },
            {
              id: "f1:00000000000000bb",
              kind: "k",
              message: "b",
              baselined: true,
            },
          ],
        },
      ],
    }),
  );
  const open = sarif.runs[0].results.filter(
    (r) => r.suppressions === undefined,
  );
  assert.equal(open.length, 1);
  assert.equal(open[0].level, "error");
  assert.match(open[0].message.text, /Baseline does not match/);
});
