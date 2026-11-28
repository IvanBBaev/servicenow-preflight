import { test } from "node:test";
import assert from "node:assert/strict";

import { updateSetState } from "../../build/checks/update-set-state.js";
import { createFakeSnClient } from "../../build/http/fake.js";
import { counted } from "../helpers/seed.js";

const INSTANCE = "https://dev12345.service-now.com";
const SET_ID = "us_abc";

/** Build a run context with the fake client and a given update set id. */
function ctx(http, updateSetId = SET_ID) {
  return { instanceUrl: INSTANCE, http, updateSetId };
}

test("update-set-state: warns when no update set is specified", async () => {
  const http = createFakeSnClient();
  const result = await updateSetState.run({ instanceUrl: INSTANCE, http });
  assert.equal(result.name, "update-set-state");
  assert.equal(result.status, "warn");
  assert.match(result.message, /no update set/i);
});

test("update-set-state: warns when updateSetId is blank", async () => {
  const http = createFakeSnClient();
  const result = await updateSetState.run(ctx(http, "   "));
  assert.equal(result.status, "warn");
});

test("update-set-state: the no-update-set message names the real mechanisms (U-1)", async () => {
  const http = createFakeSnClient();
  const result = await updateSetState.run({ instanceUrl: INSTANCE, http });
  assert.equal(result.status, "warn");
  // It must point at the mechanisms that actually exist...
  // (RR-32: the --update-set flag now exists, and the message names no
  // library field).
  assert.match(result.message, /--update-set <sys_id>/);
  assert.match(result.message, /SNPF_UPDATE_SET/);
  assert.match(result.message, /updateSetId/);
  assert.doesNotMatch(result.message, /PreflightContext/);
  assert.equal(result.needs, "updateSet");
});

test("update-set-state: passes when set is complete with changes", async () => {
  const http = counted(
    createFakeSnClient({
      tables: {
        sys_update_set: [{ sys_id: SET_ID, name: "My set", state: "complete" }],
        sys_update_xml: [
          { sys_id: "x1", update_set: SET_ID },
          { sys_id: "x2", update_set: SET_ID },
        ],
      },
    }),
  );
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.name, "update-set-state");
  assert.equal(result.status, "pass");
  assert.match(result.message, /My set/);
  assert.match(result.message, /2 change/);
});

test("update-set-state: fails when set is complete but empty", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: SET_ID, name: "Empty set", state: "complete" },
      ],
      sys_update_xml: [],
    },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "fail");
  assert.match(result.message, /0 changes/);
});

test("update-set-state: fails when set is still in progress", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: SET_ID, name: "WIP set", state: "in progress" },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
    },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "fail");
  assert.match(result.message, /in progress/i);
});

test("update-set-state: fails for the in_progress (underscore) variant", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: SET_ID, name: "WIP set", state: "in_progress" },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
    },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "fail");
});

test("update-set-state: fails when the set does not exist", async () => {
  const http = createFakeSnClient({
    tables: { sys_update_set: [], sys_update_xml: [] },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "fail");
  assert.match(result.message, /not found/i);
});

test("update-set-state: RR-21 SN-14 — a three-level batch stamped with base=root passes", async () => {
  // The platform fills `base_update_set` on every batch member with the
  // top-level set, and the base references itself. That is batch parentage,
  // not a merge — the batch must pass, not warn.
  const ref = (v) => ({
    link: `${INSTANCE}/api/now/table/sys_update_set/${v}`,
    value: v,
  });
  const http = counted(
    createFakeSnClient({
      tables: {
        sys_update_set: [
          {
            sys_id: "us_root",
            name: "Root",
            state: "complete",
            base_update_set: ref("us_root"),
          },
          {
            sys_id: "us_child",
            name: "Child",
            state: "complete",
            parent: ref("us_root"),
            base_update_set: ref("us_root"),
          },
          {
            sys_id: "us_grandchild",
            name: "Grandchild",
            state: "complete",
            parent: ref("us_child"),
            base_update_set: ref("us_root"),
          },
        ],
        sys_update_xml: [
          { sys_id: "x1", update_set: "us_child" },
          { sys_id: "x2", update_set: "us_grandchild" },
        ],
      },
    }),
  );
  const result = await updateSetState.run(ctx(http, "us_root"));
  assert.equal(result.status, "pass");
  assert.match(result.message, /across 3 sets/);
  assert.equal(result.findings, undefined);
});

test("update-set-state: RR-21 SN-14 — a single set whose base is itself passes", async () => {
  const http = counted(
    createFakeSnClient({
      tables: {
        sys_update_set: [
          {
            sys_id: SET_ID,
            name: "Solo",
            state: "complete",
            base_update_set: { link: "x", value: SET_ID },
          },
        ],
        sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
      },
    }),
  );
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "pass");
});

