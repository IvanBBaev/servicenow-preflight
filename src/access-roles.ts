/**
 * The read roles each table needs, as far as they are known without an
 * instance: the out-of-box roles observed with a read ACL on each table the
 * checks read. `docs/required-access.md` (scripts/gen-access.mjs) and
 * `run --plan` (N-29) both render them.
 */

/**
 * Out-of-box roles that held an active record-level read ACL on each table
 * when this list was taken (a live `sys_security_acl_role` read, 2026-11-25,
 * one customised instance; customer- and Store-app roles dropped). A hint for
 * a quick setup, not a contract: ACLs differ by release, plugin and
 * customisation. An empty list means no table-specific read ACL was found, so
 * the wildcard (`*`) ACLs decide — in practice `admin`.
 * A value in parentheses describes who holds read access rather than naming
 * a role. test/required-access.test.js fails when a table some check reads has no
 * entry here, or an entry outlives every reader.
 */
export const ROLE_HINTS: Readonly<Record<string, readonly string[]>> = {
  sn_aia_agent: ["(not yet read on an instance)"],
  sn_aia_agent_config: ["(not yet read on an instance)"],
  sn_aia_agent_tool_m2m: ["(not yet read on an instance)"],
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
  sys_choice_set: [],
  sys_cors_rule: ["cors_rule_admin"],
  sys_db_object: ["itil", "delegated_developer", "atf_test_designer"],
  sys_dictionary: ["personalize_dictionary"],
  sys_documentation: ["personalize_dictionary"],
  sys_hub_action_type_definition: ["(not yet read on an instance)"],
  sys_hub_flow: ["(not yet read on an instance)"],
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
  sys_transform_entry: ["(not yet read on an instance)"],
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
  sys_user_has_role: ["(not yet read on an instance)"],
  sys_user_role: ["role_viewer"],
  sys_user_role_contains: [],
  sys_ws_definition: ["web_service_admin"],
  sys_ws_operation: ["web_service_admin"],
  sysauto_report: ["report_scheduler"],
  sysauto_script: ["system_scheduler_admin"],
  sysauto_template: ["template_scheduler"],
  sysevent_email_action: [],
  sysevent_in_email_action: ["(not yet read on an instance)"],
  sysevent_script_action: ["(not yet read on an instance)"],
};

/** The role `atf-run` needs on top of its table reads: the CI/CD REST API. */
export const CICD_ROLE = "sn_cicd.sys_ci_automation";
