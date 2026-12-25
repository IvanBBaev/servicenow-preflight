// `--format html` and `--output html=<path>` end to end, on the bundled
// replay sample and on an offline run: no instance, no credentials.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const REPLAY = fileURLToPath(
  new URL("./fixtures/replay-sample", import.meta.url),
);

function cli(args, env = {}, cwd = tmpdir()) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_") || key.startsWith("GITHUB_")) delete clean[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...clean, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
}

const OFFLINE = [
  "run",
  "--only",
  "instance-url-configured",
  "--instance",
  "https://dev12345.service-now.com",
];

const CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">";

/** No script, no link and nothing that loads, in any tag of the document. */
function assertInert(html) {
  assert.doesNotMatch(html, /<(?:script|a|img|link|iframe|form|base)\b/i);
  for (const [tag] of html.matchAll(/<[^>]*>/g)) {
    assert.doesNotMatch(tag, /\b(?:href|src|action|style|on\w+)\s*=/i, tag);
  }
}

test("run --format html prints one self-contained document", () => {
  const json = cli(["run", "--replay", REPLAY, "--json"]);
  const res = cli(["run", "--replay", REPLAY, "--format", "html"]);
  assert.equal(res.status, json.status, res.stderr);
  const html = res.stdout;
  assert.ok(html.startsWith('<!doctype html>\n<html lang="en">\n'));
  assert.ok(html.endsWith("</html>\n"));
  assert.ok(html.includes(CSP));
  assertInert(html);
  // The verdict, the tool version, a time and the replay note are in it.
  const envelope = JSON.parse(json.stdout);
  const { report } = envelope.runs[0];
  assert.match(html, /<title>holdshort — [^<]+ — Failed<\/title>/);
  assert.equal(report.ok, false);
  assert.ok(
    html.includes(`<dt>Tool</dt><dd>holdshort ${envelope.tool.version}</dd>`),
  );
  assert.match(html, /<dt>Generated<\/dt><dd>\d{4}-\d\d-\d\dT[\d:.]+Z<\/dd>/);
  assert.match(html, /<\/header>\n<p class="note">Replayed from /);
  // Every row of the json report is a row of the document.
  for (const r of report.results) {
    assert.ok(html.includes(`<td><code>${r.name}</code></td>`), r.name);
  }
  assert.ok(html.includes(`<li><b>${report.summary.pass}</b> passed</li>`));
});

