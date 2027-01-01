import {
  SnAuthError,
  SnHttpError,
  SnNetworkError,
  type CicdPollBudget,
} from "../http/client.js";
import { eq } from "../http/query.js";
import { unexamined } from "./needs-input.js";
import type { CheckResult, Finding, PreflightContext } from "../types.js";
import type { Check } from "../types.js";
import { o } from "../options/dsl.js";
import type { Shape } from "../options/dsl.js";
import { rowFinding, withFindings, unreachableMessage } from "./cert-common.js";

const NAME = "atf-run";

/** Table that holds one row per ATF test executed within a suite run. */
const TEST_RESULT_TABLE = "sys_atf_test_result";

/**
 * Table that holds one row per *suite* run. A suite that includes nested child
 * suites produces a child `sys_atf_test_suite_result` row per nested suite,
 * linked back through `parent`; each nested suite's test rows hang off its own
 * result id, not the root's.
 */
const SUITE_RESULT_TABLE = "sys_atf_test_suite_result";

/**
 * CI/CD suite `status` values that mean "still going" — the run has not settled
 * within the poll budget, so nothing was verified. `fail` by default; `warn`
 * only when `options.atfPending` is `"warn"` (RR-6).
 */
const PENDING_STATUSES = new Set([
  "pending",
  "running",
  "in_progress",
  "in progress",
  "queued",
  "waiting",
]);

/**
 * Terminal CI/CD suite statuses that mean the run *passed*. Anything settled
 * that is neither pending, nor a known pass, nor a known failure is treated as
 * unrecognised and fails closed — a suite that reported `unknown` / `not_found`
 * / `skipped` / `timed_out` must never be counted as green. "Success with
 * warning(s)" is a pass: every assertion held.
 */
const SUCCESS_SUITE_STATUSES = new Set([
  "success",
  "success_with_warnings",
  "successful",
  "passed",
  "pass",
  "ok",
]);

/**
 * Per-test `status` values (on `sys_atf_test_result`) that count as a real
 * pass. The list is an allow-list (RR-66, DEL-2): a status that is neither
 * green, red nor skipped (`cancelled`, `running`, blank, …) is unverified.
 */
const SUCCESS_TEST_STATUSES = new Set([
  "success",
  "success_with_warnings",
  "successful",
  "passed",
  "pass",
]);

/**
 * Per-test `status` values (on `sys_atf_test_result`) that count as red.
 * ServiceNow reports failed assertions as `failure` and unexpected script
 * errors as `error`.
 */
const RED_TEST_STATUSES = new Set(["failure", "failed", "error", "errored"]);

/**
 * Per-test `status` values that mean the test asserted nothing. A skipped test
 * is neither red nor a real pass — surfacing it as at least a `warn` stops a
 * silently-skipped suite from reading as fully green.
 */
const SKIPPED_TEST_STATUSES = new Set([
  "skipped",
  "skip",
  "not_run",
  "ignored",
]);

/**
 * Terminal CI/CD suite statuses that mean the run itself did not pass. A suite
 * in one of these states is red even if we cannot enumerate its per-test rows.
 */
const FAILED_SUITE_STATUSES = new Set([
  "failure",
  "failed",
  "error",
  "errored",
  "canceled",
  "cancelled",
]);

function makeResult(
  status: CheckResult["status"],
  message: string,
  findings: readonly Finding[] = [],
): CheckResult {
  return withFindings({ name: NAME, status, message }, findings);
}

/** Longest test output quoted in one finding message (F-R-4). */
const MAX_FINDING_OUTPUT = 200;

/**
 * Resolve the suite `sys_id`s to run. Explicit config wins: `options.atfSuites`
 * / `atfSuiteId` are used verbatim. When neither is set and a resolved instance
 * manifest is present (`ctx.manifest`), the suites come from it — using *that
 * instance's* `sys_id`s — optionally narrowed by `options.atfSuiteNames`
 * (logical `id`s or names). This is what lets the same logical suite run against
 * dev / staging / test / prod with each instance's own ids.
 */
