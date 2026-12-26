import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { findingId } from "../build/findings.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);

/**
 * Run the built CLI in `cwd` with an unreachable instance and a missing
 * config file in the environment: `diff` must touch neither.
 */
function runCli(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      SNPF_INSTANCE: "http://127.0.0.1:1",
      SNPF_CONFIG: join(cwd, "missing.json"),
    },
  });
}

function finding(check, n, extra = {}) {
  const location = {
    table: "sys_script_include",
    sysId: `0000000000000000000000000000000${String(n)}`,
    recordName: `Record ${String(n)}`,
    field: "script",
    line: 10 + n,
  };
  return {
    id: findingId(check, "k", location),
    kind: "k",
    message: `hit ${String(n)}`,
    location,
    ...extra,
  };
}

function row(name, status, findings, extra = {}) {
  return {
    name,
    status,
    message: `${name} ${status}`,
    ...(findings ? { findings } : {}),
    ...extra,
  };
}

function envelope(results, { run = {}, report = {} } = {}) {
  return {
    schemaVersion: 1,
    tool: { name: "holdshort", version: "1.2.3" },
    generatedAt: "2026-01-02T03:04:05.000Z",
    ok: false,
    runs: [
      {
        instance: "dev",
        url: "https://dev.example.com",
        ...run,
        report: { ok: false, results, summary: {}, ...report },
      },
    ],
  };
}

/** A temp dir holding `old.json` and `new.json`; removed by the caller. */
function project(oldDoc, newDoc) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-diff-"));
  const write = (name, doc) => {
    writeFileSync(
      join(dir, name),
      typeof doc === "string" ? doc : JSON.stringify(doc),
    );
  };
  write("old.json", oldDoc);
  write("new.json", newDoc);
  return dir;
}

function withProject(oldDoc, newDoc, fn) {
  const dir = project(oldDoc, newDoc);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const OLD = envelope([
  row("secret-in-scripts", "fail", [
    finding("secret-in-scripts", 1),
    finding("secret-in-scripts", 2, { baselined: true }),
  ]),
  row("log-leftovers", "warn", [finding("log-leftovers", 5)]),
  row("atf-coverage", "fail"),
  row("clean", "pass"),
]);
const NEW = envelope([
  row("secret-in-scripts", "fail", [
    finding("secret-in-scripts", 2, { baselined: true }),
    finding("secret-in-scripts", 3),
  ]),
  row("log-leftovers", "pass"),
  row("clean", "pass"),
]);

test("diff prints new, fixed and unchanged findings per check and exits 0", () => {
  withProject(OLD, NEW, (dir) => {
    const res = runCli(["diff", "old.json", "new.json"], dir);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    const out = res.stdout;
    assert.match(out, /^holdshort diff: old\.json → new\.json\n/);
    assert.match(out, /old: 2026-01-02T03:04:05\.000Z, holdshort 1\.2\.3, dev/);
    assert.match(out, /\nsecret-in-scripts: fail\n/);
    assert.match(
      out,
      /\+ \[fail\] hit 3 — Record 3 \(sys_script_include\/00000000000000000000000000000003\.script:13\)/,
    );
    assert.match(out, /- hit 1 — Record 1 \(/);
    assert.match(out, /= hit 2 — Record 2 \(.*\) \(baselined\)/);
    assert.match(out, /\nlog-leftovers: warn → pass\n {2}- hit 5/);
    assert.match(
      out,
      /\natf-coverage: not run in the new report \(was fail\)\n {2}\? not confirmed fixed: the check did not run in the new report\n {2}\? atf-coverage fail/,
    );
    assert.doesNotMatch(out, /\nclean:/);
    // New findings come before fixed and unchanged ones.
    assert.ok(out.indexOf("+ [fail] hit 3") < out.indexOf("- hit 1"));
    assert.ok(out.indexOf("- hit 1") < out.indexOf("= hit 2"));
    assert.match(
      out,
      /\n1 new, 2 fixed, 1 unchanged, 1 not confirmed fixed; 1 check changed status; 1 check not run in the new report\n$/,
    );
  });
});

test("diff --fail-on-new exits 1 on a new failing finding, 0 without one", () => {
  withProject(OLD, NEW, (dir) => {
    const res = runCli(["diff", "old.json", "new.json", "--fail-on-new"], dir);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /1 new, 2 fixed/);
  });
  // The reverse direction: the only new finding there is a warn.
  const calm = envelope([
    row("secret-in-scripts", "fail", [finding("secret-in-scripts", 2)]),
    row("log-leftovers", "warn", [finding("log-leftovers", 5)]),
  ]);
  const before = envelope([
    row("secret-in-scripts", "fail", [finding("secret-in-scripts", 2)]),
    row("log-leftovers", "pass"),
  ]);
  withProject(before, calm, (dir) => {
    const res = runCli(["diff", "old.json", "new.json", "--fail-on-new"], dir);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\+ \[warn\] hit 5/);
  });
});

