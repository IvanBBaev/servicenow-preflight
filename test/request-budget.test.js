// N-29: the request budget behind `run --max-requests`. Every request the
// client sends counts (pages, 429 retries, OAuth token requests), a refused
// request never reaches the transport, and the run is judged from the
// budget alone: a check that catches the refusal and returns pass still
// leaves a run that cannot pass.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CLOCK,
  createSnClient,
  REQUEST_BUDGET,
  SnBudgetError,
  SnNetworkError,
  TRANSPORT_WRAP,
} from "../build/http/client.js";
import {
  applyRequestBudget,
  BUDGET_ROW,
  RequestBudget,
} from "../build/http/budget.js";
import { evaluate, runPreflight } from "../build/index.js";

const INSTANCE = "https://dev12345.service-now.com";

function fakeClock() {
  let now = Date.parse("2026-01-01T00:00:00Z");
  return {
    now: () => now,
    sleep(ms) {
      now += ms;
      return Promise.resolve();
    },
  };
}

/** A transport that answers with `respond(url, n)` and counts its calls. */
function transport(respond) {
  const seen = [];
  const fn = async (url, init) => {
    seen.push({ url, method: init.method });
    const {
      status = 200,
      body = { result: [] },
      headers = {},
    } = respond(url, seen.length) ?? {};
    return {
      status,
      statusText: "",
      headers: { "content-type": "application/json", ...headers },
      text: async () => JSON.stringify(body),
    };
  };
  return { fn, seen };
}

function client(budget, respond, extra = {}) {
  const t = transport(respond);
  const http = createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "basic", user: "ci.user", pass: "secret" },
    [TRANSPORT_WRAP]: () => t.fn,
    [CLOCK]: fakeClock(),
    [REQUEST_BUDGET]: budget,
    ...extra,
  });
  return { http, seen: t.seen };
}

test("RequestBudget counts up to its limit, then refuses and stays spent", () => {
  let spentCalls = 0;
  const budget = new RequestBudget(2, () => {
    spentCalls += 1;
  });
  budget.take();
  budget.take();
  assert.equal(budget.used, 2);
  assert.equal(budget.spent, false);
  assert.throws(() => budget.take(), SnBudgetError);
  assert.throws(() => budget.take(), SnBudgetError);
  assert.equal(budget.used, 2);
  assert.equal(budget.refused, 2);
  assert.equal(budget.spent, true);
  assert.equal(spentCalls, 1, "onSpent runs once");
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => new RequestBudget(bad), RangeError);
  }
});

test("a refused request never reaches the transport and keeps its own error", async () => {
  const budget = new RequestBudget(1);
  const { http, seen } = client(budget, () => ({ body: { result: [] } }));
  await http.table("sys_user").query({ sysparm_limit: "1" });
  await assert.rejects(
    http.table("sys_user").query({ sysparm_limit: "1" }),
    (err) => {
      assert.ok(err instanceof SnBudgetError);
      // Still a network error, so every check fails closed on it.
      assert.ok(err instanceof SnNetworkError);
      assert.match(err.message, /--max-requests 1/);
      assert.doesNotMatch(err.message, /dev12345|https?:/);
      return true;
    },
  );
  assert.equal(seen.length, 1);
  assert.equal(budget.spent, true);
});

test("every page of a paginated read counts", async () => {
  const budget = new RequestBudget(2);
  // A full first page (1000 rows) makes the client ask for the next one.
  const page = Array.from({ length: 1000 }, (_, i) => ({
    sys_id: i.toString(16).padStart(32, "0"),
  }));
  const { http, seen } = client(budget, (url, n) => ({
    body: { result: n <= 3 ? page : [] },
    headers: { "x-total-count": "5000" },
  }));
  await assert.rejects(http.table("sys_metadata").query({}), SnBudgetError);
  assert.equal(seen.length, 2);
  assert.equal(budget.used, 2);
  assert.equal(budget.refused, 1);
});

test("a 429 retry counts as a request", async () => {
  const budget = new RequestBudget(2);
  const { http, seen } = client(budget, () => ({
    status: 429,
    body: { error: { message: "slow down" } },
    headers: { "retry-after": "1" },
  }));
  await assert.rejects(http.table("sys_user").query({}), SnBudgetError);
  // The first try and one retry; the second retry was refused.
  assert.equal(seen.length, 2);
  assert.equal(budget.refused, 1);
});

test("an OAuth token request counts as a request", async () => {
  const budget = new RequestBudget(1);
  const t = transport((url) =>
    url.includes("oauth_token")
      ? { body: { access_token: "tok", expires_in: 1800 } }
      : { body: { result: [] } },
  );
  const http = createSnClient({
    instanceUrl: INSTANCE,
    auth: {
      kind: "oauth-client",
      clientId: "id",
      clientSecret: "shh",
    },
    [TRANSPORT_WRAP]: () => t.fn,
    [CLOCK]: fakeClock(),
    [REQUEST_BUDGET]: budget,
  });
  await assert.rejects(http.table("sys_user").query({}), (err) => {
    assert.ok(err instanceof SnBudgetError, String(err));
    assert.doesNotMatch(err.message, /token endpoint|shh/);
    return true;
  });
  assert.equal(t.seen.length, 1);
  assert.match(t.seen[0].url, /oauth_token/);
});

test("a check that swallows the refusal and passes still leaves a run that cannot pass", async () => {
  const budget = new RequestBudget(1);
  const { http } = client(budget, () => ({ body: { result: [] } }));
  const swallowing = {
    name: "swallowing-check",
    description: "Reads twice and turns any read failure into a pass.",
    async run(ctx) {
      try {
        await ctx.http.table("sys_user").query({ sysparm_limit: "1" });
        await ctx.http.table("sys_user_role").query({ sysparm_limit: "1" });
      } catch {
        return { name: "swallowing-check", status: "pass", message: "fine" };
      }
      return { name: "swallowing-check", status: "pass", message: "fine" };
    },
  };
  const raw = await runPreflight({ instanceUrl: INSTANCE, http }, [swallowing]);
  // The rows alone look green: that is the case the budget must catch.
  assert.equal(raw.ok, true);
  assert.equal(budget.spent, true);

  const gated = applyRequestBudget(raw, budget);
  assert.equal(gated.ok, false);
  assert.equal(gated.partial, true);
  assert.deepEqual(gated.partialReasons, ["max-requests"]);
  const row = gated.results.find((r) => r.name === BUDGET_ROW);
  assert.equal(row.status, "error");
  assert.equal(row.kind, "runner");
  assert.match(row.message, /--max-requests 1/);
  assert.match(row.message, /sent 1 requests, 1 more request was refused/);

  // No severity policy or baseline can accept the runner row.
  const verdict = evaluate(gated, {
    policy: { "swallowing-check": "warn" },
    baseline: {
      version: 1,
      generatedAt: "2026-01-01T00:00:00.000Z",
      entries: [
        {
          check: BUDGET_ROW,
          status: "fail",
          message: row.message,
          reason: "accept everything",
        },
      ],
    },
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.report.partial, true);

  // A budget that was never spent changes nothing.
  const fresh = new RequestBudget(5);
  assert.equal(applyRequestBudget(raw, fresh), raw);
  assert.equal(applyRequestBudget(raw, undefined), raw);
});
