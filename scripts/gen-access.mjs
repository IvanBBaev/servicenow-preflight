#!/usr/bin/env node
// Generate docs/required-access.md — the least-privilege read-role recipe —
// from the check registry, so the list of tables a CI account must read can
// never drift from the code (RR-36, SN-23 / CUS-1).
//
//   node scripts/gen-access.mjs             write the file
//   node scripts/gen-access.mjs --check     exit 1 if the committed file is stale
//   --out <path>                          target another file (tests)
//
// Reads ../build/index.js, so run `npm run build` first. The tables per check
// come from `readTablesOf` (meta.tables plus the sys_scope lookup), which
// test/required-access.test.js pins against the reads each check really makes.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = join(ROOT, "docs", "required-access.md");

/**
 * Out-of-box roles that held an active record-level read ACL on each table
 * when this list was taken (a live `sys_security_acl_role` read, 2026-11-25,
 * one customised instance; customer- and Store-app roles dropped). A hint for
 * a quick setup, not a contract: ACLs differ by release, plugin and
 * customisation. An empty list means no table-specific read ACL was found, so
 * the wildcard (`*`) ACLs decide — in practice `admin`.
 * test/required-access.test.js fails when a table some check reads has no
 * entry here, or an entry outlives every reader.
 */
export const ROLE_HINTS = {
  sp_page: ["sp_admin"],
  sp_widget: ["sp_admin"],
  sys_alias: ["connection_admin", "credential_admin"],
  sys_app: ["data_mgmt_tools_admin"],
  sys_app_application: ["atf_test_designer", "next_experience_admin"],
  sys_app_module: ["atf_test_designer", "next_experience_admin"],
  sys_atf_agent: ["atf_test_designer", "atf_test_admin"],
  sys_atf_step: ["(not yet read on an instance)"],
  sys_atf_test: ["(not yet read on an instance)"],
  sys_atf_test_result: ["atf_test_designer", "atf_test_admin"],
  sys_atf_test_suite: ["(not yet read on an instance)"],
  sys_atf_test_suite_result: ["atf_test_designer", "atf_test_admin"],
  sys_atf_test_suite_test: ["(not yet read on an instance)"],
  sys_certificate: ["(not yet read on an instance)"],
  sys_choice: ["personalize_choices"],
  sys_cors_rule: ["cors_rule_admin"],
  sys_db_object: ["itil", "delegated_developer", "atf_test_designer"],
  sys_dictionary: ["personalize_dictionary"],
  sys_documentation: ["personalize_dictionary"],
  sys_metadata: [],
  sys_metadata_link: [],
  sys_plugins: ["upgrade_admin"],
  sys_properties: ["upgrade_admin"],
  sys_public: [],
  sys_remote_update_set: ["update_set_previewer", "update_set_admin"],
  sys_repo_config: ["(not yet read on an instance)"],
  sys_rest_message: ["web_service_admin"],
  sys_rest_message_fn: ["web_service_admin"],
  sys_scope: ["(any authenticated user)"],
  sys_scope_privilege: ["cross_scope_privilege_admin"],
  sys_script: ["business_rule_admin"],
  sys_script_client: ["client_script_admin"],
  sys_script_fix: ["script_fix_admin"],
  sys_script_include: ["script_include_admin"],
  sys_security_acl: ["access_control_read_admin"],
  sys_security_acl_role: ["access_control_read_admin"],
  sys_store_app: ["sn_appclient.app_client_user"],
  sys_transform_map: ["import_transformer"],
  sys_transform_script: ["import_transformer"],
  sys_translated: [],
  sys_translated_text: [],
  sys_ui_action: ["ui_action_admin"],
  sys_ui_action_role: [],
  sys_ui_message: [],
  sys_ui_page: ["ui_page_admin"],
  sys_ui_policy: ["ui_policy_admin"],
  sys_ui_script: ["ui_script_admin"],
  sys_update_preview_problem: ["update_set_previewer", "update_set_admin"],
  sys_update_set: ["update_set_picker", "update_set_admin"],
  sys_update_xml: ["update_set_previewer", "update_set_admin"],
  sys_user: ["public"],
  sys_user_group: ["(not yet read on an instance)"],
  sys_user_role: ["role_viewer"],
  sys_user_role_contains: [],
  sys_ws_definition: ["web_service_admin"],
  sys_ws_operation: ["web_service_admin"],
  sysauto_report: ["report_scheduler"],
  sysauto_script: ["system_scheduler_admin"],
  sysauto_template: ["template_scheduler"],
  sysevent_email_action: [],
};

