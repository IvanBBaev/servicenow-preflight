/**
 * The Bitbucket Pipelines and Jenkins files `init --ci bitbucket|jenkins`
 * writes. With the default answers each one is, byte for byte, the template
 * shipped in `ci/` (test/ci-templates.test.js), so there is one source for
 * both. Neither product was available to run them on: they follow the
 * documented syntax only (docs/ci.md says so).
 */
import type { InitAuth } from "./init.js";

/** What the two builders need from the answers. */
export interface PipelineInput {
  auth: InitAuth;
  /** The env names CI must provide: the instance (if any) and the credentials. */
  names: readonly string[];
  /** The pinned release (`x.y.z`). */
  tag: string;
  /** The CLI arguments: `run`, or `run <instance>`. */
  args: string;
}

/** npm's public registry, named explicitly (RR-18). */
const REGISTRY = "https://registry.npmjs.org/";

/** `bitbucket-pipelines.yml`: one step, on `main` and on manual runs. */
export function bitbucketPipeline({ names, tag, args }: PipelineInput): string {
  const variables =
    names.length === 1 ? "a repository variable" : "repository variables";
  return [
    "# holdshort for Bitbucket Pipelines. This file is `bitbucket-pipelines.yml` in",
    "# the repository root; if the repository already has one, merge the step and",
    "# the two pipelines into it.",
    "#",
    `# Set ${names.join(", ")} as ${variables}`,
    "# (Repository settings > Repository variables) and mark each credential",
    '# "Secured", so Bitbucket masks its value in the log. Bitbucket puts the',
    "# variables in the script's environment and holdshort reads them from there:",
    "# a credential is never written on the command line. A variable that is not",
    "# defined is unset, and the run then stops with exit 2 before any request",
    "# (pass --allow-no-auth only for an instance that needs no login). Deployment",
    "# variables reach only a step that names a `deployment:` environment, which",
    "# this step does not.",
    "#",
    "# The CLI is pinned to one exact release (the template in the holdshort",
    "# repository is stamped by `npm version`), never `latest`, so a re-run uses the",
    "# same code. `--registry` pins where npx resolves the package; a repo `.npmrc`",
    "# cannot redirect it. Point it at your mirror if you proxy npm.",
    "#",
    "# Reports: Bitbucket picks up JUnit XML by itself from a directory named",
    "# `test-results` or `test-reports`, which is why the JUnit file is written to",
    "# `test-results/`. The JSON and Markdown reports are kept as artifacts.",
    "#",
    "# Any exit code but 0 fails the step: 1 a check blocked the release, 2 a usage",
    "# or configuration error (a missing variable), 3 the tool could not run, or the",
    "# request budget ran out before the whole gate was covered (a partial run).",
    "image: node:22",
    "",
    "definitions:",
    "  steps:",
    "    - step: &holdshort",
    "        name: holdshort",
    "        script:",
    "          - >-",
    `            npx --yes --registry=${REGISTRY}`,
    `            holdshort@${tag} ${args}`,
    "            --output junit=test-results/holdshort.xml",
    "            --output json=snpf.json",
    "            --output markdown=snpf.md",
    "        artifacts:",
    "          - snpf.json",
    "          - snpf.md",
    "",
    // CFG-8: no pull-request pipeline by default; the step holds the credentials.
    "pipelines:",
    "  branches:",
    "    main:",
    "      - step: *holdshort",
    "  custom:",
    "    holdshort:",
    "      - step: *holdshort",
    "  # pull-requests: runs with the repository variables in the step's",
    "  # environment. Enable it only when every pull request author is trusted with",
    "  # those credentials:",
    "  #",
    "  # pull-requests:",
    '  #   "**":',
    "  #     - step: *holdshort",
    "",
  ].join("\n");
}

/** The Jenkins credential ID the generated bindings name. */
const JENKINS_CREDENTIAL = "holdshort-servicenow";

interface JenkinsAuth {
  /** The header comment: which credential to create. */
  comment: string[];
  /** The `withCredentials` bindings, one Groovy expression per entry. */
  bindings: string[][];
  /** Shell lines that run before the CLI. */
  exports: string[];
}

function usernamePassword(user: string, pass: string): string[] {
  return [
    "usernamePassword(",
    `  credentialsId: '${JENKINS_CREDENTIAL}',`,
    `  usernameVariable: '${user}',`,
    `  passwordVariable: '${pass}'`,
    ")",
  ];
}

const JENKINS_AUTH: Record<InitAuth, JenkinsAuth> = {
  basic: {
    comment: [
      '// Credentials. Create a "Username with password" credential with the ID',
      `// ${JENKINS_CREDENTIAL} (the ServiceNow user and its password).`,
      "// withCredentials binds it to SNPF_USER and SNPF_PASS in the environment of",
      "// the steps inside it, and Jenkins masks both values in the log.",
    ],
    bindings: [usernamePassword("SNPF_USER", "SNPF_PASS")],
    exports: [],
  },
  "oauth-client": {
    comment: [
      '// Credentials. Create a "Username with password" credential with the ID',
      `// ${JENKINS_CREDENTIAL}: the OAuth client ID as the username and the`,
      "// client secret as the password. withCredentials binds it to",
      "// SNPF_OAUTH_CLIENT_ID and SNPF_OAUTH_CLIENT_SECRET in the environment of",
      "// the steps inside it, and Jenkins masks both values in the log.",
    ],
    bindings: [
      usernamePassword("SNPF_OAUTH_CLIENT_ID", "SNPF_OAUTH_CLIENT_SECRET"),
    ],
    exports: [],
  },
  bearer: {
    comment: [
      '// Credentials. Create a "Secret text" credential with the ID',
      `// ${JENKINS_CREDENTIAL} (the bearer token). withCredentials binds it to`,
      "// SNPF_TOKEN in the environment of the steps inside it, and Jenkins masks",
      "// its value in the log.",
    ],
    bindings: [
      [
        `string(credentialsId: '${JENKINS_CREDENTIAL}', variable: 'SNPF_TOKEN')`,
      ],
    ],
    exports: [],
  },
  mtls: {
    comment: [
      '// Credentials. Create two "Secret file" credentials with the IDs',
      `// ${JENKINS_CREDENTIAL}-cert and ${JENKINS_CREDENTIAL}-key (the client`,
      "// certificate and its key, PEM). withCredentials puts each in a temporary",
      "// file and binds its path; the script hands the paths to holdshort as",
      "// SNPF_MTLS_CERT and SNPF_MTLS_KEY (an `@path` value is read from that file).",
    ],
    bindings: [
      [
        `file(credentialsId: '${JENKINS_CREDENTIAL}-cert', variable: 'MTLS_CERT_FILE')`,
      ],
      [
        `file(credentialsId: '${JENKINS_CREDENTIAL}-key', variable: 'MTLS_KEY_FILE')`,
      ],
    ],
    exports: [
      'export SNPF_MTLS_CERT="@$MTLS_CERT_FILE"',
      'export SNPF_MTLS_KEY="@$MTLS_KEY_FILE"',
    ],
  },
};

