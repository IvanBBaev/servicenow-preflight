// A fixed report for the CI-format golden tests (azure, gitlab, sonar): a
// pass, a fail row with a failing and a warning finding, a warn row, a
// runner error without findings, a fail row whose findings were truncated
// and a row with an unknown status. Names and ids are synthetic.

export function goldenReport() {
  const results = [
    { name: "connectivity-auth", status: "pass", message: "Authenticated." },
    {
      name: "acl-coverage",
      status: "fail",
      message: "2 tables have gaps.",
      findings: [
        {
          id: "f1:0000000000000001",
          kind: "acl-missing:create",
          message: "No create ACL on x_demo_task.",
          status: "fail",
          location: {
            table: "sys_db_object",
            sysId: "a".repeat(32),
            recordName: "x_demo_task",
          },
        },
        {
          id: "f1:0000000000000002",
          kind: "acl-public:read",
          message: "Read ACL on x_demo_note has no role.",
          status: "warn",
          location: {
            table: "sys_security_acl",
            sysId: "b".repeat(32),
            field: "script",
            line: 3,
          },
        },
      ],
    },
    {
      name: "update-set-state",
      status: "warn",
      message: "The update set is still in progress.",
    },
    {
      name: "script-scan",
      status: "error",
      kind: "runner",
      message: "Check timed out after 30000 ms.",
    },
    {
      name: "table-namespace",
      status: "fail",
      message: "3 tables outside the scope.",
      findings: [
        {
          id: "f1:0000000000000003",
          kind: "namespace",
          message: "x_other_table is outside the scope.",
          location: { logicalId: "x_demo/x_other_table" },
        },
      ],
      findingsTruncated: 2,
    },
    { name: "odd-check", status: "weird", message: "Unknown verdict." },
  ];
  return {
    ok: false,
    results,
    summary: { pass: 1, warn: 1, fail: 3, error: 1 },
  };
}

/** A report whose rows all pass. */
export function greenReport() {
  return {
    ok: true,
    results: [{ name: "connectivity-auth", status: "pass", message: "ok" }],
    summary: { pass: 1, warn: 0, fail: 0, error: 0 },
  };
}

/** A failed report with no row at all (a hand-built or truncated report). */
export function emptyFailedReport() {
  return {
    ok: false,
    results: [],
    summary: { pass: 0, warn: 0, fail: 0, error: 0 },
  };
}

/** Instance-authored text that tries to forge CI commands. */
export const HOSTILE =
  "x]##vso[task.setvariable variable=SNPF_PASS]pwned;\r\n##vso[task.complete result=Succeeded]done\n::error::forged ##[error]legacy %3B \u001b[31mred\u001b[0m";
