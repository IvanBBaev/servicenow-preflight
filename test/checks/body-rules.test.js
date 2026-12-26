// What each advisory body rule reports, on the lexed script alone. A case is
// a script and the lines it must report, in order.
import { test } from "node:test";
import assert from "node:assert/strict";

import { dotWalkedSysIds } from "../../build/checks/dotwalk-sys-id.js";
import { unguardedRefRecords } from "../../build/checks/getrefrecord-guard.js";
import { plainGlideRecords } from "../../build/checks/gliderecord-secure.js";
import {
  SYNC_BUSINESS_RULES,
  syncOutboundRest,
  synchronousExecutes,
} from "../../build/checks/sync-outbound-rest.js";
import { droppedGetCalls } from "../../build/checks/unchecked-get.js";
import { lexLines } from "../../build/checks/script-scan.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { tablesInScope } from "../helpers/seed.js";

const linesOf = (rule, script) =>
  (rule(lexLines(script)).hits ?? []).map((hit) => hit.line);

function cases(title, rule, id, list) {
  for (const [what, script, want] of list) {
    test(`${title}: ${what}`, () => {
      assert.deepEqual(linesOf(rule, script), want);
      for (const hit of rule(lexLines(script)).hits ?? []) {
        assert.equal(hit.patternId, id);
      }
    });
  }
}

cases("unchecked-get", droppedGetCalls, "unchecked-get", [
  [
    "a get() that is a statement of its own",
    "var gr = new GlideRecord('x');\ngr.get(id);\ngr.update();",
    [2],
  ],
  ["a get() in a condition", "if (gr.get(id)) { gr.update(); }", []],
  [
    "a result that is stored, returned or part of an expression",
    "var ok = gr.get(id);\nreturn gr.get(id);\nvar v = map.get(k) || 1;\nfoo(gr.get(id));\n!gr.get(id);",
    [],
  ],
  [
    "the body of an if or else without braces",
    "if (x) gr.get(id);\nelse gr.get(id2)\nfoo()",
    [1, 2],
  ],
  ["a do body", "do gr.get(id); while (x);", [1]],
  ["comments and strings", "// gr.get(id);\nvar s = 'gr.get(id);';", []],
  [
    "an expression that goes on after the call",
    "this.gr.get(id)\n  && go();\nwhile (gr.get(a) || b) {}\ngr.get(id)\n  .foo;",
    [],
  ],
  [
    "a call split over lines, on the line of the name",
    "function f(){ gr\n .get(\n id\n ); }",
    [2],
  ],
  ["an assignment split before the call", "var a =\n  gr.get(id);", []],
  [
    "spacing, optional chaining and a property receiver",
    "gr . get ( id ) ;x?.get(1);\nthis.rec.get(id);",
    [1, 1, 2],
  ],
  [
    "a receiver that is a call, and the bracket form",
    "find().get(id);\ngr['get'](id);",
    [],
  ],
  ["the last statement without a semicolon", "gr.get(id)", [1]],
  [
    "a next line that is an operator word",
    "gr.get(id)\ninstanceof Foo;\ngr.get(id)\nin x;",
    [],
  ],
  ["other names", "gr.getValue('a');\ngr.target(1);\nget(id);", []],
  ["an argument list that never closes", "gr.get(id;", []],
]);

cases("getrefrecord-guard", unguardedRefRecords, "unguarded-ref-record", [
  [
    "a record kept in a variable that is never tested",
    "var rec = current.caller_id.getRefRecord();\nvar c = rec.getValue('a');",
    [1],
  ],
  [
    "a record whose variable is tested",
    "var rec = current.caller_id.getRefRecord();\nif (rec.isValidRecord()) {}\nvar r2 = a.b.getRefRecord();\nif (!r2?.isValidRecord()) return;",
    [],
  ],
  [
    "a record read from in the same expression",
    "var n = current.caller_id.getRefRecord().getValue('name');\nvar m = a.b.getRefRecord()['x'];",
    [1, 2],
  ],
  [
    "a call tested directly",
    "if (current.x.getRefRecord().isValidRecord()) {}",
    [],
  ],
  [
    "a record that is returned or passed on",
    "return current.x.getRefRecord();\nfoo(current.x.getRefRecord());\nvar y = foo(a.getRefRecord());",
    [],
  ],
  [
    "a guard on another variable",
    "rec = gr.getElement('x').getRefRecord();\nother.isValidRecord();\nmyrec.isValidRecord();",
    [1],
  ],
  [
    "two records, one tested",
    "var a = x.y.getRefRecord(), b = y.z.getRefRecord();\nif (a.isValidRecord()) {}",
    [1],
  ],
  [
    "comments, strings and a property target",
    '// x = a.getRefRecord();\nvar s = "x = a.getRefRecord().b";\nthis.rec = a.b.getRefRecord();',
    [],
  ],
  [
    "a variable name with a regex character",
    "var $r = a.b.getRefRecord();\nif ($r.isValidRecord()) {}\nvar $q = a.b.getRefRecord();",
    [3],
  ],
  ["a comparison is not an assignment", "if (x == a.b.getRefRecord()) {}", []],
  ["an argument list that never closes", "var r = a.b.getRefRecord(;", []],
]);

