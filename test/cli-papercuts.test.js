// RR-42: first-run papercuts (DX-10, DX-11, DX-12, DX-13, DX-15). Each test
// runs the CLI the way a new user does: in an empty directory, no registry.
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

/** Run the CLI in a fresh directory; `setup(cwd)` may seed files first. */
function cli(args, setup) {
  const cwd = mkdtempSync(join(tmpdir(), "snpf-rr42-"));
  try {
    setup?.(cwd);
    const res = spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: cwd },
    });
    return { ...res, out: `${res.stdout}${res.stderr}`, cwd };
  } finally {
    if (!args.includes("init")) rmSync(cwd, { recursive: true, force: true });
  }
}

const INIT_HINT = /holdshort init --multi --instance <url>/;

test("DX-10: drift without a registry names init, not a sync that cannot work", () => {
  const res = cli(["drift", "dev", "prod"]);
  assert.equal(res.status, 2);
  assert.match(res.out, /No manifest for "dev" and "prod", and no registry/);
  assert.match(res.out, INIT_HINT);
});

test("DX-10: sync without a registry names the command that creates one", () => {
  const res = cli(["sync", "dev"]);
  assert.equal(res.status, 2);
  assert.match(res.out, INIT_HINT);
});

test("DX-10: run <env> without a registry names the command that creates one", () => {
  const res = cli(["staging"]);
  assert.equal(res.status, 2);
  assert.match(res.out, /cannot resolve instance "staging"/);
  assert.match(res.out, INIT_HINT);
});

test("DX-11: a subcommand typo gets a did-you-mean, not an instance lookup", () => {
  const res = cli(["docter"]);
  assert.equal(res.status, 2);
  assert.match(res.out, /Unknown command "docter"\. Did you mean: doctor\?/);
  assert.doesNotMatch(res.out, /cannot resolve instance/);
});

test("DX-11: a short instance name is never read as a command typo", () => {
  for (const name of ["dev", "test", "int"]) {
    const res = cli([name]);
    assert.doesNotMatch(res.out, /Unknown command/, name);
    assert.match(res.out, /cannot resolve instance/, name);
  }
});

test("DX-11: a registry instance that looks like a typo still runs as an instance", () => {
  const res = cli(["docter", "--replay", REPLAY], (cwd) => {
    mkdirSync(join(cwd, ".preflight"));
    writeFileSync(
      join(cwd, ".preflight", "instances.json"),
      JSON.stringify({
        version: 1,
        instances: {
          docter: {
            url: "https://dev1.service-now.com",
            stage: "dev",
            promotesTo: null,
          },
        },
      }),
    );
  });
  assert.doesNotMatch(res.out, /Unknown command/);
});

test("RC-3: a short command typo with no registry still gets a did-you-mean", () => {
  for (const [word, command] of [
    ["dmeo", "demo"],
    ["lst", "list"],
  ]) {
    const res = cli([word]);
    assert.equal(res.status, 2, word);
    assert.match(res.out, /cannot resolve instance/, word);
    assert.match(res.out, new RegExp(`Did you mean: ${command}\\?`), word);
  }
  // A plain instance name gets no command suggestion.
  assert.doesNotMatch(cli(["dev"]).out, /Did you mean/);
});

test("RC-3: a word that is no registry instance either gets a did-you-mean", () => {
  const res = cli(["lst"], (cwd) => {
    mkdirSync(join(cwd, ".preflight"));
    writeFileSync(
      join(cwd, ".preflight", "instances.json"),
      JSON.stringify({
        version: 1,
        instances: {
          dev: {
            url: "https://dev1.service-now.com",
            stage: "dev",
            promotesTo: null,
          },
        },
      }),
    );
  });
  assert.equal(res.status, 2);
  assert.match(
    res.out,
    /Unknown instance "lst"\. Known instances: dev\. Did you mean: list\?/,
  );
});

test("RC-3: the global help names both installed aliases", () => {
  const res = cli(["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.out, /Also installed as snpf and servicenow-preflight/);
});

test("DX-11: an unknown option suggests the closest known one", () => {
  const res = cli(["--formt", "json"]);
  assert.equal(res.status, 2);
  assert.match(res.out, /Unknown option "--formt"\. Did you mean: --format/);
  const list = cli(["list", "--jsn"]);
  assert.match(list.out, /Unknown option "--jsn"\. Did you mean: --json\?/);
});

test("DX-12: a replay miss names the recording, not an unreachable instance", () => {
  const res = cli(["run", "--replay", REPLAY, "--scope", "x_rr42_missing"]);
  assert.doesNotMatch(res.out, /Could not reach/);
  assert.match(res.out, /Replay miss: the recording in .* has no response for/);
  assert.match(res.out, /Re-record it: holdshort run --record /);
});

test("DX-13: a bare --timeout number shows duration examples and the unit rule", () => {
  const res = cli(["run", "--timeout", "30"]);
  assert.equal(res.status, 2);
  assert.match(res.out, /Invalid --timeout "30"/);
  assert.match(res.out, /e\.g\. 30s, 2m/);
  assert.match(res.out, /"30s" is 30 seconds/);
  assert.doesNotMatch(res.out, /7d, 24h/);
});

test("DX-13: --max-age keeps its own day-scale examples", () => {
  const res = cli(["drift", "a", "b", "--max-age", "3"]);
  assert.equal(res.status, 2);
  assert.match(res.out, /Invalid --max-age "3".*e\.g\. 7d, 24h/);
});

test("DX-15: init writes a published $schema URL and a scope hint", () => {
  const res = cli([
    "init",
    "--yes",
    "--instance",
    "https://dev1.service-now.com",
  ]);
  try {
    assert.equal(res.status, 0, res.out);
    const config = JSON.parse(
      readFileSync(join(res.cwd, "preflight.config.json"), "utf8"),
    );
    assert.match(config.$schema, /^https:\/\//);
    assert.doesNotMatch(config.$schema, /node_modules/);
    assert.match(res.out, /Set your app scope .*preflight\.config\.json/);
  } finally {
    rmSync(res.cwd, { recursive: true, force: true });
  }
});

test("DX-15: init with a scope gives no scope hint", () => {
  const res = cli([
    "init",
    "--yes",
    "--instance",
    "https://dev1.service-now.com",
    "--scope",
    "x_acme_app",
  ]);
  try {
    assert.equal(res.status, 0, res.out);
    assert.doesNotMatch(res.out, /Set your app scope/);
  } finally {
    rmSync(res.cwd, { recursive: true, force: true });
  }
});
