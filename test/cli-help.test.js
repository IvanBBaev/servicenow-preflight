import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FLAG_HELP,
  HELP_TOPICS,
  SUBCOMMANDS,
  flagsFor,
} from "../build/cli-help.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const CLI_SRC = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");

/**
 * Runs the CLI in an empty directory with an unreachable instance and a
 * missing config file in the environment: help must touch neither.
 */
function runCli(args, env = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "snpf-help-"));
  try {
    return spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        SNPF_INSTANCE: "http://127.0.0.1:1",
        SNPF_CONFIG: join(cwd, "missing.json"),
        ...env,
      },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function longFlags(text) {
  return [...text.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]);
}

function assertShape(text, label) {
  const lines = text.trimEnd().split("\n");
  assert.ok(lines.length <= 50, `${label}: ${lines.length} lines`);
  for (const line of lines) {
    assert.ok(line.length <= 80, `${label}: too wide: ${line}`);
  }
}

test("every subcommand has its own help via --help, -h and help <cmd>", () => {
  const seen = new Set();
  for (const cmd of SUBCOMMANDS) {
    const outputs = [
      [cmd, "--help"],
      [cmd, "-h"],
      ["help", cmd],
    ].map((argv) => {
      const res = runCli(argv);
      assert.equal(res.status, 0, `${argv.join(" ")}: ${res.stderr}`);
      assert.equal(res.stderr, "", argv.join(" "));
      return res.stdout;
    });
    const [help] = outputs;
    assert.equal(outputs[1], help, `${cmd} -h`);
    assert.equal(outputs[2], help, `help ${cmd}`);
    assert.match(help, new RegExp(`^Usage: holdshort ${cmd}\\b`));
    assert.match(help, /\nExamples:\n/, cmd);
    assert.match(help, /-h, --help/, cmd);
    assertShape(help, cmd);
    for (const row of flagsFor(cmd)) {
      for (const flag of longFlags(row.flags)) {
        assert.ok(help.includes(flag), `${cmd} --help lacks ${flag}`);
      }
    }
    assert.ok(!seen.has(help), `${cmd} help is not distinct`);
    seen.add(help);
  }
});

test("RC-8: help examples use the primary command name, not an alias", () => {
  const texts = [
    ["global", runCli(["--help"]).stdout],
    ...SUBCOMMANDS.map((cmd) => [cmd, runCli([cmd, "--help"]).stdout]),
  ];
  for (const [label, text] of texts) {
    const examples = text.split("\nExamples:\n")[1];
    assert.ok(examples, `${label}: no Examples section`);
    for (const line of examples.split("\n\n")[0].split("\n")) {
      assert.doesNotMatch(
        line.trim(),
        /^(snpf|servicenow-preflight)\b|&& (snpf|servicenow-preflight)\b/,
        `${label}: ${line}`,
      );
    }
  }
});

test("no command lists the same flag twice", () => {
  for (const cmd of SUBCOMMANDS) {
    const flags = flagsFor(cmd).flatMap((row) => longFlags(row.flags));
    assert.equal(new Set(flags).size, flags.length, cmd);
  }
});

test("the flag table and the parser agree on every long flag", () => {
  const parsed = new Set(
    [...CLI_SRC.matchAll(/case "(--[a-z][a-z-]*)":/g)].map((m) => m[1]),
  );
  parsed.delete("--version");
  const documented = new Set(FLAG_HELP.flatMap((row) => longFlags(row.flags)));
  documented.delete("--help");
  documented.delete("--version");
  for (const flag of parsed)
    assert.ok(documented.has(flag), `${flag} undocumented`);
  for (const flag of documented)
    assert.ok(parsed.has(flag), `${flag} not parsed`);
});

test("global help lists the commands and points to per-command help", () => {
  for (const argv of [["--help"], ["-h"], ["help"]]) {
    const res = runCli(argv);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    assertShape(res.stdout, argv.join(" "));
    for (const cmd of SUBCOMMANDS) {
      assert.match(res.stdout, new RegExp(`\\n  ${cmd}\\b`), cmd);
    }
    assert.match(res.stdout, /<command> --help/);
    for (const topic of HELP_TOPICS) {
      assert.match(res.stdout, new RegExp(`help ${topic}`), topic);
    }
  }
});

test("help topics print the auth and exit-code references", () => {
  const auth = runCli(["help", "auth"]);
  assert.equal(auth.status, 0, auth.stderr);
  assert.match(auth.stdout, /SNPF_AUTH/);
  assert.match(auth.stdout, /SNPF_PRECEDENCE/);
  const codes = runCli(["help", "exit-codes"]);
  assert.equal(codes.status, 0, codes.stderr);
  for (const code of ["0", "1", "2", "3"]) {
    assert.match(codes.stdout, new RegExp(`\\n {2}${code} {2}`), code);
  }
});

test("help for an unknown command or topic exits 2 with the valid names", () => {
  for (const argv of [
    ["help", "bogus"],
    ["help", "run", "extra"],
  ]) {
    const res = runCli(argv);
    assert.equal(res.status, 2, argv.join(" "));
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Unknown help topic/);
    assert.match(res.stderr, new RegExp(SUBCOMMANDS.join(", ")));
    assert.match(res.stderr, /auth, exit-codes/);
  }
  const typo = runCli(["help", "drfit"]);
  assert.match(typo.stderr, /Did you mean: drift\?/);
});

test("--help wins over invalid or conflicting flags and never runs", () => {
  for (const argv of [
    ["run", "--bogus", "--help"],
    ["run", "--format", "nope", "-h"],
    ["drift", "--help", "--max-age"],
    ["sync", "--help"],
    ["doctor", "--help"],
  ]) {
    const res = runCli(argv, { SNPF_CONFIG: "/nonexistent/x.json" });
    assert.equal(res.status, 0, `${argv.join(" ")}: ${res.stderr}`);
    assert.equal(res.stderr, "", argv.join(" "));
    assert.match(res.stdout, /^Usage:/);
  }
});

test("a --help after the -- separator is not a help request", () => {
  const res = runCli(["drift", "a", "--", "--help"]);
  assert.notEqual(res.status, 0);
  assert.doesNotMatch(res.stdout, /^Usage:/);
});
