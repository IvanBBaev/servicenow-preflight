import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";

import {
  CLOCK,
  createSnClient,
  SnError,
  SnAuthError,
  SnNetworkError,
  SnHttpError,
  SnResponseError,
  SnTruncationError,
  withSignal,
} from "../../build/http/client.js";
import { createFakeSnClient } from "../../build/http/fake.js";

const INSTANCE = "https://dev12345.service-now.com";
const AUTH = { kind: "basic", user: "admin", pass: "secret" };

// SR-5: the client honours proxy environment variables per request. These
// tests exercise the direct fetch transport, so scrub any proxy variables the
// host machine may carry (node --test runs each file in its own process, so
// this cannot leak into other suites).
for (const name of [
  "SNPF_PROXY",
  "SNPF_NO_PROXY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
]) {
  delete process.env[name];
}

const realFetch = globalThis.fetch;

/** Set per test: (url, init) => fake Response, or throw to simulate a fetch reject. */
let handler;
/** Every (url, init) pair the client passed to fetch, in order. */
let calls;

/**
 * Build a minimal Response-like object the client consumes. `headers` is a plain
 * record (returned as-is; the transport lower-cases keys). `text`, when given,
 * overrides the body serialisation so a test can hand back a non-JSON payload.
 */
function fakeResponse({
  status = 200,
  body = undefined,
  statusText = "",
  headers = undefined,
  text = undefined,
}) {
  const payload =
    text !== undefined ? text : body === undefined ? "" : JSON.stringify(body);
  return { status, statusText, headers, text: () => Promise.resolve(payload) };
}

beforeEach(() => {
  handler = null;
  calls = [];
  globalThis.fetch = (url, init) => {
    calls.push({ url: String(url), init });
    try {
      return Promise.resolve(handler(String(url), init));
    } catch (err) {
      // A synchronous throw stands in for a rejected fetch (network failure).
      return Promise.reject(err);
    }
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * E-1: a virtual clock for the client's waits. `sleep` records the requested
 * duration; with `hang` it settles only through its signal (so an abort is the
 * one way out), otherwise it advances virtual time and resolves at once.
 */
function fakeClock({ hang = false } = {}) {
  const sleeps = [];
  let now = Date.parse("2026-01-01T00:00:00Z");
  return {
    sleeps,
    now: () => now,
    sleep(ms, signal) {
      sleeps.push(ms);
      if (!hang) {
        now += ms;
        return Promise.resolve();
      }
      return new Promise((_, reject) => {
        const onAbort = () => reject(new Error("aborted"));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

function client(extra = {}) {
  return createSnClient({
    instanceUrl: INSTANCE,
    auth: AUTH,
    // Poll with no real delay so CI/CD tests run instantly.
    cicdPollIntervalMs: 0,
    ...extra,
  });
}

/** `n` zero-padded sys_ids, so lexical order is numeric order. */
function idsOf(n, prefix = "r") {
  return Array.from(
    { length: n },
    (_, i) => `${prefix}${String(i).padStart(5, "0")}`,
  );
}

/**
 * A ServiceNow-like Table API stand-in. It honours a `sys_id>X` keyset
 * condition in sysparm_query, cuts the [offset, offset+limit) window from the
 * matching ids and only then drops ACL-denied rows (RR-1: the count is
 * pre-trim). `ids` may be a function of the request number, so a test can
 * change the set mid-walk. `count(n, request)` returns the X-Total-Count
 * header (undefined omits it).
 */
function tableApi(
  ids,
  {
    denied = () => false,
    count = (n) => String(n),
    row = (id) => ({ sys_id: id }),
  } = {},
) {
  let request = 0;
  return (url) => {
    const params = new URL(url).searchParams;
    const query = params.get("sysparm_query") ?? "";
    const cursor = /(?:^|\^)sys_id>([^^]+)/.exec(query)?.[1];
    const all = typeof ids === "function" ? ids(request) : ids;
    const sorted = [...all].sort();
    const matching =
      cursor === undefined ? sorted : sorted.filter((id) => id > cursor);
    const offset = Number(params.get("sysparm_offset") ?? 0);
    const limit = Number(params.get("sysparm_limit"));
    const result = [];
    for (let i = offset; i < Math.min(offset + limit, matching.length); i++) {
      const id = matching[i];
      if (!denied(sorted.indexOf(id), id)) result.push(row(id));
    }
    const header = count(matching.length, request);
    request++;
    return fakeResponse({
      body: { result },
      headers: header === undefined ? undefined : { "X-Total-Count": header },
    });
  };
}

function offsetsOf(list) {
  return list.map((c) =>
    Number(new URL(c.url).searchParams.get("sysparm_offset")),
  );
}

/** The keyset cursor (`sys_id>X`) of each request, or null on the first window. */
function cursorsOf(list) {
  return list.map((c) => {
    const q = new URL(c.url).searchParams.get("sysparm_query") ?? "";
    return /(?:^|\^)sys_id>([^^]+)/.exec(q)?.[1] ?? null;
  });
}

test("table().get returns the record on a 200 with a result object", async () => {
  handler = () =>
    fakeResponse({ body: { result: { sys_id: "abc", name: "Set" } } });
  const rec = await client().table("sys_update_set").get("abc");
  assert.deepEqual(rec, { sys_id: "abc", name: "Set" });
});

test("table().get returns null on a 404", async () => {
  handler = () => fakeResponse({ status: 404, body: { error: {} } });
  const rec = await client().table("sys_update_set").get("missing");
  assert.equal(rec, null);
});

// --- RR-38: a 2xx single-record body without an object result is not "missing"

/** Assert `fn` rejects with the RR-38 missing/non-object record error. */
async function rejectsNoRecord(fn, shape) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof SnResponseError, String(err));
    assert.equal(err.status, 200);
    assert.match(err.message, /"incident"/);
    assert.match(err.message, shape);
    assert.match(err.message, /refusing to read it as a missing record/);
    return true;
  });
}

test("RR-38: table().get rejects an array result instead of returning null", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  await rejectsNoRecord(
    () => client().table("incident").get("x"),
    /non-object result \(array\)/,
  );
});

test("RR-38: table().get rejects a 200 JSON body without result", async () => {
  // A gateway answering with its own JSON error page under status 200.
  handler = () =>
    fakeResponse({ body: { error: "upstream unavailable", status: "down" } });
  await rejectsNoRecord(
    () => client().table("incident").get("x"),
    /has no result object/,
  );
});

test("RR-38: table().get rejects a null or scalar result", async () => {
  handler = () => fakeResponse({ body: { result: null } });
  await rejectsNoRecord(
    () => client().table("incident").get("x"),
    /non-object result \(null\)/,
  );
  handler = () => fakeResponse({ body: { result: "ok" } });
  await rejectsNoRecord(
    () => client().table("incident").get("x"),
    /non-object result \(string\)/,
  );
});

test("RR-38: table().get rejects an empty 200 body", async () => {
  handler = () => fakeResponse({ status: 200 });
  await assert.rejects(
    () => client().table("incident").get("x"),
    (err) => {
      assert.ok(err instanceof SnResponseError, String(err));
      assert.match(err.message, /has no result object/);
      assert.equal(err.bodySnippet, "");
      assert.doesNotMatch(err.message, /Body began/);
      return true;
    },
  );
});

test("RR-38: the fake client's get fails closed the same way", async () => {
  const http = createFakeSnClient({
    dictionary: { tables: {}, unchecked: ["*"] },
    tables: { incident: [{ sys_id: "a1", number: "INC1" }] },
    fail: { table: { incident: { response: true } } },
  });
  await assert.rejects(
    () => http.table("incident").get("a1"),
    (err) => err instanceof SnResponseError,
  );
  const ok = createFakeSnClient({
    dictionary: { tables: {}, unchecked: ["*"] },
    tables: { incident: [{ sys_id: "a1", number: "INC1" }] },
  });
  assert.equal(await ok.table("incident").get("missing"), null);
  assert.equal((await ok.table("incident").get("a1"))?.number, "INC1");
});

test("table().get throws SnHttpError on a non-2xx (non-404) status", async () => {
  handler = () =>
    fakeResponse({ status: 500, body: { error: { message: "boom" } } });
  await assert.rejects(
    () => client().table("incident").get("x"),
    (err) => {
      assert.ok(err instanceof SnHttpError);
      assert.equal(err.status, 500);
      return true;
    },
  );
});

test("table().query honours a caller-supplied sysparm_limit as a single page", async () => {
  handler = () => fakeResponse({ body: { result: [{ sys_id: "1" }] } });
  const rows = await client()
    .table("sys_user_role")
    .query({ sysparm_limit: "10", sysparm_fields: "sys_id" });
  assert.equal(rows.length, 1);
  // Exactly one request — no pagination when the caller bounds the set.
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sysparm_limit=10/);
});

test("table().query auto-paginates along a sys_id keyset until a short page ends the run", async () => {
  handler = tableApi(idsOf(1001), { count: () => undefined });
  const rows = await client().table("sys_user_role").query();
  // 1000 (full) + 1 (short) rows, fetched across two pages.
  assert.equal(rows.length, 1001);
  assert.equal(calls.length, 2);
  // RR-55: the second window starts after the last id, not at an offset.
  assert.deepEqual(cursorsOf(calls), [null, "r00999"]);
  assert.deepEqual(offsetsOf(calls), [0, 0]);
});

// --- CC-10: the sysparm_limit / sysparm_offset contract ---------------------

test("table().query treats an empty-string sysparm_limit as absent and auto-paginates", async () => {
  handler = tableApi(idsOf(1001), { count: () => undefined });
  const rows = await client()
    .table("sys_user_role")
    .query({ sysparm_limit: "" });
  // "" did not pin a single page — the client paged to the natural end.
  assert.equal(rows.length, 1001);
  assert.equal(calls.length, 2);
});

test("table().query rejects a sysparm_offset supplied without a sysparm_limit", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  await assert.rejects(
    () => client().table("incident").query({ sysparm_offset: "100" }),
    (err) => {
      assert.ok(err instanceof SnError);
      assert.match(err.message, /sysparm_offset/);
      assert.match(err.message, /sysparm_limit/);
      return true;
    },
  );
  // Rejected before any request went out — no ambiguous window was fetched.
  assert.equal(calls.length, 0);
});

test("table().query honours an explicit sysparm_offset alongside a sysparm_limit", async () => {
  handler = () => fakeResponse({ body: { result: [{ sys_id: "x" }] } });
  await client()
    .table("incident")
    .query({ sysparm_limit: "10", sysparm_offset: "40" });
  // A single bounded page that preserves the caller's offset.
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /sysparm_offset=40\b/);
  assert.match(calls[0].url, /sysparm_limit=10\b/);
});

