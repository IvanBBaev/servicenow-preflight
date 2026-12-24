import { test } from "node:test";
import assert from "node:assert/strict";

import { certificateExpiry } from "../../build/checks/certificate-expiry.js";
import { defaultChecks } from "../../build/checks/index.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { RULE_TITLES } from "../../build/catalogue.js";
import { rowExamines } from "../../build/coverage.js";
import { STATE_TABLES } from "../../build/incremental.js";

const INSTANCE = "https://dev12345.service-now.com";
const SENTINEL = "SENTINEL_9f3a";
const TABLE = "sys_certificate";
const FIELDS = "sys_id,name,active,expires_in_days,expires";
const OPTIONS = { certificateExpiry: { days: 30 } };
const DAY = 24 * 60 * 60 * 1000;

/** A deterministic 32-hex sys_id from a small integer. */
function sid(n) {
  return n.toString(16).padStart(32, "0");
}

/** `expires` as the Table API returns it, `days` (fractional) from now. */
function validTo(days) {
  return new Date(Date.now() + days * DAY)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
}

/**
 * A certificate row. `days` sets `expires_in_days` (pass a string to seed a
 * raw value); `validDays` sets `expires` that many days from now (half a day
 * later, so rounding down lands on `validDays`).
 */
function cert(n, name, { days, validDays, active = "true" } = {}) {
  const row = {
    sys_id: sid(n),
    name,
    active,
    expires_in_days: typeof days === "number" ? String(days) : (days ?? ""),
    // Columns the check never requests: must never reach a message.
    pem_certificate: `-----BEGIN CERTIFICATE-----${SENTINEL}`,
    short_description: SENTINEL,
  };
  if (validDays !== undefined) row.expires = validTo(validDays + 0.5);
  return row;
}

/**
 * Fake client with a request log. With `honest` the certificate read carries
 * its true pre-trim count; `trim` adds hidden rows; otherwise it is
 * ambiguous (no count).
 */
function makeHttp({ certs = [], fail, honest = true, trim } = {}) {
  const http = createFakeSnClient({ tables: { [TABLE]: certs }, fail });
  const calls = [];
  return {
    calls,
    http: {
      ...http,
      table(name) {
        const t = http.table(name);
        return {
          ...t,
          get: (id, params) => t.get(id, params),
          query: (params) => {
            calls.push({ table: name, params });
            return t.query(params);
          },
          queryWithMeta: async (params) => {
            calls.push({ table: name, params });
            const meta = await t.queryWithMeta(params);
            if (trim !== undefined) {
              return {
                ...meta,
                totalCount: meta.rows.length + trim,
                securityTrimmed: true,
              };
            }
            if (honest) {
              return {
                ...meta,
                totalCount: meta.rows.length,
                securityTrimmed: false,
              };
            }
            return { ...meta, totalCount: undefined, securityTrimmed: false };
          },
        };
      },
    },
  };
}

function run(http, extra = {}) {
  return certificateExpiry.run({
    instanceUrl: INSTANCE,
    http,
    options: OPTIONS,
    ...extra,
  });
}

function assertNoSentinel(result) {
  assert.ok(!result.message.includes(SENTINEL), result.message);
  assert.ok(!result.message.includes("BEGIN CERTIFICATE"), result.message);
  for (const f of result.findings ?? []) {
    assert.ok(!JSON.stringify(f).includes(SENTINEL));
  }
}

const kinds = (result) => (result.findings ?? []).map((f) => f.kind).sort();

test("certificate-expiry is registered as an advisory check without a certification rule", () => {
  assert.equal(certificateExpiry.name, "certificate-expiry");
  assert.ok(defaultChecks.includes(certificateExpiry));
  const { meta } = certificateExpiry;
  assert.equal(meta.requires, "certificateExpiry");
  assert.equal(meta.rule, undefined);
  assert.equal(meta.severity, "advisory");
  assert.deepEqual(meta.tables, [TABLE]);
  for (const v of ["pass", "warn", "fail"]) assert.ok(meta.verdicts[v]);
  assert.match(meta.verdicts.fail, /^Never/);
  assert.match(meta.remediation, /Renew or replace/);
  assert.ok(!Object.values(RULE_TITLES).some((t) => /certificate/i.test(t)));
  assert.deepEqual(Object.keys(certificateExpiry.optionsSchema.shape), [
    "certificateExpiry",
  ]);
  // An incremental run keeps it: expiry moves with time, not with app files.
  assert.ok(STATE_TABLES.includes(TABLE));
});