test("update-set-state: RR-21 SN-14 — a member whose base points at a foreign set warns", async () => {
  const http = counted(
    createFakeSnClient({
      tables: {
        sys_update_set: [
          {
            sys_id: "us_root",
            name: "Root",
            state: "complete",
            base_update_set: "us_root",
          },
          {
            sys_id: "us_child",
            name: "Stray",
            state: "complete",
            parent: "us_root",
            base_update_set: { link: "x", value: "us_elsewhere" },
          },
        ],
        sys_update_xml: [{ sys_id: "x1", update_set: "us_child" }],
      },
    }),
  );
  const result = await updateSetState.run(ctx(http, "us_root"));
  assert.equal(result.status, "warn");
  assert.match(result.message, /outside this batch/);
  assert.match(result.message, /"Stray" \(base us_elsewhere\)/);
  assert.doesNotMatch(result.message, /merge/i);
  assert.deepEqual(
    result.findings.map((f) => [f.kind, f.location.sysId]),
    [["foreign-base", "us_child"]],
  );
});

test("update-set-state: RR-21 SN-14 — a target that is a member of a larger batch warns", async () => {
  // The configured set is a child; its base points at the real top-level set,
  // which is outside the walked tree — deploying it alone ships part of a batch.
  const http = counted(
    createFakeSnClient({
      tables: {
        sys_update_set: [
          {
            sys_id: "us_top",
            name: "Top",
            state: "complete",
            base_update_set: "us_top",
          },
          {
            sys_id: SET_ID,
            name: "Member",
            state: "complete",
            parent: "us_top",
            base_update_set: "us_top",
          },
        ],
        sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
      },
    }),
  );
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "warn");
  assert.match(result.message, /larger batch/);
  assert.deepEqual(
    result.findings.map((f) => f.kind),
    ["foreign-base"],
  );
});

test("update-set-state: warns on an unrecognised state", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [{ sys_id: SET_ID, name: "Odd set", state: "weird" }],
      sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
    },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "warn");
  assert.match(result.message, /unrecognised|expected/i);
});

test("update-set-state: SN-3 — an 'ignore' set fails as explicitly do-not-migrate", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: SET_ID, name: "Do not ship", state: "ignore" },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
    },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "fail");
  assert.match(result.message, /ignore/i);
  assert.match(result.message, /do-not-migrate/i);
  // It must NOT nag the author to "finish"/"complete" a deliberately-excluded set.
  assert.doesNotMatch(result.message, /complete it|finish/i);
});

test("update-set-state: SN-2 — a complete parent fails on an in-progress child", async () => {
  // The parent container is `complete` with no changes of its own; a child set
  // is still `in progress`. Following `parent` links is what stops the parent
  // from masking the unfinished child.
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: "us_parent", name: "Parent", state: "complete" },
        {
          sys_id: "us_child",
          name: "Child",
          state: "in progress",
          parent: "us_parent",
        },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: "us_child" }],
    },
  });
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "fail");
  assert.match(result.message, /in progress/i);
  assert.match(result.message, /Child/);
});

