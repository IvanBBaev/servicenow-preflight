/* eslint-disable no-control-regex -- the assertions look for control characters. */
// RR-29 (SEC-5 / SEC-15): instance-sourced text is neutralised before output —
// no terminal escapes, no C0/C1/bidi controls, no line breaks inside a
// message, and no line a CI log parser would read as a workflow command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runPreflight } from "../build/index.js";
import { summarizeResults } from "../build/summary.js";
import { sanitizeLines, sanitizeText } from "../build/text.js";
import { createFakeSnClient } from "../build/http/fake.js";
import {
  createSnClient,
  SnAuthError,
  SnResponseError,
} from "../build/http/client.js";

/** The SEC-5 payload: a forged command, an erase-line CSI and a C1 CSI. */
const HOSTILE = "x\n::error::pwned\u001b[2K\u009b31m";

/** Anything a terminal or the Actions runner would act on. */
const DANGEROUS =
  /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function assertNeutral(text) {
  assert.doesNotMatch(text, DANGEROUS, JSON.stringify(text));
  assert.doesNotMatch(text, /^\s*::/m, JSON.stringify(text));
  assert.doesNotMatch(text, /##\[/, JSON.stringify(text));
}

// --- the sanitiser ------------------------------------------------------------

test("sanitizeText strips escapes and controls and defangs a command", () => {
  const out = sanitizeText(HOSTILE);
  assertNeutral(out);
  assert.equal(out, "x ::error::pwned");
});

test("sanitizeText removes OSC, DCS and two-byte escapes whole", () => {
  assert.equal(sanitizeText("a\u001b]0;title\u0007b"), "ab");
  assert.equal(
    sanitizeText("a\u001b]8;;http://e\u001b\\link\u001b]8;;\u001b\\b"),
    "alinkb",
  );
  assert.equal(sanitizeText("a\u009d0;t\u009cb"), "ab");
  assert.equal(sanitizeText("a\u001bPq#0\u001b\\b"), "ab");
  assert.equal(sanitizeText("a\u001bcb\u001b"), "ab");
  assert.equal(sanitizeText("a\u001b[1;31mred\u001b[0m"), "ared");
});

test("sanitizeText flattens every line break and drops bidi controls", () => {
  assert.equal(
    sanitizeText("a\r\nb\rc\u000bd\u000ce\u0085f\u2028g\u2029h"),
    "a b c d e f g h",
  );
  assert.equal(sanitizeText("ad\u202emin\u202c\u2066x\u2069"), "adminx");
  assert.equal(sanitizeText("tab\tkept\u0000\u007f"), "tab\tkept");
});

test("sanitizeText defangs a leading command and the legacy ##[ form", () => {
  assert.equal(sanitizeText("  ::add-mask::a"), "  \u200b::add-mask::a");
  assert.equal(sanitizeText("see ##[error]x"), "see #\u200b#[error]x");
  // A `::` that does not start the line is not a command and stays as is.
  assert.equal(sanitizeText("a::b"), "a::b");
});

test("sanitizeText defangs an Azure ##vso[ logging command anywhere in a line", () => {
  // The Azure agent finds `##vso[` anywhere in a stdout line (N-28).
  assert.equal(
    sanitizeText("name ##vso[task.setvariable variable=X]y"),
    "name #\u200b#vso[task.setvariable variable=X]y",
  );
  assert.equal(
    sanitizeText("##VSO[task.complete]"),
    "#\u200b#VSO[task.complete]",
  );
  assert.equal(
    sanitizeLines("a\n##vso[task.complete result=Succeeded]"),
    "a\n#\u200b#vso[task.complete result=Succeeded]",
  );
  // `##vso` without the bracket is plain text.
  assert.equal(sanitizeText("see ##vso docs"), "see ##vso docs");
});

test("sanitizeText is idempotent and leaves clean text untouched", () => {
  for (const s of [
    HOSTILE,
    "  ::x::y",
    "##[group]",
    "##vso[a.b]c",
    "a\u001b]0;t",
    "plain",
  ]) {
    const once = sanitizeText(s);
    assert.equal(sanitizeText(once), once);
  }
  const clean = "Table x_acme_app_asset — ünïcödé 🚀 ok: a::b";
  assert.equal(sanitizeText(clean), clean);
});

test("sanitizeText caps the length without splitting a surrogate pair", () => {
  assert.equal(sanitizeText("abcdef", 4), "abc…");
  assert.equal(sanitizeText("ab🚀cd", 4), "ab…");
  assert.equal(sanitizeText("abcd", 4), "abcd");
});

test("sanitizeLines keeps line breaks and defangs every line", () => {
  assert.equal(
    sanitizeLines("first\r\n::error::x\rthird\u001b[2K"),
    "first\n\u200b::error::x\nthird",
  );
  assert.equal(sanitizeLines("ok\nfine"), "ok\nfine");
});

// --- the result path ------------------------------------------------------------

test("summarizeResults neutralises messages and finding text, keeping ids", () => {
  const finding = {
    id: "f-1",
    kind: "bad\u001b[2Kkind",
    message: HOSTILE,
    location: { table: "sys_db_object", sysId: "s1", recordName: HOSTILE },
  };
  const report = summarizeResults([
    { name: "c", status: "fail", message: HOSTILE, findings: [finding] },
    { name: "d", status: "bogus\n::error::x", message: HOSTILE },
  ]);
  const [a, b] = report.results;
  assertNeutral(a.message);
  assertNeutral(a.findings[0].message);
  assertNeutral(a.findings[0].kind);
  assertNeutral(a.findings[0].location.recordName);
  assert.equal(a.findings[0].id, "f-1");
  assert.equal(a.findings[0].location.table, "sys_db_object");
  assertNeutral(b.message);
  assert.equal(b.status, "fail");
});

test("summarizeResults tolerates a non-string message", () => {
  const odd = { name: "c", status: "pass", message: undefined };
  assert.equal(summarizeResults([odd]).results[0], odd);
});

test("summarizeResults returns a clean result object unchanged", () => {
  const clean = { name: "c", status: "pass", message: "all good" };
  assert.equal(summarizeResults([clean]).results[0], clean);
});

test("runPreflight neutralises a check message built from a record name", async () => {
  const check = {
    name: "echo",
    description: "Echoes a record name.",
    async run() {
      return {
        name: "echo",
        status: "fail",
        message: `Record "${HOSTILE}" is bad.`,
        findings: [
          {
            kind: "bad-record",
            message: HOSTILE,
            location: { table: "sys_script", sysId: "a1", recordName: HOSTILE },
          },
        ],
      };
    },
  };
  const report = await runPreflight(
    { instanceUrl: "https://x.service-now.com", http: createFakeSnClient({}) },
    [check],
  );
  const [row] = report.results;
  assertNeutral(row.message);
  assert.match(row.message, /^Record "x ::error::pwned" is bad\.$/);
  assertNeutral(row.findings[0].message);
  assertNeutral(row.findings[0].location.recordName);
});

// --- error details from the instance -------------------------------------------

async function withFetch(response, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(response);
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

function fakeResponse(status, text) {
  return {
    status,
    statusText: "",
    headers: {},
    text: () => Promise.resolve(text),
  };
}

const client = () =>
  createSnClient({
    instanceUrl: "https://dev12345.service-now.com",
    auth: { kind: "basic", user: "u", pass: "p" },
  });

test("a 401 detail carrying a workflow command yields a single-line message", async () => {
  const body = JSON.stringify({ error: { detail: "\n::add-mask::a" } });
  await withFetch(fakeResponse(401, body), () =>
    assert.rejects(
      () => client().request("GET", "/api/now/table/incident"),
      (err) => {
        assert.ok(err instanceof SnAuthError, String(err));
        assertNeutral(err.message);
        assert.match(err.message, /\(401\): {2}\u200b::add-mask::a\.$/);
        return true;
      },
    ),
  );
});

test("an HTTP error detail is neutralised", async () => {
  const body = JSON.stringify({ error: { message: `boom${HOSTILE}` } });
  await withFetch(fakeResponse(500, body), () =>
    assert.rejects(
      () => client().table("incident").query({}),
      (err) => {
        assertNeutral(err.message);
        assert.match(err.message, /boomx ::error::pwned$/);
        return true;
      },
    ),
  );
});

test("a non-JSON body preview is neutralised", async () => {
  await withFetch(
    fakeResponse(200, `<html>\u001b]0;owned\u0007${HOSTILE}`),
    () =>
      assert.rejects(
        () => client().table("incident").query({}),
        (err) => {
          assert.ok(err instanceof SnResponseError, String(err));
          assertNeutral(err.message);
          assert.match(err.message, /Body began: <html>x ::error::pwned/);
          return true;
        },
      ),
  );
});

// --- end to end through the CLI --------------------------------------------------

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

function runCli(args, cwd) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SNPF_")) delete env[key];
  }
  Object.assign(env, { SNPF_USER: "u", SNPF_PASS: "p", NO_COLOR: "1" });
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** A loopback instance serving one un-namespaced table with a hostile name. */
async function startHostileInstance() {
  const tables = {
    sys_scope: [{ sys_id: "a".repeat(32), scope: "x_acme_app" }],
    sys_db_object: [{ sys_id: "b".repeat(32), name: HOSTILE }],
  };
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const table = url.pathname.replace("/api/now/table/", "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: tables[table] ?? [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

test("CLI text and github output carry no forged command or escape", async () => {
  const instance = await startHostileInstance();
  const dir = mkdtempSync(join(tmpdir(), "snpf-sec5-"));
  writeFileSync(
    join(dir, "preflight.config.json"),
    JSON.stringify({ scope: "x_acme_app" }),
  );
  const args = ["run", "--instance", instance.url, "--only", "table-namespace"];
  try {
    const text = await runCli(args, dir);
    assert.equal(text.status, 1, text.stderr);
    const row = text.stdout
      .split("\n")
      .find((line) => line.includes("table-namespace:"));
    assert.ok(row, text.stdout);
    // The whole message stayed on its row: the payload is on the same line.
    assert.match(row, /pwned/);
    assert.doesNotMatch(text.stdout, /^\s*::/m);
    assert.doesNotMatch(text.stdout, /[\u001b\u009b]/);
    assert.doesNotMatch(text.stderr, /^\s*::|[\u001b\u009b]/m);

    const json = await runCli([...args, "--json"], dir);
    const results = JSON.parse(json.stdout).runs[0].report.results;
    for (const r of results) assertNeutral(r.message);

    const github = await runCli([...args, "--format", "github"], dir);
    assert.equal(github.status, 1, github.stderr);
    const commands = github.stdout.split("\n").filter((l) => /^::/.test(l));
    // Exactly one annotation per result, none of them forged by the payload.
    assert.equal(
      commands.filter((l) => /^::(error|warning|notice)[ :]/.test(l)).length,
      results.length,
      github.stdout,
    );
    assert.ok(commands.every((l) => !/^::error::pwned/.test(l)));
    assert.doesNotMatch(github.stdout, /[\u001b\u009b]/);
  } finally {
    instance.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