test("warns with a 'not configured' note and reads nothing by default", async () => {
  const { http, calls } = makeHttp({
    certs: [cert(0x10, "Expired", { days: -5 })],
  });
  for (const options of [undefined, {}]) {
    const result = await run(http, { options });
    assert.equal(result.status, "warn");
    assert.equal(result.examined, false);
    assert.equal(result.skipReason, "notConfigured");
    assert.match(result.message, /not configured/);
    assert.match(result.message, /options\.certificateExpiry/);
  }
  assert.equal(calls.length, 0);
});

for (const [label, value] of [
  ["a number", 30],
  ["true", true],
  ["null", null],
  ["an array", [30]],
  ["a string days", { days: "30" }],
  ["a negative days", { days: -1 }],
  ["a fractional days", { days: 1.5 }],
  ["a non-finite days", { days: Infinity }],
]) {
  test(`warns and reads nothing on a malformed option (${label})`, async () => {
    const { http, calls } = makeHttp({
      certs: [cert(0x10, "Fine", { days: 400 })],
    });
    const result = await run(http, { options: { certificateExpiry: value } });
    assert.equal(result.status, "warn");
    assert.match(result.message, /options\.certificateExpiry/);
    assert.match(result.message, /not verified/);
    assert.equal(result.skipReason, "invalidOption");
    assert.equal(rowExamines(result), false);
    assert.equal(calls.length, 0);
  });
}

test("reads every certificate with only the needed fields, no query and no limit", async () => {
  const { http, calls } = makeHttp({
    certs: [cert(0x10, "Fine", { days: 400 })],
  });
  await run(http);
  assert.deepEqual(calls, [
    { table: TABLE, params: { sysparm_fields: FIELDS } },
  ]);
  for (const field of ["pem_certificate", "url", "password", "key"]) {
    assert.ok(!FIELDS.split(",").includes(field), field);
  }
});

test("passes when no active certificate expires within the window", async () => {
  const { http } = makeHttp({
    certs: [
      cert(0x10, "Fine", { days: 400, validDays: 400 }),
      cert(0x11, "Edge", { days: 30 }),
      cert(0x12, "Old one", { days: -90, active: "false" }),
    ],
  });
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /within 30 days/);
  assert.match(result.message, /2 certificates checked, 1 inactive skipped/);
  assert.equal(result.findings, undefined);
  assertNoSentinel(result);
});

test("an empty options object uses the 30-day default", async () => {
  const { http } = makeHttp({ certs: [cert(0x10, "Soon", { days: 29 })] });
  const result = await run(http, { options: { certificateExpiry: {} } });
  assert.equal(result.status, "warn");
  assert.match(result.message, /expires within 30 days/);
});

test("warns on a certificate expiring within the window", async () => {
  const { http } = makeHttp({
    certs: [
      cert(0x10, "Partner API", { days: 12 }),
      cert(0x11, "Mail relay", { days: 0 }),
      cert(0x12, "Fine", { days: 31 }),
    ],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /2 active certificates expire within 30 days: Mail relay \(expires today\), Partner API \(expires in 12 days\)\./,
  );
  assert.deepEqual(kinds(result), ["expiring", "expiring"]);
  assert.equal(result.findings[0].location.table, TABLE);
  assertNoSentinel(result);
});

test("an already negative counter warns as expired", async () => {
  const { http } = makeHttp({ certs: [cert(0x10, "Legacy", { days: -3 })] });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /1 active certificate has expired: Legacy \(expired 3 days ago\)\./,
  );
  assert.deepEqual(kinds(result), ["expired"]);
  assert.equal(result.findings[0].location.sysId, sid(0x10));
});

