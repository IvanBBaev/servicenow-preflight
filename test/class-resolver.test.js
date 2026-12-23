// The record-class resolver (N-22; reused by N-12, N-16, N-24): longest-prefix
// class of a sys_update_xml name, sys_metadata descent via super_class.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classResolver,
  classRows,
  readClassRows,
  walkSuperClass,
} from "../build/class-resolver.js";
import { createFakeSnClient } from "../build/http/fake.js";

const HEX = "0123456789abcdef0123456789abcdef";

/** sys_db_object rows: [sys_id, name, super_class sys_id]. */
const TABLES = [
  ["m", "sys_metadata", ""],
  ["s", "sys_script", "m"],
  ["si", "sys_script_include", "m"],
  ["d", "sys_dictionary", "m"],
  ["acl", "sys_security_acl", "m"],
  ["aclr", "sys_security_acl_role", "m"],
  ["u", "sys_user", ""],
  ["uhr", "sys_user_has_role", ""],
  ["t", "task", ""],
  ["xt", "x_app_task", "t"],
  ["c1", "x_cycle_a", "c2"],
  ["c2", "x_cycle_b", "c1"],
  ["o", "x_orphan", "gone"],
  ["cm", "x_custom_meta", "si"],
].map(([sys_id, name, super_class]) => ({ sys_id, name, super_class }));

const resolver = classResolver(classRows(TABLES));

test("classify picks the longest table that prefixes the name", () => {
  assert.deepEqual(resolver.classify(`sys_user_has_role_${HEX}`), {
    kind: "class",
    table: "sys_user_has_role",
    metadata: false,
  });
  assert.deepEqual(resolver.classify(`sys_user_${HEX}`), {
    kind: "class",
    table: "sys_user",
    metadata: false,
  });
  assert.equal(
    resolver.classify(`sys_security_acl_role_${HEX}`).table,
    "sys_security_acl_role",
  );
  assert.equal(
    resolver.classify(`sys_script_include_${HEX}`).table,
    "sys_script_include",
  );
  // Composite Dictionary names: the table inside the name is not the class.
  assert.deepEqual(resolver.classify("sys_dictionary_x_app_task_u_notes"), {
    kind: "class",
    table: "sys_dictionary",
    metadata: true,
  });
  // Case and surrounding space do not matter.
  assert.equal(resolver.classify(` SYS_SCRIPT_${HEX} `).table, "sys_script");
});

test("a name that matches no table is unclassified, never guessed", () => {
  for (const name of [`x_unknown_${HEX}`, "", "sys", `sysscript_${HEX}`]) {
    assert.deepEqual(resolver.classify(name), { kind: "unclassified" }, name);
  }
  // A prefix must end at an underscore boundary.
  assert.deepEqual(resolver.classify(`sys_scripts_${HEX}`), {
    kind: "unclassified",
  });
});

test("isMetadata walks super_class to sys_metadata", () => {
  assert.equal(resolver.isMetadata("sys_metadata"), true);
  assert.equal(resolver.isMetadata("sys_script"), true);
  assert.equal(resolver.isMetadata("x_custom_meta"), true, "two levels up");
  assert.equal(resolver.isMetadata("sys_user"), false);
  assert.equal(resolver.isMetadata("x_app_task"), false);
  assert.equal(resolver.isMetadata("SYS_SCRIPT"), true);
});

test("a cycle, a missing parent or an unknown table is unknown, not data", () => {
  assert.equal(resolver.isMetadata("x_cycle_a"), undefined);
  assert.equal(resolver.isMetadata("x_orphan"), undefined);
  assert.equal(resolver.isMetadata("no_such_table"), undefined);
  assert.deepEqual(resolver.classify(`x_cycle_a_${HEX}`), {
    kind: "class",
    table: "x_cycle_a",
    metadata: undefined,
  });
  assert.equal(resolver.has("x_cycle_b"), true);
  assert.equal(resolver.has("x_nope"), false);
});

test("walkSuperClass is cycle- and depth-protected", () => {
  const links = new Map([
    ["a", { name: "a", parentId: "b" }],
    ["b", { name: "b", parentId: "a" }],
    ["c", { name: "c", parentId: "" }],
    ["bad", { name: "x^ORy", parentId: "" }],
  ]);
  const lookup = (id) => links.get(id);
  assert.deepEqual(walkSuperClass("a", lookup), {
    names: ["a", "b"],
    broken: true,
  });
  assert.deepEqual(walkSuperClass("c", lookup), {
    names: ["c"],
    broken: false,
  });
  assert.deepEqual(walkSuperClass("", lookup), { names: [], broken: false });
  assert.deepEqual(walkSuperClass("bad", lookup), {
    names: [],
    broken: true,
  });
  // A long chain past the limit is broken.
  const deep = new Map();
  for (let i = 0; i < 30; i++) {
    deep.set(`n${i}`, { name: `t${i}`, parentId: i < 29 ? `n${i + 1}` : "" });
  }
  const chain = walkSuperClass("n0", (id) => deep.get(id), 5);
  assert.equal(chain.broken, true);
  assert.equal(chain.names.length, 5);
});

test("classRows unwraps references and drops unusable rows", () => {
  const rows = classRows([
    { sys_id: "a", name: "Sys_Script", super_class: { value: "m", link: "" } },
    { sys_id: "", name: "no_id" },
    { sys_id: "b", name: "bad^name" },
  ]);
  assert.deepEqual(rows, [{ sysId: "a", name: "sys_script", superClass: "m" }]);
});

test("readClassRows reads sys_db_object once and reports a trimmed read", async () => {
  const reads = [];
  const http = createFakeSnClient({
    tables: { sys_db_object: TABLES },
    totalCounts: { sys_db_object: TABLES.length + 3 },
  });
  const spy = {
    ...http,
    table: (name) => {
      reads.push(name);
      return http.table(name);
    },
  };
  const out = await readClassRows(spy);
  assert.deepEqual(reads, ["sys_db_object"]);
  assert.equal(out.rows.length, TABLES.length);
  assert.equal(out.trimmed, true);
  const clean = await readClassRows(
    createFakeSnClient({ tables: { sys_db_object: TABLES } }),
  );
  assert.equal(clean.trimmed, false);
});