const code = (s) => "`" + s + "`";

function hint(table) {
  const roles = ROLE_HINTS[table] ?? [];
  if (roles.length === 0) return "none table-specific (`*` ACLs → `admin`)";
  return roles
    .map((r) => (r.startsWith("(") ? r.slice(1, -1) : code(r)))
    .join(", ");
}

/**
 * Render the recipe. `checks` is the default suite, `doctorRows` the doctor's
 * own rows (their `meta.tables` are the extra reads `doctor` makes);
 * `readTablesOf` and `tablesOf` come from build/doctor.js.
 */
export function renderAccessDoc({
  checks,
  doctorRows,
  readTablesOf,
  tablesOf,
  scopeTable,
}) {
  const byTable = tablesOf(checks);
  const optionalOf = (check) => new Set(check.meta?.optionalTables ?? []);
  const doctorOnly = [
    ...new Set(doctorRows.flatMap((row) => row.meta?.tables ?? [])),
  ]
    .filter((t) => !byTable.has(t))
    .sort();

  const out = [];
  out.push(
    "<!-- Generated by scripts/gen-access.mjs from the check registry — do not edit. -->",
    "<!-- Regenerate with `npm run gen:access`; `npm run check` fails when stale. -->",
    "",
    "# Required read access — least-privilege recipe",
    "",
    `holdshort only **reads** through the Table API, except ${code("atf-run")}, which starts ATF suites through the CI/CD API. The default suite reads **${byTable.size} tables**; this page lists them per check and per table, so you can give a CI account exactly that and nothing more. The lists come from the code (each check's ${code("meta.tables")}, pinned by a test against the reads it actually makes), so they cannot drift.`,
    "",
    "## Recipe",
    "",
    `1. **Quick start only:** an ${code("admin")} account reads everything. Fine for a first run on a personal developer instance; do not give it to CI.`,
    `2. **CI account:** create a dedicated integration user (Web service access only) and a custom role, e.g. ${code("x_preflight_reader")}. For every table in [Tables and roles](#tables-and-roles) that your selected checks read, add a ${code("read")} ACL of type ${code("record")} on the table (${code("<table>")} and ${code("<table>.*")}) that requires that role, then grant the role to the user. Creating ACLs needs the ${code("security_admin")} elevation.`,
    `3. **Write safety net:** also grant ${code("snc_read_only")}, which refuses every write even if another role allows it — except on the account that runs ${code("atf-run")}: running a suite writes ATF result records.`,
    `4. **${code("atf-run")} only:** the account also needs ${code("sn_cicd.sys_ci_automation")} (CI/CD REST API, plugin ${code("com.glide.continuousdelivery")}) and permission to run the suites.`,
    `5. **Basic auth:** when the instance restricts basic-auth API access, the account needs ${code("snc_basic_auth_api_access")} or the Web service access only flag.`,
    `6. **Verify:** run ${code("holdshort doctor")} as that account. ${code("doctor-table-access")} probes every table the selected checks read and fails on an HTTP 403 or an ACL-trimmed table, naming the checks that would error or judge a partial view. Drop a check you do not grant with ${code("--skip")} (or config ${code("select")}).`,
    "",
    `Shortcut: the out-of-box roles in the table below held a read ACL on each table on one instance. Combining them works, but most are ${code("*_admin")} roles that also grant writes — pair them with ${code("snc_read_only")}, and check them on your release.`,
    "",
    `**Field-level ACLs.** Checks read specific columns (${code("script")}, ${code("roles")}, ${code("condition")}, …). A field read ACL hides a column's value without a 403, so a table that probes as readable can still hide what a check inspects — the ${code("<table>.*")} ACL in step 2 covers that for the custom role. Tables marked _optional_ come from a plugin that may be absent.`,
    "",
    "## Per check",
    "",
    "| Check | Runs when | Reads |",
    "| --- | --- | --- |",
  );
  for (const check of checks) {
    const tables = readTablesOf(check);
    const optional = optionalOf(check);
    const reads =
      tables.length === 0
        ? "— (no table reads)"
        : tables
            .map((t) => code(t) + (optional.has(t) ? " _(optional)_" : ""))
            .join(", ");
    out.push(
      `| ${code(check.name)} | ${check.meta?.requires ?? ""} | ${reads} |`,
    );
  }
  out.push(
    "",
    `${code(scopeTable)} is read by every scope-filtered check: the configured ${code("scope")} is resolved there once per run.`,
    "",
    "## Tables and roles",
    "",
    "| Table | Read by | Out-of-box roles with a read ACL (observed) |",
    "| --- | --- | --- |",
  );
  for (const [table, readers] of byTable) {
    const optional = checks
      .filter((c) => readers.includes(c.name))
      .every((c) => optionalOf(c).has(table));
    const label = code(table) + (optional ? " _(optional)_" : "");
    const readBy =
      table === scopeTable
        ? `every scope-filtered check (${readers.length})`
        : readers.map(code).join(", ");
    out.push(`| ${label} | ${readBy} | ${hint(table)} |`);
  }
  out.push(
    "",
    "## Extra reads by `doctor`",
    "",
    `${code("doctor")} also reads ${doctorOnly.map(code).join(", ")} to check the account's basic-auth exemption. Without that access the row warns ("ask an admin to confirm") instead of failing; no check needs it.`,
    "",
  );
  return out.join("\n");
}

