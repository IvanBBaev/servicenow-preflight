import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { and, eq, resolveScope } from "../http/query.js";
import type { TableQueryResult } from "../http/client.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "mobile-menu-hygiene";

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** Display handle for a menu/module row in messages. */
function label(row: Record<string, unknown>): string {
  return (
    str(row, "title") || str(row, "name") || str(row, "sys_id") || "(unnamed)"
  );
}

/** A visible record in one table cannot establish coverage of the other. */
function limitation(table: string, read: TableQueryResult): string {
  if (read.securityTrimmed) return `The ${table} read was security-trimmed.`;
  if (read.rows.length === 0 && triageZeroRead(read) !== "empty") {
    return `The ${table} read returned no rows and no pre-trim count.`;
  }
  return "";
}

/**
 * Certification rule 5.1 (`ci/certification/CHECKLIST.md`) — a Low-severity but
 * very common usability finding: a non-mobile app must not ship mobile
 * Application Menus or Modules. The
 * mobile scaffolding is auto-created alongside the desktop records and gets
 * packaged unnoticed; reviewers flag every one.
 *
 * The check queries the app's `sys_app_application` (menus) and
 * `sys_app_module` (modules) records with `device_type=mobile` — the table
 * names verified against a live instance (the platform stores both browser and
 * mobile menus there, discriminated by `device_type`).
 *
 * - **warn** — mobile menus/modules exist in scope (remove them unless the app
 *   intentionally targets mobile), a read was security-trimmed, the scope is
 *   unset, or a zero-row read could not be distinguished from missing read
 *   access. (Packaging hygiene, not a security hole — findings stay advisory.)
 * - **pass** — the instance itself reports the scope ships no mobile menus or
 *   modules.
 */
export const mobileMenuHygiene: Check = {
  name: NAME,
  description: "No mobile Application Menus/Modules ship in a non-mobile app.",
  meta: {
    requires: "scope",
    summary:
      "No mobile Application Menus or Modules ship in a non-mobile app. Advisory — never fails.",
    rule: "5.1",
    severity: "advisory",
    tables: ["sys_app_application", "sys_app_module"],
    remediation:
      "Delete the mobile Application Menus and Modules the app does not use (they are created by default with each table) before publishing a non-mobile app.",
    verdicts: {
      pass: "The instance reports the scope ships no mobile menus or modules.",
      warn: "Mobile menus or modules found in scope, no scope set, or a trimmed read.",
      fail: "Never — packaging hygiene stays advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the mobile menu/module gate");
    }

    try {
      const resolvedScope = await resolveScope(ctx, scope);
      const query = and(resolvedScope.clause, eq("device_type", "mobile"));
      // No `sysparm_limit`: auto-pagination inspects every record in scope.
      const [menus, modules] = await Promise.all([
        ctx.http.table("sys_app_application").queryWithMeta({
          sysparm_query: query,
          sysparm_fields: "sys_id,title,name",
        }),
        ctx.http.table("sys_app_module").queryWithMeta({
          sysparm_query: query,
          sysparm_fields: "sys_id,title,name",
        }),
      ]);

      const reads = [
        ["sys_app_application", "menu", menus],
        ["sys_app_module", "module", modules],
      ] as const;
      const limitations = reads
        .map(([table, , read]) => limitation(table, read))
        .filter(Boolean)
        .join(" ");
      const note = limitations
        ? ` This list may be incomplete. ${limitations}`
        : "";
      const advice =
        "Remove or deactivate these records unless the app intentionally targets mobile.";
      const offenders: string[] = [];
      const findings: Finding[] = [];
      for (const [table, kind, read] of reads) {
        for (const row of read.rows) {
          const record = `${kind} "${label(row)}"`;
          offenders.push(record);
          // Issue-only formats omit the check message when a finding explains it.
          // Put the advice and read limits before names that the runner may clip.
          findings.push(
            rowFinding(
              NAME,
              table,
              row,
              `mobile-${kind}`,
              label,
              `${advice}${note} The ${table} table contains mobile ${record}.`,
            ),
          );
        }
      }

      if (offenders.length > 0) {
        return withFindings(
          result(
            "warn",
            `${offenders.length} mobile Application Menu/Module record(s) ship in scope "${scope}". ${advice}${note} Found ${offenders.join(", ")}.`,
          ),
          findings,
        );
      }

      if (limitations) {
        return result(
          "warn",
          `No mobile menus/modules visible in scope "${scope}", but the reads could not prove the scope ships none. ${limitations} Cannot confirm the mobile hygiene gate.`,
        );
      }

      return result(
        "pass",
        `No mobile Application Menus or Modules in scope "${scope}".`,
      );
    } catch (err) {
      return errorResult(NAME, "mobile Application Menus/Modules", err);
    }
  },
};