test("diff --fail-on-new fails closed on findings cut at the cap", () => {
  const cut = envelope([
    row("secret-in-scripts", "fail", [finding("secret-in-scripts", 1)], {
      findingsTruncated: 12,
    }),
  ]);
  const same = envelope([
    row("secret-in-scripts", "fail", [finding("secret-in-scripts", 1)]),
  ]);
  for (const [oldDoc, newDoc, where] of [
    [cut, same, "the old report"],
    [same, cut, "the new report"],
  ]) {
    withProject(oldDoc, newDoc, (dir) => {
      const plain = runCli(["diff", "old.json", "new.json"], dir);
      assert.equal(plain.status, 0, plain.stderr);
      assert.match(
        plain.stdout,
        new RegExp(
          `! incomplete: findings were cut at the cap in ${where}, so more`,
        ),
      );
      assert.match(
        plain.stdout,
        /0 new, 0 fixed, 1 unchanged; 1 check incomplete/,
      );
      const gated = runCli(
        ["diff", "old.json", "new.json", "--fail-on-new"],
        dir,
      );
      assert.equal(gated.status, 1, gated.stderr);
    });
  }
});

test("diff --fail-on-new exits 1 when a check became an error", () => {
  const before = envelope([row("a", "fail", [finding("a", 1)])]);
  const after = envelope([row("a", "error")]);
  withProject(before, after, (dir) => {
    const res = runCli(["diff", "old.json", "new.json", "--fail-on-new"], dir);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stdout, /\na: fail → error\n/);
    assert.match(
      res.stdout,
      /\? not confirmed fixed: the check's read failed in the new report/,
    );
    assert.match(res.stdout, /1 new, 0 fixed, 0 unchanged, 1 not confirmed/);
  });
});

test("diff names a partial run", () => {
  const partial = envelope([row("a", "pass")], {
    report: { partial: true, partialReasons: ["rerun-failed"] },
  });
  const full = envelope([row("a", "fail"), row("b", "fail")]);
  withProject(full, partial, (dir) => {
    // `b` failed and the partial run did not look at it again.
    const res = runCli(["diff", "old.json", "new.json", "--fail-on-new"], dir);
    assert.equal(res.status, 1, res.stderr);
    assert.match(
      res.stdout,
      /! The new report is of a partial run \(--rerun-failed\)/,
    );
    assert.match(res.stdout, /\nb: not run in the new report \(was fail\)/);
    assert.match(res.stdout, /0 new, 1 fixed, 0 unchanged, 1 not confirmed/);
    const json = JSON.parse(
      runCli(["diff", "old.json", "new.json", "--json"], dir).stdout,
    );
    assert.equal(json.new.partial, true);
    assert.deepEqual(json.new.partialReasons, ["rerun-failed"]);
    assert.equal(json.old.partial, false);
  });
});

