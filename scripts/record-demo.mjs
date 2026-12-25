#!/usr/bin/env node
/**
 * RR-35 (DX-6): re-record `recordings/demo/`, the bundled recording that
 * `holdshort demo` replays. It runs the CLI with `--record` against
 * a loopback stub serving a small, fully synthetic scoped app (`x_demo_app`):
 * every name, id and script below is made up for the demo, and no value is
 * secret-shaped. The app is built so the default checks report a realistic
 * mix — mostly pass, a few warnings, three intentional failures.
 *
 * Re-record whenever a default check changes the requests it makes; the demo
 * test fails on a request the recording does not hold.
 *
 *   npm run build && node scripts/record-demo.mjs
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_SCOPE, DEMO_UPDATE_SET } from "../build/demo.js";

const BIN = fileURLToPath(
  new URL("../bin/servicenow-preflight.cjs", import.meta.url),
);
const OUT = fileURLToPath(new URL("../recordings/demo", import.meta.url));

/** A synthetic 32-character sys_id; `de` marks it as demo data. */
function id(n) {
  return `de${n.toString(16).padStart(30, "0")}`;
}

const SCOPE_ID = id(0x1);
const TABLE = `${DEMO_SCOPE}_request`;
const TASK_TABLE = `${DEMO_SCOPE}_task`;
const inScope = { "sys_scope.scope": DEMO_SCOPE, sys_scope: SCOPE_ID };