// --- CC-33: a stable ORDERBY keyed on sys_id while auto-paginating ----------

test("auto-pagination pins ORDERBYsys_id when the query carries no ordering", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  await client().table("sys_user_role").query({ sysparm_query: "active=true" });
  const q = new URL(calls[0].url).searchParams.get("sysparm_query");
  assert.equal(q, "active=true^ORDERBYsys_id");
});

test("auto-pagination sets ORDERBYsys_id even with no query at all", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  await client().table("sys_user_role").query();
  const q = new URL(calls[0].url).searchParams.get("sysparm_query");
  assert.equal(q, "ORDERBYsys_id");
});

test("auto-pagination keeps a caller's ORDERBY and adds a sys_id tiebreak (RR-55, HTTP-15)", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  await client()
    .table("sys_user_role")
    .query({ sysparm_query: "active=true^ORDERBYDESCsys_created_on" });
  const q = new URL(calls[0].url).searchParams.get("sysparm_query");
  assert.equal(q, "active=true^ORDERBYDESCsys_created_on^ORDERBYsys_id");
});

test("auto-pagination adds no tiebreak when sys_id already is an order key (RR-55)", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  for (const query of [
    "ORDERBYDESCsys_id",
    "active=true^ORDERBYname^ORDERBYsys_id",
  ]) {
    calls.length = 0;
    await client().table("sys_user_role").query({ sysparm_query: query });
    const q = new URL(calls[0].url).searchParams.get("sysparm_query");
    assert.equal(q, query);
  }
});

// --- CC-9: fail closed at the row cap instead of silently truncating --------

test("auto-pagination throws SnTruncationError at the row cap rather than truncating", async () => {
  // Every page is full, so the run never reaches a natural (short-page) end.
  handler = tableApi(idsOf(5000), { count: () => undefined });
  await assert.rejects(
    () => client({ maxRows: 1500 }).table("sys_user_role").query(),
    (err) => {
      assert.ok(err instanceof SnTruncationError);
      assert.equal(err.cap, 1500);
      assert.match(err.message, /cap/i);
      return true;
    },
  );
  // Two full pages (2000 rows) crossed the 1500 cap before the throw.
  assert.equal(calls.length, 2);
});

test("auto-pagination does NOT throw when a full final page reaches X-Total-Count at the cap", async () => {
  // A result set whose size is an exact multiple of the page size AND equals
  // maxRows (here 2000 = 2×1000) would trip the cap on the last full page. The
  // pre-trim X-Total-Count says the set is exhausted, so it must resolve, not
  // throw a false truncation error.
  handler = tableApi(idsOf(2000));
  const rows = await client({ maxRows: 2000 }).table("sys_user_role").query();
  assert.equal(rows.length, 2000);
  // Exactly two pages; the X-Total-Count break fired before the cap throw.
  assert.equal(calls.length, 2);
});

test("request() resolves with status and body for any status (no throw)", async () => {
  handler = () =>
    fakeResponse({ status: 500, body: { error: { message: "x" } } });
  const res = await client().request("GET", "/api/now/table/incident");
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: { message: "x" } });
});

test("a 401 raises SnAuthError carrying the status", async () => {
  handler = () =>
    fakeResponse({ status: 401, body: { error: { message: "bad creds" } } });
  await assert.rejects(
    () => client().request("GET", "/api/now/table/incident"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.equal(err.status, 401);
      // F-X-10: a basic-auth 401 names the likely causes.
      assert.match(err.diagnosis[0], /Wrong user name or password/);
      assert.ok(err.diagnosis.some((d) => /restrict basic auth/.test(d)));
      return true;
    },
  );
});

test("a 403 names the table the account cannot read", async () => {
  handler = () =>
    fakeResponse({ status: 403, body: { error: { message: "denied" } } });
  await assert.rejects(
    () => client().request("GET", "/api/now/table/incident"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.deepEqual(err.diagnosis, [
        "The account authenticates but lacks read access to incident (ACL or role).",
      ]);
      return true;
    },
  );
});

test("a fetch rejection surfaces as SnNetworkError", async () => {
  handler = () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    () => client().request("GET", "/api/now/table/incident"),
    (err) => {
      assert.ok(err instanceof SnNetworkError);
      return true;
    },
  );
});

test("a timeout is reported as SnNetworkError mentioning the timeout", async () => {
  handler = () => {
    const err = new Error("timed out");
    err.name = "TimeoutError";
    throw err;
  };
  await assert.rejects(
    () => client({ timeoutMs: 5 }).request("GET", "/api/now/table/x"),
    (err) => {
      assert.ok(err instanceof SnNetworkError);
      assert.match(err.message, /timed out/i);
      return true;
    },
  );
});

test("cicd.runTestSuite polls the progress link until the run settles", async () => {
  handler = (url, init) => {
    if (init.method === "POST") {
      // Kickoff: still running, hand back a progress link to follow.
      return fakeResponse({
        body: {
          result: {
            status: 1,
            links: { progress: { id: "p1", url: "/api/sn_cicd/progress/p1" } },
          },
        },
      });
    }
    // Progress poll: now successful, with the results link resolved.
    return fakeResponse({
      body: { result: { status: 2, links: { results: { id: "res-1" } } } },
    });
  };
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "success");
  assert.equal(out.resultId, "res-1");
});

test("cicd.runTestSuite settles immediately when the kickoff is already terminal", async () => {
  handler = () =>
    fakeResponse({
      body: { result: { status: 2, links: { results: { id: "r0" } } } },
    });
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "success");
  assert.equal(out.resultId, "r0");
  // No progress GET needed — the single call is the POST kickoff.
  assert.equal(calls.length, 1);
});

test("cicd.runTestSuite gives up as non-terminal after exhausting its polls", async () => {
  handler = () =>
    fakeResponse({
      body: {
        result: {
          status: 1,
          links: { progress: { id: "p1", url: "/api/sn_cicd/progress/p1" } },
        },
      },
    });
  const out = await client({ cicdMaxPolls: 2 }).cicd.runTestSuite("suite-1");
  assert.equal(out.status, "running");
  assert.equal(out.resultId, undefined);
});

test("cicd status maps a status_label string when no numeric code is present", async () => {
  handler = (url, init) => {
    if (init.method === "POST") {
      return fakeResponse({
        body: { result: { status_label: "Success", links: {} } },
      });
    }
    return fakeResponse({ body: { result: {} } });
  };
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "success");
});

test("cicd status falls back to 'unknown' for an unmapped numeric code", async () => {
  // A numeric status code the client does not recognise must fail closed as
  // "unknown", never as a fabricated pass. With no progress link the run
  // settles immediately on that unknown status.
  handler = () =>
    fakeResponse({ body: { result: { status: 9999, links: {} } } });
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "unknown");
});

test("cicd status falls back to 'unknown' for a payload with no status field", async () => {
  // Neither `status` nor `status_label` present: the fail-closed default is
  // "unknown" so a malformed CI/CD body can never be read as a terminal pass.
  handler = () => fakeResponse({ body: { result: { links: {} } } });
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "unknown");
});

test("oauth auth sends a Bearer Authorization header", async () => {
  handler = () => fakeResponse({ body: { result: { sys_id: "z" } } });
  await createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "oauth", token: "tok123" },
  })
    .table("incident")
    .get("z");
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok123");
});

test("apikey auth sends x-sn-apikey and no Authorization header", async () => {
  handler = () => fakeResponse({ body: { result: { sys_id: "z" } } });
  await createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "apikey", apiKey: "KEY123" },
  })
    .table("incident")
    .get("z");
  assert.equal(calls[0].init.headers["x-sn-apikey"], "KEY123");
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

/** True for a request to the OAuth token endpoint (as opposed to a REST call). */
function isTokenPost(url) {
  return url.endsWith("/oauth_token.do");
}

/** A handler that mints `accessToken` at the token endpoint and echoes a record elsewhere. */
function grantHandler(accessToken, opts = {}) {
  return (url) =>
    isTokenPost(url)
      ? fakeResponse({ body: { access_token: accessToken, ...opts } })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
}

test("oauth-password grant acquires a token, then calls with the Bearer", async () => {
  handler = grantHandler("acc-pw", { expires_in: 1800 });
  await createSnClient({
    instanceUrl: INSTANCE,
    auth: {
      kind: "oauth-password",
      clientId: "cid",
      clientSecret: "csec",
      user: "u",
      pass: "p",
    },
  })
    .table("incident")
    .get("z");

  // First call is the token POST (form-encoded, no Authorization header).
  const tokenCall = calls[0];
  assert.match(tokenCall.url, /\/oauth_token\.do$/);
  assert.equal(tokenCall.init.method, "POST");
  assert.equal(
    tokenCall.init.headers["Content-Type"],
    "application/x-www-form-urlencoded",
  );
  assert.equal(tokenCall.init.headers.Authorization, undefined);
  const body = new URLSearchParams(tokenCall.init.body);
  assert.equal(body.get("grant_type"), "password");
  assert.equal(body.get("client_id"), "cid");
  assert.equal(body.get("client_secret"), "csec");
  assert.equal(body.get("username"), "u");
  assert.equal(body.get("password"), "p");
  // The REST call then carries the acquired bearer.
  assert.equal(calls[1].init.headers.Authorization, "Bearer acc-pw");
});

test("oauth-client grant posts client_credentials", async () => {
  handler = grantHandler("acc-cc");
  await createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
  })
    .table("incident")
    .get("z");
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("grant_type"), "client_credentials");
  assert.equal(body.get("client_id"), "cid");
  assert.equal(calls[1].init.headers.Authorization, "Bearer acc-cc");
});