test("a stale counter loses to expires", async () => {
  const { http } = makeHttp({
    certs: [
      cert(0x10, "Stale soon", { days: 200, validDays: 5 }),
      cert(0x11, "Stale gone", { days: 10, validDays: -2 }),
    ],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(
    result.message,
    /Stale gone \(expired 2 days ago; expires_in_days still says 10\)/,
  );
  assert.match(
    result.message,
    /Stale soon \(expires in 5 days; expires_in_days still says 200\)/,
  );
  assert.deepEqual(kinds(result), ["expired", "expiring"]);
});

test("a later expires never raises the counter", async () => {
  const { http } = makeHttp({
    certs: [cert(0x10, "Soon", { days: 3, validDays: 300 })],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /Soon \(expires in 3 days\)/);
});

test("an unparsable expires falls back to the counter", async () => {
  const row = cert(0x10, "Fine", { days: 300 });
  row.expires = "next spring";
  const { http } = makeHttp({ certs: [row] });
  const result = await run(http);
  assert.equal(result.status, "pass");
});

for (const [label, raw] of [
  ["empty", ""],
  ["unparsable", "soon"],
  ["fractional", "12.5"],
]) {
  test(`an ${label} expires_in_days warns, never passes`, async () => {
    const { http } = makeHttp({
      certs: [cert(0x10, "Mystery", { days: raw, validDays: 300 })],
    });
    const result = await run(http);
    assert.equal(result.status, "warn");
    assert.match(result.message, /no readable expires_in_days/);
    assert.deepEqual(kinds(result), ["expiry-unknown"]);
  });
}

test("only an explicit active=false skips a certificate", async () => {
  const { http } = makeHttp({
    certs: [
      cert(0x10, "Flag empty", { days: 2, active: "" }),
      cert(0x11, "Flag odd", { days: 2, active: "maybe" }),
      cert(0x12, "Off", { days: 2, active: false }),
    ],
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.deepEqual(kinds(result), ["expiring", "expiring"]);
  assert.ok(!result.message.includes("Off ("), result.message);
});

test("lists at most twenty certificates and counts the rest", async () => {
  const certs = [];
  for (let i = 0; i < 25; i += 1) {
    certs.push(
      cert(0x100 + i, `Cert ${String(i).padStart(2, "0")}`, { days: 5 }),
    );
  }
  const { http } = makeHttp({ certs });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /Cert 19 \(expires in 5 days\) and 5 more\./);
  assert.equal(result.findings.length, 25);
});

test("a custom window is honoured", async () => {
  const { http } = makeHttp({ certs: [cert(0x10, "Soon", { days: 50 })] });
  const wide = await run(http, {
    options: { certificateExpiry: { days: 60 } },
  });
  assert.equal(wide.status, "warn");
  const zero = await run(http, { options: { certificateExpiry: { days: 0 } } });
  assert.equal(zero.status, "pass");
});

test("passes when the instance reports no certificates", async () => {
  const { http } = makeHttp();
  const result = await run(http);
  assert.equal(result.status, "pass");
  assert.match(result.message, /nothing to check/);
});

test("warns when the zero-row read was security-trimmed", async () => {
  const { http } = makeHttp({ trim: 3 });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /security-trimmed/);
});

test("a trimmed non-zero read is never a pass", async () => {
  const { http } = makeHttp({
    certs: [cert(0x10, "Fine", { days: 400 })],
    trim: 1,
  });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /security-trimmed/);
});

test("warns when the zero-row read is ambiguous", async () => {
  const { http } = makeHttp({ honest: false });
  const result = await run(http);
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count/);
});

for (const [label, mode] of [
  ["auth", { auth: true }],
  ["network", { network: true }],
  ["HTTP", { http: 500 }],
]) {
  test(`reports error on an ${label} error`, async () => {
    const { http } = makeHttp({
      certs: [cert(0x10, "Fine", { days: 400 })],
      fail: { table: { [TABLE]: mode } },
    });
    const result = await run(http);
    assert.equal(result.status, "error");
    assertNoSentinel(result);
  });
}