/** The synthetic instance: table name → rows (dotted keys for references). */
const DATA = {
  sys_user: [{ sys_id: id(0x10), user_name: "demo.reader", name: "Demo" }],
  sys_scope: [{ sys_id: SCOPE_ID, scope: DEMO_SCOPE, name: "Demo Requests" }],
  sys_properties: [
    { sys_id: id(0x20), name: "glide.buildname", value: "Xanadu" },
    {
      sys_id: id(0x21),
      name: "glide.war",
      value: "glide-xanadu-07-02-2024__patch2-10-30-2024",
    },
    { sys_id: id(0x22), name: "sn_atf.runner.enabled", value: "true" },
    {
      sys_id: id(0x24),
      name: "glide.authenticate.basic_auth.restriction.active",
      value: "false",
    },
    {
      sys_id: id(0x23),
      name: `${DEMO_SCOPE}.page_size`,
      type: "integer",
      is_private: "false",
      ...inScope,
    },
  ],
  sys_update_set: [
    {
      sys_id: id(0x501),
      name: "Default",
      state: "in progress",
      application: "global",
      "application.scope": "global",
      is_default: "true",
    },
    {
      sys_id: DEMO_UPDATE_SET,
      name: "Demo Requests 1.2",
      state: "complete",
      application: SCOPE_ID,
      "application.scope": DEMO_SCOPE,
      is_default: "false",
    },
  ],
  sys_update_xml: [
    {
      sys_id: id(0x510),
      name: `sys_db_object_${id(0x100)}`,
      update_set: DEMO_UPDATE_SET,
    },
    {
      sys_id: id(0x511),
      name: `sys_script_include_${id(0x300)}`,
      update_set: DEMO_UPDATE_SET,
    },
  ],
  sys_db_object: [
    {
      sys_id: id(0x100),
      name: TABLE,
      super_class: "",
      access: "public",
      read_access: "true",
      create_access: "false",
      update_access: "false",
      delete_access: "false",
      alter_access: "false",
      ws_access: "false",
      caller_access: "",
      ...inScope,
    },
    {
      sys_id: id(0x101),
      name: TASK_TABLE,
      super_class: "",
      access: "public",
      read_access: "true",
      create_access: "false",
      update_access: "false",
      delete_access: "false",
      alter_access: "false",
      ws_access: "false",
      caller_access: "",
      ...inScope,
    },
    // The platform classes of the demo set's records, so their update names
    // resolve to metadata (update-set-data-records).
    { sys_id: id(0x110), name: "sys_metadata", super_class: "" },
    { sys_id: id(0x111), name: "sys_db_object", super_class: id(0x110) },
    { sys_id: id(0x112), name: "sys_script_include", super_class: id(0x110) },
  ],
  sys_security_acl: [
    ...["create", "read", "write", "delete"].map((op, i) => ({
      sys_id: id(0x200 + i),
      name: TABLE,
      operation: op,
      "operation.name": op,
      type: "record",
      active: "true",
      admin_overrides: "true",
      script: "",
      condition: "",
      ...inScope,
    })),
    // Intentional failures: the task table has no delete ACL, and its write
    // ACL below is left without a role (see sys_security_acl_role).
    ...["create", "read", "write"].map((op, i) => ({
      sys_id: id(0x210 + i),
      name: TASK_TABLE,
      operation: op,
      "operation.name": op,
      type: "record",
      active: "true",
      admin_overrides: "true",
      script: "",
      condition: "",
      ...inScope,
    })),
  ],
  sys_script_include: [
    {
      sys_id: id(0x300),
      name: "RequestUtils",
      api_name: `${DEMO_SCOPE}.RequestUtils`,
      client_callable: "true",
      active: "true",
      script: [
        "var RequestUtils = Class.create();",
        "RequestUtils.prototype = Object.extendsObject(AbstractAjaxProcessor, {",
        "  countOpen: function () {",
        `    var ga = new GlideAggregate("${TABLE}");`,
        '    ga.addQuery("state", "open");',
        '    ga.addAggregate("COUNT");',
        "    ga.query();",
        '    return ga.next() ? ga.getAggregate("COUNT") : 0;',
        "  },",
        '  type: "RequestUtils",',
        "});",
      ].join("\n"),
      ...inScope,
    },
    {
      sys_id: id(0x301),
      name: "RequestRouter",
      api_name: `${DEMO_SCOPE}.RequestRouter`,
      client_callable: "false",
      active: "true",
      script: [
        "var RequestRouter = Class.create();",
        "RequestRouter.prototype = {",
        "  route: function (request) {",
        "    // Warning on purpose: an environment-specific URL in code.",
        '    var endpoint = "https://intake.example.com/api/route";',
        '    gs.info("Routing " + request.getUniqueValue() + " via " + endpoint);',
        "    return endpoint;",
        "  },",
        '  type: "RequestRouter",',
        "};",
      ].join("\n"),
      ...inScope,
    },
  ],
  // No scripted REST resources in the demo app. (Before RR-71 the recorder's
  // secret guard refused a `sys_ws_operation` row for its boolean
  // `requires_acl_authorization` field; it records them now.)
  sys_ws_operation: [],
  // No scripted REST APIs either (scripted-rest-versioning).
  sys_ws_definition: [],
  // No public pages in the demo app.
  sys_public: [],
  sys_user_role: [
    { sys_id: id(0x30), name: "x_demo_app.user", ...inScope },
    { sys_id: id(0x31), name: "x_demo_app.approver", ...inScope },
    { sys_id: id(0x32), name: "x_demo_app.admin", ...inScope },
  ],
  // The app's admin role contains its user role, and nothing privileged.
  sys_user_role_contains: [
    { sys_id: id(0x260), role: id(0x32), contains: id(0x30) },
  ],
  // Every ACL is role-gated except the task table's write ACL (0x212).
  sys_security_acl_role: [
    { acl: 0x200, role: 0x30 },
    { acl: 0x201, role: 0x30 },
    { acl: 0x202, role: 0x31 },
    { acl: 0x203, role: 0x32 },
    { acl: 0x210, role: 0x30 },
    { acl: 0x211, role: 0x30 },
  ].map(({ acl, role }, i) => ({
    sys_id: id(0x250 + i),
    sys_security_acl: id(acl),
    sys_user_role: id(role),
    "sys_user_role.name": [
      "x_demo_app.user",
      "x_demo_app.approver",
      "x_demo_app.admin",
    ][role - 0x30],
  })),
  sys_remote_update_set: [
    {
      sys_id: id(0x520),
      name: "Demo Requests 1.2",
      state: "previewed",
      remote_sys_id: DEMO_UPDATE_SET,
    },
  ],
  sys_update_preview_problem: [],
  sys_script: [
    {
      sys_id: id(0x600),
      name: "Set request number",
      collection: TABLE,
      active: "true",
      when: "before",
      script:
        '(function executeRule(current, previous) {\n  current.setValue("short_description", current.getValue("short_description").trim());\n})(current, previous);',
      ...inScope,
    },
  ],
  sys_script_client: [
    {
      sys_id: id(0x700),
      name: "Highlight urgent",
      table: TABLE,
      active: "true",
      type: "onLoad",
      script: [
        "function onLoad() {",
        "  // Warning on purpose: debug output left in a client script.",
        '  console.log("urgent check");',
        '  if (g_form.getValue("urgency") === "1") {',
        '    g_form.showFieldMsg("urgency", "Urgent request", "info");',
        "  }",
        "}",
      ].join("\n"),
      ...inScope,
    },
  ],
  sys_ui_action: [
    {
      sys_id: id(0x800),
      name: "Approve",
      table: TABLE,
      condition: "gs.hasRole('x_demo_app.approver')",
      active: "true",
      client: "false",
      script: 'current.setValue("state", "approved");\ncurrent.update();',
      client_script_v2: "",
      ...inScope,
    },
  ],
  sys_app_module: [
    {
      sys_id: id(0x900),
      title: "Requests",
      name: TABLE,
      link_type: "LIST",
      roles: "x_demo_app.user",
      application: id(0x901),
      override_menu_roles: "false",
      active: "true",
      device_type: "browser",
      ...inScope,
    },
  ],
  sysauto_script: [
    {
      sys_id: id(0xa00),
      name: "Close stale requests",
      run_as: "",
      active: "true",
      script: `var gr = new GlideRecord("${TABLE}");\ngr.addQuery("state", "resolved");\ngr.query();`,
      ...inScope,
    },
  ],
  sysevent_email_action: [
    {
      sys_id: id(0xb00),
      name: "Request approved",
      collection: TABLE,
      generation_type: "event",
      event_name: `${DEMO_SCOPE}.request.approved`,
      condition: "",
      advanced_condition: "",
      action_insert: "false",
      action_update: "false",
      // Addressed to a group that exists (notification-recipients).
      recipient_users: "",
      recipient_groups: id(0xb10),
      active: "true",
      ...inScope,
    },
  ],
  sys_user_group: [{ sys_id: id(0xb10), name: "Demo approvers" }],
  // Tables the default checks read that the demo app leaves empty.
  sys_dictionary: [],
  sys_app_application: [],
  sys_ui_page: [],
  sysauto_report: [],
  sysauto_template: [],
  sys_script_fix: [],
  sysevent_script_action: [],
  sysevent_in_email_action: [],
  sp_page: [],
  sys_ui_script: [],
  sys_ui_policy: [],
  sys_transform_map: [],
  sys_hub_flow: [],
  sys_hub_action_type_definition: [],
  // No AI agents in the demo app (ai-artifacts).
  sn_aia_agent: [],
  sys_transform_script: [],
  sys_cors_rule: [],
  sys_scope_privilege: [],
  sys_metadata: [],
  sys_metadata_link: [],
  sys_rest_message: [],
  sys_rest_message_fn: [],
  sys_alias: [],
  sp_widget: [
    {
      sys_id: id(0xc00),
      name: "My requests",
      id: "x-demo-my-requests",
      roles: "x_demo_app.user",
      public: "false",
      ...inScope,
    },
  ],
};

