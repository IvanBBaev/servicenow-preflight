/**
 * Fixture builders for Flow Designer rows, as the fake client seeds them:
 * `sys_hub_flow` (flows, subflows, templates) and
 * `sys_hub_action_type_definition` (custom actions). Each row defaults to a
 * published, active record in `scope` that runs as the initiating user; pass
 * `extra` to override any column, or `undefined` to leave one unseeded (the
 * fake then drops it from the projection, like an ACL-stripped field).
 */

/** A deterministic 32-hex sys_id from a small integer. */
export function flowSysId(n) {
  return n.toString(16).padStart(32, "0");
}

function seeded(row) {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== undefined),
  );
}

/** A `sys_hub_flow` row. */
export function flowRow(n, name, extra = {}, scope = "x_acme_app") {
  return seeded({
    sys_id: flowSysId(0x1000 + n),
    name,
    status: "published",
    active: "true",
    run_as: "user",
    type: "flow",
    sys_class_name: "sys_hub_flow",
    "sys_scope.scope": scope,
    ...extra,
  });
}

/** A `sys_hub_action_type_definition` row. */
export function actionRow(n, name, extra = {}, scope = "x_acme_app") {
  return seeded({
    sys_id: flowSysId(0x2000 + n),
    name,
    state: "published",
    active: "true",
    sys_class_name: "sys_hub_action_type_definition",
    "sys_scope.scope": scope,
    ...extra,
  });
}
