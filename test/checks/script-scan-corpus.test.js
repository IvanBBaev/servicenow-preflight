/**
 * Labelled synthetic corpus for the script-scan checks (RR-26, SA-10a):
 * precision and recall per check, gated on a Wilson 95% lower bound.
 *
 * Each `test/fixtures/corpus/<check>.corpus` file holds labelled cases (format
 * in its preamble). Every case becomes one in-scope row of its table in a fake
 * instance, the real check runs over all of them at once, and each produced
 * finding (`pattern@line` of a case) is scored against the labels:
 * TP = labelled and found, FP = found but not labelled, FN = labelled but not
 * found. The run fails when a check's precision or recall lower bound drops
 * under its floor in `floors.json`, when the corpus shrinks under its minimum
 * case counts, or when the set of wrong cases differs from the cases marked
 * `gap=` (so a fixed gap, or a new miss, needs a label or floors change).
 *
 * Run alone with `npm run corpus`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { secretInScripts } from "../../build/checks/secret-in-scripts.js";
import { clientScriptSafety } from "../../build/checks/client-script-safety.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope } from "../helpers/seed.js";

const SCOPE = "x_acme_app";
const INSTANCE = "https://dev12345.service-now.com";
const CORPUS_DIR = new URL("../fixtures/corpus/", import.meta.url);
const FLOORS = JSON.parse(readFileSync(new URL("floors.json", CORPUS_DIR)));

const CHECKS = {
  "secret-in-scripts": secretInScripts,
  "client-script-safety": clientScriptSafety,
};

const TABLES = [
  "sys_script",
  "sys_script_include",
  "sys_ui_action",
  "sysauto_script",
  "sys_ws_operation",
  "sys_transform_map",
  "sys_transform_script",
  "sys_script_client",
  "sys_ui_script",
  "sys_ui_policy",
  "sp_widget",
  "sys_script_fix",
  "sysevent_script_action",
  "sysevent_in_email_action",
  "sys_ui_page",
];

/**
 * Synthetic values, assembled here so that no secret-shaped literal sits in
 * the repository (secret scanners and push protection read it): a generic
 * secret, a sys_id and provider token shapes made of repeated or sequential
 * characters.
 */
const SYNTHETIC = {
  value: "Q7v" + "-SYNTH-" + "41k9",
  sysid: "3f1dd0a2" + "c0a80164" + "00a6f3a5" + "d1d7a1b2",
  aws: "AKIA" + "ABCDEFGHIJKLMNOP",
  ghp: "ghp_" + "a".repeat(36),
  ghpat: "github_" + "pat_" + "A1".repeat(15),
  glpat: "glpat" + "-" + "x".repeat(20),
  slack: "xoxb-" + "1234567890-abc",
  xapp: "xapp" + "-1-" + "A0123456789",
  google: "AI" + "za" + "b".repeat(35),
  stripe: "sk_" + "live_" + "c".repeat(24),
  azure: "Account" + "Key=" + "d".repeat(30) + "==",
  pem: "-----BEGIN RSA " + "PRIVATE KEY-----",
  jwt: "eyJ" + "hbGciOiJIUzI1" + "." + "eyJzdWIiOiIx" + ".sig",
};

const HEADER = /^\/\/\/\/ case (\S+)((?: [a-z_]+=\S+)*)\s*$/;

/** Replace each `<<SYNTH:name>>` by its synthetic value; an unknown name throws. */
function expand(line, id) {
  return line.replace(/<<SYNTH:([a-z]+)>>/g, (_, name) => {
    const value = SYNTHETIC[name];
    if (value === undefined)
      throw new Error(`${id}: unknown <<SYNTH:${name}>>`);
    return value;
  });
}

