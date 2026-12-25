/**
 * F-X-13: `init` — the pure plan, the write guard, the prompts and the CLI.
 */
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
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  appendLines,
  applyInit,
  envHints,
  normaliseAnswers,
  planInit,
} from "../build/init.js";
import { promptInit } from "../build/init-prompt.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(ROOT, "bin", "servicenow-preflight.cjs");
const BASE = { auth: "basic", multi: false, ci: "none" };
const paths = (ops) => ops.map((op) => op.path);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "snpf-init-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Run the CLI with every SNPF_* variable stripped; stdin is a pipe. */
function cli(args, cwd) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SNPF_")) delete env[key];
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    input: "",
    encoding: "utf8",
  });
}

test("the plan per CI provider", () => {
  const files = (ci) => paths(planInit({ ...BASE, ci }, "1.2.3"));
  assert.deepEqual(files("none"), ["preflight.config.json", ".gitignore"]);
  assert.deepEqual(files("github"), [
    "preflight.config.json",
    ".github/workflows/preflight.yml",
    ".gitignore",
  ]);
  assert.deepEqual(files("gitlab"), [
    "preflight.config.json",
    ".gitlab-ci.yml",
    ".gitignore",
  ]);
  assert.deepEqual(files("azure"), [
    "preflight.config.json",
    "azure-pipelines.yml",
    ".gitignore",
  ]);

  assert.deepEqual(files("bitbucket"), [
    "preflight.config.json",
    "bitbucket-pipelines.yml",
    ".gitignore",
  ]);
  assert.deepEqual(files("jenkins"), [
    "preflight.config.json",
    "Jenkinsfile",
    ".gitignore",
  ]);

  const [, github] = planInit({ ...BASE, ci: "github" }, "1.2.3");
  assert.match(
    github.content,
    /uses: IvanBBaev\/servicenow-preflight@v1\.2\.3/,
  );
  assert.match(github.content, /SNPF_PASS: \$\{\{ secrets\.SNPF_PASS \}\}/);
  const [, gitlab] = planInit({ ...BASE, ci: "gitlab" }, "1.2.3");
  assert.match(gitlab.content, /\/v1\.2\.3\/ci\/gitlab\//);
  assert.match(gitlab.content, /SNPF_VERSION: "1\.2\.3"/);
  const [, azure] = planInit({ ...BASE, ci: "azure" }, "1.2.3");
  assert.match(azure.content, /npx --yes holdshort@1\.2\.3 run/);
  assert.match(azure.content, /SNPF_PASS: \$\(SNPF_PASS\)/);
  const [, bitbucket] = planInit({ ...BASE, ci: "bitbucket" }, "1.2.3");
  assert.match(bitbucket.content, /^image: node:22$/m);
  assert.match(bitbucket.content, /^ +holdshort@1\.2\.3 run$/m);
  assert.match(
    bitbucket.content,
    /--output junit=test-results\/holdshort\.xml/,
  );
  assert.match(
    bitbucket.content,
    /# Set SNPF_INSTANCE, SNPF_USER, SNPF_PASS as repository variables/,
  );
  const [, jenkins] = planInit({ ...BASE, ci: "jenkins" }, "1.2.3");
  assert.match(jenkins.content, /docker \{ image 'node:22' \}/);
  assert.match(jenkins.content, /^ +holdshort@1\.2\.3 run \\$/m);
  assert.match(jenkins.content, /usernameVariable: 'SNPF_USER'/);
  assert.match(jenkins.content, /passwordVariable: 'SNPF_PASS'/);
  assert.match(jenkins.content, /junit testResults: 'snpf-junit\.xml'/);
});

test("the Bitbucket and Jenkins pipelines follow --multi, --auth and --instance", () => {
  const content = (ci, extra) =>
    planInit(normaliseAnswers({ ...BASE, ...extra, ci }), "1.2.3").find(
      (op) =>
        op.path === "bitbucket-pipelines.yml" || op.path === "Jenkinsfile",
    ).content;
  const multi = {
    multi: true,
    instanceUrl: "https://acme-dev.service-now.com",
  };
  assert.match(content("bitbucket", multi), /^ +holdshort@1\.2\.3 run dev$/m);
  assert.match(content("jenkins", multi), /^ +holdshort@1\.2\.3 run dev \\$/m);

  // The instance is in the config (or the registry): CI gets no SNPF_INSTANCE.
  const withUrl = { instanceUrl: "https://acme.service-now.com" };
  for (const ci of ["bitbucket", "jenkins"]) {
    assert.match(content(ci, {}), /SNPF_INSTANCE/, ci);
    assert.doesNotMatch(content(ci, withUrl), /SNPF_INSTANCE/, ci);
    assert.doesNotMatch(content(ci, multi), /SNPF_INSTANCE/, ci);
  }

  assert.match(
    content("bitbucket", { ...withUrl, auth: "oauth-client" }),
    /# Set SNPF_OAUTH_CLIENT_ID, SNPF_OAUTH_CLIENT_SECRET as repository variables/,
  );
  assert.match(
    content("bitbucket", { ...withUrl, auth: "bearer" }),
    /# Set SNPF_TOKEN as a repository variable$/m,
  );
  assert.match(
    content("bitbucket", { ...withUrl, auth: "mtls" }),
    /# Set SNPF_MTLS_CERT, SNPF_MTLS_KEY as repository variables/,
  );

  const oauth = content("jenkins", { auth: "oauth-client" });
  assert.match(oauth, /usernameVariable: 'SNPF_OAUTH_CLIENT_ID'/);
  assert.match(oauth, /passwordVariable: 'SNPF_OAUTH_CLIENT_SECRET'/);
  assert.doesNotMatch(oauth, /SNPF_USER|SNPF_PASS/);
  const bearer = content("jenkins", { auth: "bearer" });
  assert.match(
    bearer,
    /string\(credentialsId: 'holdshort-servicenow', variable: 'SNPF_TOKEN'\)/,
  );
  assert.doesNotMatch(bearer, /usernamePassword\(|SNPF_USER|SNPF_PASS/);
  // A secret file binding gives a path; holdshort reads `@path` values.
  const mtls = content("jenkins", { auth: "mtls" });
  assert.match(
    mtls,
    /file\(credentialsId: 'holdshort-servicenow-cert', variable: 'MTLS_CERT_FILE'\)/,
  );
  assert.match(
    mtls,
    /file\(credentialsId: 'holdshort-servicenow-key', variable: 'MTLS_KEY_FILE'\)/,
  );
  assert.match(mtls, /^ +export SNPF_MTLS_CERT="@\$MTLS_CERT_FILE"$/m);
  assert.match(mtls, /^ +export SNPF_MTLS_KEY="@\$MTLS_KEY_FILE"$/m);
});

test("single mode writes the URL and scope into the config", () => {
  const answers = normaliseAnswers({
    ...BASE,
    instanceUrl: " https://acme.service-now.com/nav_to.do ",
    scope: "x_acme_app",
  });
  const [config] = planInit(answers, "1.2.3");
  assert.deepEqual(JSON.parse(config.content), {
    $schema:
      "https://ivanbbaev.github.io/servicenow-preflight/schemas/preflight.config.v1.json",
    instanceUrl: "https://acme.service-now.com",
    scope: "x_acme_app",
  });
  assert.deepEqual(envHints(answers), [
    "SNPF_USER=<user>",
    "SNPF_PASS=<password>",
  ]);
});

test("multi mode writes a one-instance registry and runs it in CI", () => {
  const answers = normaliseAnswers({
    ...BASE,
    multi: true,
    ci: "github",
    instanceUrl: "https://acme-dev.service-now.com",
    scope: "x_acme_app",
  });
  const ops = planInit(answers, "1.2.3");
  assert.deepEqual(paths(ops), [
    "preflight.config.json",
    ".preflight/instances.json",
    ".github/workflows/preflight.yml",
    ".gitignore",
  ]);
  assert.deepEqual(JSON.parse(ops[1].content), {
    version: 1,
    scope: "x_acme_app",
    instances: {
      dev: {
        url: "https://acme-dev.service-now.com",
        stage: "dev",
        promotesTo: null,
      },
    },
  });
  assert.equal(JSON.parse(ops[0].content).instanceUrl, undefined);
  assert.match(ops[2].content, /with:\n {10}instance: dev/);
});

test("answers are validated", () => {
  assert.throws(
    () => normaliseAnswers({ ...BASE, multi: true }),
    /needs the instance URL/,
  );
  assert.throws(
    () => normaliseAnswers({ ...BASE, instanceUrl: "ftp://acme" }),
    /must use https/,
  );
  assert.throws(
    () => normaliseAnswers({ ...BASE, instanceUrl: "https://u:p@acme" }),
    /must not carry credentials/,
  );
  assert.throws(
    () => normaliseAnswers({ ...BASE, scope: "x'; drop" }),
    /outside/,
  );
});

test("no op ever targets .env, and the env hints only name variables", () => {
  for (const auth of ["basic", "oauth-client", "bearer", "mtls"]) {
    for (const ci of [
      "github",
      "gitlab",
      "azure",
      "bitbucket",
      "jenkins",
      "none",
    ]) {
      for (const multi of [false, true]) {
        const answers = {
          auth,
          ci,
          multi,
          instanceUrl: "https://acme.service-now.com",
        };
        for (const op of planInit(answers, "1.2.3")) {
          assert.doesNotMatch(op.path, /(^|\/)\.env/);
        }
        for (const hint of envHints(answers)) {
          assert.match(hint, /^SNPF_[A-Z_]+=<[a-z ]+>$/);
        }
      }
    }
  }
});

test("an existing file without --force refuses the whole plan", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "preflight.config.json"), "{}\n");
  const ops = planInit({ ...BASE, ci: "github" }, "1.2.3");
  assert.throws(
    () => applyInit(dir, ops, { force: false }),
    /would overwrite preflight\.config\.json; pass --force/,
  );
  assert.equal(existsSync(join(dir, ".github")), false);
  assert.equal(existsSync(join(dir, ".gitignore")), false);

  const result = applyInit(dir, ops, { force: true });
  assert.deepEqual(result.overwritten, ["preflight.config.json"]);
  assert.deepEqual(result.created, [".github/workflows/preflight.yml"]);
});