test("oauth-refresh grant posts refresh_token", async () => {
  handler = grantHandler("acc-rt");
  await createSnClient({
    instanceUrl: INSTANCE,
    auth: {
      kind: "oauth-refresh",
      clientId: "cid",
      clientSecret: "csec",
      refreshToken: "rt",
    },
  })
    .table("incident")
    .get("z");
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("refresh_token"), "rt");
  assert.equal(calls[1].init.headers.Authorization, "Bearer acc-rt");
});

test("a grant flow honours a tokenUrl override", async () => {
  handler = (url) =>
    url === "https://auth.example.com/token"
      ? fakeResponse({ body: { access_token: "acc-ov" } })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
  await createSnClient({
    instanceUrl: INSTANCE,
    auth: {
      kind: "oauth-client",
      clientId: "cid",
      clientSecret: "csec",
      tokenUrl: "https://auth.example.com/token",
    },
  })
    .table("incident")
    .get("z");
  assert.equal(calls[0].url, "https://auth.example.com/token");
  assert.equal(calls[1].init.headers.Authorization, "Bearer acc-ov");
});

test("a plain-http tokenUrl override is refused before any secret is sent", async () => {
  // The grant POSTs client_secret (and, for the password grant, the user's
  // password) in the body — a downgrade to http would put both on the wire.
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: {
          kind: "oauth-client",
          clientId: "cid",
          clientSecret: "csec",
          tokenUrl: "http://auth.example.com/token",
        },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnError);
      assert.match(err.message, /must not.*unencrypted|https/is);
      return true;
    },
  );
  // Nothing left the process: the refusal precedes the token request.
  assert.equal(calls.length, 0);
});

test("a tokenUrl error never echoes the userinfo password", async () => {
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: {
          kind: "oauth-client",
          clientId: "cid",
          clientSecret: "csec",
          tokenUrl: "http://tokenuser:hunter2@auth.example.com/token",
        },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(!err.message.includes("hunter2"));
      assert.ok(!err.message.includes("tokenuser"));
      assert.match(err.message, /auth\.example\.com/);
      return true;
    },
  );
});

test("an instanceUrl carrying userinfo is refused, redacted", () => {
  assert.throws(
    () =>
      createSnClient({
        instanceUrl: "https://admin:hunter2@dev12345.service-now.com",
        auth: AUTH,
      }),
    (err) => {
      assert.ok(err instanceof SnError);
      // URL.origin would drop these credentials silently.
      assert.match(err.message, /userinfo/);
      assert.ok(!err.message.includes("hunter2"));
      return true;
    },
  );
});

test("the instanceUrl path guard redacts the userinfo it echoes", () => {
  assert.throws(
    () =>
      createSnClient({
        instanceUrl:
          "https://admin:hunter2@dev12345.service-now.com/servicenow",
        auth: AUTH,
      }),
    (err) => {
      assert.match(err.message, /path\/query\/fragment/);
      assert.ok(!err.message.includes("hunter2"));
      return true;
    },
  );
});

test("an acquired OAuth token is cached across requests", async () => {
  handler = grantHandler("acc-cache", { expires_in: 1800 });
  const c = createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
  });
  await c.table("incident").get("a");
  await c.table("incident").get("b");
  // A single token POST served both REST calls.
  assert.equal(calls.filter((x) => isTokenPost(x.url)).length, 1);
});

test("a 401 on a grant flow re-acquires the token and retries once", async () => {
  let apiHits = 0;
  handler = (url) => {
    if (isTokenPost(url)) {
      return fakeResponse({ body: { access_token: "acc-refresh" } });
    }
    apiHits++;
    // First REST hit is a 401 (stale token); the retry succeeds.
    return apiHits === 1
      ? fakeResponse({ status: 401, body: { error: { message: "expired" } } })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
  };
  const rec = await createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
  })
    .table("incident")
    .get("z");
  assert.deepEqual(rec, { sys_id: "z" });
  // Two token POSTs (initial + re-acquire) and two REST calls (401 + retry).
  assert.equal(calls.filter((x) => isTokenPost(x.url)).length, 2);
  assert.equal(apiHits, 2);
});

test("a grant flow surfaces a token-endpoint 401 as SnAuthError", async () => {
  handler = (url) =>
    isTokenPost(url)
      ? fakeResponse({
          status: 401,
          body: { error: { message: "invalid_client" } },
        })
      : fakeResponse({ body: { result: {} } });
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: { kind: "oauth-client", clientId: "cid", clientSecret: "bad" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.equal(err.status, 401);
      assert.match(err.diagnosis[0], /OAuth application registry/);
      assert.ok(!err.diagnosis.join(" ").includes("bad"));
      return true;
    },
  );
});

test("oauth-jwt grant posts a signed RS256 assertion", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });

  let assertion;
  handler = (url, init) => {
    if (isTokenPost(url)) {
      assertion = new URLSearchParams(init.body).get("assertion");
      return fakeResponse({ body: { access_token: "acc-jwt" } });
    }
    return fakeResponse({ body: { result: { sys_id: "z" } } });
  };

  await createSnClient({
    instanceUrl: INSTANCE,
    auth: {
      kind: "oauth-jwt",
      clientId: "cid",
      privateKey: privatePem,
      keyId: "k1",
      subject: "svc-user",
      audience: "https://aud.example.com",
    },
  })
    .table("incident")
    .get("z");

  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(
    body.get("grant_type"),
    "urn:ietf:params:oauth:grant-type:jwt-bearer",
  );
  assert.equal(body.get("client_id"), "cid");

  // The assertion is a 3-part JWT; decode header + claims and verify the sig.
  const parts = assertion.split(".");
  assert.equal(parts.length, 3);
  const decode = (s) =>
    JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  const header = decode(parts[0]);
  const claims = decode(parts[1]);
  assert.equal(header.alg, "RS256");
  assert.equal(header.typ, "JWT");
  assert.equal(header.kid, "k1");
  assert.equal(claims.iss, "cid"); // default issuer = clientId
  assert.equal(claims.sub, "svc-user");
  assert.equal(claims.aud, "https://aud.example.com");
  assert.equal(typeof claims.exp, "number");
  assert.ok(claims.exp > claims.iat);

  const signingInput = `${parts[0]}.${parts[1]}`;
  const signature = Buffer.from(parts[2], "base64url");
  const verified = createVerify("RSA-SHA256")
    .update(signingInput)
    .end()
    .verify(publicKey, signature);
  assert.ok(verified, "the assertion signature must verify against the key");

  assert.equal(calls[1].init.headers.Authorization, "Bearer acc-jwt");
});

test("oauth-jwt uses a pre-signed assertion verbatim when supplied", async () => {
  handler = grantHandler("acc-presigned");
  await createSnClient({
    instanceUrl: INSTANCE,
    auth: {
      kind: "oauth-jwt",
      clientId: "cid",
      assertion: "pre.signed.jwt",
    },
  })
    .table("incident")
    .get("z");
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("assertion"), "pre.signed.jwt");
});

test("oauth-jwt without a private key or assertion throws SnAuthError", async () => {
  handler = grantHandler("unused");
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: { kind: "oauth-jwt", clientId: "cid" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.match(err.message, /assertion or a private key/i);
      return true;
    },
  );
});

test("oauth-jwt signs minimal claims and posts the client_secret when set", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });

  handler = grantHandler("acc-min");
  await createSnClient({
    instanceUrl: INSTANCE,
    // No keyId / subject / audience: exercise the claim/header default branches.
    auth: {
      kind: "oauth-jwt",
      clientId: "cid",
      clientSecret: "csec",
      privateKey: privatePem,
      issuer: "custom-iss",
    },
  })
    .table("incident")
    .get("z");

  const body = new URLSearchParams(calls[0].init.body);
  // clientSecret present → it rides in the token body.
  assert.equal(body.get("client_secret"), "csec");
  const assertion = body.get("assertion");
  const decode = (s) =>
    JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  const [rawHeader, rawClaims] = assertion.split(".");
  const header = decode(rawHeader);
  const claims = decode(rawClaims);
  // No keyId supplied → no `kid` header.
  assert.equal(header.kid, undefined);
  // Explicit issuer wins; no subject claim; audience defaults to the token URL.
  assert.equal(claims.iss, "custom-iss");
  assert.equal(claims.sub, undefined);
  assert.equal(claims.aud, `${INSTANCE}/oauth_token.do`);
});

test("a token endpoint that omits access_token surfaces as SnAuthError", async () => {
  // A 2xx token response with a non-JSON body (no access_token to parse).
  handler = (url) =>
    isTokenPost(url)
      ? { status: 200, statusText: "OK", text: () => Promise.resolve("nope") }
      : fakeResponse({ body: { result: {} } });
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.match(err.message, /did not return an access_token/i);
      return true;
    },
  );
});

test("a token endpoint honours a string expires_in and caches accordingly", async () => {
  handler = grantHandler("acc-str", { expires_in: "3600" });
  const c = createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
  });
  await c.table("incident").get("a");
  await c.table("incident").get("b");
  // A parseable (>0) string TTL still caches: a single token POST serves both.
  assert.equal(calls.filter((x) => isTokenPost(x.url)).length, 1);
  assert.equal(calls[1].init.headers.Authorization, "Bearer acc-str");
});

test("a token endpoint error with no detail body still surfaces as SnAuthError", async () => {
  // 400 with an empty body and no statusText: the generic message path.
  handler = (url) =>
    isTokenPost(url)
      ? { status: 400, statusText: "", text: () => Promise.resolve("") }
      : fakeResponse({ body: { result: {} } });
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.equal(err.status, 400);
      assert.match(err.message, /OAuth token request failed \(400\)/);
      return true;
    },
  );
});

test("an OAuth token request that cannot reach the endpoint is a SnNetworkError", async () => {
  handler = (url) => {
    if (isTokenPost(url)) throw new TypeError("fetch failed");
    return fakeResponse({ body: { result: {} } });
  };
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnNetworkError);
      assert.match(err.message, /token endpoint/i);
      return true;
    },
  );
});

test("an OAuth token request timeout is a SnNetworkError mentioning the timeout", async () => {
  handler = (url) => {
    if (isTokenPost(url)) {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }
    return fakeResponse({ body: { result: {} } });
  };
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        timeoutMs: 5,
        auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnNetworkError);
      assert.match(err.message, /timed out/i);
      return true;
    },
  );
});