test("update-set-state: SN-2 — a container parent with changed children is not 'empty'", async () => {
  // The parent holds 0 change rows itself but its complete children carry the
  // changes — the batch has something to deploy, so this must pass, not fail
  // "0 changes".
  const http = counted(
    createFakeSnClient({
      tables: {
        sys_update_set: [
          { sys_id: "us_parent", name: "Parent", state: "complete" },
          {
            sys_id: "us_child",
            name: "Child",
            state: "complete",
            parent: "us_parent",
          },
        ],
        sys_update_xml: [
          { sys_id: "x1", update_set: "us_child" },
          { sys_id: "x2", update_set: "us_child" },
        ],
      },
    }),
  );
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "pass");
  assert.match(result.message, /2 change/);
  assert.match(result.message, /2 sets/);
});

test("update-set-state: SN-2 — recursion reaches an in-progress grandchild", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: "us_parent", name: "Parent", state: "complete" },
        {
          sys_id: "us_child",
          name: "Child",
          state: "complete",
          parent: "us_parent",
        },
        {
          sys_id: "us_grandchild",
          name: "Grandchild",
          state: "in progress",
          parent: "us_child",
        },
      ],
      sys_update_xml: [
        { sys_id: "x1", update_set: "us_child" },
        { sys_id: "x2", update_set: "us_grandchild" },
      ],
    },
  });
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "fail");
  assert.match(result.message, /Grandchild/);
});

test("update-set-state: batch form — an 'ignore' child fails and is named", async () => {
  // The batch (multi-set) branch of the ignore verdict — distinct from the
  // single-set SN-3 message — must name the excluded child, not just the root.
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: "us_parent", name: "Parent", state: "complete" },
        {
          sys_id: "us_child",
          name: "IgnoreChild",
          state: "ignore",
          parent: "us_parent",
        },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: "us_child" }],
    },
  });
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "fail");
  assert.match(result.message, /ignore/i);
  assert.match(result.message, /IgnoreChild/);
});

test("update-set-state: batch form — all complete but 0 changes across the batch", async () => {
  // Every set in the batch is complete, yet no set carries a change row: the
  // batch is empty and must fail with the batch-specific "across the batch" text.
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: "us_parent", name: "Parent", state: "complete" },
        {
          sys_id: "us_child",
          name: "Child",
          state: "complete",
          parent: "us_parent",
        },
      ],
      sys_update_xml: [],
    },
  });
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "fail");
  assert.match(result.message, /0 changes/);
  assert.match(result.message, /across the batch/);
});

test("update-set-state: batch form — an unrecognised child state warns and is named", async () => {
  // The batch branch of the unrecognised-state verdict must warn (not fail) and
  // name the offending child with its state.
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: "us_parent", name: "Parent", state: "complete" },
        {
          sys_id: "us_child",
          name: "BogusChild",
          state: "bogus",
          parent: "us_parent",
        },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: "us_child" }],
    },
  });
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "warn");
  assert.match(result.message, /unrecognised/i);
  assert.match(result.message, /BogusChild/);
});