/** Parse one corpus file into labelled cases. */
export function parseCorpus(text) {
  const cases = [];
  let current;
  for (const line of text.split("\n")) {
    const header = HEADER.exec(line);
    if (header) {
      const attrs = Object.fromEntries(
        header[2]
          .trim()
          .split(" ")
          .filter(Boolean)
          .map((pair) => pair.split("=")),
      );
      const { table, field = "script", expect, gap } = attrs;
      assert.ok(table && TABLES.includes(table), `${header[1]}: table`);
      assert.ok(expect, `${header[1]}: expect= is required`);
      assert.ok(gap === undefined || gap === "fn" || gap === "fp");
      current = {
        id: header[1],
        table,
        field,
        expected: expect === "none" ? new Set() : new Set(expect.split(",")),
        active: attrs.active ?? "true",
        client: attrs.client,
        gap,
        body: [],
      };
      for (const label of current.expected) {
        assert.match(label, /^[a-z-]+@\d+$/, `${current.id}: label ${label}`);
      }
      cases.push(current);
    } else if (current) {
      current.body.push(expand(line, current.id));
    }
  }
  const ids = new Set();
  for (const c of cases) {
    assert.ok(!ids.has(c.id), `duplicate case id ${c.id}`);
    ids.add(c.id);
    while (c.body.length > 0 && c.body.at(-1).trim() === "") c.body.pop();
    assert.ok(c.body.length > 0, `${c.id}: empty body`);
    for (const label of c.expected) {
      const line = Number(label.split("@")[1]);
      assert.ok(line >= 1 && line <= c.body.length, `${c.id}: ${label}`);
    }
  }
  return cases;
}

/** Seed every case as one in-scope row (sys_id = case id) and run the check. */
async function runCorpus(check, cases) {
  const tables = {};
  for (const c of cases) {
    const row = {
      sys_id: c.id,
      name: c.id,
      short_description: c.id,
      active: c.active,
      [c.field]: c.body.join("\n"),
    };
    if (c.client !== undefined) row.client = c.client;
    (tables[c.table] ??= []).push(row);
  }
  const counts = Object.fromEntries(
    TABLES.map((t) => [t, tables[t]?.length ?? 0]),
  );
  const http = createFakeSnClient({
    tables: tablesInScope(tables, SCOPE),
    totalCounts: counts,
  });
  const result = await check.run({ instanceUrl: INSTANCE, http, scope: SCOPE });
  assert.equal(result.findingsTruncated, undefined, "scan hit cap reached");
  const produced = new Map(cases.map((c) => [c.id, new Set()]));
  for (const f of result.findings ?? []) {
    const hits = produced.get(f.location.sysId);
    assert.ok(hits, `finding outside the corpus: ${f.message}`);
    hits.add(`${f.kind.replace(/^pattern:/, "")}@${f.location.line}`);
  }
  return produced;
}

/** Wilson score interval lower bound (95%) of `k` successes in `n` trials. */
export function wilsonLower(k, n, z = 1.96) {
  if (n === 0) return 0;
  const p = k / n;
  const z2 = z * z;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return (centre - margin) / (1 + z2 / n);
}

/** Score produced against expected, per pattern and in total. */
function score(cases, produced) {
  const perPattern = new Map();
  const bump = (label, key) => {
    const pattern = label.split("@")[0];
    const row = perPattern.get(pattern) ?? { tp: 0, fp: 0, fn: 0 };
    row[key]++;
    perPattern.set(pattern, row);
  };
  const wrong = [];
  for (const c of cases) {
    const got = produced.get(c.id);
    let fp = false;
    let fn = false;
    for (const label of c.expected) {
      if (got.has(label)) bump(label, "tp");
      else {
        bump(label, "fn");
        fn = true;
      }
    }
    for (const label of got) {
      if (!c.expected.has(label)) {
        bump(label, "fp");
        fp = true;
      }
    }
    if (fp || fn) wrong.push({ id: c.id, fp, fn, got: [...got] });
  }
  const total = { tp: 0, fp: 0, fn: 0 };
  for (const row of perPattern.values()) {
    total.tp += row.tp;
    total.fp += row.fp;
    total.fn += row.fn;
  }
  return { perPattern, total, wrong };
}