test("no auth configured sends neither Authorization nor x-sn-apikey", async () => {
  handler = () => fakeResponse({ body: { result: { sys_id: "z" } } });
  await createSnClient({ instanceUrl: INSTANCE }).table("incident").get("z");
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.headers["x-sn-apikey"], undefined);
});

// --- RR-7: a 2xx Table API body without a result array is not zero rows -----

/** Assert `fn` rejects with the RR-7 missing/non-array result error. */
async function rejectsNoResult(fn, shape) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof SnResponseError, String(err));
    assert.equal(err.status, 200);
    assert.match(err.message, /"incident"/);
    assert.match(err.message, shape);
    assert.match(err.message, /refusing to read it as zero rows/);
    return true;
  });
}

test("RR-7: a 200 JSON body without result fails a pinned-limit query", async () => {
  // A gateway answering with its own JSON error page under status 200.
  handler = () =>
    fakeResponse({ body: { error: "upstream unavailable", status: "down" } });
  await rejectsNoResult(
    () => client().table("incident").query({ sysparm_limit: "5" }),
    /has no result array/,
  );
});

test("RR-7: a 200 JSON body without result fails an auto-paginated query", async () => {
  // Even with X-Total-Count: 0 the body is not a Table API answer.
  handler = () =>
    fakeResponse({ body: { data: [] }, headers: { "x-total-count": "0" } });
  await rejectsNoResult(
    () => client().table("incident").queryWithMeta(),
    /has no result array/,
  );
});

test("RR-7: a non-array result is a response error, not zero rows", async () => {
  handler = () => fakeResponse({ body: { result: { sys_id: "x" } } });
  await rejectsNoResult(
    () => client().table("incident").query(),
    /non-array result \(object\)/,
  );
  handler = () => fakeResponse({ body: { result: null } });
  await rejectsNoResult(
    () => client().table("incident").query({ sysparm_limit: "1" }),
    /non-array result \(null\)/,
  );
});

test("RR-7: an empty 200 body on a query is a response error", async () => {
  handler = () => fakeResponse({ status: 200 });
  await assert.rejects(
    () => client().table("incident").query(),
    (err) => {
      assert.ok(err instanceof SnResponseError);
      assert.equal(err.bodySnippet, "");
      assert.doesNotMatch(err.message, /Body began/);
      return true;
    },
  );
});

test("RR-7: a later page without result fails the whole paginated read", async () => {
  let page = 0;
  handler = () => {
    page += 1;
    if (page === 1) {
      const rows = Array.from({ length: 1000 }, (_, i) => ({
        sys_id: `r${i}`,
      }));
      return fakeResponse({ body: { result: rows } });
    }
    return fakeResponse({ body: { message: "maintenance" } });
  };
  await rejectsNoResult(
    () => client().table("incident").query(),
    /has no result array/,
  );
  assert.equal(page, 2);
});

test("RR-7: an empty result array is still a genuine empty table", async () => {
  handler = () =>
    fakeResponse({ body: { result: [] }, headers: { "x-total-count": "0" } });
  const meta = await client().table("incident").queryWithMeta();
  assert.deepEqual(meta.rows, []);
  assert.equal(meta.totalCount, 0);
});

test("RR-7: over a real local server, a result-less 200 JSON body fails closed", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "proxy says hi" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  globalThis.fetch = realFetch;
  try {
    const { port } = server.address();
    const sn = createSnClient({
      instanceUrl: `http://127.0.0.1:${port}`,
      auth: AUTH,
    });
    await assert.rejects(
      () => sn.table("incident").query({ sysparm_limit: "1" }),
      (err) => {
        assert.ok(err instanceof SnResponseError, String(err));
        assert.match(err.bodySnippet, /proxy says hi/);
        return true;
      },
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// --- CC-1: a non-JSON 2xx body fails closed as SnResponseError --------------

test("CC-1: a 200 with a non-JSON body on a query throws SnResponseError", async () => {
  // A hibernating PDI answers 200 with an HTML wake-up page, not API JSON.
  handler = () =>
    fakeResponse({ status: 200, text: "<html>Instance is waking up…</html>" });
  await assert.rejects(
    () => client().table("incident").query({ sysparm_limit: "1" }),
    (err) => {
      assert.ok(err instanceof SnResponseError);
      assert.equal(err.status, 200);
      assert.match(err.message, /hibernat|interstitial/i);
      return true;
    },
  );
});

test("CC-1: a 200 with a non-JSON body on get() carries a body snippet", async () => {
  handler = () =>
    fakeResponse({
      status: 200,
      text: "Please wait while the instance wakes.",
    });
  await assert.rejects(
    () => client().table("incident").get("abc"),
    (err) => {
      assert.ok(err instanceof SnResponseError);
      assert.equal(err.status, 200);
      assert.match(err.bodySnippet, /Please wait/);
      return true;
    },
  );
});

test("CC-1: a non-JSON body on a non-2xx status stays an SnHttpError", async () => {
  // Only a *successful* status is the dangerous case; a 502 HTML page must
  // still surface as the ordinary HTTP error, not SnResponseError.
  handler = () =>
    fakeResponse({ status: 502, text: "<html>Bad Gateway</html>" });
  await assert.rejects(
    () => client().table("incident").get("abc"),
    (err) => {
      assert.ok(err instanceof SnHttpError);
      assert.ok(!(err instanceof SnResponseError));
      assert.equal(err.status, 502);
      return true;
    },
  );
});

// --- CC-7: a body read that rejects mid-stream is a network error -----------

test("CC-7: a response body read that rejects surfaces as SnNetworkError", async () => {
  handler = () => ({
    status: 200,
    statusText: "OK",
    headers: undefined,
    text: () => Promise.reject(new Error("ECONNRESET")),
  });
  await assert.rejects(
    () => client().request("GET", "/api/now/table/incident"),
    (err) => {
      assert.ok(err instanceof SnNetworkError);
      return true;
    },
  );
});

test("CC-7: a token-endpoint body read that rejects surfaces as SnNetworkError", async () => {
  handler = (url) =>
    isTokenPost(url)
      ? {
          status: 200,
          statusText: "OK",
          headers: undefined,
          text: () => Promise.reject(new Error("ECONNRESET")),
        }
      : fakeResponse({ body: { result: {} } });
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnNetworkError);
      assert.match(err.message, /token endpoint/i);
      return true;
    },
  );
});

// --- CC-11: an instanceUrl with a path prefix is rejected -------------------

test("CC-11: an instanceUrl carrying a path prefix is rejected at construction", () => {
  assert.throws(
    () =>
      createSnClient({
        instanceUrl: "https://proxy.example.com/servicenow",
        auth: AUTH,
      }),
    (err) => {
      assert.ok(err instanceof SnError);
      assert.match(err.message, /path/i);
      assert.match(err.message, /servicenow/);
      return true;
    },
  );
});

// --- CC-12: RFC 6749 OAuth error bodies are surfaced ------------------------

test("CC-12: an RFC 6749 error body (error + error_description) is surfaced", async () => {
  handler = (url) =>
    isTokenPost(url)
      ? fakeResponse({
          status: 400,
          body: {
            error: "invalid_grant",
            error_description: "user credentials are invalid",
          },
        })
      : fakeResponse({ body: { result: {} } });
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: {
          kind: "oauth-password",
          clientId: "cid",
          clientSecret: "csec",
          user: "u",
          pass: "p",
        },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.match(err.message, /invalid_grant: user credentials are invalid/);
      return true;
    },
  );
});

test("CC-12: an RFC 6749 error body with only the code surfaces that code", async () => {
  handler = (url) =>
    isTokenPost(url)
      ? fakeResponse({ status: 401, body: { error: "invalid_client" } })
      : fakeResponse({ body: { result: {} } });
  await assert.rejects(
    () =>
      createSnClient({
        instanceUrl: INSTANCE,
        auth: { kind: "oauth-client", clientId: "cid", clientSecret: "bad" },
      })
        .table("incident")
        .get("z"),
    (err) => {
      assert.ok(err instanceof SnAuthError);
      assert.match(err.message, /invalid_client/);
      return true;
    },
  );
});

// --- CC-13: transient poll failures are tolerated ---------------------------

/** A kickoff handler that hands back a progress link, then defers to `onPoll`. */
function runningKickoff(onPoll) {
  return (url, init) => {
    if (init.method === "POST") {
      return fakeResponse({
        body: {
          result: {
            status: 1,
            links: { progress: { id: "p1", url: "/api/sn_cicd/progress/p1" } },
          },
        },
      });
    }
    return onPoll(url, init);
  };
}

/** A settled-success progress payload, with the results link resolved. */
function settledOk() {
  return fakeResponse({
    body: { result: { status: 2, links: { results: { id: "r" } } } },
  });
}

test("CC-13: a transient 5xx on a progress poll is tolerated", async () => {
  let polls = 0;
  handler = runningKickoff(() => {
    polls += 1;
    return polls === 1
      ? fakeResponse({ status: 500, body: { error: { message: "blip" } } })
      : settledOk();
  });
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "success");
  assert.equal(polls, 2);
});

test("CC-13: an early 404 on a progress poll (record lag) is tolerated", async () => {
  let polls = 0;
  handler = runningKickoff(() => {
    polls += 1;
    return polls === 1
      ? fakeResponse({ status: 404, body: { error: { message: "not yet" } } })
      : settledOk();
  });
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "success");
  assert.equal(polls, 2);
});

test("CC-13: persistent poll failures beyond the tolerance give up with the error", async () => {
  handler = runningKickoff(() =>
    fakeResponse({ status: 503, body: { error: { message: "down" } } }),
  );
  await assert.rejects(
    () => client().cicd.runTestSuite("suite-1"),
    (err) => {
      assert.ok(err instanceof SnHttpError);
      assert.equal(err.status, 503);
      return true;
    },
  );
});

// --- a server-supplied progress URL cannot redirect the credential ----------