test("update-set-state: reports error on an auth error", async () => {
  const http = createFakeSnClient({
    tables: { sys_update_set: [], sys_update_xml: [] },
    fail: { auth: true },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "error");
  assert.match(result.message, /authoriz/i);
});

test("update-set-state: reports error on a transient network error", async () => {
  const http = createFakeSnClient({
    tables: { sys_update_set: [], sys_update_xml: [] },
    fail: { network: true },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "error");
  assert.match(result.message, /reach|transient/i);
});

test("update-set-state: reports error on an HTTP error", async () => {
  const http = createFakeSnClient({
    tables: { sys_update_set: [], sys_update_xml: [] },
    fail: { http: 500 },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "error");
  assert.match(result.message, /HTTP 500/);
});

test("update-set-state: never throws — always returns a well-formed result", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [{ sys_id: SET_ID, name: "Set", state: "complete" }],
      sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
    },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(typeof result.name, "string");
  assert.ok(["pass", "warn", "fail"].includes(result.status));
  assert.equal(typeof result.message, "string");
  assert.ok(result.message.length > 0);
});

test("update-set-state: F-R-4 — an in-progress set emits one finding on sys_update_set", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [
        { sys_id: SET_ID, name: "WIP set", state: "in progress" },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
    },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "fail");
  assert.equal(result.findings.length, 1);
  const [f] = result.findings;
  assert.match(f.id, /^f1:[0-9a-f]{16}$/);
  assert.equal(f.kind, "in-progress");
  assert.equal(f.location.table, "sys_update_set");
  assert.equal(f.location.sysId, SET_ID);
});

test("update-set-state: F-R-4 — a missing set and an empty set each emit a finding", async () => {
  const missing = await updateSetState.run(
    ctx(createFakeSnClient({ tables: { sys_update_set: [] } })),
  );
  assert.equal(missing.status, "fail");
  assert.deepEqual(
    missing.findings.map((f) => [f.kind, f.location.sysId]),
    [["not-found", SET_ID]],
  );

  const empty = await updateSetState.run(
    ctx(
      createFakeSnClient({
        tables: {
          sys_update_set: [
            { sys_id: SET_ID, name: "Empty set", state: "complete" },
          ],
          sys_update_xml: [],
        },
      }),
    ),
  );
  assert.deepEqual(
    empty.findings.map((f) => f.kind),
    ["empty"],
  );
});

test("update-set-state: F-R-4 — a passing set carries no findings", async () => {
  const http = counted(
    createFakeSnClient({
      tables: {
        sys_update_set: [{ sys_id: SET_ID, name: "My set", state: "complete" }],
        sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
      },
    }),
  );
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "pass");
  assert.equal(result.findings, undefined);
});

/** A complete parent whose in-progress child the account cannot see. */
function hiddenChildFixture(extra = {}) {
  return {
    tables: {
      sys_update_set: [
        { sys_id: "us_parent", name: "Parent", state: "complete" },
        {
          sys_id: "us_child",
          name: "Hidden child",
          state: "in progress",
          parent: "us_parent",
        },
      ],
      sys_update_xml: [{ sys_id: "x1", update_set: "us_parent" }],
    },
    queryFilter: (table, rows) =>
      table === "sys_update_set"
        ? rows.filter((r) => r.sys_id !== "us_child")
        : rows,
    ...extra,
  };
}

test("update-set-state: RR-66 DEL-6 — a trimmed child-set read fails (hidden in-progress child)", async () => {
  const http = createFakeSnClient(
    hiddenChildFixture({ totalCounts: { sys_update_set: 1 } }),
  );
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "fail");
  assert.match(result.message, /security-trimmed/);
  assert.match(result.message, /hidden child set may still be in progress/);
});

test("update-set-state: RR-66 DEL-6 — a zero child read with no pre-trim count warns, never passes", async () => {
  const http = createFakeSnClient(hiddenChildFixture());
  const result = await updateSetState.run(ctx(http, "us_parent"));
  assert.equal(result.status, "warn");
  assert.match(result.message, /no pre-trim count/);
});

test("update-set-state: RR-66 DEL-6 — a trimmed change read fails", async () => {
  const http = createFakeSnClient({
    tables: {
      sys_update_set: [{ sys_id: SET_ID, name: "My set", state: "complete" }],
      sys_update_xml: [{ sys_id: "x1", update_set: SET_ID }],
    },
    totalCounts: { sys_update_set: 0, sys_update_xml: 4 },
  });
  const result = await updateSetState.run(ctx(http));
  assert.equal(result.status, "fail");
  assert.match(result.message, /security-trimmed/);
});
