import { unexamined } from "./needs-input.js";
import type {
  Check,
  CheckResult,
  CheckStatus,
  Finding,
  PreflightContext,
} from "../types.js";
import { chunk, inClause, isSysId } from "../http/query.js";
import { o } from "../options/dsl.js";
import { ATF_SUITE_OPTIONS, resolveSuiteIds } from "./atf-run.js";
import {
  errorResult,
  isTruthy,
  rowFinding,
  str,
  subjectFinding,
  withFindings,
} from "./cert-common.js";

const NAME = "atf-test-quality";
const SUITE_TABLE = "sys_atf_test_suite";
const MEMBER_TABLE = "sys_atf_test_suite_test";
const TEST_TABLE = "sys_atf_test";
const STEP_TABLE = "sys_atf_step";

const SUITE_FIELDS = "sys_id,name,active,parent";
const MEMBER_FIELDS = "sys_id,test_suite,test";
const TEST_FIELDS = "sys_id,name,active,fail_on_server_error";
const STEP_FIELDS = "sys_id,test,active,step_config";

/** At most this many records are named per message part; findings carry all. */
const LISTED = 20;

type Row = Record<string, unknown>;

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** The singular or plural form of a verb (or any word pair) for `n`. */
function verb(n: number, one = "is", many = "are"): string {
  return n === 1 ? one : many;
}

/** The first {@link LISTED} entries, then how many more. */
function listing(entries: readonly string[]): string {
  const shown = entries.slice(0, LISTED).join(", ");
  const rest = entries.length - LISTED;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** A record's name, else its sys_id. */
function labelOf(row: Row): string {
  return str(row, "name") || str(row, "sys_id") || "(unnamed)";
}

/**
 * Whether a suite is switched off. Only an explicit `false` counts: a suite
 * whose flag cannot be read is still followed, so its tests are judged.
 */
function isInactive(row: Row): boolean {
  return str(row, "active").toLowerCase() === "false";
}

const OPTION_PATH = "options.atfTestQuality";
const VALIDATION_PATH = `${OPTION_PATH}.validationStepConfigs`;

/** Parsed `ctx.options.atfTestQuality`. */
interface QualityOption {
  /** Step configs that count as validation; `undefined` keeps the rule off. */
  validation?: ReadonlySet<string>;
  /** Warn notes about the option itself. */
  notes: string[];
}

/**
 * Parse `ctx.options.atfTestQuality` (`{ validationStepConfigs?: string[] }`).
 * Absent means the validation-step rule is off. An entry that is not a 32-hex
 * sys_id is ignored and counted, never shown; a list with no valid entry
 * leaves the rule off and warns. A malformed option warns but never stops the
 * other rules: they do not depend on it.
 */
function parseOption(raw: unknown): QualityOption {
  if (raw === undefined) return { notes: [] };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      notes: [
        `${OPTION_PATH} is malformed (expected { validationStepConfigs?: string[] }), so the validation-step rule was not applied.`,
      ],
    };
  }
  const list = (raw as { validationStepConfigs?: unknown })
    .validationStepConfigs;
  if (list === undefined) return { notes: [] };
  if (!Array.isArray(list)) {
    return {
      notes: [
        `${VALIDATION_PATH} is not a list of sys_ids, so the validation-step rule was not applied.`,
      ],
    };
  }
  const ids = new Set<string>();
  let invalid = 0;
  for (const entry of list) {
    if (isSysId(entry)) ids.add(entry.trim());
    else invalid += 1;
  }
  const notes: string[] = [];
  if (invalid > 0) {
    notes.push(
      `${count(invalid, "entry", "entries")} of ${VALIDATION_PATH} ${verb(
        invalid,
      )} not a 32-character sys_id and ${verb(invalid, "was", "were")} ignored (not shown).`,
    );
  }
  if (ids.size === 0) {
    notes.push(
      `${VALIDATION_PATH} holds no valid sys_id, so the validation-step rule was not applied.`,
    );
    return { notes };
  }
  return { validation: ids, notes };
}

/** The reads of one run, as they are named in the audit and the message. */
const READS = {
  suites: `${SUITE_TABLE} (configured suites)`,
  children: `${SUITE_TABLE} (nested suites)`,
  members: MEMBER_TABLE,
  tests: TEST_TABLE,
  steps: STEP_TABLE,
} as const;

type ReadName = (typeof READS)[keyof typeof READS];

/** What the reads of one run could not prove, per read. */
interface ReadAudit {
  /** Reads that were security-trimmed (rows hidden from this account). */
  trimmed: Set<ReadName>;
  /** Zero-row reads without a pre-trim count ("none" or "no access"). */
  ambiguous: Set<ReadName>;
}

