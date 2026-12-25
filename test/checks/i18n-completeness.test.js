import { test } from "node:test";
import assert from "node:assert/strict";

import { i18nCompleteness } from "../../build/checks/i18n-completeness.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { inScope, tracked } from "../helpers/seed.js";

const INSTANCE = "https://dev12345.service-now.com";
const SCOPE = "x_acme_app";

/** Counts with which the instance proves every empty read empty. */
const PROVEN_EMPTY = Object.fromEntries(
  i18nCompleteness.meta.tables.map((t) => [t, 0]),
);

/**
 * Build a fake whose per-language coverage is driven by explicit KEY lists (not
 * row counts). Coverage is measured per key now, so each language maps to the
 * set of `sys_ui_message.key` values it translates, seeded as one in-scope row
 * per key; the other translation tables stay empty.
 *
 *   keyClient({ fr: ["a", "b", "c"], de: ["a", "b"] })
 */
function keyClient(perLanguage) {
  return createFakeSnClient({
    totalCounts: PROVEN_EMPTY,
    tables: {
      sys_ui_message: inScope(
        [
          // A schema row so `key` is a known column the fake will project.
          { sys_id: "seed", key: "seed", language: "seed" },
          ...Object.entries(perLanguage).flatMap(([language, keys]) =>
            keys.map((key, i) => ({
              sys_id: `${language}-${i}`,
              key,
              language,
            })),
          ),
        ],
        SCOPE,
      ),
    },
  });
}

/**
 * A fake whose keys live ONLY in `sys_documentation` (identified by
 * `name` + `element`). If the check did not scan that table, coverage would be
 * empty and it would warn "nothing to verify" — so a pass/fail here proves the
 * SN-7 table is queried.
 *
 *   docClient({ en: [["incident", "short_description"]], fr: [...] })
 */
function docClient(perLanguage) {
  return createFakeSnClient({
    totalCounts: PROVEN_EMPTY,
    tables: {
      sys_documentation: inScope(
        [
          { sys_id: "seed", name: "seed", element: "seed", language: "seed" },
          ...Object.entries(perLanguage).flatMap(([language, units]) =>
            units.map(([name, element], i) => ({
              sys_id: `${language}-${i}`,
              name,
              element,
              language,
            })),
          ),
        ],
        SCOPE,
      ),
    },
  });
}

test("warns when no scope is configured", async () => {
  const http = createFakeSnClient();
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.name, "i18n-completeness");
  assert.equal(result.status, "warn");
});

test("warns when no target languages are configured", async () => {
  const http = createFakeSnClient();
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
  });
  assert.equal(result.status, "warn");
});

test("warns when the languages list is present but empty after trimming", async () => {
  const http = createFakeSnClient();
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["", "   "] },
  });
  assert.equal(result.status, "warn");
});

