import { test } from "node:test";
import assert from "node:assert/strict";

import { applyBaseline } from "../build/baseline.js";
import { parseIsoUtc } from "../build/iso-date.js";

/** Run `fn` in a zone where local time is not UTC. */
function inSofia(fn) {
  const before = process.env.TZ;
  process.env.TZ = "Europe/Sofia";
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

test("DEV-12: a date-time without an offset is UTC in any local zone", () => {
  inSofia(() => {
    // The zone switch took effect, so the assertions below prove something.
    assert.notEqual(new Date(2026, 9, 22).getTimezoneOffset(), 0);
    const noon = Date.UTC(2026, 9, 22, 12);
    assert.equal(parseIsoUtc("2026-10-22T12:00"), noon);
    assert.equal(parseIsoUtc("2026-10-22T12:00:00.000"), noon);
    assert.equal(parseIsoUtc("2026-10-22T12:00:00Z"), noon);
    assert.equal(parseIsoUtc("2026-10-22T15:00:00+03:00"), noon);
    assert.equal(parseIsoUtc("2026-10-22"), Date.UTC(2026, 9, 22));
    assert.ok(Number.isNaN(parseIsoUtc("2026-10-22T99:00")));
  });
});

test("DEV-12: a baseline entry expires at the same moment in any local zone", () => {
  const report = {
    ok: false,
    results: [{ name: "x", status: "fail", message: "m" }],
    summary: { pass: 0, warn: 0, fail: 1 },
  };
  const baseline = {
    version: 1,
    generatedAt: "2026-10-01T00:00:00Z",
    entries: [
      {
        check: "x",
        status: "fail",
        message: "m",
        expires: "2026-10-22T12:00:00",
      },
    ],
  };
  inSofia(() => {
    const at = (iso) => applyBaseline(report, baseline, new Date(iso)).ok;
    assert.equal(at("2026-10-22T11:59:00Z"), true);
    assert.equal(at("2026-10-22T12:00:00Z"), false);
  });
});
