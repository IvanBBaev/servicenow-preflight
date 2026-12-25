import "./dictionary.js";

// Preloaded into every test process via `node --test --import` (see the
// package.json test scripts). The client honours proxy environment variables
// per request (SR-5), so a developer or CI machine that exports HTTPS_PROXY /
// NO_PROXY would otherwise leak into the suite: fetch stubs get bypassed by the
// tunnel transport, and a NO_PROXY=localhost silently cancels a test's own
// mock proxy. Scrub them once, before any test file loads; child processes
// spawned by the CLI tests inherit the cleaned environment. Tests that need a
// proxy variable set it explicitly (process.env or an injected `env`).
for (const name of [
  "SNPF_PROXY",
  "SNPF_NO_PROXY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  // F-X-16: a run inside GitHub Actions would append to the job's real step
  // summary and outputs.
  "GITHUB_STEP_SUMMARY",
  "GITHUB_OUTPUT",
  // RR-4: under CI a run with no credentials is exit 2; tests that need CI
  // set it explicitly.
  "CI",
  // N-30: a developer's credential helpers must never run inside the suite.
  "SNPF_PASSWORD_CMD",
  "SNPF_TOKEN_CMD",
  "SNPF_API_KEY_CMD",
  "SNPF_OAUTH_CLIENT_SECRET_CMD",
  "SNPF_OAUTH_REFRESH_TOKEN_CMD",
  "SNPF_OAUTH_JWT_KEY_CMD",
  "SNPF_OAUTH_JWT_ASSERTION_CMD",
  "SNPF_MTLS_PASSPHRASE_CMD",
  "SNPF_MFA_TOTP_SECRET_CMD",
]) {
  delete process.env[name];
}