test("the .gitignore append is idempotent and keeps existing lines", (t) => {
  assert.equal(appendLines("", ["a"]), "a\n");
  assert.equal(appendLines("x", ["a"]), "x\na\n");
  assert.equal(appendLines("a\r\nb\n", ["a", "b"]), "a\r\nb\n");

  const dir = tempDir(t);
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n.env\n");
  const ops = planInit(BASE, "1.2.3");
  applyInit(dir, ops, { force: false });
  const once = readFileSync(join(dir, ".gitignore"), "utf8");
  assert.equal(
    once,
    "node_modules/\n.env\n.preflight/fixtures/\n.preflight/trace*.ndjson\n",
  );
  const again = applyInit(dir, ops.slice(1), { force: false });
  assert.deepEqual(again.appended, []);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), once);
});

test("the interactive flow gives the same plan as the flag form", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  input.end(
    "https://acme-dev.service-now.com\nx_acme_app\noauth-client\ny\ngitlab\n",
  );
  const prompted = await promptInit(BASE, { input, output });
  const flags = {
    instanceUrl: "https://acme-dev.service-now.com",
    scope: "x_acme_app",
    auth: "oauth-client",
    multi: true,
    ci: "gitlab",
  };
  assert.deepEqual(
    planInit(normaliseAnswers(prompted), "1.2.3"),
    planInit(normaliseAnswers(flags), "1.2.3"),
  );
  const asked = String(output.read());
  assert.match(asked, /Instance URL/);
  assert.match(
    asked,
    /CI provider \(github \/ gitlab \/ azure \/ bitbucket \/ jenkins \/ none\) \[none\]: /,
  );
});