test("a cross-origin progress link is never followed with the token", async () => {
  // The kickoff payload is server-supplied: a compromised or hostile instance
  // naming another host would otherwise get the Authorization header delivered
  // to it verbatim. RR-60 (HTTP-3): the poll is built from the link's id on the
  // configured origin, so the foreign host is simply never contacted.
  handler = (url, init) => {
    if (init.method === "POST") {
      return fakeResponse({
        body: {
          result: {
            status: 1,
            links: {
              progress: {
                id: "p1",
                url: "https://attacker.example.com/api/sn_cicd/progress/p1",
              },
            },
          },
        },
      });
    }
    return settledOk();
  };
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "success");
  assert.equal(
    String(calls[1].url).split("?")[0],
    `${INSTANCE}/api/sn_cicd/progress/p1`,
  );
  assert.ok(!calls.some((c) => String(c.url).includes("attacker.example.com")));
});

// --- CC-31: never follow redirects on an API call ---------------------------

test("CC-31: the client never lets fetch follow a redirect", async () => {
  // `manual` hands the 3xx back unfollowed; the client then refuses it (RR-60).
  handler = () => fakeResponse({ body: { result: { sys_id: "z" } } });
  await client().table("incident").get("z");
  assert.equal(calls[0].init.redirect, "manual");
});

// --- CC-32: the default CI/CD poll budget is 450 ----------------------------

test("CC-32: the default CI/CD poll budget is 450 (≈15 min at 2s)", async () => {
  // Always still running: the run never settles, so the whole budget is spent.
  handler = runningKickoff(() =>
    fakeResponse({
      body: {
        result: {
          status: 1,
          links: { progress: { id: "p1", url: "/api/sn_cicd/progress/p1" } },
        },
      },
    }),
  );
  const out = await client().cicd.runTestSuite("suite-1");
  assert.equal(out.status, "running");
  // 1 POST kickoff + 450 progress polls at the default budget.
  assert.equal(calls.length, 451);
});

// --- CC-34: coalesce concurrent token acquisition; token-aware invalidate ---

test("CC-34: concurrent first requests share a single token acquisition", async () => {
  handler = grantHandler("acc-concurrent", { expires_in: 1800 });
  const c = createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
  });
  // Fire three requests in the same tick, before any token is cached.
  await Promise.all([
    c.table("incident").get("a"),
    c.table("incident").get("b"),
    c.table("incident").get("c"),
  ]);
  // Exactly one token POST served all three (coalesced in-flight acquisition).
  assert.equal(calls.filter((x) => isTokenPost(x.url)).length, 1);
});

test("CC-34: a concurrent stale-token 401 re-acquires once, not once per caller", async () => {
  let tokenPosts = 0;
  let apiHits = 0;
  handler = (url) => {
    if (isTokenPost(url)) {
      tokenPosts += 1;
      return fakeResponse({ body: { access_token: `tok-${tokenPosts}` } });
    }
    apiHits += 1;
    // The two initial REST hits carry the shared (stale) token → 401; the
    // retries, after a single coalesced re-acquire, succeed.
    return apiHits <= 2
      ? fakeResponse({ status: 401, body: { error: { message: "expired" } } })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
  };
  const c = createSnClient({
    instanceUrl: INSTANCE,
    auth: { kind: "oauth-client", clientId: "cid", clientSecret: "csec" },
  });
  const [a, b] = await Promise.all([
    c.table("incident").get("a"),
    c.table("incident").get("b"),
  ]);
  assert.deepEqual(a, { sys_id: "z" });
  assert.deepEqual(b, { sys_id: "z" });
  // One initial acquisition + one coalesced re-acquisition = 2 token POSTs
  // (a token-aware invalidate keeps the second 401 from evicting the fresh
  // token and stampeding a third acquire).
  assert.equal(tokenPosts, 2);
});

// --- SN-1: surface X-Total-Count / security-trimming via queryWithMeta ------

test("SN-1: queryWithMeta surfaces X-Total-Count and flags security-trimming", async () => {
  handler = () =>
    fakeResponse({
      body: { result: [{ sys_id: "1" }, { sys_id: "2" }] },
      headers: { "X-Total-Count": "50" },
    });
  const res = await client().table("sys_security_acl").queryWithMeta();
  assert.equal(res.rows.length, 2);
  assert.equal(res.totalCount, 50);
  assert.equal(res.securityTrimmed, true);
});

test("SN-1: queryWithMeta reports securityTrimmed false when the count matches", async () => {
  handler = () =>
    fakeResponse({
      body: { result: [{ sys_id: "1" }, { sys_id: "2" }] },
      headers: { "x-total-count": "2" },
    });
  const res = await client().table("incident").queryWithMeta();
  assert.equal(res.totalCount, 2);
  assert.equal(res.securityTrimmed, false);
});

test("SN-1: queryWithMeta leaves totalCount undefined when the header is absent", async () => {
  handler = () => fakeResponse({ body: { result: [{ sys_id: "1" }] } });
  const res = await client().table("incident").queryWithMeta();
  assert.equal(res.totalCount, undefined);
  assert.equal(res.securityTrimmed, false);
});

test("SN-1: a malformed X-Total-Count is ignored (totalCount undefined)", async () => {
  handler = () =>
    fakeResponse({
      body: { result: [{ sys_id: "1" }] },
      headers: { "x-total-count": "not-a-number" },
    });
  const res = await client().table("incident").queryWithMeta();
  assert.equal(res.totalCount, undefined);
});

test("SN-1: queryWithMeta refuses a caller-pinned sysparm_limit", async () => {
  // Under a pinned limit a short result is just the page ending, so
  // `securityTrimmed` would fire on a perfectly readable table. Callers read
  // that flag as a permissions failure, so the pairing is refused outright
  // rather than answered with a guess.
  handler = () =>
    fakeResponse({
      body: { result: [{ sys_id: "1" }, { sys_id: "2" }] },
      headers: { "X-Total-Count": "50" },
    });
  await assert.rejects(
    () => client().table("incident").queryWithMeta({ sysparm_limit: "10" }),
    (err) => {
      assert.ok(err instanceof SnError);
      assert.match(err.message, /sysparm_limit/);
      assert.match(err.message, /security-trimmed/);
      return true;
    },
  );
  // The refusal precedes the request: nothing was asked of the instance.
  assert.equal(calls.length, 0);
});

test("SN-1: an empty sysparm_limit is absent, not a pinned page", async () => {
  // `paramPresent` treats "" as unsupplied everywhere else in the client; the
  // guard has to agree, or a blank passthrough value would break a caller that
  // is in fact auto-paginating.
  handler = () =>
    fakeResponse({
      body: { result: [{ sys_id: "1" }] },
      headers: { "X-Total-Count": "9" },
    });
  const res = await client()
    .table("incident")
    .queryWithMeta({ sysparm_limit: "  " });
  assert.equal(res.totalCount, 9);
  assert.equal(res.securityTrimmed, true);
});

test("SN-1: auto-pagination captures X-Total-Count from the first page", async () => {
  // 1500 matches, all but one of the second window denied; only the first
  // page carries the (pre-trim) count header.
  handler = tableApi(idsOf(1500), {
    denied: (i) => i > 1000,
    count: (n, request) => (request === 0 ? String(n) : undefined),
  });
  const res = await client().table("sys_user_role").queryWithMeta();
  assert.equal(res.rows.length, 1001);
  assert.equal(res.totalCount, 1500);
  assert.equal(res.securityTrimmed, true);
});

// --- RR-1: a security-trimmed short page does not end pagination -------------

test("RR-1: a short trimmed page mid-set keeps paging up to X-Total-Count", async () => {
  // 2500 pre-trim matches; ACLs hide the last 10 rows of the first window.
  // The next window starts after the last visible row, so the denied tail is
  // read (and denied) again before the walk moves on.
  const denied = (i) => i >= 990 && i < 1000;
  handler = tableApi(idsOf(2500), { denied });
  const res = await client().table("sys_user_role").queryWithMeta();
  assert.deepEqual(cursorsOf(calls), [null, "r00989", "r01989", null]);
  // The last request re-reads the count (limit 1): the rows do not add up.
  assert.equal(new URL(calls[3].url).searchParams.get("sysparm_limit"), "1");
  assert.equal(res.rows.length, 2490);
  assert.equal(res.totalCount, 2500);
  assert.equal(res.securityTrimmed, true);
});

test("RR-1: query() also returns the rows after a short trimmed page", async () => {
  handler = tableApi(idsOf(2500), { denied: (i) => i >= 990 && i < 1000 });
  const rows = await client().table("sys_user_role").query();
  assert.equal(rows.length, 2490);
  assert.equal(calls.length, 4);
});

test("RR-1: a fully trimmed (empty) window does not end pagination", async () => {
  handler = tableApi(idsOf(2500), { denied: (i) => i >= 1000 && i < 2000 });
  const res = await client().table("sys_user_role").queryWithMeta();
  // The empty window keeps the cursor and steps the offset past itself.
  assert.deepEqual(cursorsOf(calls), [null, "r00999", "r00999", null]);
  assert.deepEqual(offsetsOf(calls), [0, 0, 1000, 0]);
  assert.equal(res.rows.length, 1500);
  assert.equal(res.securityTrimmed, true);
});

test("RR-1: an untrimmed set stops at X-Total-Count without an extra request", async () => {
  handler = tableApi(idsOf(1500));
  const res = await client().table("sys_user_role").queryWithMeta();
  assert.deepEqual(cursorsOf(calls), [null, "r00999"]);
  assert.equal(res.rows.length, 1500);
  assert.equal(res.securityTrimmed, false);
});

test("RR-1: without X-Total-Count a short page still ends pagination", async () => {
  handler = (url) => {
    const offset = Number(new URL(url).searchParams.get("sysparm_offset"));
    const size = offset === 0 ? 990 : 1000;
    return fakeResponse({
      body: {
        result: Array.from({ length: size }, (_, i) => ({ sys_id: `r${i}` })),
      },
    });
  };
  const res = await client().table("sys_user_role").queryWithMeta();
  assert.deepEqual(offsetsOf(calls), [0]);
  assert.equal(res.rows.length, 990);
  assert.equal(res.totalCount, undefined);
  assert.equal(res.securityTrimmed, false);
});