test("run --output html=<path> writes the file next to the stdout format", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-html-"));
  try {
    const res = cli([...OFFLINE, "--output", "html=out/report.html"], {}, dir);
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /<html/);
    const html = readFileSync(join(dir, "out", "report.html"), "utf8");
    assert.ok(html.startsWith("<!doctype html>\n"));
    assert.ok(html.includes(CSP));
    assert.ok(
      html.includes(
        "<title>holdshort — dev12345.service-now.com — Passed</title>",
      ),
    );
    assert.ok(
      html.includes(
        "<dt>Instance URL</dt><dd>https://dev12345.service-now.com</dd>",
      ),
    );
    assert.ok(html.includes("<code>instance-url-configured</code>"));
    assertInert(html);
    // The `=` form of --format prints the same document shape.
    const eq = cli([...OFFLINE, "--format=html"], {}, dir);
    assert.equal(eq.status, 0, eq.stderr);
    assert.ok(eq.stdout.startsWith("<!doctype html>\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run --fail-on warn shows a warn-only html report as failed", () => {
  const res = cli([
    "run",
    "--only",
    "update-set-state",
    "--instance",
    "https://dev12345.service-now.com",
    "--fail-on",
    "warn",
    "--format",
    "html",
  ]);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stdout, /<header class="banner s-fail">/);
  assert.match(res.stdout, /<p class="verdict">✗ Failed<\/p>/);
  assert.ok(res.stdout.includes("Fail (warning, --fail-on warn)"));
});

test("run --controls adds the control table to the html report", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-html-"));
  try {
    writeFileSync(
      join(dir, "controls.json"),
      JSON.stringify({
        "Instance is <configured>": ["instance-url-configured"],
        "Access control": ["table-crud-acl"],
      }),
    );
    const res = cli(
      [...OFFLINE, "--format", "html", "--controls", "controls.json"],
      {},
      dir,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.ok(
      res.stdout.includes(
        "<p><strong>! Controls: 1 of 2 passed (1 not run)</strong></p>",
      ),
    );
    assert.ok(res.stdout.includes("<td>Instance is &lt;configured&gt;</td>"));
    assertInert(res.stdout);
    // An --output html file is a report that shows the table too.
    const out = cli(
      [...OFFLINE, "--output", "html=r.html", "--controls", "controls.json"],
      {},
      dir,
    );
    assert.equal(out.status, 0, out.stderr);
    assert.ok(
      readFileSync(join(dir, "r.html"), "utf8").includes("<h2>Controls</h2>"),
    );
    // Still refused where no report would show it.
    const none = cli(
      [...OFFLINE, "--format", "junit", "--controls", "controls.json"],
      {},
      dir,
    );
    assert.equal(none.status, 2);
    assert.match(
      none.stderr,
      /--controls adds a table to the markdown and html reports/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift and doctor render the same html document", () => {
  const dir = mkdtempSync(join(tmpdir(), "snpf-html-"));
  try {
    mkdirSync(join(dir, ".preflight", "state"), { recursive: true });
    writeFileSync(
      join(dir, ".preflight", "instances.json"),
      JSON.stringify({
        version: 1,
        instances: {
          staging: { url: "https://staging.service-now.com" },
          prod: { url: "https://prod.service-now.com" },
        },
      }),
    );
    const tests = [
      { id: "x/login-flow", name: "Login Flow", active: true },
      { id: "x/checkout", name: "<b>Checkout</b>", active: true },
    ];
    for (const [name, list] of [
      ["staging", tests],
      ["prod", tests.slice(0, 1)],
    ]) {
      writeFileSync(
        join(dir, ".preflight", "state", `${name}.state.json`),
        JSON.stringify({ instance: name, tests: list, suites: [] }),
      );
    }
    const drift = cli(
      ["drift", "staging", "prod", "--output", "html=drift.html"],
      {},
      dir,
    );
    assert.equal(drift.status, 1, drift.stderr);
    const html = readFileSync(join(dir, "drift.html"), "utf8");
    assert.ok(html.startsWith("<!doctype html>\n"));
    assert.ok(html.includes(CSP));
    assert.match(html, /<p class="verdict">✗ Failed<\/p>/);
    assert.ok(html.includes("<code>test-drift</code>"));
    assert.ok(!html.includes("<b>Checkout</b>"));
    assertInert(html);

    // doctor: a loopback port nothing listens on fails fast.
    const doctor = cli(
      ["doctor", "--instance", "http://127.0.0.1:1", "--format", "html"],
      {},
      dir,
    );
    assert.notEqual(doctor.status, 2, doctor.stderr);
    assert.ok(doctor.stdout.startsWith("<!doctype html>\n"));
    assert.match(doctor.stdout, /<title>holdshort — 127\.0\.0\.1:1 — /);
    assertInert(doctor.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown format still errors and the list names html", () => {
  const res = cli(["run", "--format", "htm"]);
  assert.equal(res.status, 2);
  assert.match(
    res.stderr,
    /Unknown --format "htm"\. Valid formats: .*markdown, html, github/,
  );
  assert.equal(res.stdout, "");
  const out = cli(["run", "--output", "xhtml=x.html"]);
  assert.equal(out.status, 2);
  assert.match(
    out.stderr,
    /Unknown --output format "xhtml"\..*markdown, html, github/,
  );
});

test("list and explain still take pretty or json only", () => {
  for (const command of [["list"], ["explain", "table-crud-acl"]]) {
    const res = cli([...command, "--format", "html"]);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /supports --format pretty or json, not html/);
  }
});

test("help lists html among the formats of run, drift and doctor", () => {
  for (const command of ["run", "drift", "doctor"]) {
    const res = cli([command, "--help"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /markdown, html,\s+github/, command);
  }
});