const fmt = (x) => x.toFixed(3);

function metrics({ tp, fp, fn }) {
  return {
    precision: tp + fp === 0 ? 1 : tp / (tp + fp),
    recall: tp + fn === 0 ? 1 : tp / (tp + fn),
    precisionLower: wilsonLower(tp, tp + fp),
    recallLower: wilsonLower(tp, tp + fn),
  };
}

test("wilsonLower matches known values", () => {
  assert.equal(wilsonLower(0, 0), 0);
  assert.ok(Math.abs(wilsonLower(10, 10) - 0.7225) < 1e-3);
  assert.ok(Math.abs(wilsonLower(40, 41) - 0.874) < 1e-3);
  assert.ok(wilsonLower(5, 10) < 0.5);
});

test("corpus parser rejects an unknown synthetic token name", () => {
  assert.throws(
    () =>
      parseCorpus(
        '//// case x table=sys_script expect=none\nvar a = "<<SYNTH:nope>>";',
      ),
    /unknown <<SYNTH:nope>>/,
  );
});

for (const [name, check] of Object.entries(CHECKS)) {
  test(`${name}: labelled corpus precision/recall stay above the floors`, async (t) => {
    const floors = FLOORS.checks[name];
    assert.ok(floors, `no floors for ${name}`);
    const cases = parseCorpus(
      readFileSync(new URL(`${name}.corpus`, CORPUS_DIR), "utf8"),
    );
    const positives = cases.filter((c) => c.expected.size > 0).length;
    const negatives = cases.length - positives;
    const { perPattern, total, wrong } = score(
      cases,
      await runCorpus(check, cases),
    );
    const m = metrics(total);

    const lines = [
      `${name}: ${cases.length} cases (${positives} positive, ${negatives} negative)`,
      `  total  TP=${total.tp} FP=${total.fp} FN=${total.fn}  precision=${fmt(m.precision)} (LB ${fmt(m.precisionLower)})  recall=${fmt(m.recall)} (LB ${fmt(m.recallLower)})`,
    ];
    for (const [pattern, row] of [...perPattern].sort()) {
      const pm = metrics(row);
      lines.push(
        `  ${pattern.padEnd(20)} TP=${row.tp} FP=${row.fp} FN=${row.fn}  precision=${fmt(pm.precision)}  recall=${fmt(pm.recall)}`,
      );
    }
    for (const w of wrong) {
      lines.push(
        `  wrong: ${w.id}${w.fn ? " FN" : ""}${w.fp ? " FP" : ""} (produced: ${w.got.join(", ") || "none"})`,
      );
    }
    for (const line of lines) t.diagnostic(line);

    assert.ok(
      positives >= floors.minPositives,
      `positives ${positives} < ${floors.minPositives}`,
    );
    assert.ok(
      negatives >= floors.minNegatives,
      `negatives ${negatives} < ${floors.minNegatives}`,
    );
    assert.ok(
      m.precisionLower >= floors.precisionLower,
      `${name} precision LB ${fmt(m.precisionLower)} < floor ${floors.precisionLower}`,
    );
    assert.ok(
      m.recallLower >= floors.recallLower,
      `${name} recall LB ${fmt(m.recallLower)} < floor ${floors.recallLower}`,
    );

    // Every wrong case is a declared gap, and every declared gap is still wrong
    // in the declared direction.
    const actual = wrong
      .map(
        (w) =>
          `${w.id}:${[w.fn && "fn", w.fp && "fp"].filter(Boolean).join("+")}`,
      )
      .sort();
    const declared = cases
      .filter((c) => c.gap)
      .map((c) => `${c.id}:${c.gap}`)
      .sort();
    assert.deepEqual(
      actual,
      declared,
      "wrong cases differ from the declared gap= cases",
    );
  });
}
