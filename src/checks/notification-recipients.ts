import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import type { SnClient } from "../http/client.js";
import { skipForInput } from "./needs-input.js";
import {
  and,
  chunk,
  eq,
  inClause,
  isSysId,
  resolveScope,
} from "../http/query.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "notification-recipients";
const TABLE = "sysevent_email_action";
const USER_TABLE = "sys_user";
const GROUP_TABLE = "sys_user_group";

/** A hard-coded recipient kind: the list field and the table it points at. */
type RecipientKind = "user" | "group";

const KINDS: readonly RecipientKind[] = ["user", "group"];
const FIELD: Readonly<Record<RecipientKind, string>> = {
  user: "recipient_users",
  group: "recipient_groups",
};
const TARGET: Readonly<Record<RecipientKind, string>> = {
  user: USER_TABLE,
  group: GROUP_TABLE,
};

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** The hard-coded recipients of one active Notification. */
interface NotificationRecipients {
  /** The Notification name, or its sys_id when the name is empty. */
  label: string;
  /** The row as read, for the finding location. */
  row: Record<string, unknown>;
  /** The distinct sys_ids in each recipient list. */
  ids: Record<RecipientKind, string[]>;
  /**
   * List entries that are not sys_ids (an email address typed into the
   * list, a stray value). Only counted, never kept: the value itself is
   * never echoed.
   */
  other: Record<RecipientKind, number>;
  /**
   * Lists the row came back without (a field-level ACL): not proof of an
   * empty list.
   */
  unreadable: RecipientKind[];
}

/**
 * Split a recipient list (a comma-separated glide_list) into its distinct
 * sys_ids and a count of the entries that are not sys_ids.
 */
function parseList(raw: string): { ids: string[]; other: number } {
  const ids = new Set<string>();
  let other = 0;
  for (const part of raw.split(",")) {
    const value = part.trim();
    if (value === "") continue;
    if (isSysId(value)) ids.add(value);
    else other += 1;
  }
  return { ids: [...ids], other };
}

function recipientsOf(row: Record<string, unknown>): NotificationRecipients {
  const users = parseList(str(row, FIELD.user));
  const groups = parseList(str(row, FIELD.group));
  return {
    label: str(row, "name") || str(row, "sys_id") || "(unnamed)",
    row,
    ids: { user: users.ids, group: groups.ids },
    other: { user: users.other, group: groups.other },
    unreadable: KINDS.filter((kind) => (row[FIELD[kind]] ?? null) === null),
  };
}

/** What the resolution reads proved about each sys_id. */
interface Resolution {
  /** sys_ids the instance returned. */
  found: Set<string>;
  /** sys_ids the instance reports as absent (a complete, counted read). */
  missing: Set<string>;
  /**
   * sys_ids that did not come back from a read that was security-trimmed or
   * carried no pre-trim count: absent and hidden cannot be told apart.
   */
  unverifiable: Set<string>;
}

/**
 * Look up `ids` in `table` by sys_id, batched with `inClause` + `chunk`. Only
 * `sys_id` is requested, so no name or address ever enters the check. An id
 * that does not come back is `missing` only when the batch's pre-trim count
 * equals its visible rows; after a trimmed or uncounted read it is
 * `unverifiable`.
 */
async function resolveIds(
  http: SnClient,
  table: string,
  ids: readonly string[],
  out: Resolution,
): Promise<void> {
  for (const batch of chunk(ids)) {
    // No `sysparm_limit`: auto-pagination returns every match in the batch.
    const meta = await http.table(table).queryWithMeta({
      sysparm_query: inClause("sys_id", batch),
      sysparm_fields: "sys_id",
    });
    const asked = new Set(batch);
    for (const row of meta.rows) {
      const id = str(row, "sys_id");
      if (asked.has(id)) out.found.add(id);
    }
    const proven = !meta.securityTrimmed && meta.totalCount !== undefined;
    for (const id of batch) {
      if (out.found.has(id)) continue;
      (proven ? out.missing : out.unverifiable).add(id);
    }
  }
}

/** `Notification A: x, y; Notification B: z`. */
function listing(entries: ReadonlyMap<string, string[]>): string {
  return [...entries]
    .map(([label, values]) => `${label}: ${values.join(", ")}`)
    .join("; ");
}

