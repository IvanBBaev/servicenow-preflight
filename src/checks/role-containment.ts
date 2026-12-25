import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import type { SnClient } from "../http/client.js";
import { skipForInput } from "./needs-input.js";
import {
  and,
  chunk,
  inClause,
  isSysId,
  resolveScope,
  type ResolvedScope,
} from "../http/query.js";
import {
  ACL_SCOPE_FIELDS,
  aclInScope,
  errorResult,
  isTruthy,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "role-containment";
const ROLE_TABLE = "sys_user_role";
const CONTAINS_TABLE = "sys_user_role_contains";

/** The role fields both role reads request. */
const ROLE_FIELDS = `sys_id,name,elevated_privilege,${ACL_SCOPE_FIELDS}`;

/** Roles that grant (nearly) everything: reaching one fails the check. */
const PRIVILEGED_NAMES: ReadonlySet<string> = new Set([
  "admin",
  "security_admin",
]);

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** What the walk knows about one role. */
interface RoleInfo {
  id: string;
  /** The role name, or its sys_id when the name is empty. */
  label: string;
  /** `admin`, `security_admin` or an elevated-privilege role. */
  privileged: boolean;
  /**
   * The row came back without a name or without `elevated_privilege` (a
   * field-level ACL), so "not privileged" is not proven.
   */
  unclear: boolean;
  /** The role ships in the target scope. */
  inScope: boolean;
  /** The row as read, for the finding location. */
  row: Record<string, unknown>;
}

function roleInfo(
  row: Record<string, unknown>,
  scope: ResolvedScope,
  inScope: boolean,
): RoleInfo {
  const id = str(row, "sys_id");
  const name = str(row, "name");
  const privileged =
    PRIVILEGED_NAMES.has(name.toLowerCase()) ||
    isTruthy(row, "elevated_privilege");
  return {
    id,
    label: name || id,
    privileged,
    unclear:
      !privileged && (name === "" || (row.elevated_privilege ?? null) === null),
    inScope: inScope || aclInScope(row, scope),
    row,
  };
}

/** What the containment walk found, and what it could not verify. */
interface Walk {
  /** Every role the walk resolved, by sys_id. */
  roles: Map<string, RoleInfo>;
  /** Containment edges: role sys_id → contained role sys_ids. */
  edges: Map<string, Set<string>>;
  /**
   * Contained role sys_ids whose sys_user_role row could not be read, or came
   * back without the fields that tell a privileged role.
   */
  unreadable: Set<string>;
  /** Containment rows whose `role` or `contains` is not a usable sys_id. */
  malformed: number;
  /** A read was security-trimmed (by table). */
  trimmed: Set<string>;
  /** A zero-row containment read arrived without a pre-trim count. */
  ambiguous: boolean;
}

/**
 * Walk `sys_user_role_contains` from the release roles, level by level, with
 * a visited set (containment may be cyclic). Each level reads the edges of
 * the roles not yet expanded, then resolves the newly reached roles in
 * `sys_user_role`; both reads are batched with `inClause` + `chunk`. Every
 * release role is expanded; a privileged role reached from one is not
 * expanded further, since reaching it already fails.
 */
async function walk(
  http: SnClient,
  scope: ResolvedScope,
  release: readonly RoleInfo[],
): Promise<Walk> {
  const out: Walk = {
    roles: new Map(release.map((r) => [r.id, r])),
    edges: new Map(),
    unreadable: new Set(),
    malformed: 0,
    trimmed: new Set(),
    ambiguous: false,
  };
  const expanded = new Set<string>();
  let frontier = release.map((r) => r.id);

  while (frontier.length > 0) {
    for (const id of frontier) expanded.add(id);
    const reached = new Set<string>();
    for (const batch of chunk(frontier)) {
      const asked = new Set(batch);
      // No `sysparm_limit`: auto-pagination reads every edge of the batch.
      const meta = await http.table(CONTAINS_TABLE).queryWithMeta({
        sysparm_query: and(inClause("role", batch)),
        sysparm_fields: "sys_id,role,contains",
      });
      if (meta.securityTrimmed) out.trimmed.add(CONTAINS_TABLE);
      if (meta.rows.length === 0 && triageZeroRead(meta) === "ambiguous") {
        out.ambiguous = true;
      }
      for (const row of meta.rows) {
        const role = str(row, "role");
        const contained = str(row, "contains");
        if (!isSysId(role) || !isSysId(contained) || !asked.has(role)) {
          out.malformed += 1;
          continue;
        }
        let set = out.edges.get(role);
        if (!set) {
          set = new Set();
          out.edges.set(role, set);
        }
        set.add(contained);
        reached.add(contained);
      }
    }

    const lookup = [...reached].filter(
      (id) => !out.roles.has(id) && !out.unreadable.has(id),
    );
    for (const batch of chunk(lookup)) {
      const meta = await http.table(ROLE_TABLE).queryWithMeta({
        sysparm_query: and(inClause("sys_id", batch)),
        sysparm_fields: ROLE_FIELDS,
      });
      if (meta.securityTrimmed) out.trimmed.add(ROLE_TABLE);
      const asked = new Set(batch);
      for (const row of meta.rows) {
        const id = str(row, "sys_id");
        if (asked.has(id)) out.roles.set(id, roleInfo(row, scope, false));
      }
      // A contained role that cannot be read is never dropped: it may be the
      // privileged one.
      for (const id of batch) {
        if (!out.roles.has(id)) out.unreadable.add(id);
      }
    }

    for (const id of reached) {
      if (out.roles.get(id)?.unclear) out.unreadable.add(id);
    }

    frontier = [...reached].filter((id) => {
      const info = out.roles.get(id);
      return info !== undefined && !info.privileged && !expanded.has(id);
    });
  }
  return out;
}

/** Every role `root` contains, directly or transitively (root excluded). */
function closure(root: string, edges: Map<string, Set<string>>): string[] {
  const seen = new Set<string>([root]);
  const order: string[] = [];
  const queue = [...(edges.get(root) ?? [])];
  // A for-of over an array also visits the entries pushed while it runs.
  for (const id of queue) {
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const next of edges.get(id) ?? []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return order;
}

/** One finding on the shipped role `root` for the role it reaches. */
function reachFinding(root: RoleInfo, kind: string): Finding {
  return rowFinding(NAME, ROLE_TABLE, root.row, kind, () => root.label);
}

/** `a → b, c; d → e`. */
function pairs(entries: ReadonlyMap<string, string[]>): string {
  return [...entries]
    .map(([role, reached]) => `${role} → ${reached.join(", ")}`)
    .join("; ");
}

/**
 * Roles the app ships that grant more than they say. A role that contains
 * another role grants it to whoever holds the outer one, so a shipped role
 * that contains `admin`, `security_admin` or an elevated-privilege role —
 * directly or through any chain — hands that privilege to every user or
 * group the role is assigned to. Containment is read from
 * `sys_user_role_contains` and followed transitively, cycles included.
 *
 * - **fail** — a shipped role reaches `admin`, `security_admin` or a role
 *   with `elevated_privilege`; a contained role could not be read (it may be
 *   the privileged one); a containment row is malformed; or a read was
 *   security-trimmed.
 * - **warn** — a shipped role reaches a role from another scope (or one whose
 *   scope cannot be read); no scope; or an ambiguous zero-row read.
 * - **pass** — no shipped role reaches any of those, or the scope ships no
 *   roles.
 *
 * Messages carry role names, sys_ids and counts only.
 */
export const roleContainment: Check = {
  name: NAME,
  description:
    "No role the app ships contains admin, security_admin, an elevated-privilege role or a role from another scope.",
  meta: {
    requires: "scope",
    summary:
      "No role in scope contains, directly or transitively, admin, security_admin or an elevated-privilege role; containing a role from another scope warns.",
    severity: "blocker",
    cwe: [266],
    tables: [ROLE_TABLE, CONTAINS_TABLE],
    remediation:
      "Remove the listed contained roles from each shipped role's Contains Roles list (sys_user_role_contains), or break the chain that leads to them; assign a privileged role to users directly when it is really needed, and replace a contained role from another scope with one the app ships.",
    verdicts: {
      pass: "No role in scope reaches a privileged or foreign-scope role, or the scope ships no roles.",
      warn: "A role in scope reaches a role from another scope, no scope, or an ambiguous zero-row read.",
      fail: "A role in scope reaches admin, security_admin or an elevated-privilege role, a contained role could not be read, or a read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the role containment check");
    }

    try {
      const resolved = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every role in the scope.
      const meta = await ctx.http.table(ROLE_TABLE).queryWithMeta({
        sysparm_query: resolved.clause,
        sysparm_fields: ROLE_FIELDS,
      });

      if (meta.rows.length === 0) {
        switch (triageZeroRead(meta)) {
          case "trimmed":
            return result(
              "fail",
              `Cannot inspect the roles in scope "${scope}": ${
                meta.totalCount ?? "some"
              } match but 0 are visible — the read was security-trimmed. Grant the account read access to ${ROLE_TABLE}; a zero-row read is not proof that no role is shipped.`,
            );
          case "empty":
            return result(
              "pass",
              `No roles in scope "${scope}" — nothing to check.`,
            );
          case "ambiguous":
            return result(
              "warn",
              `No roles visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read ${ROLE_TABLE}.`,
            );
        }
      }

      let malformedRoles = 0;
      const release: RoleInfo[] = [];
      for (const row of meta.rows) {
        if (!isSysId(str(row, "sys_id"))) {
          malformedRoles += 1;
          continue;
        }
        release.push(roleInfo(row, resolved, true));
      }

      const found = await walk(ctx.http, resolved, release);
      if (meta.securityTrimmed) found.trimmed.add(ROLE_TABLE);

      const privileged = new Map<string, string[]>();
      const foreign = new Map<string, string[]>();
      const findings: Finding[] = [];
      for (const root of release) {
        for (const id of closure(root.id, found.edges)) {
          const info = found.roles.get(id);
          if (!info) continue; // unreadable: reported on its own below
          if (info.privileged) {
            privileged.set(root.label, [
              ...(privileged.get(root.label) ?? []),
              info.label,
            ]);
            findings.push(reachFinding(root, `privileged:${info.label}`));
          } else if (!info.inScope) {
            foreign.set(root.label, [
              ...(foreign.get(root.label) ?? []),
              info.label,
            ]);
            const finding = reachFinding(root, `foreign-scope:${info.label}`);
            finding.status = "warn";
            findings.push(finding);
          }
        }
      }

      const unverified: string[] = [];
      if (found.unreadable.size > 0) {
        const ids = [...found.unreadable].sort();
        unverified.push(
          `${ids.length} contained role${
            ids.length === 1 ? "" : "s"
          } could not be read from ${ROLE_TABLE} (missing or hidden): ${ids.join(", ")}`,
        );
      }
      const malformed = found.malformed + malformedRoles;
      if (malformed > 0) {
        unverified.push(
          `${malformed} role or containment row${
            malformed === 1 ? " has" : "s have"
          } no usable sys_id`,
        );
      }
      if (found.trimmed.size > 0) {
        unverified.push(
          `the ${[...found.trimmed].sort().join(" and ")} read was security-trimmed`,
        );
      }
      const unverifiedNote =
        unverified.length > 0
          ? ` Cannot fully verify the containment of the roles in scope "${scope}": ${unverified.join("; ")}.`
          : "";
      const foreignText =
        foreign.size > 0
          ? `${foreign.size} role${
              foreign.size === 1 ? "" : "s"
            } in scope "${scope}" contain${
              foreign.size === 1 ? "s" : ""
            } a role from another scope: ${pairs(foreign)}.`
          : "";
      const done = (status: CheckStatus, message: string): CheckResult =>
        withFindings(result(status, message), findings);

      if (privileged.size > 0) {
        const also = foreignText ? ` Also ${foreignText}` : "";
        return done(
          "fail",
          `${privileged.size} role${
            privileged.size === 1 ? "" : "s"
          } in scope "${scope}" contain${
            privileged.size === 1 ? "s" : ""
          } a privileged role: ${pairs(privileged)}.${also}${unverifiedNote}`,
        );
      }

      if (unverified.length > 0) {
        const also = foreignText ? ` ${foreignText}` : "";
        return done("fail", `${unverifiedNote.trim()}${also}`);
      }

      if (found.ambiguous) {
        const also = foreignText ? ` ${foreignText}` : "";
        return done(
          "warn",
          `A ${CONTAINS_TABLE} read returned no rows and no pre-trim count — either the roles contain nothing more, or the account cannot read ${CONTAINS_TABLE}. Cannot confirm the containment of the ${release.length} role${
            release.length === 1 ? "" : "s"
          } in scope "${scope}".${also}`,
        );
      }

      if (foreignText) return done("warn", foreignText);

      const reached = found.roles.size - release.length;
      return done(
        "pass",
        `No role in scope "${scope}" contains admin, security_admin, an elevated-privilege role or a role from another scope (${release.length} role${
          release.length === 1 ? "" : "s"
        }, ${reached} further contained role${reached === 1 ? "" : "s"} checked).`,
      );
    } catch (err) {
      return errorResult(NAME, "role containment", err);
    }
  },
};
