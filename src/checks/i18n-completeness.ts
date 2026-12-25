import type {
  Check,
  CheckResult,
  Finding,
  PreflightContext,
} from "../types.js";
import { skipForInput, unexamined } from "./needs-input.js";
import {
  SnAuthError,
  SnHttpError,
  SnNetworkError,
  SnReplayMissError,
  type TableQueryResult,
} from "../http/client.js";
import {
  and,
  chunk,
  eq,
  inClause,
  isSafeIdentifier,
  resolveScope,
} from "../http/query.js";
import { o } from "../options/dsl.js";
import { makeFinding } from "../findings.js";
import {
  isMissingTable,
  missingTableResult,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "i18n-completeness";

/**
 * A translation table scanned for coverage, paired with the columns that
 * (together with `language`) identify one translatable unit.
 *
 * Coverage is measured **per key, not per row**: two languages can hold the
 * same number of rows yet translate a different set of strings, so a row-count
 * comparison would call a genuine gap "complete". We collect the set of keys
 * each language actually translates and compare the sets.
 */
interface TranslationTable {
  table: string;
  /** Language-independent identity columns of one translatable unit. */
  keyColumns: readonly string[];
  /**
   * A column that is part of the identity only when it has a value; left out
   * of the key otherwise, so the ids of rows without one stay as they are.
   */
  optionalKeyColumn?: string;
  /**
   * The column that names the table a row belongs to. Set for the tables that
   * are not application files and so have no `sys_scope`: their rows are matched
   * by the app's own tables instead. ServiceNow drops a query term on a column
   * the table lacks and returns every other match, so a scope clause here would
   * compare the translations of the whole instance (GA-3).
   */
  ownerColumn?: string;
}

/**
 * The tables ServiceNow stores translated strings in, each with its own key
 * column(s). `sys_documentation` (labels/help), `sys_choice` (choice labels)
 * and `sys_translated` were added so field labels and choice lists count toward
 * completeness, not just messages and translated text (SN-7).
 */
const TRANSLATION_TABLES: readonly TranslationTable[] = [
  // Record/field value translations.
  {
    table: "sys_translated_text",
    keyColumns: ["tablename", "documentkey", "fieldname"],
    ownerColumn: "tablename",
  },
  // UI messages (getMessage / ${...}).
  { table: "sys_ui_message", keyColumns: ["key"] },
  // Dictionary labels, hints and help text.
  { table: "sys_documentation", keyColumns: ["name", "element"] },
  // Choice-list labels.
  {
    table: "sys_choice",
    keyColumns: ["name", "element", "value"],
    // One value can repeat in a dependent list, once per parent value.
    optionalKeyColumn: "dependent_value",
    ownerColumn: "name",
  },
  // Translated field values. A row is
  // identified by `name` (the table), `element` (the field) and `value` (the
  // source string); `label` holds the translation. The earlier
  // `tablename`/`documentkey`/`fieldname` columns do not exist on this table,
  // so the projection came back empty and every key collapsed into one (SN-12).
  // live-verified 2026-11-24 via sys_dictionary: columns are
  // name, element, value, label, language, id; the table extends
  // sys_metadata, so the sys_scope filter applies.
  { table: "sys_translated", keyColumns: ["name", "element", "value"] },
];

/** ASCII unit separator — will not appear inside a ServiceNow field value. */
const SEP = String.fromCharCode(31);

/** Build a small, well-formed result for this check. */
function result(
  status: CheckResult["status"],
  message: string,
  findings: readonly Finding[] = [],
): CheckResult {
  return withFindings({ name: NAME, status, message }, findings);
}

/**
 * A `missing-translation` finding for one key a language lacks (F-R-4). The
 * internal key (`<table><SEP><col>…`) is rendered with `/` separators, so the
 * logical id reads `lang:<code>/<table>/<col>…` and stays stable per key.
 */
function missingFinding(language: string, key: string): Finding {
  const parts = key.split(SEP);
  const table = parts[0] ?? "";
  const readable = parts.join("/");
  return makeFinding(
    NAME,
    "missing-translation",
    `${language}: missing translation for ${readable}`,
    {
      table,
      logicalId: `lang:${language}/${readable}`,
      recordName: parts.slice(1).join("/"),
    },
  );
}

/**
 * Read the configured target languages from `ctx.options.languages`. Accepts an
 * array of strings (or a comma-separated string) and normalises to trimmed,
 * de-duplicated, non-empty language codes. Returns `[]` when unset/unusable.
 */
function readLanguages(ctx: PreflightContext): string[] {
  const raw = ctx.options?.languages;
  let list: string[] = [];
  if (Array.isArray(raw)) {
    list = raw.filter((v): v is string => typeof v === "string");
  } else if (typeof raw === "string") {
    list = raw.split(",");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const code = item.trim();
    if (code && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

/**
 * The reference language whose key set defines the expected coverage
 * (`ctx.options.baseLanguage`). When set, every target language is compared
 * against it; when unset we infer the baseline from the union of every target
 * language's keys, which requires at least two languages to be meaningful.
 */
function readBaseLanguage(ctx: PreflightContext): string {
  const raw = ctx.options?.baseLanguage;
  return typeof raw === "string" ? raw.trim() : "";
}

/** Render a primitive cell (`string`/`number`/`boolean`) as a string, else `""`. */
function primitiveToString(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

/** Read one cell as a string, unwrapping a `{ value }` reference object. */
function cellValue(raw: unknown): string {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return primitiveToString((raw as { value?: unknown }).value);
  }
  return primitiveToString(raw);
}

/** The union of every language's key set. */
function unionKeys(coverage: readonly { keys: Set<string> }[]): Set<string> {
  const union = new Set<string>();
  for (const c of coverage) for (const key of c.keys) union.add(key);
  return union;
}

/** The tables whose reads cannot show that nothing was left out. */
interface BlindReads {
  /** Read security-trimmed: rows exist that the account cannot see. */
  trimmed: Set<string>;
  /** Read empty without a pre-trim count: nothing proves there are no rows. */
  ambiguous: Set<string>;
}

/** Record in `blind` what `read` of `table` could not show. */
function noteBlindRead(
  blind: BlindReads,
  table: string,
  read: TableQueryResult,
): void {
  if (read.securityTrimmed) blind.trimmed.add(table);
  else if (read.rows.length === 0 && triageZeroRead(read) === "ambiguous") {
    blind.ambiguous.add(table);
  }
}

/** What the app owns, for the translation tables without a scope of their own. */
interface AppTables {
  /** Tables created by the app. */
  tables: ReadonlySet<string>;
  /** `<table><SEP><field>` of every choice list the app ships. */
  choiceSets: ReadonlySet<string>;
  /** Tables a choice row of the app can name: `tables` plus the choice sets'. */
  choiceTables: readonly string[];
}

/** Read the tables and choice lists the app owns. */
async function readAppTables(
  ctx: PreflightContext,
  scopeClause: string,
  blind: BlindReads,
): Promise<AppTables> {
  const [owned, sets] = await Promise.all([
    ctx.http.table("sys_db_object").queryWithMeta({
      sysparm_query: scopeClause,
      sysparm_fields: "name",
    }),
    ctx.http.table("sys_choice_set").queryWithMeta({
      sysparm_query: scopeClause,
      sysparm_fields: "name,element",
    }),
  ]);
  noteBlindRead(blind, "sys_db_object", owned);
  noteBlindRead(blind, "sys_choice_set", sets);
  const tables = new Set(
    owned.rows.map((r) => cellValue(r.name)).filter(isSafeIdentifier),
  );
  const choiceTables = new Set(tables);
  const choiceSets = new Set<string>();
  for (const row of sets.rows) {
    const name = cellValue(row.name);
    if (!isSafeIdentifier(name)) continue;
    choiceTables.add(name);
    choiceSets.add(`${name}${SEP}${cellValue(row.element)}`);
  }
  return {
    tables,
    choiceSets,
    choiceTables: [...choiceTables],
  };
}

/** Whether a row of a table without a scope belongs to the app. */
function ownsRow(
  app: AppTables,
  table: string,
  row: Record<string, unknown>,
  ownerColumn: string,
): boolean {
  const owner = cellValue(row[ownerColumn]);
  if (app.tables.has(owner)) return true;
  return (
    table === "sys_choice" &&
    app.choiceSets.has(`${owner}${SEP}${cellValue(row.element)}`)
  );
}

/**
 * Collect the set of translation keys present for `language` in the resolved
 * scope across the translation tables. Each key is the table name joined with
 * that table's identity-column values, so a UI message and a dictionary label
 * never collide even if their raw values coincide. Uses `ctx.http` (never
 * `fetch`).
 *
 * `scopeClause` is the shared resolver's single-term scope filter. A table with
 * an `ownerColumn` has no scope and is read by the tables in `app`. The language
 * is charset-validated by {@link eq}, and the two are AND-composed by
 * {@link and}, so no config value ever reaches `sysparm_query` un-validated
 * (SR-1).
 */
async function collectKeys(
  ctx: PreflightContext,
  scopeClause: string,
  app: AppTables,
  language: string,
  blind: BlindReads,
): Promise<Set<string>> {
  const keys = new Set<string>();
  const inLanguage = eq("language", language);
  for (const spec of TRANSLATION_TABLES) {
    const { table, keyColumns, optionalKeyColumn, ownerColumn } = spec;
    const fields = optionalKeyColumn
      ? [...keyColumns, optionalKeyColumn]
      : keyColumns;
    const owners = table === "sys_choice" ? app.choiceTables : [...app.tables];
    const filters = ownerColumn
      ? chunk(owners).map((names) => inClause(ownerColumn, names))
      : [scopeClause];
    for (const filter of filters) {
      const read = await ctx.http.table(table).queryWithMeta({
        sysparm_query: and(filter, inLanguage),
        sysparm_fields: fields.join(","),
      });
      noteBlindRead(blind, table, read);
      for (const row of read.rows) {
        if (ownerColumn && !ownsRow(app, table, row, ownerColumn)) continue;
        const parts = keyColumns.map((c) => cellValue(row[c]));
        const extra = optionalKeyColumn && cellValue(row[optionalKeyColumn]);
        if (extra) parts.push(extra);
        keys.add(`${table}${SEP}${parts.join(SEP)}`);
      }
    }
  }
  return keys;
}

/**
 * Verifies translated strings are complete for the required languages. Every
 * configured target language must translate the same set of keys as the
 * baseline (the configured `options.baseLanguage`, or the union of every target
 * language's keys when none is configured). Coverage is per key, so a language
 * that translates a different — not merely smaller — set of strings is flagged.
 *
 * Choice labels count when the app owns the table or ships the choice list.
 * Translated record text counts only on the app's own tables; text of records
 * the app adds to another app's table is not examined, and the message says so.
 *
 * Status mapping:
 * - `warn` when the scope or the target-language list is unset (nothing to
 *   check), when there are no translatable strings at all (nothing to verify),
 *   or when the instance is unreachable / auth is degraded (cannot determine
 *   coverage — advisory, not a hard gate), or when there is no gap but the
 *   account could not see all of the app's tables, choice lists or
 *   translations, or an empty read came without a pre-trim count. Finding no strings at all is "not applicable" only when the
 *   instance itself reports zero rows for every read.
 * - `fail` when one or more target languages have missing keys, when the
 *   configured base language carries no strings while targets do (a
 *   misconfigured `baseLanguage`), or when the instance returns an HTTP error.
 * - `pass` when every target language covers the full baseline key set.
 */
export const i18nCompleteness: Check = {
  name: NAME,
  description: "Translations are complete for the required languages.",
  optionsSchema: o.object({
    languages: o.optional(
      o.union([o.array(o.string()), o.string()], {
        description:
          "Target language codes: an array or a comma-separated string.",
      }),
    ),
    baseLanguage: o.optional(
      o.string({
        description: "The source language that defines full coverage.",
      }),
    ),
  }),
  meta: {
    requires: "scope · languages",
    summary:
      "Every configured language has full translation coverage for the target scope.",
    severity: "blocker",
    tables: [
      "sys_translated_text",
      "sys_ui_message",
      "sys_documentation",
      "sys_choice",
      "sys_translated",
      "sys_db_object",
      "sys_choice_set",
    ],
    remediation:
      "Add the missing translations for each required language (UI messages, field labels, choice labels and translated text) in the app scope, or remove the language from the languages list if it is not supported.",
    verdicts: {
      pass: "Every required language is fully covered.",
      warn: "No scope / languages set, a language with no baseline, or some of the app's tables or choice lists are hidden from the account.",
      fail: "One or more languages have gaps, or the base language holds no strings while targets do.",
    },
  },
  async run(ctx: PreflightContext): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the i18n completeness check");
    }

    const languages = readLanguages(ctx);
    if (languages.length === 0) {
      return unexamined(
        result(
          "warn",
          "No target languages configured (options.languages); skipping i18n completeness check.",
        ),
        "notConfigured",
      );
    }

    const baseLanguage = readBaseLanguage(ctx);
    if (!baseLanguage && languages.length < 2) {
      // A single target language with no explicit baseline compares only to
      // itself, which can never surface a gap. Refuse to give a false "pass".
      return unexamined(
        result(
          "warn",
          `Only one target language ("${languages[0]}") and no options.baseLanguage set; cannot infer a coverage baseline to compare against.`,
        ),
        "notConfigured",
      );
    }

    let coverage: { language: string; keys: Set<string> }[];
    let baseKeys = new Set<string>();
    const blind: BlindReads = { trimmed: new Set(), ambiguous: new Set() };
    try {
      // Resolve the scope once per run (cached on ctx, shared with other checks)
      // and thread its single-term clause into every per-language read.
      const scopeClause = (await resolveScope(ctx, scope)).clause;
      const app = await readAppTables(ctx, scopeClause, blind);
      coverage = await Promise.all(
        languages.map(async (language) => ({
          language,
          keys: await collectKeys(ctx, scopeClause, app, language, blind),
        })),
      );
      if (baseLanguage) {
        baseKeys = await collectKeys(
          ctx,
          scopeClause,
          app,
          baseLanguage,
          blind,
        );
      }
    } catch (err) {
      if (err instanceof SnAuthError) {
        return result(
          "error",
          "Could not read translations: authentication failed or credentials are missing.",
        );
      }
      if (err instanceof SnNetworkError) {
        return result(
          "error",
          err instanceof SnReplayMissError
            ? `Could not read translations: ${err.message}`
            : "Could not read translations: the instance was unreachable.",
        );
      }
      if (isMissingTable(err)) {
        return missingTableResult(NAME, "translations", err);
      }
      if (err instanceof SnHttpError) {
        return result(
          "error",
          `Could not read translations: the instance returned HTTP ${err.status}.`,
        );
      }
      return result(
        "fail",
        `Could not read translations: ${err instanceof Error ? err.message : String(err)}.`,
      );
    }

    const trimmed = [...blind.trimmed].sort();
    // Nothing found: "not applicable" only when the instance proved it.
    const noStrings = (where: string): CheckResult => {
      const found = `No translatable strings found in scope "${scope}" for ${where}`;
      if (trimmed.length > 0) {
        return result(
          "warn",
          `${found}, but the ${trimmed.join(" and ")} read was security-trimmed. Cannot confirm translation coverage; grant the account read access and run again.`,
        );
      }
      if (blind.ambiguous.size > 0) {
        return result(
          "warn",
          `${found}, and no pre-trim count arrived for ${[...blind.ambiguous].sort().join(", ")} — either there are none, or the account cannot read them. Cannot confirm translation coverage.`,
        );
      }
      return unexamined(
        result("warn", `${found}; nothing to verify.`),
        "notApplicable",
      );
    };

    const targetKeyTotal = coverage.reduce((sum, c) => sum + c.keys.size, 0);

    if (baseLanguage && baseKeys.size === 0) {
      if (targetKeyTotal > 0) {
        // The reference language carries no strings while targets do — the
        // baseLanguage is almost certainly wrong (a typo, or not the source
        // language). A silent "nothing to verify" would hide a real gap.
        return result(
          "fail",
          `Base language "${baseLanguage}" has no translatable strings in scope "${scope}", yet the target language(s) carry ${targetKeyTotal}. Set options.baseLanguage to the source language that actually holds the strings.`,
        );
      }
      return noStrings(
        `base language "${baseLanguage}" or targets ${languages.join(", ")}`,
      );
    }

    // Baseline key set: the reference language's keys when configured, otherwise
    // the union of every target language's keys.
    const expectedKeys = baseLanguage ? baseKeys : unionKeys(coverage);

    if (expectedKeys.size === 0) {
      return noStrings(`languages ${languages.join(", ")}`);
    }

    const total = expectedKeys.size;
    const findings: Finding[] = [];
    const gaps = coverage
      .map((c) => {
        let missing = 0;
        for (const key of expectedKeys) {
          if (c.keys.has(key)) continue;
          missing++;
          findings.push(missingFinding(c.language, key));
        }
        return { language: c.language, covered: total - missing, missing };
      })
      .filter((g) => g.missing > 0);

    if (gaps.length > 0) {
      const detail = gaps
        .map(
          (g) =>
            `${g.language} (${g.covered}/${total} keys, ${g.missing} missing)`,
        )
        .join(", ");
      return result(
        "fail",
        `Incomplete translations in scope "${scope}" for ${gaps.length} of ${languages.length} language(s): ${detail}.`,
        findings,
      );
    }

    if (trimmed.length > 0) {
      return result(
        "warn",
        `No translation gap found in scope "${scope}", but the ${trimmed.join(" and ")} read was security-trimmed, so hidden tables, choice lists or translations were not examined. Grant the account read access and run again.`,
      );
    }

    if (blind.ambiguous.size > 0) {
      return result(
        "warn",
        `No translation gap found in scope "${scope}", but the read of ${[...blind.ambiguous].sort().join(", ")} came back empty without a pre-trim count — either there is nothing to read, or the account cannot read it. Cannot confirm translation coverage.`,
      );
    }

    return result(
      "pass",
      `Translations complete in scope "${scope}" for all ${languages.length} language(s) (${total} key(s) each): ${languages.join(", ")}. Translated text of records on tables the app does not own is not examined.`,
    );
  },
};