test("diff refuses reports of different instances unless allowed", () => {
  const other = envelope([row("a", "pass")], {
    run: { instance: "prod", url: "https://prod.example.com" },
  });
  withProject(OLD, other, (dir) => {
    const res = runCli(["diff", "old.json", "new.json"], dir);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /different instances/);
    assert.match(res.stderr, /--allow-different-instances/);
    const ok = runCli(
      ["diff", "old.json", "new.json", "--allow-different-instances", "--json"],
      dir,
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).sameInstance, false);
    const pretty = runCli(
      ["diff", "old.json", "new.json", "--allow-different-instances"],
      dir,
    );
    assert.match(pretty.stdout, /! The reports are of different instances/);
  });
});

test("diff exits 2 on a file it cannot use, naming the file", () => {
  const cases = [
    ["not json", /new\.json: The report is not valid JSON/],
    [
      { ...NEW, schemaVersion: 2 },
      /new\.json: The report is not a holdshort JSON report \(schemaVersion 1\)/,
    ],
    [
      envelope([{ name: "a", status: "weird", message: "m" }]),
      /new\.json: The report has a result row that is not a holdshort result/,
    ],
    [
      envelope([row("a", "fail", [{ kind: "k", message: "m" }])]),
      /new\.json: The report has a finding that is not a holdshort finding/,
    ],
  ];
  for (const [doc, expected] of cases) {
    withProject(OLD, doc, (dir) => {
      const res = runCli(
        ["diff", "old.json", "new.json", "--fail-on-new"],
        dir,
      );
      assert.equal(res.status, 2, res.stderr);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, expected);
    });
  }
  withProject(OLD, NEW, (dir) => {
    const missing = runCli(["diff", "absent.json", "new.json"], dir);
    assert.equal(missing.status, 2);
    assert.match(
      missing.stderr,
      /Cannot read the report .*absent\.json \(ENOENT\)/,
    );
    const folder = runCli(["diff", "old.json", "."], dir);
    assert.equal(folder.status, 2);
    assert.match(folder.stderr, /is not a regular file/);
  });
});

test("diff checks its arguments", () => {
  withProject(OLD, NEW, (dir) => {
    for (const [argv, expected] of [
      [["diff", "old.json"], /exactly two JSON reports, but got 1/],
      [["diff", "old.json", "new.json", "x.json"], /but got 3/],
      [
        ["diff", "old.json", "new.json", "--format", "sarif"],
        /no sarif format/,
      ],
      [
        ["diff", "old.json", "new.json", "--output", "junit=x.xml"],
        /no junit format/,
      ],
      [["diff", "old.json", "new.json", "--fail-on", "warn"], /--fail-on-new/],
      [
        ["diff", "old.json", "new.json", "-i", "https://x.example.com"],
        /--instance does not apply to diff/,
      ],
      [
        ["diff", "old.json", "new.json", "--only", "a"],
        /--only \/ --skip does not apply to diff/,
      ],
      [["run", "--fail-on-new"], /apply to diff only, not run/],
      [["diff", "old.json", "new.json", "--fail-on-nwe"], /--fail-on-new/],
    ]) {
      const res = runCli(argv, dir);
      assert.equal(res.status, 2, `${argv.join(" ")}: ${res.stderr}`);
      assert.match(res.stderr, expected, argv.join(" "));
      assert.equal(res.stdout, "");
    }
  });
});