/** Append `value` to the list under `key`. */
function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Notifications that address people by sys_id. A Notification
 * (`sysevent_email_action`) can name its recipients directly in its Users
 * (`recipient_users`) and Groups (`recipient_groups`) lists. Those are
 * sys_ids from the instance the Notification was built on: when a user or
 * group with that sys_id does not exist where the app is installed, the mail
 * silently goes to nobody. The check reads every **active** Notification in
 * the target scope (an inactive one sends no mail, so it has no recipient to
 * lose; it is inspected once it is switched on) and resolves each sys_id in
 * `sys_user` or `sys_user_group` on the instance.
 *
 * - **warn** — a recipient sys_id does not resolve; a recipient could not be
 *   verified because the `sys_user` or `sys_user_group` read was
 *   security-trimmed or carried no pre-trim count; a Notification hard-codes
 *   users at all (advisory: people leave, groups and recipient fields
 *   outlive them); a list holds entries that are not sys_ids (an email
 *   address, say), which are counted and never shown; the scope is unset; or
 *   the Notification read was trimmed or ambiguous, or came back without a
 *   recipient list.
 * - **pass** — every hard-coded recipient is a group that resolves, or no
 *   active Notification in scope hard-codes a recipient, or the scope ships
 *   none.
 *
 * Messages carry Notification names, sys_ids and counts only — never a user
 * or group name, an email address or any other field value.
 */