/**
 * The suite-selection options {@link resolveSuiteIds} reads (F-X-7); shared
 * with `atf-enablement`, which reads the same keys.
 */
export const ATF_SUITE_OPTIONS: Shape = {
  atfSuites: o.optional(
    o.array(o.string(), { description: "ATF suite sys_ids to run." }),
  ),
  atfSuiteId: o.optional(
    o.string({ description: "A single ATF suite sys_id to run." }),
  ),
  atfSuiteNames: o.optional(
    o.array(o.string(), {
      description:
        "Narrow a state manifest's suites to these logical ids or names.",
    }),
  ),
};

/** How a suite still pending after the CI/CD poll budget is reported (RR-6). */
const ATF_PENDING_MODES = ["fail", "warn"] as const;

/** Options read by `atf-run` only: the shared suite keys plus `atfPending`. */
const ATF_RUN_OPTIONS: Shape = {
  ...ATF_SUITE_OPTIONS,
  atfPending: o.optional(
    o.enumOf(ATF_PENDING_MODES, {
      description:
        'How a suite still pending after the CI/CD poll budget is reported: "fail" (default) or "warn" for teams that accept async suites.',
    }),
  ),
};

/** Render milliseconds as "2 s", "1.5 s" or "15 min" for the pending message. */
function formatSpan(ms: number): string {
  if (ms >= 60_000) {
    const min = Math.round((ms / 60_000) * 10) / 10;
    return `${min} min`;
  }
  return `${Math.round((ms / 1_000) * 10) / 10} s`;
}

/**
 * The CI/CD poll budget, quoted in the pending message: the client's real
 * `cicdMaxPolls × cicdPollIntervalMs` when it reports one, the defaults
 * otherwise (a fake or a custom client).
 */
function pollBudgetNote(budget?: CicdPollBudget): string {
  const { maxPolls, intervalMs } = budget ?? {
    maxPolls: 450,
    intervalMs: 2_000,
  };
  const total = formatSpan(maxPolls * intervalMs);
  const span = `${maxPolls} × ${formatSpan(intervalMs)} ≈ ${total}`;
  return budget
    ? `the CI/CD poll budget (cicdMaxPolls × cicdPollIntervalMs = ${span})`
    : `the CI/CD poll budget (cicdMaxPolls × cicdPollIntervalMs, default ${span})`;
}