test("diff --format json prints the documented shape", () => {
  withProject(OLD, NEW, (dir) => {
    for (const flag of [["--json"], ["--format", "json"], ["--format=json"]]) {
      const res = runCli(["diff", "old.json", "new.json", ...flag], dir);
      assert.equal(res.status, 0, res.stderr);
      const doc = JSON.parse(res.stdout);
      assert.deepEqual(Object.keys(doc), [
        "schemaVersion",
        "tool",
        "old",
        "new",
        "sameInstance",
        "checks",
        "totals",
        "gate",
      ]);
      assert.equal(doc.schemaVersion, 1);
      assert.equal(doc.tool.name, "holdshort");
      assert.deepEqual(doc.old, {
        path: "old.json",
        toolVersion: "1.2.3",
        generatedAt: "2026-01-02T03:04:05.000Z",
        instance: "dev",
        url: "https://dev.example.com",
        partial: false,
        partialReasons: [],
      });
      assert.equal(doc.new.path, "new.json");
      assert.equal(doc.sameInstance, true);
      assert.deepEqual(
        doc.checks.map((c) => c.name),
        ["secret-in-scripts", "log-leftovers", "clean", "atf-coverage"],
      );
      const [secrets, logs, clean, atf] = doc.checks;
      assert.deepEqual(Object.keys(secrets), [
        "name",
        "oldStatus",
        "newStatus",
        "statusChanged",
        "incomplete",
        "new",
        "fixed",
        "unchanged",
        "unconfirmed",
      ]);
      assert.deepEqual(secrets.new, [
        { ...finding("secret-in-scripts", 3), status: "fail" },
      ]);
      assert.equal(secrets.unchanged[0].baselined, true);
      assert.equal(logs.statusChanged, true);
      assert.equal(clean.oldStatus, "pass");
      assert.equal("newStatus" in atf, false);
      assert.equal(atf.unconfirmedReason, "not-run");
      assert.deepEqual(doc.totals, {
        new: 1,
        fixed: 2,
        unchanged: 1,
        worsened: 0,
        unconfirmed: 1,
        checks: 4,
        statusChanged: 1,
        notRun: 1,
        added: 0,
        incomplete: 0,
      });
      assert.deepEqual(doc.gate, {
        fail: true,
        newFailing: 1,
        worsened: 0,
        unconfirmed: ["atf-coverage"],
        incomplete: [],
        becameError: [],
      });
    }
  });
});

const HOSTILE = "[x](https://evil.example) @org/team <b> www.evil.example";