const indent = (lines: readonly string[], by: number): string[] =>
  lines.map((line) => `${" ".repeat(by)}${line}`);

/** `Jenkinsfile`: a declarative pipeline with one stage. */
export function jenkinsfile({ auth, names, tag, args }: PipelineInput): string {
  const { comment, bindings, exports } = JENKINS_AUTH[auth];
  const bound = bindings.flatMap((binding, i) => {
    const last = i === bindings.length - 1;
    return indent(
      last ? binding : [...binding.slice(0, -1), `${binding.at(-1)!},`],
      10,
    );
  });
  return [
    "// holdshort for Jenkins: a declarative pipeline. This file is `Jenkinsfile` in",
    "// the repository root; if the repository already has one, merge the stage and",
    "// the post block into it.",
    "//",
    "// Node.js 22. The agent is the node:22 image (Docker Pipeline plugin, and",
    "// Docker on the agent): the Jenkinsfile itself then fixes the Node version, and",
    "// nothing has to be installed on the controller or the agent. Without Docker,",
    "// use the NodeJS plugin instead: replace the agent block with `agent any` and",
    "// add this line to the pipeline block, where node-22 is the name of a Node.js",
    "// 22 installation under Manage Jenkins > Tools:",
    "//   tools { nodejs 'node-22' }",
    "//",
    ...comment,
    "// holdshort reads them from the environment; the script names no credential.",
    "// Keep the sh string single-quoted. In a double-quoted Groovy string, Groovy",
    "// would put a secret into the command text before the shell runs: it then",
    "// shows in the process list, and Jenkins warns about it. The `$NAME`s in the",
    "// script are expanded by the shell.",
    "//",
    ...(names.includes("SNPF_INSTANCE")
      ? [
          "// Instance. The URL is not a secret: set SNPF_INSTANCE as a global",
          "// environment variable (Manage Jenkins > System > Global properties), or add",
          "//   environment { SNPF_INSTANCE = 'https://<instance>.service-now.com' }",
          "// to the pipeline block, or put `instanceUrl` in preflight.config.json.",
          "//",
        ]
      : []),
    "// Under Jenkins (JENKINS_URL is set) a run with no credentials or no instance",
    "// stops with exit 2 before any request; pass --allow-no-auth only for an",
    "// instance that needs no login.",
    "//",
    "// The CLI is pinned to one exact release (the template in the holdshort",
    "// repository is stamped by `npm version`), never `latest`, so a re-run uses the",
    "// same code. `--registry` pins where npx resolves the package; a repo `.npmrc`",
    "// cannot redirect it. Point it at your mirror if you proxy npm. In the node",
    "// image the build runs as the Jenkins user, which has no writable home there,",
    "// so the script points npm's cache at the workspace.",
    "//",
    "// Reports: junit shows the checks under the build's test results, and",
    "// archiveArtifacts keeps the JSON and Markdown reports with the build. Both are",
    "// in post/always, so a failed gate still publishes them; the allowEmpty",
    "// options keep them quiet when the run stopped before it wrote a report.",
    "//",
    "// Any exit code but 0 fails the stage and the build: 1 a check blocked the",
    "// release, 2 a usage or configuration error (a missing credential), 3 the tool",
    "// could not run, or the request budget ran out before the whole gate was",
    "// covered (a partial run).",
    "//",
    "// The file sets no trigger: the job decides when it runs. The job holds the",
    "// instance credentials, so do not let it build pull requests from authors",
    "// who are not trusted with them.",
    "pipeline {",
    "  agent {",
    "    docker { image 'node:22' }",
    "  }",
    "  stages {",
    "    stage('holdshort') {",
    "      steps {",
    "        withCredentials([",
    ...bound,
    "        ]) {",
    "          sh '''",
    ...indent(
      [
        'export npm_config_cache="$WORKSPACE/.npm-cache"',
        ...exports,
        `npx --yes --registry=${REGISTRY} \\`,
        `  holdshort@${tag} ${args} \\`,
        "  --output junit=snpf-junit.xml \\",
        "  --output json=snpf.json \\",
        "  --output markdown=snpf.md",
      ],
      12,
    ),
    "          '''",
    "        }",
    "      }",
    "    }",
    "  }",
    "  post {",
    "    always {",
    "      junit testResults: 'snpf-junit.xml', allowEmptyResults: true",
    "      archiveArtifacts artifacts: 'snpf.json, snpf.md', allowEmptyArchive: true",
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");
}