export const notificationRecipients: Check = {
  name: NAME,
  description:
    "Every user or group an active Notification names by sys_id exists on the instance; hard-coded users are flagged.",
  meta: {
    requires: "scope",
    summary:
      "Every sys_id in an active Notification's Users and Groups lists resolves on the instance, so no mail silently goes to nobody; a hard-coded user is flagged too. Advisory — never fails.",
    severity: "advisory",
    tables: [TABLE, USER_TABLE, GROUP_TABLE],
    remediation:
      "Replace each listed sys_id with a user or group that exists on the instance, or better, address a group or a recipient field (Users/Groups in field) instead of named users, so the Notification does not depend on sys_ids from the instance it was built on.",
    verdicts: {
      pass: "Every hard-coded recipient of an active Notification in scope is a group that resolves, or none hard-codes one.",
      warn: "A recipient sys_id does not resolve or could not be verified, a Notification hard-codes users or non-sys_id entries, no scope, or a trimmed or ambiguous read.",
      fail: "Never — recipient hygiene stays advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the Notification recipient check");
    }

    try {
      const resolved = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every active Notification.
      const meta = await ctx.http.table(TABLE).queryWithMeta({
        sysparm_query: and(resolved.clause, eq("active", "true")),
        sysparm_fields: `sys_id,name,${FIELD.user},${FIELD.group}`,
      });

      if (meta.rows.length === 0) {
        switch (triageZeroRead(meta)) {
          case "trimmed":
            return result(
              "warn",
              `Cannot inspect Notifications in scope "${scope}": ${
                meta.totalCount ?? "some"
              } match but 0 are visible — the account is security-trimmed. Grant it read access to ${TABLE} to enable this check.`,
            );
          case "empty":
            return result(
              "pass",
              `No active Notifications in scope "${scope}" — nothing to check.`,
            );
          case "ambiguous":
            return result(
              "warn",
              `No Notifications visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read ${TABLE}. Cannot confirm the Notification recipient check.`,
            );
        }
      }

      const notifications = meta.rows.map(recipientsOf);
      const wanted: Record<RecipientKind, Set<string>> = {
        user: new Set(),
        group: new Set(),
      };
      for (const n of notifications) {
        for (const kind of KINDS)
          for (const id of n.ids[kind]) wanted[kind].add(id);
      }

      const resolution: Record<RecipientKind, Resolution> = {
        user: { found: new Set(), missing: new Set(), unverifiable: new Set() },
        group: {
          found: new Set(),
          missing: new Set(),
          unverifiable: new Set(),
        },
      };
      for (const kind of KINDS) {
        const ids = [...wanted[kind]].sort();
        if (ids.length > 0) {
          await resolveIds(ctx.http, TARGET[kind], ids, resolution[kind]);
        }
      }

      const findings: Finding[] = [];
      const finding = (
        n: NotificationRecipients,
        kind: string,
        message: string,
      ): void => {
        findings.push(
          rowFinding(NAME, TABLE, n.row, kind, () => n.label, message),
        );
      };

      const missing = new Map<string, string[]>();
      const unverifiable = new Map<string, string[]>();
      const hardCoded = new Map<string, string[]>();
      const nonSysId = new Map<string, string[]>();
      const unreadable = new Map<string, string[]>();
      let hardCodedCount = 0;
      let unreadableCount = 0;
      let missingCount = 0;
      let unverifiableCount = 0;
      let otherCount = 0;
      let groupsChecked = 0;

      for (const n of notifications) {
        for (const kind of KINDS) {
          const r = resolution[kind];
          if (n.unreadable.includes(kind)) {
            unreadableCount += 1;
            push(unreadable, n.label, FIELD[kind]);
            finding(
              n,
              `unreadable-${FIELD[kind]}`,
              `${n.label} (${TABLE}): ${FIELD[kind]} was not returned, so its recipients could not be checked`,
            );
          }
          for (const id of n.ids[kind]) {
            if (r.missing.has(id)) {
              missingCount += 1;
              push(missing, n.label, `${kind} ${id}`);
              finding(
                n,
                `unresolved-${kind}:${id}`,
                `${n.label} (${TABLE}): ${FIELD[kind]} names ${kind} ${id}, which does not exist in ${TARGET[kind]}`,
              );
            } else if (r.unverifiable.has(id)) {
              unverifiableCount += 1;
              push(unverifiable, n.label, `${kind} ${id}`);
              finding(
                n,
                `unverifiable-${kind}:${id}`,
                `${n.label} (${TABLE}): ${FIELD[kind]} names ${kind} ${id}, which could not be verified in ${TARGET[kind]}`,
              );
            } else if (kind === "group") {
              groupsChecked += 1;
            }
          }
          if (n.other[kind] > 0) {
            otherCount += n.other[kind];
            push(nonSysId, n.label, `${n.other[kind]} in ${FIELD[kind]}`);
            finding(
              n,
              `non-sys-id-${kind}`,
              `${n.label} (${TABLE}): ${count(n.other[kind], "entry", "entries")} in ${FIELD[kind]} ${
                n.other[kind] === 1 ? "is" : "are"
              } not a sys_id and could not be resolved`,
            );
          }
        }
        const users = n.ids.user.length + n.other.user;
        if (users > 0) {
          hardCodedCount += 1;
          push(hardCoded, n.label, count(users, "user"));
          finding(
            n,
            "hard-coded-user",
            `${n.label} (${TABLE}): ${count(users, "hard-coded user")} in ${FIELD.user}`,
          );
        }
      }

      // The tables whose read left a recipient unverified.
      const blind = KINDS.filter(
        (kind) => resolution[kind].unverifiable.size > 0,
      ).map((kind) => TARGET[kind]);
      const parts: string[] = [];
      if (missingCount > 0) {
        parts.push(
          `${count(missingCount, "recipient sys_id")} of active Notifications in scope "${scope}" ${
            missingCount === 1 ? "does" : "do"
          } not resolve on the instance, so that mail goes to nobody: ${listing(missing)}.`,
        );
      }
      if (unverifiableCount > 0) {
        parts.push(
          `${count(unverifiableCount, "recipient sys_id")} could not be verified — the ${blind.join(
            " and ",
          )} read was security-trimmed or carried no pre-trim count, so a missing record cannot be told from a hidden one: ${listing(unverifiable)}.`,
        );
      }
      if (otherCount > 0) {
        parts.push(
          `${count(otherCount, "recipient entry", "recipient entries")} ${
            otherCount === 1 ? "is" : "are"
          } not a sys_id (for example an email address) and could not be resolved: ${listing(nonSysId)}.`,
        );
      }
      if (unreadableCount > 0) {
        parts.push(
          `${count(unreadableCount, "recipient list")} ${
            unreadableCount === 1 ? "was" : "were"
          } not returned for this account, so the recipients could not be checked: ${listing(unreadable)}.`,
        );
      }
      if (hardCodedCount > 0) {
        parts.push(
          `${count(hardCodedCount, "Notification")} hard-code${
            hardCodedCount === 1 ? "s" : ""
          } users — address a group or a recipient field instead: ${listing(hardCoded)}.`,
        );
      }
      if (meta.securityTrimmed) {
        parts.push(
          `The ${TABLE} read was security-trimmed — the Notifications this account cannot see were not checked.`,
        );
      }

      if (parts.length > 0) {
        return withFindings(result("warn", parts.join(" ")), findings);
      }

      return result(
        "pass",
        `No active Notification in scope "${scope}" names a user, and every hard-coded group resolves (${count(notifications.length, "Notification")}, ${count(groupsChecked, "group reference")} checked).`,
      );
    } catch (err) {
      return errorResult(NAME, "Notification recipients", err);
    }
  },
};