test("diff --format markdown neutralises report text", () => {
  const hostile = envelope([
    row("secret-in-scripts", "fail", [
      {
        ...finding("secret-in-scripts", 7),
        message: `${HOSTILE} | cell\nnext ![img](http://t.example/p.png)`,
        location: {
          table: "sys_script",
          sysId: "abc",
          recordName: "@admin [n](https://evil.example)",
        },
      },
    ]),
    row("bad`name|x", "warn"),
  ]);
  withProject(envelope([]), hostile, (dir) => {
    const res = runCli(
      ["diff", "old.json", "new.json", "--format", "markdown"],
      dir,
    );
    assert.equal(res.status, 0, res.stderr);
    const md = res.stdout;
    assert.match(md, /^### holdshort diff — 2 new, 0 fixed, 0 unchanged\n/);
    assert.match(md, /#### New findings \(2\)/);
    // No link, image, mention, HTML or auto-linked URL survives.
    assert.doesNotMatch(md, /\]\(/);
    assert.doesNotMatch(md, /<b>/);
    assert.doesNotMatch(md, /@org|@admin/);
    assert.doesNotMatch(md, /:\/\/evil|:\/\/t\.example/);
    assert.doesNotMatch(md, /www\.evil/);
    assert.ok(
      md.includes(
        "\\[x\\]\\(https:<!-- -->//evil.example\\) @<!-- -->org/team &lt;b&gt; www<!-- -->.evil.example \\| cell next \\!\\[img\\]",
      ),
      md,
    );
    assert.ok(md.includes("@<!-- -->admin \\[n\\]"), md);
    assert.ok(md.includes("`bad'name\\|x`"), md);
    // The finding stays one table row.
    const rowLine = md.split("\n").find((l) => l.includes("evil.example"));
    assert.match(rowLine, /^\| ❌ \| `secret-in-scripts` \| /);
  });
  withProject(OLD, NEW, (dir) => {
    const res = runCli(
      ["diff", "old.json", "new.json", "--format", "markdown"],
      dir,
    );
    const md = res.stdout;
    assert.match(md, /#### Fixed \(2\)/);
    assert.match(md, /#### Not confirmed fixed \(1\)/);
    assert.match(md, /#### Checks that changed \(2\)/);
    assert.match(md, /\| `atf-coverage` \| ❌ fail \| not run \|/);
    assert.match(md, /_1 unchanged finding \(1 baselined\)\._/);
  });
});

test("diff strips terminal control characters from report text", () => {
  const esc = "\u001b";
  const hostile = envelope([
    {
      name: `che${esc}[2Jck`,
      status: "fail",
      message: "m",
      findings: [
        {
          ...finding("check", 1),
          kind: `k${esc}[0m`,
          message: `${esc}]0;owned\u0007red ${esc}[31malert\r\n::error::x \u202e`,
          location: {
            table: "t",
            sysId: "s",
            recordName: `na${esc}[1Ame\u0007`,
          },
        },
      ],
    },
    row("second", "fail", [
      { ...finding("second", 1), message: "##vso[task.setvariable]x" },
    ]),
  ]);
  hostile.tool.version = `1${esc}[31m`;
  hostile.generatedAt = `2026${esc}[31m`;
  hostile.runs[0].instance = `dev${esc}[31m`;
  withProject(envelope([]), hostile, (dir) => {
    for (const format of ["pretty", "markdown", "json"]) {
      const res = runCli(
        ["diff", "old.json", "new.json", "--format", format],
        dir,
      );
      assert.equal(res.status, 0, res.stderr);
      // eslint-disable-next-line no-control-regex -- the point of the test.
      assert.doesNotMatch(res.stdout, /[\u001b\u0007\u202e\r]/, format);
      assert.doesNotMatch(res.stdout, /##vso\[/, format);
      assert.doesNotMatch(res.stdout, /^\s*::error::/m, format);
    }
    const pretty = runCli(["diff", "old.json", "new.json"], dir).stdout;
    assert.match(pretty, /\ncheck: not run in the old report \(now fail\)\n/);
    assert.match(pretty, /\+ \[fail\] red alert ::error::x {2}— name \(t\/s\)/);
  });
});

test("diff --output writes the diff besides stdout", () => {
  withProject(OLD, NEW, (dir) => {
    const res = runCli(
      [
        "diff",
        "old.json",
        "new.json",
        "--output",
        "markdown=out/diff.md",
        "--output",
        "json=diff.json",
      ],
      dir,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^holdshort diff: /);
    assert.match(
      readFileSync(join(dir, "out", "diff.md"), "utf8"),
      /^### holdshort diff — 1 new/,
    );
    assert.equal(
      JSON.parse(readFileSync(join(dir, "diff.json"), "utf8")).totals.new,
      1,
    );
  });
});

test("diff --env picks the run of a multi-instance report", () => {
  const many = {
    ...OLD,
    runs: [
      OLD.runs[0],
      {
        instance: "prod",
        url: "https://prod.example.com",
        report: { results: [row("a", "fail")] },
      },
    ],
  };
  withProject(many, NEW, (dir) => {
    const bare = runCli(["diff", "old.json", "new.json"], dir);
    assert.equal(bare.status, 2);
    assert.match(
      bare.stderr,
      /old\.json: The report holds 2 runs \(dev, prod\)/,
    );
    assert.match(bare.stderr, /--env <name>/);
    const named = runCli(["diff", "old.json", "new.json", "--env", "dev"], dir);
    assert.equal(named.status, 0, named.stderr);
    assert.match(named.stdout, /1 new, 2 fixed, 1 unchanged/);
  });
});

test("diff needs no instance, config or network and writes nothing", () => {
  withProject(OLD, NEW, (dir) => {
    const res = runCli(["diff", "old.json", "new.json"], dir);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(join(dir, ".preflight")), false);
  });
});

test("diff of a report with itself: nothing new, nothing fixed", () => {
  withProject(OLD, OLD, (dir) => {
    const res = runCli(["diff", "old.json", "new.json", "--fail-on-new"], dir);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\n0 new, 0 fixed, 4 unchanged\n$/);
  });
  const clean = envelope([row("clean", "pass")]);
  withProject(clean, clean, (dir) => {
    const res = runCli(["diff", "old.json", "new.json"], dir);
    assert.match(res.stdout, /No finding in either report/);
    assert.match(res.stdout, /\n0 new, 0 fixed, 0 unchanged\n$/);
  });
});
