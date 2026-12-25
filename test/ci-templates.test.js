/**
 * The Bitbucket Pipelines and Jenkins templates (`ci/bitbucket/`,
 * `ci/jenkins/`). Raw-text assertions, no YAML or Groovy dependency: the
 * shape of each file, the pinned CLI version, the report paths, and that a
 * credential only ever reaches the CLI through the environment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { planInit } from "../build/init.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const PKG = JSON.parse(read("package.json"));
const VERSION = PKG.version.replaceAll(".", "\\.");
const BITBUCKET = "ci/bitbucket/bitbucket-pipelines.yml";
const JENKINS = "ci/jenkins/Jenkinsfile";
const TEMPLATES = [
  ["ci/gitlab/servicenow-preflight.gitlab-ci.yml", "#"],
  ["ci/azure/servicenow-preflight.yml", "#"],
  [BITBUCKET, "#"],
  [JENKINS, "//"],
];

/** A file without its comment lines (`#` for YAML, `//` for Groovy). */
const active = (text, marker) =>
  text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(marker))
    .join("\n");

const HELP = spawnSync(
  process.execPath,
  [join(ROOT, "bin", "servicenow-preflight.cjs"), "run", "--help"],
  { encoding: "utf8" },
).stdout;

test("the Bitbucket and Jenkins templates are what init writes by default", () => {
  // One source: `init --ci bitbucket|jenkins` with the default answers, at
  // this package's version, is the shipped template byte for byte.
  for (const [ci, file] of [
    ["bitbucket", BITBUCKET],
    ["jenkins", JENKINS],
  ]) {
    const op = planInit({ auth: "basic", multi: false, ci }, PKG.version).find(
      (o) => o.kind === "create" && o.path !== "preflight.config.json",
    );
    assert.equal(op.content, read(file), file);
  }
});

test("the two templates use only flags the CLI has", () => {
  for (const file of [BITBUCKET, JENKINS]) {
    const flags = new Set(
      [...read(file).matchAll(/(?<![\w-])--([a-z][a-z-]+)/g)].map(
        (m) => `--${m[1]}`,
      ),
    );
    flags.delete("--yes");
    flags.delete("--registry"); // an npm option (RR-18), not a CLI flag
    assert.ok(flags.has("--output"), file);
    for (const flag of flags)
      assert.ok(HELP.includes(flag), `${file}: ${flag}`);
  }
});

test("the Bitbucket template is plain block YAML with known keys only", () => {
  const text = read(BITBUCKET);
  assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
  assert.doesNotMatch(text, /\t|\r| +$/m);
  const KNOWN = new Set([
    "image",
    "definitions",
    "steps",
    "step",
    "name",
    "script",
    "artifacts",
    "pipelines",
    "branches",
    "custom",
    "main",
    "holdshort",
  ]);
  let scalar = -1; // indentation of the folded scalar being read, if any
  let lines = 0;
  for (const line of active(text, "#").split("\n")) {
    if (line === "") continue;
    lines += 1;
    const indent = line.length - line.trimStart().length;
    assert.equal(indent % 2, 0, `odd indentation: ${line}`);
    if (scalar >= 0 && indent > scalar) continue; // a line of the command
    scalar = /^ *- >-$/.test(line) ? indent : -1;
    if (scalar >= 0) continue;
    const item = line.trimStart().replace(/^- /, "");
    const key = /^([a-z][\w-]*):(?: |$)/.exec(item);
    if (key) assert.ok(KNOWN.has(key[1]), `unknown key: ${line}`);
    else assert.match(line, /^ +- [\w.-]+$/, `not a plain list item: ${line}`);
  }
  assert.ok(lines > 15);
  // The anchor is defined once, before both of its uses.
  assert.equal(text.match(/^ +- step: &holdshort$/gm)?.length, 1);
  const uses = [...text.matchAll(/^ +- step: \*holdshort$/gm)];
  assert.equal(uses.length, 2);
  assert.ok(text.indexOf("&holdshort") < uses[0].index);
  assert.match(text, /^image: node:22$/m);
});