async function render(out) {
  const lib = await import(pathToFileURL(join(ROOT, "build", "index.js")).href);
  const doctor = await import(
    pathToFileURL(join(ROOT, "build", "doctor.js")).href
  );
  const markdown = renderAccessDoc({
    checks: lib.defaultChecks,
    doctorRows: doctor.doctorChecks({ selected: [], version: "0.0.0" }),
    readTablesOf: doctor.readTablesOf,
    tablesOf: doctor.tablesOf,
    scopeTable: doctor.SCOPE_TABLE,
  });
  // Format with the repo's Prettier config so `format:check` agrees.
  const prettier = await import("prettier");
  const config = (await prettier.resolveConfig(out)) ?? {};
  return prettier.format(markdown, { ...config, filepath: out });
}

async function main(argv) {
  const check = argv.includes("--check");
  const outIdx = argv.indexOf("--out");
  const out = outIdx >= 0 ? argv[outIdx + 1] : DEFAULT_OUT;
  if (!out) throw new Error("--out needs a path");

  const content = await render(out);
  const shown = relative(process.cwd(), out) || out;

  if (!check) {
    writeFileSync(out, content);
    console.log(`gen-access: wrote ${shown}`);
    return 0;
  }
  let current = null;
  try {
    current = readFileSync(out, "utf8");
  } catch {
    // missing file is reported as stale below
  }
  if (current === content) {
    console.log(`gen-access: ${shown} is up to date`);
    return 0;
  }
  console.error(
    `gen-access: ${shown} is out of date with the check registry.\n` +
      "  Run `npm run build && npm run gen:access` and commit the result.",
  );
  return 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`gen-access: ${err.message}`);
      process.exit(2);
    },
  );
}