/** `value` of `row`'s `field` as the Table API would compare it. */
function fieldValue(row, field) {
  const v = row[field];
  return v === undefined || v === null ? "" : String(v);
}

/** One encoded-query term against a row; unknown operators never match. */
function termMatches(row, term) {
  let m;
  if ((m = /^([\w.]+)ISEMPTY$/.exec(term))) return fieldValue(row, m[1]) === "";
  if ((m = /^([\w.]+)ISNOTEMPTY$/.exec(term)))
    return fieldValue(row, m[1]) !== "";
  if ((m = /^([\w.]+)NOT IN(.*)$/.exec(term)))
    return !m[2].split(",").includes(fieldValue(row, m[1]));
  if ((m = /^([\w.]+)IN(.*)$/.exec(term)))
    return m[2].split(",").includes(fieldValue(row, m[1]));
  if ((m = /^([\w.]+)!=(.*)$/.exec(term)))
    return fieldValue(row, m[1]) !== m[2];
  if ((m = /^([\w.]+)=(.*)$/.exec(term))) return fieldValue(row, m[1]) === m[2];
  if ((m = /^([\w.]+)STARTSWITH(.*)$/.exec(term)))
    return fieldValue(row, m[1]).startsWith(m[2]);
  if ((m = /^([\w.]+)LIKE(.*)$/.exec(term)))
    return fieldValue(row, m[1]).includes(m[2]);
  unknownTerms.add(term);
  return false;
}

