// Shared by the credential-command tests (N-30). The helper is a small node
// script run as `"<node>" "<script>" <mode>`, so the suite runs the same on
// Windows: no shell, no .cmd shims, no POSIX tools.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, UsageError } from "../../build/config.js";

export const BIN = fileURLToPath(
  new URL("../../bin/servicenow-preflight.cjs", import.meta.url),
);

export const HELPERS = mkdtempSync(join(tmpdir(), "snpf-n30-helpers-"));
export const HELPER = join(HELPERS, "helper.mjs");
writeFileSync(
  HELPER,
  `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const [mode, arg, extra] = process.argv.slice(2);
switch (mode) {
  case "ok":
    process.stdout.write(" fake pass value\\r\\n");
    break;
  case "print":
    // The argument, padded with spaces and ended with a CRLF.
    process.stdout.write("  " + arg + "  \\r\\n");
    break;
  case "cat":
    process.stdout.write(readFileSync(arg));
    break;
  case "fail":
    process.stdout.write("LEAKED-STDOUT");
    process.stderr.write("LEAKED-STDERR");
    process.exit(3);
    break;
  case "sleep":
    setTimeout(() => {}, 120000);
    break;
  case "empty":
    process.stdout.write("\\n");
    break;
  case "lines":
    process.stdout.write("fake-pass\\nlogin: someone\\n");
    break;
  case "marker":
    writeFileSync(arg, "ran");
    process.stdout.write("marker-pass\\n");
    break;
  case "count":
    // One line per run in the file "arg"; prints "extra".
    appendFileSync(arg, "ran\\n");
    process.stdout.write(extra + "\\n");
    break;
}
`,
);

/** Remove the helper directory; call from `test.after`. */
export function removeHelpers() {
  rmSync(HELPERS, { recursive: true, force: true });
}

/** The command line that runs the helper in `mode`. */
export function cmd(mode, ...args) {
  const parts = [process.execPath, HELPER, mode, ...args];
  return parts.map((p) => `"${p}"`).join(" ");
}

/** A fresh project directory; `files` maps names to contents. */
export function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-n30-"));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

export async function load(env, { files, ...opts } = {}) {
  const dir = project(files);
  const warnings = [];
  try {
    const loaded = await loadConfig(dir, {
      env,
      onWarning: (m) => warnings.push(m),
      ...opts,
    });
    return { loaded, warnings };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function refusal(env, opts) {
  try {
    await load(env, opts);
  } catch (err) {
    assert.ok(err instanceof UsageError, String(err));
    return err.message;
  }
  assert.fail("expected a UsageError");
}

/** A marker path the helper writes when it runs, and a check it did not. */
export function marker() {
  const path = join(HELPERS, `marker-${Math.random().toString(36).slice(2)}`);
  return {
    path,
    assertNotRun(label) {
      assert.ok(!existsSync(path), `${label}: the command ran`);
    },
  };
}

/** The parent environment without any `SNPF_*` variable. */
export function cleanEnv() {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("SNPF_")) delete clean[key];
  }
  return clean;
}

export function cli(args, env, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...cleanEnv(), ...env },
    encoding: "utf8",
    timeout: 120_000,
  });
}
