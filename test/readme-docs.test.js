// RR-34 (DX-7): the README is a short landing page and the reference lives in
// docs/. Every count it states is asserted against the registry, its demo
// sample is real `demo` output, and every relative link and anchor resolves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { defaultChecks } from "../build/index.js";
import { longFlags } from "../build/cli-help.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const README = read("README.md");
const NAMES = defaultChecks.map((c) => c.name);

/** Markdown pages whose links are checked. */
const PAGES = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "SUPPORT.md",
  ...readdirSync(join(ROOT, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`),
];

/** Text with fenced code blocks and inline code spans blanked out. */
function prose(md) {
  return md
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "")
    .replace(/`+[^`\n]*`+/g, "``");
}

/** GitHub's heading anchors, with `-1`, `-2` … suffixes for repeats. */
function anchors(md) {
  const seen = new Map();
  const out = new Set();
  const body = md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "");
  for (const [, text] of body.matchAll(/^#{1,6} +(.+?) *#* *$/gm)) {
    const base = text
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

function countWords(n) {
  const ONES =
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
      " ",
    );
  const TENS =
    "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
  if (n < 20) return ONES[n];
  return TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : "");
}

test("README stays a landing page of at most 300 lines", () => {
  const lines = README.split("\n").length;
  assert.ok(lines <= 300, `README.md has ${lines} lines; move detail to docs/`);
});

test("README states the true number of default checks", () => {
  const m = /<!-- check-count -->(\d+) checks ship in the default suite\./.exec(
    README,
  );
  assert.ok(m, "README lost its check-count line");
  assert.equal(Number(m[1]), defaultChecks.length);
});

test("README's check table names every default check exactly once", () => {
  const section = README.split(/^## What it checks$/m)[1].split(/^## /m)[0];
  const listed = [...section.matchAll(/^\|[^|]+\|(.+)\|$/gm)].flatMap(
    ([, cell]) => [...cell.matchAll(/`([a-z0-9-]+)`/g)].map((x) => x[1]),
  );
  assert.deepEqual([...listed].sort(), [...NAMES].sort());
});

test("docs/checks.md has a row for every default check", () => {
  const rows = [
    ...read("docs/checks.md").matchAll(/^\| `([a-z0-9-]+)` +\|/gm),
  ].map((m) => m[1]);
  assert.deepEqual([...rows].sort(), [...NAMES].sort());
});

test("the site's static copy matches the registry and the Node floor", () => {
  const html = read("site/index.html");
  const word = countWords(defaultChecks.length);
  const counts = [
    ...html.matchAll(/\b([a-z]+(?:-[a-z]+)?) (?:checks|things)\b/gi),
  ]
    .map((m) => m[1].toLowerCase())
    .filter((w) => /^(?:twenty|thirty|forty|fifty|sixty)/.test(w));
  assert.ok(counts.length > 0, "no check count found in site/index.html");
  for (const c of counts) assert.equal(c, word);

  const floor = JSON.parse(read("package.json")).engines.node.replace(
    /^>=\s*/,
    "",
  );
  const stated = [...html.matchAll(/node ≥ ([\d.]+)/gi)].map((m) => m[1]);
  assert.ok(stated.length > 0, "no Node floor found in site/index.html");
  for (const v of stated) assert.equal(v, floor);
  assert.match(
    README,
    new RegExp(`Node\\.js >= ${floor.replace(/\./g, "\\.")}\\b`),
  );
});

test("README's demo sample is real `demo` output", () => {
  const block =
    /<!-- demo-sample:start -->\s*```text\n([\s\S]*?)\n```\s*<!-- demo-sample:end -->/.exec(
      README,
    );
  assert.ok(block, "README lost its demo sample");
  const cwd = mkdtempSync(join(tmpdir(), "snpf-readme-"));
  try {
    const res = spawnSync(
      process.execPath,
      [join(ROOT, "bin/servicenow-preflight.cjs"), "demo"],
      {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          SNPF_CONFIG: join(cwd, "none.json"),
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = new Set(res.stdout.split("\n"));
    for (const line of block[1].split("\n").filter(Boolean)) {
      assert.ok(out.has(line), `not in demo output: ${line}`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("every relative link and anchor in the docs resolves", () => {
  const problems = [];
  for (const page of PAGES) {
    const text = prose(read(page));
    for (const [, raw] of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (/^(?:[a-z]+:|\/\/)/i.test(raw)) continue;
      const [path, anchor] = raw.split("#");
      const target = path ? normalize(join(dirname(page), path)) : page;
      if (!existsSync(join(ROOT, target))) {
        problems.push(`${page}: ${raw} → missing ${target}`);
        continue;
      }
      if (
        anchor &&
        target.endsWith(".md") &&
        !anchors(read(target)).has(anchor)
      ) {
        problems.push(`${page}: ${raw} → no #${anchor} in ${target}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

// RR-43 (CUS-15, OD-13): README, SUPPORT.md and SECURITY.md state the same
// support policy, so a change to one cannot silently contradict the others.
test("README, SUPPORT.md and SECURITY.md state one support policy", () => {
  const pages = {
    "README.md": README.split(/^## Project status$/m)[1]?.split(/^## /m)[0],
    "SUPPORT.md": read("SUPPORT.md"),
    "SECURITY.md": read("SECURITY.md"),
  };
  for (const [page, text] of Object.entries(pages)) {
    assert.ok(text, `${page} lost its support statement`);
    const flat = text.replace(/\*\*/g, "").replace(/\s+/g, " ");
    assert.match(
      flat,
      /single maintainer/,
      `${page}: single-maintainer status`,
    );
    assert.match(flat, /within 7 days/, `${page}: security response target`);
    assert.match(
      flat,
      /latest minor release of the current major version/,
      `${page}: supported versions`,
    );
  }
  assert.match(README, /\]\(SUPPORT\.md\)/, "README links SUPPORT.md");
});

// RC-2: after the rename the docs drifted from the CLI (a variable name that
// is never read, a replay-miss message the CLI no longer prints, examples
// under the alias). These keep the reference pages honest mechanically.

/** Pages that document the CLI (RELEASING.md is about npm/gh, not holdshort). */
const CLI_PAGES = PAGES.filter(
  (p) => p !== "docs/RELEASING.md" && p !== "CONTRIBUTING.md",
);

test("every --flag the docs show is a real CLI option", () => {
  // Global options outside FLAG_HELP, other tools' flags in examples, and the
  // `--flag value` placeholder.
  const known = new Set([
    ...longFlags(),
    "--help",
    "--version",
    "--flag",
    "--save-dev",
    "--global",
    "--body-file",
  ]);
  const unknown = [];
  for (const page of CLI_PAGES) {
    for (const [flag] of read(page).matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)) {
      if (!known.has(flag)) unknown.push(`${page}: ${flag}`);
    }
  }
  assert.deepEqual(unknown, []);
});

test("every SNPF_* variable the docs name is one the code reads", () => {
  const sources = [
    ...readdirSync(join(ROOT, "build"), { recursive: true })
      .filter((f) => f.endsWith(".js"))
      .map((f) => read(`build/${f}`)),
    ...readdirSync(join(ROOT, "ci"), { recursive: true })
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => read(`ci/${f}`)),
    // action.yml's own variables, not its comments.
    read("action.yml").replace(/^\s*#.*$/gm, ""),
  ].join("\n");
  const real = new Set(sources.match(/SNPF_[A-Z0-9_]*[A-Z0-9]/g));
  const unknown = [];
  for (const page of [...CLI_PAGES, "action.yml"]) {
    // A name followed by `<`, `*` or a trailing `_` is a pattern
    // (`SNPF_<ENV>_RPS`, `SNPF_MTLS_*`, `SNPF_PROD_`), not a variable.
    for (const [name] of read(page).matchAll(
      /SNPF_[A-Z0-9_]*[A-Z0-9](?![A-Z0-9_]*[<*])/g,
    )) {
      // `SNPF_PROD_PROXY`: an instance namespace over a real variable.
      const unscoped = name.replace(/^SNPF_[A-Z0-9]+_/, "SNPF_");
      if (!real.has(name) && !real.has(unscoped)) {
        unknown.push(`${page}: ${name}`);
      }
    }
  }
  assert.deepEqual(unknown, []);
});

test("docs examples use the holdshort name, not an alias", () => {
  const stale = [];
  for (const page of CLI_PAGES) {
    for (const [line] of read(page).matchAll(
      /^(?:snpf|servicenow-preflight) .*$/gm,
    )) {
      stale.push(`${page}: ${line}`);
    }
  }
  assert.deepEqual(stale, []);
});

test("docs quote the replay-miss message the CLI prints", () => {
  const cli = read("docs/cli.md").replace(/\s+/g, " ");
  assert.match(cli, /`Replay miss: the recording in <dir> has no response for/);
  assert.match(
    read("build/fixtures/replay.js"),
    /Replay miss: the recording in \$\{dir\} has no response for/,
  );
});