/** Apply an encoded query (AND of `^`, OR of `^OR`, ORDERBY ignored). */
function matches(row, query) {
  if (!query) return true;
  const groups = [];
  for (const part of query.split("^")) {
    if (part === "" || part.startsWith("ORDERBY") || part === "EQ") continue;
    if (part.startsWith("OR") && groups.length > 0) {
      groups[groups.length - 1].push(part.slice(2));
    } else {
      groups.push([part]);
    }
  }
  return groups.every((alts) => alts.some((t) => termMatches(row, t)));
}

const unknownTerms = new Set();
const unknownTables = new Set();

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const tableMatch = /^\/api\/now\/table\/([\w.]+)$/.exec(url.pathname);
  const recordMatch = /^\/api\/now\/table\/([\w.]+)\/(\w+)$/.exec(url.pathname);
  let rows = [];
  if (recordMatch) {
    const [, table, sysId] = recordMatch;
    const row = (DATA[table] ?? []).find((r) => r.sys_id === sysId);
    res.writeHead(row ? 200 : 404, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        row ? { result: row } : { error: { message: "No Record found" } },
      ),
    );
    return;
  }
  if (tableMatch) {
    const table = tableMatch[1];
    if (!(table in DATA)) unknownTables.add(table);
    const query = url.searchParams.get("sysparm_query") ?? "";
    const fields = url.searchParams.get("sysparm_fields");
    const limit = Number(url.searchParams.get("sysparm_limit") ?? "1000");
    rows = (DATA[table] ?? [])
      .filter((row) => matches(row, query))
      .slice(0, limit)
      .map((row) =>
        fields
          ? Object.fromEntries(
              fields.split(",").map((f) => [f, fieldValue(row, f)]),
            )
          : row,
      );
  } else {
    unknownTables.add(url.pathname);
  }
  res.writeHead(200, {
    "content-type": "application/json",
    "x-total-count": String(rows.length),
  });
  res.end(JSON.stringify({ result: rows }));
});
// Node closes an idle connection after 5 s by default. On a busy machine the
// CLI can pause longer than that and reuse a connection as it closes, which
// records an ECONNRESET error row instead of the response.
server.keepAliveTimeout = 120_000;
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = /** @type {import("node:net").AddressInfo} */ (
  server.address()
);

rmSync(OUT, { recursive: true, force: true });
// An empty cwd holding only the demo config, so no local `.env` is read.
const cwd = mkdtempSync(join(tmpdir(), "snpf-demo-"));
writeFileSync(
  join(cwd, "preflight.config.json"),
  JSON.stringify({ scope: DEMO_SCOPE, updateSetId: DEMO_UPDATE_SET }),
);
const env = {};
for (const key of ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
env.HOME = cwd;
env.SNPF_USER = "demo";
env.SNPF_PASS = "demo";
env.SNPF_ALLOW_INSECURE_HTTP = "1";
const child = spawn(
  process.execPath,
  [
    BIN,
    "run",
    "--instance",
    `http://127.0.0.1:${port}`,
    "--record",
    OUT,
    "--no-summary",
  ],
  { cwd, env, stdio: "inherit" },
);
const [code] = await once(child, "exit");
server.close();
rmSync(cwd, { recursive: true, force: true });
for (const t of unknownTables) console.error(`record-demo: no data for ${t}`);
for (const t of unknownTerms) console.error(`record-demo: unknown term ${t}`);
// The recorded run is expected to fail (the demo app has intentional
// failures); a crash, a usage error or a request the synthetic instance does
// not model is a recording error.
const clean = unknownTables.size === 0 && unknownTerms.size === 0;
process.exitCode = (code === 0 || code === 1) && clean ? 0 : 1;
