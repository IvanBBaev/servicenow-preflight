// `run --format release` (N-24) end to end against local 127.0.0.1
// instances: the extra read only when requested, the verdict and exit code
// unchanged, author names in no other output (formats, trace, recording),
// `--output release=<file>`, `--replay`, `--all`, no release configured, and
// the commands that refuse the format.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const SET = "0123456789abcdef0123456789abcdef";
const AUTHORS = /alice\.author|bob\.builder/;

function runCli(args, { cwd = tmpdir(), env = {} } = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_") || key.startsWith("GITHUB_")) delete clean[key];
  }
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...clean, SNPF_USER: "ci.user", SNPF_PASS: "secret", ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * A local instance answering every table with its seeded rows (the query is
 * ignored, the requested fields are honoured). `state.fields` logs each
 * request's table and `sysparm_fields`.
 */
async function startInstance(tables) {
  const state = { tables, fields: [] };
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const [table, sysId] = url.pathname
      .replace("/api/now/table/", "")
      .split("/");
    const fields = url.searchParams.get("sysparm_fields");
    state.fields.push({ table, fields: fields ?? "" });
    const keep = fields ? fields.split(",") : undefined;
    const rows = (state.tables[table] ?? []).map((row) =>
      keep
        ? Object.fromEntries(
            Object.entries(row).filter(([k]) => keep.includes(k)),
          )
        : row,
    );
    if (sysId !== undefined) {
      const row = rows.find((r) => r.sys_id === sysId);
      res.writeHead(row ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(row ? { result: row } : { error: {} }));
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "x-total-count": String(rows.length),
    });
    res.end(JSON.stringify({ result: rows }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    authorReads: () =>
      state.fields.filter((f) =>
        /sys_created_by|sys_updated_by/.test(f.fields),
      ),
    async stop() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

const releaseRows = (state = "complete") => ({
  sys_update_set: [{ sys_id: SET, name: "Release 1", state }],
  sys_update_xml: [
    {
      sys_id: "a".repeat(32),
      update_set: SET,
      name: `sys_script_${"1".repeat(32)}`,
      action: "INSERT_OR_UPDATE",
      target_name: "Rule one",
      sys_created_by: "alice.author",
      sys_updated_by: "bob.builder",
      sys_updated_on: "2026-12-01 10:00:00",
      sys_mod_count: "1",
      payload: "<xml>secret payload text</xml>",
    },
    {
      sys_id: "b".repeat(32),
      update_set: SET,
      name: `sys_script_${"2".repeat(32)}`,
      action: "DELETE",
      target_name: "Rule two",
      sys_created_by: "alice.author",
      sys_updated_by: "alice.author",
      sys_updated_on: "2026-12-01 11:00:00",
      sys_mod_count: "2",
      payload: "<xml>secret payload text</xml>",
    },
  ],
  sys_db_object: [
    { sys_id: "c".repeat(32), name: "sys_metadata", super_class: "" },
    { sys_id: "d".repeat(32), name: "sys_script", super_class: "c".repeat(32) },
  ],
});

const GATE = ["--update-set", SET, "--only", "update-set-state"];

test("CLI: the release read happens only for the release format; verdict and exit code are unchanged", async () => {
  const instance = await startInstance(releaseRows());
  try {
    const plain = await runCli(["run", "-i", instance.url, ...GATE]);
    assert.equal(
      instance.authorReads().length,
      0,
      "no author read without the format",
    );
    const release = await runCli([
      "run",
      "-i",
      instance.url,
      ...GATE,
      "--format",
      "release",
    ]);
    assert.equal(release.status, plain.status, release.stderr);
    assert.equal(release.status, 0, release.stderr);
    assert.ok(instance.authorReads().length > 0);
    for (const { fields } of instance.state.fields) {
      assert.doesNotMatch(fields, /(^|,)payload(,|$)/);
    }
    const out = release.stdout;
    assert.match(
      out,
      /^### holdshort release content — preflight\n\n\*\*Gate verdict: ✅ passed\*\* — 1 passed, 0 warnings, 0 failed\n/,
    );
    assert.match(out, /Coverage \\\(update set\\\)/);
    assert.match(
      out,
      /\*\*Release:\*\* update set `0123456789abcdef0123456789abcdef` — 2 records, 1 delete\./,
    );
    assert.match(
      out,
      /\| `sys_script` \| `sys_script_2{32}` \| Rule two \| alice\.author \|/,
    );
    assert.match(out, /\| bob\.builder \| 0 \| 1 \|/);
    assert.doesNotMatch(out, /secret payload text|127\.0\.0\.1/);
    // The coverage line is in the document, not repeated on stderr.
    assert.doesNotMatch(release.stderr, /Coverage/);

    // A failing gate: the format changes neither the verdict nor the exit.
    instance.state.tables = releaseRows("in progress");
    const failedPlain = await runCli(["run", "-i", instance.url, ...GATE]);
    const failed = await runCli([
      "run",
      "-i",
      instance.url,
      ...GATE,
      "--format",
      "release",
      "--fail-on",
      "warn",
    ]);
    assert.equal(failedPlain.status, 1);
    assert.equal(failed.status, 1);
    assert.match(
      failed.stdout,
      /\*\*Gate verdict: ❌ failed\*\* — 0 passed, 0 warnings, 1 failed \(`--fail-on warn`/,
    );
  } finally {
    await instance.stop();
  }
});

/** Every file under `dir`, recursively, as text. */
function allText(dir) {
  let text = "";
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    text += statSync(path).isDirectory()
      ? allText(path)
      : readFileSync(path, "utf8");
  }
  return text;
}

test("CLI: author names appear only in the release output, never in other formats, the trace or a recording", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-release-cli-"));
  try {
    mkdirSync(join(dir, "out"));
    const formats = [
      "markdown",
      "junit",
      "sarif",
      "github",
      "azure",
      "gitlab",
      "sonar",
    ];
    const res = await runCli(
      [
        "run",
        "-i",
        instance.url,
        ...GATE,
        "--format",
        "json",
        "--output",
        "release=out/release.md",
        ...formats.flatMap((f) => ["--output", `${f}=out/report.${f}`]),
        "--trace",
        "out/trace.ndjson",
        "--record",
        "rec",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout + res.stderr, AUTHORS, "json stdout");
    const released = readFileSync(join(dir, "out/release.md"), "utf8");
    assert.match(released, AUTHORS);
    for (const f of formats) {
      const text = readFileSync(join(dir, `out/report.${f}`), "utf8");
      assert.doesNotMatch(text, AUTHORS, f);
    }
    assert.doesNotMatch(
      readFileSync(join(dir, "out/trace.ndjson"), "utf8"),
      AUTHORS,
    );
    // The recording keeps the release read, with authors pseudonymised.
    const recorded = allText(join(dir, "rec"));
    assert.doesNotMatch(recorded, AUTHORS, "recording");
    assert.doesNotMatch(recorded, /secret payload text/);
    assert.match(recorded, /sys_created_by/);
    assert.match(recorded, /user-000\d/);
    const pretty = await runCli(["run", "-i", instance.url, ...GATE]);
    assert.doesNotMatch(pretty.stdout + pretty.stderr, AUTHORS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI: --replay renders the recorded release; a recording without it says so", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-release-replay-"));
  try {
    const live = await runCli(
      [
        "run",
        "-i",
        instance.url,
        ...GATE,
        "--format",
        "release",
        "--record",
        "with",
      ],
      { cwd: dir },
    );
    assert.equal(live.status, 0, live.stderr);
    await runCli(["run", "-i", instance.url, ...GATE, "--record", "without"], {
      cwd: dir,
    });
    const replay = await runCli(
      ["run", "--replay", "with", ...GATE, "--format", "release"],
      { cwd: dir },
    );
    assert.equal(replay.status, live.status, replay.stderr);
    assert.match(
      replay.stdout,
      /^> Replayed from with recorded \S+\n\n### holdshort release content/,
    );
    const body = replay.stdout.split("\n\n").slice(1).join("\n\n");
    // Same document as the live run, with the authors pseudonymised.
    const pseudonyms = live.stdout
      .replace(/alice\.author/g, "user-0001")
      .replace(/bob\.builder/g, "user-0002");
    assert.equal(body, pseudonyms);
    const missing = await runCli(
      ["run", "--replay", "without", ...GATE, "--format", "release"],
      { cwd: dir },
    );
    assert.equal(missing.status, live.status, missing.stderr);
    assert.match(
      missing.stdout,
      /⚠️ \*\*Release content not available for update set `0123456789abcdef0123456789abcdef`: the recording has no response for the release read \\\(record the run with --format release\\\)\. No record is listed, which does not mean the release is empty\.\*\*/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI: --all renders a roll-up and one block per instance", async () => {
  const dev = await startInstance(releaseRows());
  const prod = await startInstance(releaseRows("in progress"));
  const dir = mkdtempSync(join(tmpdir(), "snpf-release-all-"));
  try {
    mkdirSync(join(dir, ".preflight"));
    writeFileSync(
      join(dir, ".preflight", "instances.json"),
      JSON.stringify({
        version: 1,
        instances: {
          dev: { url: dev.url, stage: "dev", promotesTo: "prod" },
          prod: { url: prod.url, stage: "prod", promotesTo: null },
        },
      }),
    );
    const res = await runCli(["run", "--all", ...GATE, "--format", "release"], {
      cwd: dir,
    });
    assert.equal(res.status, 1, res.stderr);
    assert.match(
      res.stdout,
      /^\*\*dev\*\* ✅ · \*\*prod\*\* ❌\n\n### holdshort release content — dev\n/,
    );
    assert.match(
      res.stdout,
      /\n### holdshort release content — prod\n\n\*\*Gate verdict: ❌ failed\*\*/,
    );
    assert.equal(res.stdout.match(/\*\*Release:\*\* update set/g)?.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await dev.stop();
    await prod.stop();
  }
});

test("CLI: no update set or scope, --output release=<file>, and commands that refuse it", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-release-misc-"));
  try {
    const none = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--only",
        "instance-url-configured",
        "--output",
        "release=release.md",
      ],
      { cwd: dir },
    );
    assert.equal(none.status, 0, none.stderr);
    assert.doesNotMatch(none.stdout, /release content/, "stdout stays pretty");
    const file = readFileSync(join(dir, "release.md"), "utf8");
    assert.match(
      file,
      /^### holdshort release content — preflight\n\n\*\*Gate verdict: ✅ passed\*\*/,
    );
    assert.match(file, /_No release to describe: the run named no update set/);
    assert.equal(instance.authorReads().length, 0);

    for (const args of [
      ["doctor", "-i", instance.url, "--format", "release"],
      ["drift", "dev", "prod", "--output", "release=x.md"],
      ["sync", "dev", "--format", "release"],
    ]) {
      const res = await runCli(args, { cwd: dir });
      assert.equal(res.status, 2, args.join(" "));
      assert.match(res.stderr, /--format release applies to run only/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

// --- release-json ------------------------------------------------------------------

test("CLI: --format release-json is the release as a document; verdict and exit code are unchanged", async () => {
  const instance = await startInstance(releaseRows());
  const dir = mkdtempSync(join(tmpdir(), "snpf-release-json-"));
  try {
    const plain = await runCli(["run", "-i", instance.url, ...GATE]);
    assert.equal(instance.authorReads().length, 0);
    const res = await runCli(
      [
        "run",
        "-i",
        instance.url,
        ...GATE,
        "--format",
        "release-json",
        "--output",
        "release-json=out/release.json",
        "--output",
        "json=gate.json",
      ],
      { cwd: dir },
    );
    assert.equal(res.status, plain.status, res.stderr);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(instance.authorReads().length > 0);
    for (const { fields } of instance.state.fields) {
      assert.doesNotMatch(fields, /(^|,)payload(,|$)/);
    }
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.schemaVersion, 1);
    assert.equal(doc.tool.name, "holdshort");
    assert.match(doc.tool.version, /^\d+\.\d+\.\d+/);
    assert.equal(doc.runs.length, 1);
    const [run] = doc.runs;
    assert.equal(run.instance, null);
    assert.equal(run.verdict.gate, "passed");
    assert.deepEqual(run.verdict.summary, {
      pass: 1,
      warn: 0,
      fail: 0,
      error: 0,
    });
    assert.equal(run.coverage.source, "update set");
    assert.equal(run.release.status, "complete");
    assert.equal(run.release.target, SET);
    assert.equal(run.release.content.records, 2);
    assert.deepEqual(run.release.content.deletes.records, [
      {
        class: "sys_script",
        record: `sys_script_${"2".repeat(32)}`,
        name: "Rule two",
        action: "DELETE",
        deletedBy: "alice.author",
      },
    ]);
    assert.doesNotMatch(res.stdout, /secret payload text|127\.0\.0\.1/);
    // The coverage is in the document, not repeated on stderr.
    assert.doesNotMatch(res.stderr, /Coverage/);
    // The file holds the same document (but for its timestamp).
    const file = JSON.parse(
      readFileSync(join(dir, "out", "release.json"), "utf8"),
    );
    assert.deepEqual(file.runs, doc.runs);
    // Author names stay out of the JSON report written beside it.
    assert.doesNotMatch(readFileSync(join(dir, "gate.json"), "utf8"), AUTHORS);

    // A failing gate with --fail-on warn: same exit code, said in the verdict.
    instance.state.tables = releaseRows("in progress");
    const failed = await runCli([
      "run",
      "-i",
      instance.url,
      ...GATE,
      "--format",
      "release-json",
      "--fail-on",
      "warn",
    ]);
    assert.equal(failed.status, 1);
    const verdict = JSON.parse(failed.stdout).runs[0].verdict;
    assert.equal(verdict.gate, "failed");
    assert.equal(verdict.failOn, "warn");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
  }
});

test("CLI: release-json under a spent budget, --replay, --all and no release", async () => {
  const instance = await startInstance(releaseRows());
  const prod = await startInstance(releaseRows("in progress"));
  const dir = mkdtempSync(join(tmpdir(), "snpf-release-json-"));
  try {
    // A spent request budget: exit 3, no gate verdict, the release not read.
    const spent = await runCli(
      [
        "run",
        "-i",
        instance.url,
        ...GATE,
        "--format",
        "release-json",
        "--max-requests",
        "1",
      ],
      { cwd: dir },
    );
    assert.equal(spent.status, 3, spent.stderr);
    const [cut] = JSON.parse(spent.stdout).runs;
    assert.equal(cut.verdict.gate, "unknown");
    assert.equal(cut.verdict.partial, true);
    assert.deepEqual(cut.verdict.partialReasons, ["max-requests"]);
    assert.equal(cut.release.status, "unavailable");
    assert.equal(cut.release.content, null);
    assert.match(cut.release.reason, /request budget \(--max-requests\)/);

    // --replay: a replay object on the run, the document still valid JSON.
    const live = await runCli(
      [
        "run",
        "-i",
        instance.url,
        ...GATE,
        "--format",
        "release-json",
        "--record",
        "with",
      ],
      { cwd: dir },
    );
    assert.equal(live.status, 0, live.stderr);
    const replay = await runCli(
      ["run", "--replay", "with", ...GATE, "--format", "release-json"],
      { cwd: dir },
    );
    assert.equal(replay.status, 0, replay.stderr);
    const [replayed] = JSON.parse(replay.stdout).runs;
    assert.equal(replayed.replay.dir, "with");
    assert.equal(replayed.release.content.records, 2);

    // No update set or scope: status none, no author read.
    const before = instance.authorReads().length;
    const none = await runCli(
      [
        "run",
        "-i",
        instance.url,
        "--only",
        "instance-url-configured",
        "--json",
        "--output",
        "release-json=release.json",
      ],
      { cwd: dir },
    );
    assert.equal(none.status, 0, none.stderr);
    const bare = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
    assert.equal(bare.runs[0].release.status, "none");
    assert.equal(instance.authorReads().length, before);

    // --all: one run per instance, named.
    mkdirSync(join(dir, ".preflight"));
    writeFileSync(
      join(dir, ".preflight", "instances.json"),
      JSON.stringify({
        version: 1,
        instances: {
          dev: { url: instance.url, stage: "dev", promotesTo: "prod" },
          prod: { url: prod.url, stage: "prod", promotesTo: null },
        },
      }),
    );
    const all = await runCli(
      ["run", "--all", ...GATE, "--format", "release-json"],
      { cwd: dir },
    );
    assert.equal(all.status, 1, all.stderr);
    assert.deepEqual(
      JSON.parse(all.stdout).runs.map((r) => [r.instance, r.verdict.gate]),
      [
        ["dev", "passed"],
        ["prod", "failed"],
      ],
    );

    for (const args of [
      ["doctor", "-i", instance.url, "--format", "release-json"],
      ["drift", "dev", "prod", "--output", "release-json=x.json"],
    ]) {
      const res = await runCli(args, { cwd: dir });
      assert.equal(res.status, 2, args.join(" "));
      assert.match(res.stderr, /--format release-json applies to run only/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await instance.stop();
    await prod.stop();
  }
});
