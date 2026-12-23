/**
 * The request budget of one run (N-29, `run --max-requests <n>`). The client
 * counts every request it sends against it (see `REQUEST_BUDGET` in
 * `./client.js`): each page of a paginated read, each 429 retry, each OAuth
 * token request and each CI/CD poll. Reads answered from the run's read
 * cache send nothing and count nothing.
 *
 * Fail closed: once a request is refused the budget stays `spent`, and the
 * CLI marks the run partial and exits `3` from that flag alone, never from
 * the rows the checks returned — a check may catch the refusal and still
 * return `pass` or `warn`.
 */
import { withPartial } from "../report/partial.js";
import { summarizeResults } from "../summary.js";
import type { CheckResult, PreflightReport } from "../types.js";
import { SnBudgetError, type RequestCounter } from "./client.js";

/** The largest `--max-requests` accepted. */
export const MAX_REQUEST_BUDGET = 1_000_000;

/** A request budget: at most `limit` requests, then every one is refused. */
export class RequestBudget implements RequestCounter {
  /** The most requests the run may send. */
  readonly limit: number;
  /** Requests sent so far (never above `limit`). */
  used = 0;
  /** Requests refused because the budget was spent. */
  refused = 0;
  readonly #onSpent: (() => void) | undefined;

  /**
   * `onSpent` runs once, on the first refused request (the CLI aborts the
   * run there, so the checks still waiting do not start).
   */
  constructor(limit: number, onSpent?: () => void) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError(
        `RequestBudget: limit must be a whole number of at least 1 (got ${String(limit)}).`,
      );
    }
    this.limit = limit;
    this.#onSpent = onSpent;
  }

  /** `true` once a request was refused. */
  get spent(): boolean {
    return this.refused > 0;
  }

  take(): void {
    if (this.used < this.limit) {
      this.used += 1;
      return;
    }
    this.refused += 1;
    if (this.refused === 1) this.#onSpent?.();
    throw new SnBudgetError(
      `Request refused: the run's request budget (--max-requests ${String(this.limit)}) is spent.`,
    );
  }
}

/** The name of the runner row a run with a spent budget gets. */
export const BUDGET_ROW = "preflight:max-requests";

/**
 * The runner row of a run whose budget was spent: `error`, so no baseline or
 * severity policy can accept it and the run never passes.
 */
export function budgetRow(budget: RequestBudget): CheckResult {
  const refused = `${String(budget.refused)} more request${budget.refused === 1 ? " was" : "s were"} refused`;
  return {
    name: BUDGET_ROW,
    status: "error",
    kind: "runner",
    message: `The request budget (--max-requests ${String(budget.limit)}) was spent: the run sent ${String(budget.used)} requests, ${refused} and the run stopped. A check that had not finished verified nothing, and a pass or warning from a check that met a refused request is not trusted. Raise --max-requests or narrow the run (--only, --skip).`,
  };
}

/**
 * `raw` as the gate must see it after a run against `budget`: unchanged
 * while the budget was never spent; otherwise with {@link budgetRow} added
 * and marked partial (`"max-requests"`). Decided from the budget alone,
 * never from the rows, because a check may catch a refused request and still
 * return `pass` or `warn`. Coverage and seal are not carried: set them after.
 */
export function applyRequestBudget(
  raw: PreflightReport,
  budget: RequestBudget | undefined,
): PreflightReport {
  if (budget?.spent !== true) return raw;
  return withPartial(summarizeResults([...raw.results, budgetRow(budget)]), [
    "max-requests",
  ]);
}