test("the prompt takes bitbucket and jenkins, and refuses an unknown provider", async () => {
  for (const ci of ["bitbucket", "jenkins"]) {
    const input = new PassThrough();
    input.end(`\n\n\n\n${ci}\n`);
    const answers = await promptInit(BASE, {
      input,
      output: new PassThrough(),
    });
    assert.deepEqual(answers, { ...BASE, ci });
  }
  const input = new PassThrough();
  input.end("\n\n\n\ncircleci\n");
  await assert.rejects(
    promptInit(BASE, { input, output: new PassThrough() }),
    /Unknown --ci "circleci"; use github, gitlab, azure, bitbucket, jenkins, none\./,
  );
});

test("blank answers and the end of input keep the defaults", async () => {
  const input = new PassThrough();
  input.end("\n");
  const defaults = { ...BASE, scope: "x_acme_app", ci: "azure" };
  const answers = await promptInit(defaults, {
    input,
    output: new PassThrough(),
  });
  assert.deepEqual(answers, defaults);
});

test("init --yes --ci github, then config validate and a replay, exit 0", (t) => {
  const dir = tempDir(t);
  const init = cli(["init", "--yes", "--ci", "github"], dir);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /Created preflight\.config\.json/);
  assert.match(init.stdout, /SNPF_INSTANCE=<instance url>/);
  assert.equal(existsSync(join(dir, ".env")), false);

  const validate = cli(["config", "validate"], dir);
  assert.equal(validate.status, 0, validate.stdout + validate.stderr);

  const run = cli(
    [
      "run",
      "--replay",
      join(ROOT, "test", "fixtures", "replay-sample"),
      "--only",
      "instance-url-configured,connectivity-auth,acl-role-sanity",
      "--no-summary",
    ],
    dir,
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);

  const again = cli(["init", "--yes", "--ci", "github"], dir);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /preflight\.config\.json, \.github/);
});