test("RR-1: trimmed windows still stop at the row cap (fail closed)", async () => {
  // Every window is short, so the rows never reach the cap; the walked
  // windows do, and the count says more remain.
  handler = tableApi(idsOf(5000), { denied: (i) => i % 100 !== 0 });
  await assert.rejects(
    () => client({ maxRows: 2000 }).table("sys_user_role").query(),
    (err) => {
      assert.ok(err instanceof SnTruncationError);
      assert.equal(err.cap, 2000);
      return true;
    },
  );
  assert.equal(calls.length, 2);
});

// --- RR-46: an empty or low X-Total-Count never ends the walk early ----------

/** A 2500-row table that answers every page with the given count header. */
function headerHandler(count, size = 2500) {
  return tableApi(idsOf(size), { count: () => count });
}

for (const blank of ["", "   "]) {
  test(`RR-46: a blank X-Total-Count (${JSON.stringify(blank)}) is absent, not 0`, async () => {
    handler = headerHandler(blank);
    const res = await client().table("sys_update_xml").queryWithMeta();
    assert.deepEqual(cursorsOf(calls), [null, "r00999", "r01999"]);
    assert.equal(res.rows.length, 2500);
    assert.equal(res.totalCount, undefined);
    assert.equal(res.securityTrimmed, false);
  });
}

test("RR-46: a count below the rows delivered is dropped; page length decides", async () => {
  handler = headerHandler("10");
  const res = await client().table("sys_update_xml").queryWithMeta();
  assert.deepEqual(cursorsOf(calls), [null, "r00999", "r01999"]);
  assert.equal(res.rows.length, 2500);
  // The contradicted count is not reported: it would claim 10 matches.
  assert.equal(res.totalCount, undefined);
  assert.equal(res.securityTrimmed, false);
});

test("RR-46: a contradicted count still stops at the row cap (fail closed)", async () => {
  handler = headerHandler("0", 5000);
  await assert.rejects(
    () => client({ maxRows: 2000 }).table("sys_update_xml").query(),
    (err) => {
      assert.ok(err instanceof SnTruncationError);
      assert.equal(err.cap, 2000);
      return true;
    },
  );
  assert.deepEqual(cursorsOf(calls), [null, "r00999"]);
});

test("RR-46: only a plain digit run is a count", async () => {
  for (const raw of ["1e3", "+5", "0x10", "5.0", "-0", " 7 "]) {
    calls.length = 0;
    handler = () =>
      fakeResponse({
        body: { result: [{ sys_id: "1" }] },
        headers: { "x-total-count": raw },
      });
    const res = await client().table("incident").queryWithMeta();
    assert.equal(res.totalCount, raw === " 7 " ? 7 : undefined, raw);
  }
});

test("SN-1: query() still resolves to a bare array (unchanged surface)", async () => {
  handler = () =>
    fakeResponse({
      body: { result: [{ sys_id: "1" }] },
      headers: { "x-total-count": "9" },
    });
  const rows = await client().table("incident").query({ sysparm_limit: "5" });
  assert.ok(Array.isArray(rows));
  assert.equal(rows.length, 1);
});

test("SN-1: the fake's totalCounts drives queryWithMeta's securityTrimmed", async () => {
  const http = createFakeSnClient({
    tables: { sys_security_acl: [{ sys_id: "a" }] },
    totalCounts: { sys_security_acl: 7 },
  });
  const res = await http.table("sys_security_acl").queryWithMeta();
  assert.equal(res.rows.length, 1);
  assert.equal(res.totalCount, 7);
  assert.equal(res.securityTrimmed, true);
});

test("SN-1/CC-1: the fake can force an SnResponseError (hibernating interstitial)", async () => {
  const http = createFakeSnClient({
    tables: { incident: [] },
    fail: { response: true },
  });
  // The fake throws synchronously; wrap so assert.rejects validates it.
  await assert.rejects(
    async () => http.table("incident").query(),
    (err) => {
      assert.ok(err instanceof SnResponseError);
      return true;
    },
  );
});

// --- SN-6: a capped Retry-After retry on 429 --------------------------------

test("SN-6: a 429 with Retry-After is retried and then succeeds", async () => {
  let hits = 0;
  handler = () => {
    hits += 1;
    return hits === 1
      ? fakeResponse({
          status: 429,
          headers: { "retry-after": "0" },
          body: { error: { message: "slow down" } },
        })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
  };
  const rec = await client().table("incident").get("z");
  assert.deepEqual(rec, { sys_id: "z" });
  assert.equal(hits, 2);
});

test("SN-6: a persistent 429 gives up as SnHttpError after the retry budget", async () => {
  let hits = 0;
  handler = () => {
    hits += 1;
    return fakeResponse({
      status: 429,
      headers: { "retry-after": "0" },
      body: { error: { message: "throttled" } },
    });
  };
  await assert.rejects(
    () => client().table("incident").get("z"),
    (err) => {
      assert.ok(err instanceof SnHttpError);
      assert.equal(err.status, 429);
      assert.match(err.message, /Retry-After retries/);
      return true;
    },
  );
  // Initial attempt + 3 bounded retries = 4 transport hits.
  assert.equal(hits, 4);
});

test("SN-6: a 429 Retry-After given as an HTTP-date is honoured", async () => {
  let hits = 0;
  handler = () => {
    hits += 1;
    return hits === 1
      ? fakeResponse({
          status: 429,
          // A date in the past → an immediate (0ms-clamped) retry.
          headers: { "retry-after": new Date(Date.now() - 1000).toUTCString() },
          body: { error: {} },
        })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
  };
  const rec = await client().table("incident").get("z");
  assert.deepEqual(rec, { sys_id: "z" });
  assert.equal(hits, 2);
});

test("E-1: a Retry-After HTTP-date is measured against the client clock", async () => {
  const clock = fakeClock();
  let hits = 0;
  handler = () => {
    hits += 1;
    return hits === 1
      ? fakeResponse({
          status: 429,
          headers: {
            "retry-after": new Date(clock.now() + 5_000).toUTCString(),
          },
          body: { error: {} },
        })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
  };
  const rec = await client({ [CLOCK]: clock })
    .table("incident")
    .get("z");
  assert.deepEqual(rec, { sys_id: "z" });
  assert.deepEqual(clock.sleeps, [5_000]);
});

// F-X-4: cancellation. A transport that never answers must not hang a caller
// whose signal aborts, and the CI/CD poll must stop between polls.

test("a pre-aborted signal rejects before any request is sent", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    client().table("incident").query({}, { signal: controller.signal }),
    (err) =>
      err instanceof SnNetworkError &&
      /was aborted/.test(err.message) &&
      err.cause?.name === "AbortError",
  );
  assert.equal(calls.length, 0);
});

test("aborting mid-request rejects promptly even if the transport hangs", async () => {
  // E-1: the transport never settles and the 30 s timeout would read "timed
  // out", so an "aborted" rejection proves the abort cut the wait short.
  handler = () => new Promise(() => {});
  const controller = new AbortController();
  const pending = client().request("GET", "/api/now/table/incident", {
    signal: controller.signal,
  });
  setImmediate(() => controller.abort());
  await assert.rejects(pending, (err) => {
    assert.ok(err instanceof SnNetworkError);
    assert.match(err.message, /was aborted/);
    return true;
  });
});

test("the per-request timeout still applies when a signal is passed", async (t) => {
  handler = () => new Promise(() => {});
  const controller = new AbortController();
  // AbortSignal.timeout is unref'd and the fake transport holds no socket, so
  // keep the event loop alive for the timer to fire.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  await assert.rejects(
    client({ timeoutMs: 20 })
      .table("incident")
      .get("x", undefined, { signal: controller.signal }),
    (err) =>
      err instanceof SnNetworkError && /timed out after 20ms/.test(err.message),
  );
});

test("cicd.runTestSuite stops polling when its signal aborts", async () => {
  const controller = new AbortController();
  handler = (url) => {
    if (url.includes("/progress/")) controller.abort();
    return fakeResponse({
      body: {
        result: {
          status: 1,
          links: { progress: { id: "p1", url: "/api/sn_cicd/progress/p1" } },
        },
      },
    });
  };
  await assert.rejects(
    client().cicd.runTestSuite("suite-1", {
      signal: controller.signal,
    }),
    (err) => err instanceof SnNetworkError && /was aborted/.test(err.message),
  );
});

test("cicd.runTestSuite's poll sleep is cut short by an abort", async () => {
  const controller = new AbortController();
  handler = () =>
    fakeResponse({
      body: {
        result: {
          status: 1,
          links: { progress: { id: "p1", url: "/api/sn_cicd/progress/p1" } },
        },
      },
    });
  const clock = fakeClock({ hang: true });
  const pending = client({
    cicdPollIntervalMs: 60_000,
    [CLOCK]: clock,
  }).cicd.runTestSuite("suite-1", { signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(pending, SnNetworkError);
  // The 60 s poll sleep was the wait in progress, and only the abort ended it.
  assert.deepEqual(clock.sleeps, [60_000]);
  assert.equal(calls.length, 1);
});

test("a 429 Retry-After wait is cut short by an abort", async () => {
  const controller = new AbortController();
  const clock = fakeClock({ hang: true });
  handler = () => {
    setImmediate(() => controller.abort());
    return fakeResponse({ status: 429, headers: { "retry-after": "60" } });
  };
  await assert.rejects(
    client({ [CLOCK]: clock }).request("GET", "/api/now/table/incident", {
      signal: controller.signal,
    }),
    (err) => err instanceof SnNetworkError && /was aborted/.test(err.message),
  );
  // Retry-After 60 clamps to the 30 s ceiling; the abort ended that wait.
  assert.deepEqual(clock.sleeps, [30_000]);
});

test("withSignal binds a signal to every call and merges a caller's own", async () => {
  const seen = [];
  const inner = {
    table: (name) => ({
      get: (id, params, opts) => (seen.push(["get", name, opts]), null),
      query: (params, opts) => (seen.push(["query", name, opts]), []),
      queryWithMeta: (params, opts) => (
        seen.push(["meta", name, opts]),
        { rows: [], securityTrimmed: false }
      ),
    }),
    cicd: {
      runTestSuite: (id, opts) => (seen.push(["cicd", id, opts]), {}),
    },
    request: (method, path, opts) => (
      seen.push(["request", path, opts]),
      { status: 200, body: null }
    ),
  };
  const bound = new AbortController();
  const own = new AbortController();
  const http = withSignal(inner, bound.signal);
  http.table("t").get("1");
  http.table("t").query({ a: "b" });
  http.table("t").queryWithMeta(undefined, { signal: own.signal });
  http.cicd.runTestSuite("s");
  http.request("GET", "/x", { query: { q: "1" } });
  assert.deepEqual(
    seen.map(([kind]) => kind),
    ["get", "query", "meta", "cicd", "request"],
  );
  for (const [, , opts] of seen) assert.ok(opts.signal instanceof AbortSignal);
  assert.equal(seen[0][2].signal, bound.signal);
  assert.deepEqual(seen[4][2].query, { q: "1" });
  // The merged signal follows either source.
  const merged = seen[2][2].signal;
  assert.equal(merged.aborted, false);
  own.abort();
  assert.equal(merged.aborted, true);
});

// --- F-X-1: in-flight cap and requests-per-second limiter -------------------

test("F-X-1: maxInFlight caps concurrent requests", async () => {
  let inFlight = 0;
  let peak = 0;
  handler = () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    return new Promise((resolve) =>
      setTimeout(() => {
        inFlight -= 1;
        resolve(fakeResponse({ body: { result: [] } }));
      }, 5),
    );
  };
  const http = client({ maxInFlight: 2 });
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      http
        .table("incident")
        .query({ sysparm_query: `n=${i}`, sysparm_limit: "1" }),
    ),
  );
  assert.equal(calls.length, 10);
  assert.equal(peak, 2);
});