/**
 * Read `table` where `field` is one of `ids`, in `inClause` chunks, with no
 * `sysparm_limit` (the client auto-paginates). Every chunk is audited under
 * `read`; a returned row whose `field` is not in its chunk is dropped, so a
 * filter the instance did not apply never widens the result.
 */
async function readByIds(
  ctx: PreflightContext,
  audit: ReadAudit,
  read: ReadName,
  table: string,
  field: string,
  ids: readonly string[],
  fields: string,
): Promise<Row[]> {
  const rows: Row[] = [];
  for (const batch of chunk(ids)) {
    const meta = await ctx.http.table(table).queryWithMeta({
      sysparm_query: inClause(field, batch),
      sysparm_fields: fields,
    });
    if (meta.securityTrimmed) audit.trimmed.add(read);
    else if (meta.rows.length === 0 && meta.totalCount !== 0) {
      audit.ambiguous.add(read);
    }
    const wanted = new Set(batch);
    for (const row of meta.rows) {
      if (wanted.has(str(row, field))) rows.push(row);
    }
  }
  return rows;
}

/**
 * The quality of the ATF tests the gate relies on. For every configured suite
 * — the same `options.atfSuites` / `atfSuiteId` / state-manifest suites
 * `atf-run` runs — it reads the suite, its nested child suites
 * (`sys_atf_test_suite.parent`, followed to any depth, as `atf-run` follows
 * nested suite results), the member tests (`sys_atf_test_suite_test`), the
 * tests (`sys_atf_test`) and the steps of the active tests (`sys_atf_step`).
 * A suite's tests are those of its whole tree; an inactive nested suite and
 * its subtree are left out.
 *
 * - **fail** — a configured suite id is not a sys_id; a configured suite is
 *   not found; a configured suite has no member test in its tree (empty) or
 *   none of them is active; an active test has no active step; with
 *   `options.atfTestQuality.validationStepConfigs` set, an active test has no
 *   active step whose `step_config` is on that list; or a read was
 *   security-trimmed.
 * - **warn** — an inactive member test or suite, a member link to no readable
 *   test, an active test with `fail_on_server_error=false` or no readable
 *   value, a zero-row read without a pre-trim count (the rules that rest on
 *   it are not applied), a malformed option, or no suite configured ("not
 *   configured"; nothing is read).
 * - **pass** — every configured suite holds active tests that each have an
 *   active step.
 *
 * "Empty", "not found" and "no step" are findings about absence, so each is
 * reported only when every read it rests on is complete. No platform flag
 * marks a step as an assertion, so the validation-step rule runs only on a
 * curated list of `sys_atf_step_config` sys_ids. Messages carry suite and
 * test names, sys_ids, table and field names and counts — never step inputs,
 * scripts or option values.
 */
