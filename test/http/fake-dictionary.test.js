import { afterEach, test } from "node:test";
import assert from "node:assert/strict";

import { createFakeSnClient } from "../../build/http/fake.js";
import {
  FakeDictionaryError,
  setDefaultFakeDictionary,
} from "../../build/http/fake-dictionary.js";
import { dictionary as suiteDictionary, onError } from "../setup/dictionary.js";

const dictionary = {
  tables: {
    base: { columns: { sys_id: "GUID", name: "string" } },
    child: {
      extends: "base",
      columns: {
        active: "boolean",
        scope: "reference:sys_scope",
        owner: "reference:sys_user",
      },
    },
    sys_scope: { columns: { sys_id: "GUID", scope: "string" } },
  },
  unchecked: ["free", "x_*"],
};

const rows = [{ sys_id: "c1", name: "one", active: "true" }];

function fake(tables = { child: rows }) {
  return createFakeSnClient({ dictionary, tables });
}

// Like the forced failures, `query` throws synchronously and `get` rejects.
function rejects(read, message) {
  return assert.rejects(
    async () => read(),
    (err) => {
      assert.ok(err instanceof FakeDictionaryError, String(err));
      assert.match(err.message, message);
      return true;
    },
  );
}

afterEach(() => setDefaultFakeDictionary(suiteDictionary, onError));

test("own, inherited and dot-walked columns are accepted", async () => {
  const found = await fake().table("child").query({
    sysparm_fields: "sys_id,name,scope.scope",
    sysparm_query: "active=true^nameSTARTSWITHo^ORDERBYname",
  });
  assert.equal(found.length, 1);
});

test("an unknown column throws wherever the read names it", async () => {
  const table = fake().table("child");
  const unknown = /"child" has no column "enabled"/;
  await rejects(
    () => table.query({ sysparm_fields: "sys_id,enabled" }),
    unknown,
  );
  await rejects(() => table.query({ sysparm_query: "enabled=true" }), unknown);
  await rejects(
    () => table.query({ sysparm_query: "active=true^ORenabled=true" }),
    unknown,
  );
  await rejects(
    () => table.query({ sysparm_query: "active=true^NQenabled=true" }),
    unknown,
  );
  await rejects(
    () => table.query({ sysparm_query: "active=true^ORDERBYDESCenabled" }),
    unknown,
  );
  await rejects(
    () => table.queryWithMeta({ sysparm_query: "enabled=true" }),
    unknown,
  );
  await rejects(() => table.get("c1", { sysparm_fields: "enabled" }), unknown);
});

test("a dot-walk needs a reference and a column on its target", async () => {
  const table = fake().table("child");
  await rejects(
    () => table.query({ sysparm_query: "scope.nope=1" }),
    /"sys_scope" has no column "nope"/,
  );
  await rejects(
    () => table.query({ sysparm_query: "active.name=1" }),
    /"child\.active" is boolean, not a reference/,
  );
  // sys_user is not in the dictionary, so what follows it cannot be checked.
  await table.query({ sysparm_query: "owner.whatever=1" });
});

test("an undefined table throws unless it is listed as unchecked", async () => {
  const http = fake({ free: [], x_app_thing: [], other: [] });
  await http.table("free").query({ sysparm_query: "a=1" });
  await http.table("x_app_thing").query({ sysparm_query: "a=1" });
  await rejects(
    () => http.table("other").query(),
    /"other": the table is not in the dictionary/,
  );
});

test("a default dictionary reports to onError, and an own one wins over it", async () => {
  const seen = [];
  setDefaultFakeDictionary(dictionary, (err) => seen.push(err.message));
  const http = createFakeSnClient({ tables: { child: rows } });
  await rejects(
    () => http.table("child").query({ sysparm_query: "enabled=true" }),
    /enabled/,
  );
  assert.equal(seen.length, 1);

  const open = createFakeSnClient({
    dictionary: { tables: {}, unchecked: ["*"] },
    tables: { child: rows },
  });
  await open.table("child").query({ sysparm_query: "enabled=true" });
  assert.equal(seen.length, 1);

  setDefaultFakeDictionary(undefined);
  await http.table("child").query({ sysparm_query: "enabled=true" });
  assert.equal(seen.length, 1);
});