export function resolveSuiteIds(ctx: PreflightContext): string[] {
  const opts = ctx.options ?? {};
  const ids: string[] = [];

  const many = opts.atfSuites;
  if (Array.isArray(many)) {
    for (const entry of many) {
      if (typeof entry === "string" && entry.trim()) ids.push(entry.trim());
    }
  }

  const one = opts.atfSuiteId;
  if (typeof one === "string" && one.trim()) ids.push(one.trim());

  if (ids.length === 0 && ctx.manifest) {
    const names = opts.atfSuiteNames;
    const wanted = Array.isArray(names)
      ? new Set(names.filter((n): n is string => typeof n === "string"))
      : undefined;
    for (const suite of ctx.manifest.suites) {
      const id = asText(suite.sysId);
      if (!id) continue;
      if (wanted && !wanted.has(suite.id) && !wanted.has(suite.name)) continue;
      ids.push(id);
    }
  }

  // Launch the first spelling of a sys_id only once, including across options.
  const seen = new Set<string>();
  return ids.filter((id) => {
    const key = resultKey(id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Coerce an unknown field to a trimmed lowercase string ("" when absent). */
function asStatus(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Coerce an unknown field to a trimmed string ("" when absent). */
function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Unwrap a Table API reference value to its `value` string. Reference columns
 * (e.g. `sys_atf_test_result.test`) arrive as `{ link, value }`, never a bare
 * string — reading them naively as text yields `""` and the message falls back
 * to a raw sys_id.
 */
function refValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && "value" in value) {
    const inner = (value as { value?: unknown }).value;
    if (typeof inner === "string") return inner.trim();
    if (typeof inner === "number") return String(inner);
  }
  return "";
}

/**
 * A readable name for a test row: prefer the dot-walked `test.name`, then the
 * `test` reference's value, then the row's own sys_id — so CI output shows test
 * names rather than opaque sys_ids.
 */
function testName(row: Record<string, unknown>): string {
  return (
    asText(row["test.name"]) ||
    refValue(row.test) ||
    asText(row.sys_id) ||
    "(unnamed test)"
  );
}

/** A single red test row, distilled to what we surface in the message. */
interface RedTest {
  test: string;
  output: string;
  /**
   * sys_id of the `sys_atf_test` (the result row's `test` reference), or of
   * the suite for a suite-level failure; `""` when unreadable.
   */
  sysId: string;
  /** Set when the entry stands for a whole suite run, not one test. */
  suite?: boolean;
}

/** `text` cut to at most `max` characters, with an ellipsis when cut. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * One finding per red entry: a red test on `sys_atf_test` (kind
 * `test-failed`), or a suite that settled red without per-test rows on
 * `sys_atf_test_suite` (kind `suite-failed`). The quoted output is capped at
 * {@link MAX_FINDING_OUTPUT} characters.
 */
function redFinding(t: RedTest): Finding {
  const output = truncate(t.output, MAX_FINDING_OUTPUT);
  const label = t.suite ? t.sysId : t.test;
  return rowFinding(
    NAME,
    t.suite ? "sys_atf_test_suite" : "sys_atf_test",
    { sys_id: t.sysId, name: label },
    t.suite ? "suite-failed" : "test-failed",
    "name",
    `ATF ${t.suite ? "suite" : "test"} "${label}" failed${output ? `: ${output}` : ""}`,
  );
}

/** A test row whose status is neither green, red nor skipped (RR-66). */
interface UnverifiedTest {
  test: string;
  status: string;
  /** sys_id of the `sys_atf_test`; `""` when unreadable. */
  sysId: string;
}

/** The per-test outcomes rolled up for one suite run. */
interface SuiteOutcomes {
  red: RedTest[];
  skipped: number;
  /** Rows with a status outside the green / red / skipped lists. */
  unverified: UnverifiedTest[];
  /** Distinct test results linked to this run, whatever their status. */
  seen: number;
  /**
   * `true` when a suite-result or test-result read was ACL-trimmed: rows the
   * account cannot see may be red (RR-66, DEL-7).
   */
  trimmed: boolean;
  /** The first broken link in this run. Never include a foreign row's data. */
  linkIssue: string | undefined;
}

/** A suite the run cannot count as green, and why (RR-66). */
interface UnverifiedSuite {
  suiteId: string;
  kind:
    "no-result-id" | "no-tests" | "results-trimmed" | "inconsistent-results";
  reason: string;
}

/** Only a textual id can identify a result, even inside a reference. */
function resultReference(raw: unknown): string {
  return raw && typeof raw === "object" && "value" in raw
    ? asText(raw.value)
    : asText(raw);
}

/** Normalize ServiceNow sys_ids, leaving opaque handles case-sensitive. */
function resultKey(id: string): string {
  return /^[0-9a-f]{32}$/i.test(id) ? id.toLowerCase() : id;
}

function belongsTo(row: Record<string, unknown>, parentId: string): boolean {
  return (
    !("parent" in row) ||
    resultKey(resultReference(row.parent)) === resultKey(parentId)
  );
}

function linkIssueFor(
  table: string,
  row: Record<string, unknown>,
  key: string,
  parent: string,
  seen: Set<string>,
): string | undefined {
  if (!belongsTo(row, parent)) {
    return `has a conflicting parent in ${table}. Check the parent reference before re-running`;
  }
  if (!key) {
    return `has an unreadable sys_id in ${table}. Check read access to that result column`;
  }
  if (seen.has(key)) {
    return `has a repeated sys_id in ${table}. Check for duplicate rows or reused results`;
  }
  seen.add(key);
  return undefined;
}

/** Scoped to one atf-run check, across all configured suite launches. */
interface ResultIdentities {
  suites: Set<string>;
  tests: Set<string>;
}

/**
 * Collect this suite-run result id plus every descendant suite-run result id,
 * following `sys_atf_test_suite_result.parent`. A suite with nested child suites
 * records the child tests under the child suites' result ids, so scoping only to
 * the root id would miss (and thus falsely pass) nested red tests.
 */
async function collectSuiteResultIds(
  ctx: PreflightContext,
  rootId: string,
  visited: Set<string>,
): Promise<{
  ids: string[];
  trimmed: boolean;
  linkIssue: string | undefined;
}> {
  const rootKey = resultKey(rootId);
  if (visited.has(rootKey)) {
    return {
      ids: [],
      trimmed: false,
      linkIssue:
        "reused a previous suite result id. Check that each CI/CD launch returns its own result",
    };
  }
  visited.add(rootKey);
  const ids = [rootId];
  let trimmed = false;
  let linkIssue: string | undefined;
  let frontier = [rootId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parentId of frontier) {
      const children = await ctx.http.table(SUITE_RESULT_TABLE).queryWithMeta({
        sysparm_query: eq("parent", parentId),
        sysparm_fields: "sys_id,parent",
      });
      trimmed ||= children.securityTrimmed;
      for (const child of children.rows) {
        const cid = resultReference(child.sys_id);
        const issue = linkIssueFor(
          SUITE_RESULT_TABLE,
          child,
          resultKey(cid),
          parentId,
          visited,
        );
        if (issue) {
          linkIssue ??= issue;
          continue;
        }
        ids.push(cid);
        next.push(cid);
      }
    }
    frontier = next;
  }
  return { ids, trimmed, linkIssue };
}

/**
 * Fetch the per-test rows for one suite run — across the root result id and
 * every nested child suite result id — and classify them. Rows are scoped by
 * each run's `parent`. The caller only reads rows for a run with a
 * result id: an unscoped scan would attribute unrelated historical runs to
 * this one. Update the caller's outcomes after each read so a later
 * interruption cannot discard results from an earlier branch.
 */
async function collectTestOutcomes(
  ctx: PreflightContext,
  resultId: string,
  identities: ResultIdentities,
  outcomes: SuiteOutcomes,
): Promise<void> {
  const tree = await collectSuiteResultIds(ctx, resultId, identities.suites);
  outcomes.trimmed = tree.trimmed;
  outcomes.linkIssue = tree.linkIssue;

  for (const rid of tree.ids) {
    const read = await ctx.http.table(TEST_RESULT_TABLE).queryWithMeta({
      sysparm_query: eq("parent", rid),
      sysparm_fields: "sys_id,status,output,test,test.name,parent",
    });
    outcomes.trimmed ||= read.securityTrimmed;
    for (const row of read.rows) {
      const issue = linkIssueFor(
        TEST_RESULT_TABLE,
        row,
        resultKey(resultReference(row.sys_id)),
        rid,
        identities.tests,
      );
      if (issue) {
        outcomes.linkIssue ??= issue;
        continue;
      }
      outcomes.seen += 1;
      const status = asStatus(row.status);
      if (RED_TEST_STATUSES.has(status)) {
        outcomes.red.push({
          test: testName(row),
          output: asText(row.output),
          sysId: refValue(row.test),
        });
      } else if (SKIPPED_TEST_STATUSES.has(status)) {
        outcomes.skipped += 1;
      } else if (!SUCCESS_TEST_STATUSES.has(status)) {
        outcomes.unverified.push({
          test: testName(row),
          status,
          sysId: refValue(row.test),
        });
      }
    }
  }
}

/**
 * Why a suite that settled on a success status still cannot count as green
 * (RR-66, DEL-1, DEL-7), or `undefined` when its test rows prove it.
 */
function unverifiedSuite(
  suiteId: string,
  resultId: string,
  outcomes: SuiteOutcomes,
): UnverifiedSuite | undefined {
  if (resultId === "") {
    return {
      suiteId,
      kind: "no-result-id",
      reason:
        "reported success without a result id, so no test result can be read",
    };
  }
  if (outcomes.trimmed) {
    return {
      suiteId,
      kind: "results-trimmed",
      reason:
        "some suite or test result rows are hidden from this account (security-trimmed), so a red test may be invisible",
    };
  }
  if (outcomes.linkIssue) {
    return {
      suiteId,
      kind: "inconsistent-results",
      reason: outcomes.linkIssue,
    };
  }
  if (outcomes.seen === 0) {
    return {
      suiteId,
      kind: "no-tests",
      reason: "reported success but no test result row was found for the run",
    };
  }
  return undefined;
}

/** Build the failing-assertion detail carried in a `fail` message. */
function describeRedTests(red: RedTest[]): string {
  const shown = red.slice(0, 3).map((t) => {
    const detail = t.output ? `: ${t.output}` : "";
    return `${t.test}${detail}`;
  });
  const more =
    red.length > shown.length ? ` (+${red.length - shown.length} more)` : "";
  return `${shown.join("; ")}${more}`;
}

/** Name the unverified tests in a `fail` message: `name ("status")`. */
function describeUnverifiedTests(tests: UnverifiedTest[]): string {
  const shown = tests
    .slice(0, 3)
    .map((t) => `${t.test} ("${t.status || "empty"}")`);
  const more =
    tests.length > shown.length
      ? ` (+${tests.length - shown.length} more)`
      : "";
  return `${shown.join(", ")}${more}`;
}

/** One `test-unverified` finding per test row with an unverified status. */
function unverifiedTestFinding(t: UnverifiedTest): Finding {
  return rowFinding(
    NAME,
    "sys_atf_test",
    { sys_id: t.sysId, name: t.test },
    "test-unverified",
    "name",
    `ATF test "${t.test}" ended with status "${t.status || "empty"}", which is neither a pass, a failure nor a skip`,
  );
}

/** One finding per suite that reported success without proof (RR-66). */
function unverifiedSuiteFinding(s: UnverifiedSuite): Finding {
  return rowFinding(
    NAME,
    "sys_atf_test_suite",
    { sys_id: s.suiteId },
    s.kind,
    "name",
    `ATF suite "${s.suiteId}" ${s.reason}`,
  );
}

/**
 * Runs the configured ATF test suite(s) via the CI/CD API, then reads the
 * per-test rows from `sys_atf_test_result` (across nested child suites):
 *
 * - `fail`  — any test is red (message carries the failing assertion text), a
 *   suite settled on a failed terminal status, or a suite settled on an
 *   unrecognised status (`unknown` / `not_found` / `timed_out` / …) — a suite
 *   that did not clearly pass is never counted green.
 * - `fail`  — also when a suite reported success but the run cannot prove it
 *   (RR-66): no result id, no test row at all, a security-trimmed suite or
 *   test result read, inconsistent result links, or a test whose status
 *   is not on the green, red or skipped list (`cancelled`, `running`, blank, …).
 * - `fail`  — also when a configured suite is still pending after the CI/CD
 *   poll budget (RR-6): nothing was verified, so the gate must not pass.
 * - `warn`  — no suite is configured, a run is still pending and
 *   `options.atfPending` is `"warn"`, or the run(s) settled with no red tests
 *   but some tests were skipped.
 * - `pass`  — every configured suite settled green with no red or skipped tests.
 *
 * A check must never throw: `SnAuthError`, `SnHttpError` and `SnNetworkError`
 * map to `error`. A later interruption keeps earlier suites' findings.
 */
export const atfRun: Check = {
  name: NAME,
  description: "The configured ATF test suite passes.",
  optionsSchema: o.object(ATF_RUN_OPTIONS),
  meta: {
    requires: "atfSuites",
    // Runs alone: ATF executions contend with every other read on the instance.
    serial: true,
    summary:
      "The configured ATF test suites run green — no failing or errored tests.",
    severity: "blocker",
    tables: ["sys_atf_test_suite_result", "sys_atf_test_result"],
    remediation:
      "Open the failing test results on the instance, fix the application or the test until every configured suite runs green, then re-run. Configure the suites with atfSuites or a synced state manifest.",
    verdicts: {
      pass: "Every configured suite settled green.",
      warn: 'No suite configured, some tests skipped, or a run still pending with atfPending: "warn".',
      fail: "Any test is red (the message carries the failing assertion text), a suite is still pending after the poll budget, or a suite reported success without readable proof (no result id, no test rows, trimmed rows, inconsistent result links, or a test that did not settle).",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const suiteIds = resolveSuiteIds(ctx);
    if (suiteIds.length === 0) {
      return unexamined(
        makeResult(
          "warn",
          "No ATF suite configured (set options.atfSuites or options.atfSuiteId); skipping.",
        ),
        "notConfigured",
      );
    }

    const pending: string[] = [];
    const red: RedTest[] = [];
    const unrecognised: string[] = [];
    const unrecognisedFindings: Finding[] = [];
    const unverifiedTests: UnverifiedTest[] = [];
    const unverifiedSuites: UnverifiedSuite[] = [];
    let skippedTotal = 0;
    let passedSuites = 0;
    const identities: ResultIdentities = {
      suites: new Set(),
      tests: new Set(),
    };
    const failedFindings = (): Finding[] => [
      ...red.map(redFinding),
      ...unrecognisedFindings,
      ...unverifiedTests.map(unverifiedTestFinding),
      ...unverifiedSuites.map(unverifiedSuiteFinding),
    ];
    const incompleteNote = (): string => {
      const extras: string[] = [];
      if (pending.length) {
        extras.push(`${pending.length} suite(s) still pending`);
      }
      if (skippedTotal) extras.push(`${skippedTotal} test(s) skipped`);
      return extras.length ? ` (${extras.join("; ")})` : "";
    };
    const readError = (reason: string): CheckResult => {
      const note = incompleteNote();
      const message = note ? `ATF run interrupted${note}. ${reason}` : reason;
      // Earlier findings concern results already read. Mark them explicitly so
      // per-finding reporters also keep the separate read error on the row.
      const failures = failedFindings();
      const first = failures[0];
      if (!first) return makeResult("error", message);
      return makeResult(
        "error",
        `${message} Earlier findings (${failures.length}) — ${first.message}`,
        failures.map((f): Finding => ({ ...f, status: "fail" })),
      );
    };

    try {
      for (const suiteId of suiteIds) {
        const run = await ctx.http.cicd.runTestSuite(suiteId);
        const status = asStatus(run.status);

        if (PENDING_STATUSES.has(status)) {
          pending.push(suiteId);
          continue;
        }

        const resultId = asText(run.resultId);
        const suiteFailed = FAILED_SUITE_STATUSES.has(status);
        const suiteSucceeded = SUCCESS_SUITE_STATUSES.has(status);
        if (!suiteFailed && !suiteSucceeded) {
          // Keep the terminal status even if reading the test details fails.
          unrecognised.push(`${suiteId} ("${status || "empty"}")`);
          unrecognisedFindings.push(
            rowFinding(
              NAME,
              "sys_atf_test_suite",
              { sys_id: suiteId },
              "unrecognised-status",
              "name",
              `ATF suite "${suiteId}" returned an unrecognized status "${status || "empty"}"`,
            ),
          );
        }
        const outcomes: SuiteOutcomes = {
          red: [],
          skipped: 0,
          unverified: [],
          seen: 0,
          trimmed: false,
          linkIssue: undefined,
        };
        try {
          if (resultId !== "") {
            await collectTestOutcomes(ctx, resultId, identities, outcomes);
          }
        } finally {
          skippedTotal += outcomes.skipped;
          red.push(...outcomes.red);
          unverifiedTests.push(...outcomes.unverified);
          // A terminal failure is known before the detail reads. Retain it
          // even if a read throws, unless specific red tests explain it.
          if (suiteFailed && outcomes.red.length === 0) {
            red.push({
              test: `suite ${suiteId}`,
              output: `suite run reported status "${status}"`,
              sysId: suiteId,
              suite: true,
            });
          }
        }

        if (suiteSucceeded) {
          const unproven = unverifiedSuite(suiteId, resultId, outcomes);
          if (unproven) unverifiedSuites.push(unproven);
          else if (
            outcomes.red.length === 0 &&
            outcomes.unverified.length === 0
          ) {
            passedSuites += 1;
          }
        }
      }
    } catch (err) {
      if (err instanceof SnAuthError) {
        return readError(
          `Authentication failed while running the ATF suite: ${err.message}`,
        );
      }
      if (err instanceof SnNetworkError) {
        return readError(unreachableMessage("run the ATF suite", err));
      }
      if (err instanceof SnHttpError) {
        return readError(
          `The ATF run API returned an error (HTTP ${err.status}): ${err.message}`,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return makeResult(
        "fail",
        `ATF check failed unexpectedly${incompleteNote()}: ${message}`,
      );
    }

    if (
      red.length > 0 ||
      unrecognised.length > 0 ||
      unverifiedTests.length > 0 ||
      unverifiedSuites.length > 0
    ) {
      const parts: string[] = [];
      if (red.length > 0) {
        parts.push(
          `${red.length} ATF test(s) failed: ${describeRedTests(red)}`,
        );
      }
      if (unrecognised.length > 0) {
        parts.push(
          `${unrecognised.length} suite(s) returned an unrecognized status: ${unrecognised.join(
            ", ",
          )}`,
        );
      }
      if (unverifiedTests.length > 0) {
        parts.push(
          `${unverifiedTests.length} ATF test(s) did not settle green, red or skipped: ${describeUnverifiedTests(
            unverifiedTests,
          )}`,
        );
      }
      if (unverifiedSuites.length > 0) {
        parts.push(
          `${unverifiedSuites.length} suite(s) could not be verified: ${unverifiedSuites
            .map((s) => `${s.suiteId} (${s.reason})`)
            .join("; ")}`,
        );
      }
      return makeResult(
        "fail",
        `${parts.join("; ")}${incompleteNote()}`,
        failedFindings(),
      );
    }

    if (pending.length > 0) {
      const skipNote = skippedTotal ? ` (${skippedTotal} test(s) skipped)` : "";
      const status = ctx.options?.atfPending === "warn" ? "warn" : "fail";
      return makeResult(
        status,
        `ATF run still pending for ${pending.length} of ${suiteIds.length} suite(s) after ${pollBudgetNote(ctx.http.cicd.pollBudget)}; nothing was verified — raise cicdMaxPolls or re-run once it settles.${skipNote}`,
      );
    }

    if (skippedTotal > 0) {
      return makeResult(
        "warn",
        `No ATF tests failed, but ${skippedTotal} test(s) were skipped across ${passedSuites} suite(s) — skipped tests assert nothing; review why they were skipped.`,
      );
    }

    return makeResult(
      "pass",
      `All ATF tests passed across ${passedSuites} suite(s).`,
    );
  },
};