export const atfTestQuality: Check = {
  name: NAME,
  description:
    "The configured ATF suites hold active tests that have active steps.",
  optionsSchema: o.object({
    atfTestQuality: o.optional(
      o.object({
        validationStepConfigs: o.optional(
          o.array(o.string(), {
            description:
              "sys_atf_step_config sys_ids that count as validation steps; when set, every active test needs an active step of one of them.",
          }),
        ),
      }),
    ),
    ...ATF_SUITE_OPTIONS,
  }),
  meta: {
    requires: "atfSuites",
    summary:
      "The configured ATF suites prove something: no empty or missing suite, no suite without an active test, no active test without an active step; inactive member tests and fail_on_server_error=false warn; an opt-in validation-step rule.",
    severity: "blocker",
    tables: [SUITE_TABLE, MEMBER_TABLE, TEST_TABLE, STEP_TABLE],
    remediation:
      "Add active tests to each listed suite, add active steps to each listed test (a validation step when options.atfTestQuality.validationStepConfigs is set), reactivate or remove inactive member tests, and turn fail_on_server_error on for the listed tests.",
    verdicts: {
      pass: "Every configured suite holds active tests with active steps.",
      warn: "No suite configured, an inactive member test or suite, a member link to no readable test, fail_on_server_error off or unreadable, an ambiguous read, or a malformed option.",
      fail: "A configured suite id is invalid, or a suite is not found, empty or has no active test; an active test has no active (validation) step; or a read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const configured = resolveSuiteIds(ctx);
    if (configured.length === 0) {
      return unexamined(
        result(
          "warn",
          "ATF test quality check not configured — no ATF suite is set (options.atfSuites, options.atfSuiteId or a synced state manifest); nothing was read.",
        ),
        "notConfigured",
      );
    }
    const option = parseOption(ctx.options?.atfTestQuality);
    const rootIds = configured.filter((id) => isSysId(id));
    const invalidIds = configured.length - rootIds.length;

    const fails: string[] = [];
    const warns: string[] = [...option.notes];
    const findings: Finding[] = [];
    if (invalidIds > 0) {
      fails.push(
        `${count(invalidIds, "configured ATF suite id")} ${verb(
          invalidIds,
        )} not a 32-character sys_id, so ${verb(
          invalidIds,
          "that suite",
          "those suites",
        )} could not be checked (not shown).`,
      );
      findings.push(
        subjectFinding(
          NAME,
          "options.atfSuites",
          "options.atfSuites",
          "suite-id-invalid",
          `${count(invalidIds, "configured ATF suite id")} ${verb(invalidIds)} not a sys_id`,
        ),
      );
    }

    const audit: ReadAudit = { trimmed: new Set(), ambiguous: new Set() };
    /** Whether any of `reads` cannot prove an absence. */
    const unproven = (...reads: ReadName[]): boolean =>
      reads.some((r) => audit.trimmed.has(r) || audit.ambiguous.has(r));

    try {
      // 1. The configured suites.
      const suiteById = new Map<string, Row>();
      for (const row of await readByIds(
        ctx,
        audit,
        READS.suites,
        SUITE_TABLE,
        "sys_id",
        rootIds,
        SUITE_FIELDS,
      )) {
        suiteById.set(str(row, "sys_id"), row);
      }
      const roots = rootIds.filter((id) => suiteById.has(id));
      const missing = rootIds.filter((id) => !suiteById.has(id));
      if (missing.length > 0 && !unproven(READS.suites)) {
        fails.push(
          `${count(missing.length, "configured ATF suite")} ${verb(
            missing.length,
            "was",
            "were",
          )} not found in ${SUITE_TABLE}: ${listing(missing)}.`,
        );
        for (const id of missing) {
          findings.push(
            rowFinding(
              NAME,
              SUITE_TABLE,
              { sys_id: id },
              "suite-not-found",
              "sys_id",
              `${id} (${SUITE_TABLE}): configured suite not found`,
            ),
          );
        }
      }

      // 2. Nested child suites, level by level (cycle-safe). An inactive
      // nested suite is reported and not followed, so its tests never count.
      const inactiveSuites = new Map<string, Row>();
      const childrenOf = new Map<string, string[]>();
      const followed = new Set<string>(roots);
      for (const id of roots) {
        const row = suiteById.get(id);
        if (row && isInactive(row)) inactiveSuites.set(id, row);
      }
      let frontier = [...followed];
      while (frontier.length > 0) {
        const next: string[] = [];
        for (const row of await readByIds(
          ctx,
          audit,
          READS.children,
          SUITE_TABLE,
          "parent",
          frontier,
          SUITE_FIELDS,
        )) {
          const id = str(row, "sys_id");
          if (!isSysId(id)) continue;
          if (isInactive(row)) {
            inactiveSuites.set(id, row);
            continue;
          }
          const parent = str(row, "parent");
          const list = childrenOf.get(parent) ?? [];
          if (!list.includes(id)) list.push(id);
          childrenOf.set(parent, list);
          if (!followed.has(id)) {
            followed.add(id);
            next.push(id);
          }
        }
        frontier = next;
      }

      /** A configured suite and its followed descendants. */
      const treeOf = (rootId: string): string[] => {
        const seen = new Set([rootId]);
        const stack = [rootId];
        for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
          for (const child of childrenOf.get(id) ?? []) {
            if (!seen.has(child)) {
              seen.add(child);
              stack.push(child);
            }
          }
        }
        return [...seen];
      };

      // 3. Suite membership, across every followed suite.
      const testsOfSuite = new Map<string, Set<string>>();
      let danglingLinks = 0;
      for (const row of await readByIds(
        ctx,
        audit,
        READS.members,
        MEMBER_TABLE,
        "test_suite",
        [...followed],
        MEMBER_FIELDS,
      )) {
        const testId = str(row, "test");
        if (!isSysId(testId)) {
          danglingLinks += 1;
          continue;
        }
        const suiteId = str(row, "test_suite");
        const set = testsOfSuite.get(suiteId) ?? new Set<string>();
        set.add(testId);
        testsOfSuite.set(suiteId, set);
      }

      // 4. The member tests, each judged once however many suites hold it.
      const memberTestIds = [
        ...new Set([...testsOfSuite.values()].flatMap((s) => [...s])),
      ];
      const testById = new Map<string, Row>();
      for (const row of await readByIds(
        ctx,
        audit,
        READS.tests,
        TEST_TABLE,
        "sys_id",
        memberTestIds,
        TEST_FIELDS,
      )) {
        testById.set(str(row, "sys_id"), row);
      }
      const readTests = memberTestIds
        .map((id) => testById.get(id))
        .filter((row): row is Row => row !== undefined);
      // Only an explicit `true` proves a test runs; anything else is inactive.
      const activeTests = readTests.filter((row) => isTruthy(row, "active"));
      const inactiveTests = readTests.filter((row) => !isTruthy(row, "active"));
      if (!unproven(READS.tests)) {
        danglingLinks += memberTestIds.length - readTests.length;
      }

      // 5. The steps of the active tests. Only an explicit active `true`
      // counts as a step that runs.
      const activeSteps = new Map<string, number>();
      const validationSteps = new Map<string, number>();
      for (const row of await readByIds(
        ctx,
        audit,
        READS.steps,
        STEP_TABLE,
        "test",
        activeTests.map((row) => str(row, "sys_id")),
        STEP_FIELDS,
      )) {
        if (!isTruthy(row, "active")) continue;
        const testId = str(row, "test");
        activeSteps.set(testId, (activeSteps.get(testId) ?? 0) + 1);
        if (option.validation?.has(str(row, "step_config"))) {
          validationSteps.set(testId, (validationSteps.get(testId) ?? 0) + 1);
        }
      }

      // Suite verdicts.
      const activeIds = new Set(activeTests.map((row) => str(row, "sys_id")));
      const empty: Row[] = [];
      const noActive: Row[] = [];
      for (const id of roots) {
        const root = suiteById.get(id) ?? { sys_id: id };
        const tests = treeOf(id).flatMap((s) => [
          ...(testsOfSuite.get(s) ?? []),
        ]);
        if (tests.length === 0) {
          if (!unproven(READS.children, READS.members)) empty.push(root);
        } else if (!tests.some((t) => activeIds.has(t))) {
          if (!unproven(READS.children, READS.members, READS.tests)) {
            noActive.push(root);
          }
        }
      }
      if (empty.length > 0) {
        fails.push(
          `${count(empty.length, "configured ATF suite")} ${verb(
            empty.length,
            "has",
            "have",
          )} no test, nested suites included: ${listing(empty.map(labelOf))}.`,
        );
        for (const row of empty) {
          findings.push(
            rowFinding(NAME, SUITE_TABLE, row, "suite-empty", labelOf),
          );
        }
      }
      if (noActive.length > 0) {
        fails.push(
          `${count(noActive.length, "configured ATF suite")} ${verb(
            noActive.length,
            "has",
            "have",
          )} no active test, so ${verb(
            noActive.length,
            "it runs",
            "they run",
          )} nothing: ${listing(noActive.map(labelOf))}.`,
        );
        for (const row of noActive) {
          findings.push(
            rowFinding(NAME, SUITE_TABLE, row, "suite-no-active-test", labelOf),
          );
        }
      }

      // Test verdicts that rest on the step read.
      if (!unproven(READS.steps)) {
        const stepless = activeTests.filter(
          (row) => (activeSteps.get(str(row, "sys_id")) ?? 0) === 0,
        );
        if (stepless.length > 0) {
          fails.push(
            `${count(stepless.length, "active ATF test")} ${verb(
              stepless.length,
              "has",
              "have",
            )} no active step in ${STEP_TABLE}, so ${verb(
              stepless.length,
              "it asserts",
              "they assert",
            )} nothing: ${listing(stepless.map(labelOf))}.`,
          );
          for (const row of stepless) {
            findings.push(
              rowFinding(
                NAME,
                TEST_TABLE,
                row,
                "test-no-active-steps",
                labelOf,
              ),
            );
          }
        }
        if (option.validation) {
          const unvalidated = activeTests.filter((row) => {
            const id = str(row, "sys_id");
            return (
              (activeSteps.get(id) ?? 0) > 0 &&
              (validationSteps.get(id) ?? 0) === 0
            );
          });
          if (unvalidated.length > 0) {
            fails.push(
              `${count(unvalidated.length, "active ATF test")} ${verb(
                unvalidated.length,
                "has",
                "have",
              )} no active step whose step_config is in ${VALIDATION_PATH}, so ${verb(
                unvalidated.length,
                "it validates",
                "they validate",
              )} nothing: ${listing(unvalidated.map(labelOf))}.`,
            );
            for (const row of unvalidated) {
              findings.push(
                rowFinding(
                  NAME,
                  TEST_TABLE,
                  row,
                  "test-no-validation-step",
                  labelOf,
                ),
              );
            }
          }
        }
      }

      // Advisory findings: each rests on a row that was read.
      if (inactiveSuites.size > 0) {
        const rows = [...inactiveSuites.values()];
        warns.push(
          `${count(rows.length, "ATF suite")} in the configured set ${verb(
            rows.length,
          )} inactive (an inactive nested suite and its tests are not counted): ${listing(
            rows.map(labelOf),
          )}.`,
        );
        for (const row of rows) {
          findings.push(
            rowFinding(NAME, SUITE_TABLE, row, "suite-inactive", labelOf),
          );
        }
      }
      if (inactiveTests.length > 0) {
        warns.push(
          `${count(inactiveTests.length, "member test")} ${verb(
            inactiveTests.length,
          )} inactive and ${verb(
            inactiveTests.length,
            "does",
            "do",
          )} not run: ${listing(inactiveTests.map(labelOf))}.`,
        );
        for (const row of inactiveTests) {
          findings.push(
            rowFinding(NAME, TEST_TABLE, row, "test-inactive", labelOf),
          );
        }
      }
      if (danglingLinks > 0) {
        warns.push(
          `${count(danglingLinks, "suite member link")} in ${MEMBER_TABLE} ${verb(
            danglingLinks,
            "points",
            "point",
          )} to no readable ${TEST_TABLE} record.`,
        );
        findings.push(
          subjectFinding(
            NAME,
            MEMBER_TABLE,
            MEMBER_TABLE,
            "member-test-not-found",
            `${count(danglingLinks, "suite member link")} to no readable test`,
          ),
        );
      }
      const serverErrorsOff: Row[] = [];
      const serverErrorsUnknown: Row[] = [];
      for (const row of activeTests) {
        const value = str(row, "fail_on_server_error").toLowerCase();
        if (value === "false") serverErrorsOff.push(row);
        else if (value !== "true") serverErrorsUnknown.push(row);
      }
      if (serverErrorsOff.length > 0) {
        warns.push(
          `${count(serverErrorsOff.length, "active ATF test")} ${verb(
            serverErrorsOff.length,
            "has",
            "have",
          )} fail_on_server_error=false, so a server error does not fail ${verb(
            serverErrorsOff.length,
            "it",
            "them",
          )}: ${listing(serverErrorsOff.map(labelOf))}.`,
        );
        for (const row of serverErrorsOff) {
          findings.push(
            rowFinding(
              NAME,
              TEST_TABLE,
              row,
              "fail-on-server-error-off",
              labelOf,
            ),
          );
        }
      }
      if (serverErrorsUnknown.length > 0) {
        warns.push(
          `${count(serverErrorsUnknown.length, "active ATF test")} returned no readable fail_on_server_error, so the setting could not be confirmed: ${listing(
            serverErrorsUnknown.map(labelOf),
          )}.`,
        );
        for (const row of serverErrorsUnknown) {
          findings.push(
            rowFinding(
              NAME,
              TEST_TABLE,
              row,
              "fail-on-server-error-unknown",
              labelOf,
            ),
          );
        }
      }

      const order = Object.values(READS);
      const trimmed = order.filter((r) => audit.trimmed.has(r));
      const ambiguous = order.filter((r) => audit.ambiguous.has(r));
      if (trimmed.length > 0) {
        const tables = [...new Set(trimmed.map((r) => r.split(" ")[0]))];
        fails.push(
          `The ${trimmed.join(", ")} read${
            trimmed.length === 1 ? " was" : "s were"
          } security-trimmed — rows this account cannot see were not checked, so the configured suites cannot be verified. Grant it read access to ${tables.join(
            ", ",
          )}.`,
        );
      }
      if (ambiguous.length > 0) {
        warns.push(
          `The ${ambiguous.join(", ")} read${
            ambiguous.length === 1 ? "" : "s"
          } returned no rows and no pre-trim count — "none" cannot be told from "no access", so the rules that rest on ${
            ambiguous.length === 1 ? "it" : "them"
          } could not be confirmed.`,
        );
      }

      if (fails.length > 0 || warns.length > 0) {
        return withFindings(
          result(
            fails.length > 0 ? "fail" : "warn",
            [...fails, ...warns].join(" "),
          ),
          findings,
        );
      }
      return result(
        "pass",
        `${count(roots.length, "configured ATF suite")} checked (${count(
          followed.size - roots.length,
          "nested suite",
        )}): ${count(activeTests.length, "active test")}, each with an active step${
          option.validation ? " and a validation step" : ""
        } and fail_on_server_error on.`,
      );
    } catch (err) {
      return errorResult(NAME, "ATF test quality", err);
    }
  },
};