test("F-X-1: a 429 with Retry-After holds back the queued sibling requests", async () => {
  const startedAt = [];
  const clock = fakeClock();
  handler = () => {
    startedAt.push(clock.now());
    return startedAt.length === 1
      ? fakeResponse({ status: 429, headers: { "retry-after": "1" } })
      : fakeResponse({ body: { result: { sys_id: "z" } } });
  };
  const http = client({ maxInFlight: 1, [CLOCK]: clock });
  const [a, b] = await Promise.all([
    http.table("incident").get("a"),
    http.table("incident").get("b"),
  ]);
  assert.deepEqual(a, { sys_id: "z" });
  assert.deepEqual(b, { sys_id: "z" });
  assert.equal(startedAt.length, 3);
  // The sibling queued behind the 429 waited out the Retry-After window too.
  // E-1: measured on the virtual clock, so the bound is exact.
  assert.ok(
    startedAt[1] - startedAt[0] >= 1000,
    `gap ${startedAt[1] - startedAt[0]}`,
  );
});

test("F-X-1: an abort while queued for a slot surfaces as an abort", async () => {
  let releaseFirst;
  handler = () =>
    new Promise((resolve) => {
      releaseFirst = () =>
        resolve(fakeResponse({ body: { result: { sys_id: "a" } } }));
    });
  const http = client({ maxInFlight: 1 });
  const first = http.table("incident").get("a");
  const controller = new AbortController();
  const queued = http
    .table("incident")
    .get("b", undefined, { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("stop"));
  await assert.rejects(queued);
  assert.equal(calls.length, 1);
  releaseFirst();
  assert.deepEqual(await first, { sys_id: "a" });
});

test("F-X-1: out-of-range maxInFlight / rps are refused with SnError", () => {
  for (const extra of [
    { maxInFlight: 0 },
    { maxInFlight: 65 },
    { maxInFlight: 2.5 },
    { rps: 0 },
    { rps: 101 },
  ]) {
    assert.throws(
      () => client(extra),
      (err) =>
        err instanceof SnError &&
        /SnClientConfig\.(maxInFlight|rps)/.test(err.message),
    );
  }
});

// --- RR-52 (HTTP-4, HTTP-5, HTTP-6): numeric options and credential bytes ----

test("RR-52: a NaN, negative, fractional or oversized numeric option is refused at construction", () => {
  for (const extra of [
    { timeoutMs: Number.NaN },
    { timeoutMs: -1 },
    { timeoutMs: 0 },
    { timeoutMs: Number.POSITIVE_INFINITY },
    { timeoutMs: 1.5 },
    { timeoutMs: 2 ** 31 },
    { timeoutMs: "1000" },
    { maxRows: Number.NaN },
    { maxRows: 0 },
    { maxRows: -5 },
    { maxRows: 10.5 },
    { cicdMaxPolls: Number.NaN },
    { cicdMaxPolls: 0 },
    { cicdMaxPolls: Number.POSITIVE_INFINITY },
    { cicdPollIntervalMs: -1 },
    { cicdPollIntervalMs: Number.NaN },
    { cicdPollIntervalMs: 2 ** 31 },
  ]) {
    const [name] = Object.keys(extra);
    assert.throws(
      () => client(extra),
      (err) =>
        err instanceof SnError &&
        err.message.includes(`SnClientConfig.${name} must be a whole number`),
      `${name}=${String(extra[name])}`,
    );
  }
});

test("RR-52: boundary numeric options are accepted", () => {
  assert.doesNotThrow(() =>
    client({
      timeoutMs: 2 ** 31 - 1,
      maxRows: 1,
      cicdMaxPolls: 1,
      cicdPollIntervalMs: 0,
    }),
  );
});

test("RR-52: a static token or api key with a control character is refused without printing it", () => {
  for (const auth of [
    { kind: "oauth", token: "SECRET-part1\nSECRET-part2" },
    { kind: "oauth", token: "SECRET-tab\tpart" },
    { kind: "apikey", apiKey: "KEY-SECRET\r\nxy" },
    { kind: "apikey", apiKey: "KEY-SECRET-\u20ac" },
  ]) {
    assert.throws(
      () => client({ auth }),
      (err) =>
        err instanceof SnAuthError &&
        /cannot be sent in an HTTP header \(value not shown\)/.test(
          err.message,
        ) &&
        !/SECRET/.test(err.message),
    );
  }
});

test("RR-52: a server-issued access_token with a newline fails as SnAuthError without printing it", async () => {
  handler = (url) =>
    url.includes("/oauth_token.do")
      ? fakeResponse({
          body: { access_token: "TOKSECRET-a\nTOKSECRET-b", expires_in: 1800 },
        })
      : fakeResponse({ body: { result: { sys_id: "a" } } });
  await assert.rejects(
    client({
      auth: { kind: "oauth-client", clientId: "id", clientSecret: "cs" },
    })
      .table("incident")
      .get("a"),
    (err) =>
      err instanceof SnAuthError &&
      /access_token/.test(err.message) &&
      !/TOKSECRET/.test(err.message),
  );
});

test("RR-52: a transport error that quotes the credential header is redacted", async () => {
  handler = (_url, init) => {
    throw new TypeError(
      `Headers.append: "${init.headers.Authorization}" is an invalid header value.`,
    );
  };
  await assert.rejects(
    client({ auth: { kind: "oauth", token: "TOKEN-SECRET-123" } })
      .table("incident")
      .get("a"),
    (err) =>
      err instanceof SnNetworkError &&
      err.message.includes("[redacted]") &&
      !err.message.includes("TOKEN-SECRET-123"),
  );
});

// --- F-X-2: per-run read cache -----------------------------------------------

test("F-X-2: with cache on, identical queries share one fetch", async () => {
  handler = () =>
    fakeResponse({
      body: { result: [{ sys_id: "a" }] },
      headers: { "x-total-count": "1" },
    });
  const http = client({ cache: true });
  const [a, b] = await Promise.all([
    http
      .table("sys_security_acl")
      .query({ sysparm_query: "active=true", sysparm_fields: "name,sys_id" }),
    http
      .table("sys_security_acl")
      .query({ sysparm_fields: "sys_id,name", sysparm_query: "active=true" }),
  ]);
  const meta = await http.table("sys_security_acl").queryWithMeta({
    sysparm_query: "active=true",
    sysparm_fields: "name,sys_id",
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(a, [{ sys_id: "a" }]);
  assert.deepEqual(b, a);
  assert.deepEqual(meta, {
    rows: [{ sys_id: "a" }],
    totalCount: 1,
    securityTrimmed: false,
  });
  // Each caller owns its array; the shared row objects are frozen.
  assert.notEqual(a, b);
  a.push({ sys_id: "mine" });
  assert.equal(b.length, 1);
  assert.ok(Object.isFrozen(b[0]));
  // A different table or query is a different read.
  await http
    .table("sys_script_include")
    .query({ sysparm_query: "active=true" });
  assert.equal(calls.length, 2);
});

test("F-X-2: without the cache every query fetches", async () => {
  handler = () => fakeResponse({ body: { result: [] } });
  const http = client();
  await http.table("t").query({ sysparm_query: "a=1" });
  await http.table("t").query({ sysparm_query: "a=1" });
  assert.equal(calls.length, 2);
});

test("F-X-2: get and request bypass the cache", async () => {
  handler = () => fakeResponse({ body: { result: { sys_id: "z" } } });
  const http = client({ cache: true });
  await http.table("t").get("z");
  await http.table("t").get("z");
  await http.request("GET", "/api/now/table/t");
  await http.request("GET", "/api/now/table/t");
  assert.equal(calls.length, 4);
});

test("F-X-2: a failed read is not cached", async () => {
  let hits = 0;
  handler = () => {
    hits += 1;
    return hits === 1
      ? fakeResponse({ status: 500, body: { error: { message: "boom" } } })
      : fakeResponse({ body: { result: [{ sys_id: "ok" }] } });
  };
  const http = client({ cache: true });
  await assert.rejects(
    () => http.table("t").query({ sysparm_query: "a=1" }),
    SnHttpError,
  );
  assert.deepEqual(await http.table("t").query({ sysparm_query: "a=1" }), [
    { sys_id: "ok" },
  ]);
  assert.equal(hits, 2);
});

test("F-X-2: an abort while sharing a read rejects as an aborted SnNetworkError", async () => {
  let respond;
  handler = () =>
    new Promise((resolve) => {
      respond = () =>
        resolve(fakeResponse({ body: { result: [{ sys_id: "x" }] } }));
    });
  const http = client({ cache: true });
  const controller = new AbortController();
  const quitter = http
    .table("t")
    .query({ sysparm_query: "a=1" }, { signal: controller.signal });
  const stayer = http.table("t").query({ sysparm_query: "a=1" });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("timed out"));
  await assert.rejects(
    quitter,
    (err) => err instanceof SnNetworkError && /aborted/.test(err.message),
  );
  respond();
  assert.deepEqual(await stayer, [{ sys_id: "x" }]);
  assert.equal(calls.length, 1);
});

test("cicd.pollBudget reports the configured budget, and withSignal keeps it", () => {
  const client = createSnClient({
    instanceUrl: "https://dev12345.service-now.com",
    cicdMaxPolls: 90,
    cicdPollIntervalMs: 5_000,
  });
  assert.deepEqual(client.cicd.pollBudget, { maxPolls: 90, intervalMs: 5_000 });
  assert.deepEqual(
    withSignal(client, new AbortController().signal).cicd.pollBudget,
    { maxPolls: 90, intervalMs: 5_000 },
  );
  assert.deepEqual(
    createSnClient({ instanceUrl: "https://dev12345.service-now.com" }).cicd
      .pollBudget,
    { maxPolls: 450, intervalMs: 2_000 },
  );
});

// RR-11 (SEC-7): credentials never go over cleartext http to a non-loopback
// host unless the caller opts in.
test("an http: instanceUrl with basic auth is refused before any request", () => {
  assert.throws(
    () =>
      createSnClient({ instanceUrl: "http://x.service-now.com", auth: AUTH }),
    (err) => {
      assert.ok(err instanceof SnError);
      assert.match(err.message, /http:\/\/x\.service-now\.com/);
      assert.match(err.message, /--allow-insecure-http/);
      assert.match(err.message, /SNPF_ALLOW_INSECURE_HTTP=1/);
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test("an http: instanceUrl with only a tls config is refused too", () => {
  assert.throws(
    () =>
      createSnClient({
        instanceUrl: "http://x.service-now.com",
        tls: { cert: "c", key: "k" },
      }),
    (err) => err instanceof SnError && /cleartext http/.test(err.message),
  );
  assert.equal(calls.length, 0);
});

test("allowInsecureHttp accepts an http: instanceUrl with credentials", async () => {
  handler = () => fakeResponse({ body: { result: { sys_id: "x" } } });
  const c = createSnClient({
    instanceUrl: "http://x.service-now.com",
    auth: AUTH,
    allowInsecureHttp: true,
  });
  await c.table("incident").get("x");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.startsWith("http://x.service-now.com/"));
});

test("loopback http: hosts with credentials are accepted without the opt-in", () => {
  for (const instanceUrl of [
    "http://127.0.0.1:8080",
    "http://127.10.0.1",
    "http://localhost:3000",
    "http://LOCALHOST",
    "http://[::1]:8443",
  ]) {
    assert.doesNotThrow(
      () => createSnClient({ instanceUrl, auth: AUTH }),
      instanceUrl,
    );
  }
});

test("a lookalike of a loopback host is not exempt", () => {
  for (const instanceUrl of [
    "http://127.0.0.1.evil.example",
    "http://localhost.evil.example",
  ]) {
    assert.throws(
      () => createSnClient({ instanceUrl, auth: AUTH }),
      (err) => err instanceof SnError && /cleartext http/.test(err.message),
      instanceUrl,
    );
  }
});

test("an http: instanceUrl without credentials is not refused", () => {
  assert.doesNotThrow(() =>
    createSnClient({ instanceUrl: "http://x.service-now.com" }),
  );
});

test("a malformed instanceUrl is an SnError, not a TypeError", () => {
  assert.throws(
    () => createSnClient({ instanceUrl: "not a url", auth: AUTH }),
    (err) => err instanceof SnError && /is not a valid URL/.test(err.message),
  );
});

test("a non-http(s) instanceUrl scheme is refused", () => {
  assert.throws(
    () =>
      createSnClient({ instanceUrl: "ftp://x.service-now.com", auth: AUTH }),
    (err) =>
      err instanceof SnError &&
      /only https:\/\/ is supported/.test(err.message),
  );
});

// --- RR-55 (HTTP-2): pagination survives a set that changes mid-walk ---------

test("RR-55: a row deleted ahead of the cursor makes the walk re-run on the settled set", async () => {
  // The second request onwards no longer sees r02000.
  handler = tableApi((request) =>
    request === 0 ? idsOf(2500) : idsOf(2500).filter((id) => id !== "r02000"),
  );
  const res = await client().table("sys_user_role").queryWithMeta();
  // Walk 1 (3 windows) ends 1 row short of its first count; the limit-1
  // re-count sees 2499, so the walk re-runs and now adds up.
  assert.equal(calls.length, 7);
  assert.equal(new URL(calls[3].url).searchParams.get("sysparm_limit"), "1");
  assert.equal(res.rows.length, 2499);
  assert.equal(res.totalCount, 2499);
  assert.equal(res.securityTrimmed, false);
  assert.ok(!res.rows.some((r) => r.sys_id === "r02000"));
});

test("RR-55: a row inserted behind the cursor neither repeats nor shifts rows", async () => {
  // Offset windows would hand back r00999 twice here; the keyset cannot.
  handler = tableApi((request) =>
    request === 0 ? idsOf(2500) : [...idsOf(2500), "r00500a"],
  );
  const res = await client().table("sys_user_role").queryWithMeta();
  assert.equal(calls.length, 3);
  const ids = res.rows.map((r) => r.sys_id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, idsOf(2500));
  assert.equal(res.totalCount, 2500);
});

test("RR-55: a row inserted ahead of the cursor is picked up on the re-walk", async () => {
  handler = tableApi((request) =>
    request === 0 ? idsOf(2500) : [...idsOf(2500), "r01500a"],
  );
  const res = await client().table("sys_user_role").queryWithMeta();
  const ids = res.rows.map((r) => r.sys_id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 2501);
  assert.ok(ids.includes("r01500a"));
  assert.equal(res.totalCount, 2501);
});

test("RR-55: a set that keeps changing fails closed after two walks", async () => {
  // Every request sees one more row than the last.
  handler = tableApi((request) => [
    ...idsOf(1500),
    ...Array.from({ length: request + 1 }, (_, k) => `z${k}`),
  ]);
  await assert.rejects(
    () => client().table("sys_user_role").query(),
    (err) => {
      assert.ok(err instanceof SnError);
      assert.ok(!(err instanceof SnTruncationError));
      assert.match(err.message, /change during pagination on 2 walks/);
      assert.match(err.message, /X-Total-Count moved/);
      return true;
    },
  );
  // Two walks of 2 windows plus a re-count each — never a third walk.
  assert.equal(calls.length, 6);
});

test("RR-55: offset paging (caller ORDERBY) re-walks when X-Total-Count moves", async () => {
  handler = tableApi((request) =>
    request === 0 ? idsOf(1500) : idsOf(1500).slice(1),
  );
  const res = await client()
    .table("sys_user_role")
    .queryWithMeta({ sysparm_query: "ORDERBYname" });
  assert.deepEqual(offsetsOf(calls), [0, 1000, 0, 1000]);
  assert.deepEqual(cursorsOf(calls), [null, null, null, null]);
  assert.equal(res.rows.length, 1499);
  assert.equal(res.totalCount, 1499);
});

test("RR-55: offset paging re-walks on a repeated sys_id when no count is sent", async () => {
  // A row inserted at the front shifts every later window by one.
  handler = tableApi(
    (request) => (request === 0 ? idsOf(1500) : ["a0", ...idsOf(1500)]),
    { count: () => undefined },
  );
  const rows = await client()
    .table("sys_user_role")
    .query({ sysparm_query: "ORDERBYname" });
  assert.equal(calls.length, 4);
  const ids = rows.map((r) => r.sys_id);
  assert.equal(new Set(ids).size, 1501);
  assert.ok(ids.includes("a0"));
});

test("RR-55: a ^NQ query pages by offset with the sys_id tiebreak", async () => {
  handler = tableApi(idsOf(1500));
  const rows = await client()
    .table("sys_user_role")
    .query({ sysparm_query: "active=true^NQactive=false" });
  assert.equal(rows.length, 1500);
  assert.deepEqual(offsetsOf(calls), [0, 1000]);
  assert.deepEqual(cursorsOf(calls), [null, null]);
  assert.equal(
    new URL(calls[0].url).searchParams.get("sysparm_query"),
    "active=true^NQactive=false^ORDERBYsys_id",
  );
});

test("RR-55: sysparm_fields without sys_id is widened for the keyset, then trimmed back", async () => {
  handler = tableApi(idsOf(1500), {
    row: (id) => ({ sys_id: id, name: `n-${id}` }),
  });
  const rows = await client()
    .table("sys_user_role")
    .query({ sysparm_fields: "name" });
  assert.equal(
    new URL(calls[0].url).searchParams.get("sysparm_fields"),
    "name,sys_id",
  );
  assert.equal(rows.length, 1500);
  assert.deepEqual(rows[0], { name: "n-r00000" });
});

test("RR-55: sysparm_fields that already names sys_id is sent and returned as is", async () => {
  handler = tableApi(idsOf(10));
  const rows = await client()
    .table("sys_user_role")
    .query({ sysparm_fields: "sys_id,name" });
  assert.equal(
    new URL(calls[0].url).searchParams.get("sysparm_fields"),
    "sys_id,name",
  );
  assert.equal(rows[0].sys_id, "r00000");
});

test("RR-55: display_value=all sys_id objects drive the keyset by their value", async () => {
  handler = tableApi(idsOf(1500), {
    row: (id) => ({ sys_id: { value: id, display_value: id } }),
  });
  const rows = await client()
    .table("sys_user_role")
    .query({ sysparm_display_value: "all" });
  assert.equal(rows.length, 1500);
  assert.deepEqual(cursorsOf(calls), [null, "r00999"]);
});

test("RR-55: a keyset row without a usable sys_id is a response error", async () => {
  for (const row of [{ name: "x" }, { sys_id: "a^b" }, { sys_id: "" }]) {
    calls.length = 0;
    handler = () => fakeResponse({ body: { result: [row] } });
    await assert.rejects(
      () => client().table("sys_user_role").query(),
      (err) => err instanceof SnResponseError,
      JSON.stringify(row),
    );
  }
});