cases("dotwalk-sys-id", dotWalkedSysIds, "dotwalk-sys-id", [
  ["current", "var id = current.caller_id.sys_id;", [1]],
  [
    "a GlideRecord the script creates, not its own sys_id or a plain object",
    "var gr = new GlideRecord('t');\ngr.query();\nvar a = gr.owner.sys_id + '';\nvar b = gr.sys_id; var c = data.user.sys_id;",
    [3],
  ],
  [
    "previous, split over lines, on the line of sys_id",
    "previous.assigned_to\n  .sys_id.toString();",
    [2],
  ],
  [
    "getValue, longer names and other receivers",
    "current.getValue('caller_id');\ncurrent.a.sys_id_x; mycurrent.a.sys_id; x.current.a.sys_id;\ncurrent.a.sys_id();",
    [],
  ],
  [
    "GlideRecordSecure, comments and strings",
    "var s = new GlideRecordSecure('t'); s.a.sys_id; // current.b.sys_id\n'current.c.sys_id'",
    [1],
  ],
  ["optional chaining", "current?.caller_id?.sys_id", [1]],
  ["several on one line", "current.a.sys_id == previous.a.sys_id", [1, 1]],
  ["a longer walk is not judged", "current.a.b.sys_id", []],
]);

cases("sync-outbound-rest", synchronousExecutes, "sync-execute", [
  [
    "execute() on a REST message variable",
    "var r = new sn_ws.RESTMessageV2('a','get');\nvar resp = r.execute();",
    [2],
  ],
  [
    "executeAsync() and execute() on something else",
    "var r = new sn_ws.RESTMessageV2();\nr.executeAsync();\nother.execute();\nr.executeNow();",
    [],
  ],
  [
    "a SOAP message, chained on the new expression and without sn_ws",
    "var b = new SOAPMessageV2('a','b')\n  .execute();\nvar s = new sn_ws.SOAPMessageV2(x(1)); s.execute()",
    [2, 3],
  ],
  ["comments", "// var r = new sn_ws.RESTMessageV2(); r.execute();", []],
  [
    "a message chained after a setter is not seen",
    "new sn_ws.RESTMessageV2().setEndpoint(u).execute();",
    [],
  ],
  [
    "each call once, in source order",
    "var r = new RESTMessageV2(); r.execute(); r.execute();",
    [1, 1],
  ],
  ["a constructor call that never closes", "new sn_ws.RESTMessageV2(", []],
  [
    "the older API is not judged",
    "var r = new RESTMessage(); r.execute();",
    [],
  ],
]);

cases("gliderecord-secure", plainGlideRecords, "plain-glide-record", [
  [
    "a plain GlideRecord, not the secure class or an aggregate",
    "var gr = new GlideRecord('t');\nvar s = new GlideRecordSecure('t');\nvar a = new GlideAggregate('t'); // new GlideRecord(\nnew  GlideRecord\n('x')",
    [1, 4],
  ],
  [
    "strings, other names and a reference that is not constructed",
    "'new GlideRecord(';\nrenew GlideRecord('t');\nvar C = GlideRecord;\nx.new GlideRecord('t');",
    [],
  ],
  [
    "several on one line",
    "var a = new GlideRecord('a'), b = new GlideRecord('b');",
    [1, 1],
  ],
]);

test("sync-outbound-rest reads only before, after and display business rules", async () => {
  assert.equal(SYNC_BUSINESS_RULES.table, "sys_script");
  assert.equal(SYNC_BUSINESS_RULES.extraQuery, "whenINbefore,after,display");
  const script = "var r = new sn_ws.RESTMessageV2();\nr.execute();";
  const rule = (when) => ({ sys_id: when, name: `Rule ${when}`, when, script });
  const http = createFakeSnClient({
    tables: tablesInScope(
      {
        sys_script: ["before", "after", "display", "async", "async_always"].map(
          rule,
        ),
        sys_ui_action: [
          { sys_id: "a1", name: "Server", client: "false", script },
          { sys_id: "a2", name: "Client", client: "true", script },
        ],
      },
      "x_acme_app",
      { active: "true" },
    ),
  });
  const result = await syncOutboundRest.run({
    instanceUrl: "https://dev12345.service-now.com",
    http,
    scope: "x_acme_app",
  });
  assert.equal(result.status, "warn", result.message);
  assert.deepEqual(
    result.findings.map((f) => f.location.recordName),
    ["Rule before", "Rule after", "Rule display", "Server"],
  );
});