test("a non-TTY init never prompts, and init flags stay on init", (t) => {
  const dir = tempDir(t);
  const res = cli(["init"], dir);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  assert.doesNotMatch(res.stdout, /\[|\?/);

  const misplaced = cli(["run", "--ci", "github"], dir);
  assert.equal(misplaced.status, 2);
  assert.match(misplaced.stderr, /apply to init only/);
  const extra = cli(["init", "dev"], dir);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /no positional arguments/);
  const unknown = cli(["init", "--ci", "circleci"], dir);
  assert.equal(unknown.status, 2);
  assert.match(
    unknown.stderr,
    /Unknown --ci "circleci"; use github, gitlab, azure, bitbucket, jenkins, none\./,
  );
});

for (const [ci, file] of [
  ["bitbucket", "bitbucket-pipelines.yml"],
  ["jenkins", "Jenkinsfile"],
]) {
  test(`init --yes --ci ${ci} writes ${file} and never overwrites it`, (t) => {
    const dir = tempDir(t);
    const init = cli(
      [
        "init",
        "--yes",
        `--ci=${ci}`,
        "--multi",
        "-i",
        "https://acme-dev.service-now.com",
      ],
      dir,
    );
    assert.equal(init.status, 0, init.stderr);
    assert.match(
      init.stdout,
      new RegExp(`Created ${file.replace(".", "\\.")}`),
    );
    assert.match(init.stdout, /Created \.preflight\/instances\.json/);
    const written = readFileSync(join(dir, file), "utf8");
    assert.equal(
      written,
      planInit(
        normaliseAnswers({
          ...BASE,
          ci,
          multi: true,
          instanceUrl: "https://acme-dev.service-now.com",
        }),
        JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version,
      ).find((op) => op.path === file).content,
    );
    assert.match(written, /holdshort@\S+ run dev/);
    assert.equal(existsSync(join(dir, ".env")), false);
    assert.equal(cli(["config", "validate"], dir).status, 0);

    const again = cli(["init", "--yes", "--ci", ci], dir);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /would overwrite preflight\.config\.json/);
    assert.ok(again.stderr.includes(file), again.stderr);
    assert.equal(readFileSync(join(dir, file), "utf8"), written);

    const forced = cli(["init", "--yes", "--ci", ci, "--force"], dir);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(
      forced.stdout,
      new RegExp(`Overwrote ${file.replace(".", "\\.")}`),
    );
    assert.match(
      readFileSync(join(dir, file), "utf8"),
      /holdshort@\S+ run( \\)?$/m,
    );
  });
}
