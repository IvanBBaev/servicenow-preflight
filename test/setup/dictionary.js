// Preloaded into every test process. Holds each fake client to the column names
// a real instance has (GA-4): ServiceNow drops an unknown query column and
// returns every other row, and fixtures seeded with the same wrong name hide it.
import { readFileSync } from "node:fs";

import { setDefaultFakeDictionary } from "../../build/http/fake-dictionary.js";

const { tables } = JSON.parse(
  readFileSync(
    new URL("../fixtures/sn-dictionary.australia.json", import.meta.url),
    "utf8",
  ),
);

// Columns the export's release does not have. Allowed only for a column that a
// check reads through `sysparm_fields`, never in a query, and whose absence it
// handles and tests.
const releaseDependent = {
  sn_aia_agent_config: { agent_descriptor: "string" },
};
for (const [table, columns] of Object.entries(releaseDependent)) {
  Object.assign(tables[table].columns, columns);
}

// Platform tables the export does not hold yet, with only the columns the
// checks read. live-unverified: the names are the documented out-of-box ones,
// not an export. Replace each entry by its dictionary rows in the fixture when
// the tables are next exported.
const notExported = {
  sysevent_script_action: {
    extends: "sys_metadata",
    columns: { active: "boolean", name: "string", script: "script_plain" },
  },
  sysevent_in_email_action: {
    extends: "sysrule",
    columns: { active: "boolean", script: "script_plain" },
  },
};
for (const [table, entry] of Object.entries(notExported)) {
  if (Object.hasOwn(tables, table)) {
    throw new Error(`"${table}" is in the dictionary export: drop it here.`);
  }
  tables[table] = entry;
}

// Made-up tables of the tests that exercise the client itself. A platform table
// never belongs here: export its dictionary rows into the fixture instead.
const unchecked = ["t", "my_table", "u_*", "x_*"];

// The code under test may catch the error; the test file must fail regardless.
let failed = false;
process.on("exit", () => {
  if (failed) process.exitCode = 1;
});

export const dictionary = { tables, unchecked };

export function onError(error) {
  failed = true;
  console.error(`${error.stack}\n`);
}

setDefaultFakeDictionary(dictionary, onError);