test("the Bitbucket template writes JUnit where Bitbucket looks and keeps the reports", () => {
  const text = read(BITBUCKET);
  const yml = active(text, "#");
  assert.match(
    yml,
    new RegExp(
      [
        "^ {8}script:",
        " {10}- >-",
        " {12}npx --yes --registry=https://registry\\.npmjs\\.org/",
        ` {12}holdshort@${VERSION} run`,
        " {12}--output junit=test-results/holdshort\\.xml",
        " {12}--output json=snpf\\.json",
        " {12}--output markdown=snpf\\.md",
        " {8}artifacts:",
        " {10}- snpf\\.json",
        " {10}- snpf\\.md$",
      ].join("\n"),
      "m",
    ),
  );
  // The reason for the path is stated in the file.
  assert.match(text, /^# .*`test-results`/m);
  assert.match(text, /^# .*[Ss]ecured/m);
  // One command, so its exit code is the step's: nothing may swallow it.
  assert.doesNotMatch(yml, /\|\| *true|; *true|set \+e|exit 0/);
});

test("the Jenkinsfile is a declarative pipeline that fails on the CLI's exit code", () => {
  const text = read(JENKINS);
  const groovy = active(text, "//");
  assert.doesNotMatch(text, /\t|\r| +$/m);
  assert.match(groovy, /^pipeline \{$/m);
  assert.match(
    groovy,
    /^ {2}agent \{\n {4}docker \{ image 'node:22' \}\n {2}\}$/m,
  );
  for (const [open, close] of ["{}", "()", "[]"]) {
    assert.equal(
      groovy.split(open).length,
      groovy.split(close).length,
      `unbalanced ${open}${close}`,
    );
  }
  // Both ways to get Node 22 are documented; the NodeJS plugin one in a comment.
  assert.match(text, /^\/\/ .*tools \{ nodejs '[\w-]+' \}/m);
  assert.match(
    groovy,
    new RegExp(
      [
        `^ +holdshort@${VERSION} run \\\\`,
        " +--output junit=snpf-junit\\.xml \\\\",
        " +--output json=snpf\\.json \\\\",
        " +--output markdown=snpf\\.md$",
      ].join("\n"),
      "m",
    ),
  );
  assert.match(
    groovy,
    new RegExp(
      [
        "^ {2}post \\{",
        " {4}always \\{",
        " {6}junit testResults: 'snpf-junit\\.xml', allowEmptyResults: true",
        " {6}archiveArtifacts artifacts: 'snpf\\.json, snpf\\.md', allowEmptyArchive: true",
        " {4}\\}",
        " {2}\\}$",
      ].join("\n"),
      "m",
    ),
  );
  assert.doesNotMatch(
    groovy,
    /returnStatus|catchError|\|\| *true|set \+e|exit 0/,
  );
});

test("Jenkins: no Groovy string that could interpolate a secret", () => {
  const text = read(JENKINS);
  const groovy = active(text, "//");
  // Single-quoted Groovy strings only: a double-quoted one would have Groovy
  // put the secret into the command text. The shell script's own double
  // quotes and `$VAR`s, inside the triple-single-quoted block, are the only
  // ones allowed.
  const [, script] = /sh '''\n([\s\S]*?)\n *'''/.exec(groovy);
  assert.ok(script.includes("npx --yes"));
  const outside = groovy.replace(script, "");
  assert.doesNotMatch(outside, /"/);
  assert.doesNotMatch(outside, /\$/);
  assert.doesNotMatch(groovy, /\$\{/);
  assert.match(
    groovy,
    new RegExp(
      [
        "withCredentials\\(\\[",
        " +usernamePassword\\(",
        " +credentialsId: 'holdshort-servicenow',",
        " +usernameVariable: 'SNPF_USER',",
        " +passwordVariable: 'SNPF_PASS'",
        " +\\)",
        " +\\]\\) \\{",
      ].join("\n"),
    ),
  );
  // The pitfall is named in the file.
  assert.match(text, /^\/\/ .*single-quoted/im);
});

test("no template puts a credential on a command line", () => {
  // Credentials reach the CLI through the environment only: no template
  // names one on a command line, as a flag or as a `$VAR` argument.
  const SECRET =
    /SNPF_(USER|PASS|TOKEN|API_KEY|OAUTH_CLIENT_ID|OAUTH_CLIENT_SECRET)\b/;
  for (const [file, marker] of TEMPLATES) {
    const text = active(read(file), marker);
    for (const line of text.split("\n")) {
      if (!/npx|holdshort@|--[a-z]/.test(line)) continue;
      assert.doesNotMatch(line, SECRET, `${file}: ${line}`);
      assert.doesNotMatch(
        line,
        /--(user|password|token|api-key)\b/,
        `${file}: ${line}`,
      );
    }
  }
  for (const file of [BITBUCKET, JENKINS]) {
    const text = active(read(file), file === JENKINS ? "//" : "#");
    assert.doesNotMatch(text, /\$\{?SNPF_/, file);
    assert.doesNotMatch(text, /SNPF_PASSWORD/, file);
  }
});

test("every auth and instance variant keeps the same guarantees", () => {
  for (const auth of ["basic", "oauth-client", "bearer", "mtls"]) {
    for (const multi of [false, true]) {
      const answers = {
        auth,
        multi,
        ...(multi ? { instanceUrl: "https://acme-dev.service-now.com" } : {}),
      };
      const content = (ci) =>
        planInit({ ...answers, ci }, "1.2.3").find(
          (o) => o.kind === "create" && /^(bitbucket|Jenkins)/.test(o.path),
        ).content;

      const yml = content("bitbucket");
      assert.doesNotMatch(active(yml, "#"), /SNPF_/, `${auth}: env only`);
      assert.match(
        yml,
        new RegExp(`holdshort@1\\.2\\.3 run${multi ? " dev" : ""}$`, "m"),
      );

      const groovy = active(content("jenkins"), "//");
      const [, script] = /sh '''\n([\s\S]*?)\n *'''/.exec(groovy);
      const outside = groovy.replace(script, "");
      assert.doesNotMatch(outside, /"|\$/, `${auth}: single-quoted Groovy`);
      assert.match(outside, /withCredentials\(\[\n/, auth);
      for (const [open, close] of ["{}", "()", "[]"]) {
        assert.equal(
          groovy.split(open).length,
          groovy.split(close).length,
          `${auth}: unbalanced ${open}${close}`,
        );
      }
      // The last command of the script is the CLI: its exit code is the step's.
      assert.match(script.trimEnd(), /--output markdown=snpf\.md$/, auth);
    }
  }
});