test("passes when every language covers the same key set", async () => {
  const http = keyClient({
    fr: ["msg.a", "msg.b", "msg.c"],
    de: ["msg.a", "msg.b", "msg.c"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "pass");
  assert.match(result.message, /3 key/);
});

test("passes and accepts a comma-separated languages string", async () => {
  const http = keyClient({
    fr: ["msg.a", "msg.b", "msg.c"],
    de: ["msg.a", "msg.b", "msg.c"],
    es: ["msg.a", "msg.b", "msg.c"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: "fr, de ,es" },
  });
  assert.equal(result.status, "pass");
  assert.match(result.message, /3 language/);
});

test("measures per-key coverage, not row counts (CC-29)", async () => {
  // de translates the SAME NUMBER of strings as the en baseline (3), but one of
  // them is a key en does not have — so it is missing one of en's keys. A
  // row-count comparison (3 >= 3) would call this "complete"; per-key catches it.
  const http = keyClient({
    en: ["msg.a", "msg.b", "msg.c"],
    de: ["msg.a", "msg.b", "msg.x"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["de"], baseLanguage: "en" },
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /de \(2\/3 keys, 1 missing\)/);
});

test("fails when a required language has translation gaps", async () => {
  // No baseLanguage: the baseline is the union of every target's keys. fr covers
  // all 7; de covers 4 of them -> 3 missing.
  const http = keyClient({
    fr: ["a", "b", "c", "d", "e", "f", "g"],
    de: ["a", "b", "c", "d"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /de/);
  assert.match(result.message, /4\/7/);
  assert.match(result.message, /3 missing/);
});

test("fails and lists every language with gaps", async () => {
  const http = keyClient({
    fr: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"],
    de: ["a", "b", "c", "d"],
    es: ["a", "b"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de", "es"] },
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /2 of 3/);
  assert.match(result.message, /de/);
  assert.match(result.message, /es/);
});

test("warns when no translatable strings exist for the scope", async () => {
  const http = keyClient({ fr: [], de: [] });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /nothing to verify/);
});

test("warns on a single target language with no baseline to compare against", async () => {
  const http = keyClient({ fr: ["a", "b"] });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"] },
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /baseline/i);
});

test("uses options.baseLanguage as the coverage baseline (single language passes)", async () => {
  const http = keyClient({
    en: ["a", "b", "c"],
    fr: ["a", "b", "c"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "pass");
});

test("fails a language that falls short of options.baseLanguage", async () => {
  const http = keyClient({
    en: ["a", "b", "c", "d", "e", "f", "g"],
    fr: ["a", "b", "c", "d"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /4\/7/);
  assert.match(result.message, /3 missing/);
});

test("fails when the base language is empty but targets carry strings (CC-30)", async () => {
  // A zero-row base language while targets DO have strings is a misconfiguration
  // (wrong baseLanguage), not "nothing to verify" — it must fail, not pass/skip.
  const http = keyClient({
    en: [],
    fr: ["a", "b", "c"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /base language "en"/i);
  assert.match(result.message, /no translatable strings/i);
  assert.match(result.message, /baseLanguage/);
  assert.doesNotMatch(result.message, /nothing to verify/);
});

test("warns (nothing to verify) when base and targets are all empty (CC-30)", async () => {
  const http = keyClient({ en: [], fr: [] });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "warn");
  assert.match(result.message, /nothing to verify/);
});

test("scans the added translation tables — sys_documentation (SN-7)", async () => {
  // Keys live only in sys_documentation. A pass here is only possible if the
  // check queries that table; otherwise coverage would be empty and it would
  // warn "nothing to verify".
  const http = docClient({
    en: [
      ["incident", "short_description"],
      ["incident", "description"],
    ],
    fr: [
      ["incident", "short_description"],
      ["incident", "description"],
    ],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "pass");
  assert.match(result.message, /2 key/);
});

test("catches a gap in a sys_documentation label (SN-7)", async () => {
  const http = docClient({
    en: [
      ["incident", "short_description"],
      ["incident", "description"],
    ],
    fr: [["incident", "short_description"]],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /1\/2/);
  assert.match(result.message, /1 missing/);
});

test("reports error on an authentication error", async () => {
  const http = createFakeSnClient({ fail: { auth: true } });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "error");
  assert.match(result.message, /authentication/i);
});

test("reports error on a network error", async () => {
  const http = createFakeSnClient({ fail: { network: true } });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "error");
  assert.match(result.message, /unreachable/i);
});

test("reports error on an HTTP error from the instance", async () => {
  const http = createFakeSnClient({ fail: { http: 500 } });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "error");
  assert.match(result.message, /500/);
});

test("never throws — always returns a well-formed CheckResult", async () => {
  const http = createFakeSnClient({ fail: { auth: true } });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.name, "i18n-completeness");
  assert.ok(["pass", "warn", "fail", "error"].includes(result.status));
  assert.equal(typeof result.message, "string");
  assert.ok(result.message.length > 0);
});

test("F-R-4: one missing-translation finding per missing key", async () => {
  const http = keyClient({
    fr: ["a", "b", "c"],
    de: ["a"],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "fail");
  assert.equal(result.findings.length, 2);
  for (const f of result.findings) {
    assert.match(f.id, /^f1:[0-9a-f]{16}$/);
    assert.equal(f.kind, "missing-translation");
    assert.equal(f.location.table, "sys_ui_message");
    assert.match(f.location.logicalId, /^lang:de\//);
  }
  assert.deepEqual(result.findings.map((f) => f.location.logicalId).sort(), [
    "lang:de/sys_ui_message/b",
    "lang:de/sys_ui_message/c",
  ]);
  assert.equal(new Set(result.findings.map((f) => f.id)).size, 2);
});

test("F-R-4: full coverage carries no findings", async () => {
  const http = keyClient({ fr: ["a"], de: ["a"] });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr", "de"] },
  });
  assert.equal(result.status, "pass");
  assert.equal(result.findings, undefined);
});

/**
 * A fake whose keys live ONLY in `sys_translated`, identified by the table's
 * real columns `name` + `element` + `value` (`label` is the translation).
 *
 *   translatedClient({ en: [["incident", "category", "network"]], fr: [...] })
 */
function translatedClient(perLanguage) {
  return createFakeSnClient({
    totalCounts: PROVEN_EMPTY,
    tables: {
      sys_translated: inScope(
        Object.entries(perLanguage).flatMap(([language, units]) =>
          units.map(([name, element, value], i) => ({
            sys_id: `${language}-${i}`,
            name,
            element,
            value,
            label: `${value} (${language})`,
            language,
          })),
        ),
        SCOPE,
      ),
    },
  });
}

test("keys sys_translated on name, element and value (SN-12)", async () => {
  // Two distinct units; fr translates only one. On the old, non-existent key
  // columns both rows collapsed into one empty key, so the gap was invisible.
  const http = translatedClient({
    en: [
      ["incident", "category", "network"],
      ["incident", "category", "hardware"],
    ],
    fr: [["incident", "category", "network"]],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "fail");
  assert.match(result.message, /1\/2/);
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.location.table, "sys_translated");
  assert.equal(
    finding.location.logicalId,
    "lang:fr/sys_translated/incident/category/hardware",
  );
  assert.match(finding.message, /incident\/category\/hardware/);
});

test("passes when sys_translated units are fully covered (SN-12)", async () => {
  const http = translatedClient({
    en: [
      ["incident", "category", "network"],
      ["incident", "category", "hardware"],
    ],
    fr: [
      ["incident", "category", "network"],
      ["incident", "category", "hardware"],
    ],
  });
  const result = await i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });
  assert.equal(result.status, "pass");
  assert.match(result.message, /2 key/);
});

/**
 * `sys_choice` and `sys_translated_text` have no `sys_scope` (GA-3), so their
 * rows are seeded without one; the app owns `x_acme_app_task` and ships one
 * choice list on `incident`.
 */
function unscopedClient({ choices = [], texts = [], totalCounts } = {}) {
  return createFakeSnClient({
    tables: {
      sys_db_object: [
        ...inScope([{ sys_id: "t1", name: "x_acme_app_task" }], SCOPE),
        ...inScope([{ sys_id: "t2", name: "x_other_task" }], "x_other"),
      ],
      sys_choice_set: [
        ...inScope(
          [{ sys_id: "s1", name: "incident", element: "u_acme" }],
          SCOPE,
        ),
        ...inScope(
          [{ sys_id: "s2", name: "incident", element: "category" }],
          "x_other",
        ),
      ],
      sys_choice: choices.map(([language, name, element, value], i) => ({
        sys_id: `c${i}`,
        language,
        name,
        element,
        value,
      })),
      sys_translated_text: texts.map(
        ([language, tablename, documentkey], i) => ({
          sys_id: `x${i}`,
          language,
          tablename,
          documentkey,
          fieldname: "description",
        }),
      ),
    },
    totalCounts: { ...PROVEN_EMPTY, ...totalCounts },
  });
}

const runFrOverEn = (http) =>
  i18nCompleteness.run({
    instanceUrl: INSTANCE,
    http,
    scope: SCOPE,
    options: { languages: ["fr"], baseLanguage: "en" },
  });

test("reports choice gaps of the app only, on its tables and its choice lists (GA-3)", async () => {
  const result = await runFrOverEn(
    unscopedClient({
      choices: [
        ["en", "x_acme_app_task", "state", "1"],
        ["en", "incident", "u_acme", "2"],
        // Another app's choices, on its own table and on a shared one.
        ["en", "x_other_task", "state", "3"],
        ["en", "incident", "category", "4"],
      ],
    }),
  );
  assert.equal(result.status, "fail");
  assert.deepEqual(result.findings.map((f) => f.location.logicalId).sort(), [
    "lang:fr/sys_choice/incident/u_acme/2",
    "lang:fr/sys_choice/x_acme_app_task/state/1",
  ]);
});

test("reports translated text on the app's own tables only (GA-3)", async () => {
  const result = await runFrOverEn(
    unscopedClient({
      texts: [
        ["en", "x_acme_app_task", "d1"],
        ["en", "x_other_task", "d2"],
        ["en", "incident", "d3"],
      ],
    }),
  );
  assert.equal(result.status, "fail");
  assert.deepEqual(
    result.findings.map((f) => f.location.logicalId),
    ["lang:fr/sys_translated_text/x_acme_app_task/d1/description"],
  );
});

test("says that record text on foreign tables is not examined (GA-3)", async () => {
  const result = await runFrOverEn(
    unscopedClient({
      texts: [
        ["en", "x_acme_app_task", "d1"],
        ["fr", "x_acme_app_task", "d1"],
      ],
    }),
  );
  assert.equal(result.status, "pass", result.message);
  assert.match(result.message, /does not own is not examined/);
});

test("never sends a scope clause to a table without sys_scope (GA-3)", async () => {
  const { http, calls } = tracked(unscopedClient());
  await runFrOverEn(http);
  const queries = (table) =>
    calls.filter((c) => c.table === table).map((c) => c.params.sysparm_query);
  assert.deepEqual(queries("sys_choice").sort(), [
    "nameINx_acme_app_task,incident^language=en",
    "nameINx_acme_app_task,incident^language=fr",
  ]);
  assert.deepEqual(queries("sys_translated_text").sort(), [
    "tablenameINx_acme_app_task^language=en",
    "tablenameINx_acme_app_task^language=fr",
  ]);
});

test("does not read the unscoped tables when the app owns no table (GA-3)", async () => {
  const { http, calls } = tracked(keyClient({ en: ["a"], fr: ["a"] }));
  const result = await runFrOverEn(http);
  assert.equal(result.status, "pass", result.message);
  assert.ok(
    calls.every(
      (c) => c.table !== "sys_choice" && c.table !== "sys_translated_text",
    ),
  );
});

test("hidden app tables turn a pass into a warn (GA-3)", async () => {
  const result = await runFrOverEn(
    unscopedClient({
      choices: [
        ["en", "x_acme_app_task", "state", "1"],
        ["fr", "x_acme_app_task", "state", "1"],
      ],
      totalCounts: { sys_db_object: 5 },
    }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /sys_db_object read was security-trimmed/);
});

test("a trimmed translation read never passes", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_ui_message: inScope(
        ["en", "fr"].map((language) => ({
          sys_id: language,
          key: "a",
          language,
        })),
        SCOPE,
      ),
    },
    totalCounts: { sys_ui_message: 9 },
  });
  const result = await runFrOverEn(http);
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /sys_ui_message read was security-trimmed/);
});

test("an empty read is not applicable only when the instance proves it", async () => {
  const run = (totalCounts, options) =>
    i18nCompleteness.run({
      instanceUrl: INSTANCE,
      http: createFakeSnClient({ totalCounts }),
      scope: SCOPE,
      options,
    });
  for (const options of [
    { languages: ["fr"], baseLanguage: "en" },
    { languages: ["fr", "de"] },
  ]) {
    const proven = await run(PROVEN_EMPTY, options);
    assert.equal(proven.status, "warn");
    assert.equal(proven.skipReason, "notApplicable");
    const trimmed = await run({ ...PROVEN_EMPTY, sys_ui_message: 4 }, options);
    const countless = await run(undefined, options);
    for (const result of [trimmed, countless]) {
      assert.equal(result.status, "warn");
      assert.equal(result.skipReason, undefined, result.message);
      assert.match(result.message, /Cannot confirm/);
    }
    assert.match(trimmed.message, /sys_ui_message/);
  }
});

test("choices that differ only in their dependent value are separate units", async () => {
  const choice = (language, dependent_value) => ({
    sys_id: `${language}-${dependent_value}`,
    language,
    name: "x_acme_app_task",
    element: "subcategory",
    value: "other",
    dependent_value,
  });
  const http = createFakeSnClient({
    tables: {
      sys_db_object: inScope(
        [{ sys_id: "t1", name: "x_acme_app_task" }],
        SCOPE,
      ),
      sys_choice: [
        choice("en", "hardware"),
        choice("en", "software"),
        choice("fr", "hardware"),
      ],
    },
  });
  const result = await runFrOverEn(http);
  assert.equal(result.status, "fail", result.message);
  assert.deepEqual(
    result.findings.map((f) => f.location.logicalId),
    ["lang:fr/sys_choice/x_acme_app_task/subcategory/other/software"],
  );
});

test("a count-less empty read is not hidden by another read with rows", async () => {
  const client = (totalCounts) =>
    createFakeSnClient({
      tables: {
        sys_ui_message: inScope(
          ["en", "fr"].map((language) => ({
            sys_id: language,
            key: "a",
            language,
          })),
          SCOPE,
        ),
      },
      totalCounts,
    });
  assert.equal((await runFrOverEn(client(PROVEN_EMPTY))).status, "pass");
  // Without a count for sys_db_object the app's tables are unknown, so
  // sys_choice and sys_translated_text were never read.
  const result = await runFrOverEn(
    client({ ...PROVEN_EMPTY, sys_db_object: undefined }),
  );
  assert.equal(result.status, "warn", result.message);
  assert.match(result.message, /sys_db_object/);
});
