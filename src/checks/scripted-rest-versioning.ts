import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { and, eq, resolveScope } from "../http/query.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "scripted-rest-versioning";
const TABLE = "sys_ws_definition";

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/**
 * `is_versioned` as the Table API returns it: `true`/`false` or the strings
 * `"true"`/`"false"`. Anything else — a column that was not returned, an
 * empty or unrecognised value — is `undefined`: unreadable, never "not
 * versioned" and never a pass.
 */
function versioned(row: Record<string, unknown>): boolean | undefined {
  const value = row.is_versioned;
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const text = value.trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  return undefined;
}

/**
 * A version id as `default_version` stores it (`v1`, `v2`). Without a default
 * the platform writes a sentence into the column ("No active default
 * version"), not an empty value, so only a real id counts as a default.
 */
const VERSION_ID = /^v?\d+(?:\.\d+)*$/i;

/** The API name, falling back to its sys_id. */
function label(row: Record<string, unknown>): string {
  return str(row, "name") || str(row, "sys_id") || "(unnamed)";
}

/**
 * Stable contracts for integrators: every active scripted REST API
 * (`sys_ws_definition`) the app ships is versioned, and a versioned API names
 * a default version. A versioned API without a default answers only on its
 * version-specific URI, so a caller of the unversioned URI breaks.
 *
 * `is_versioned` must read `true` or `false` (a boolean or its string form);
 * an API whose flag is not returned, empty or unrecognised is unreadable and
 * is not counted as checked, and `default_version` is judged only on a
 * versioned API (absent: unreadable; anything but a version id: no default).
 *
 * - **warn** — an API is not versioned, is versioned without a default
 *   version, or has an unreadable flag or default; no scope; a
 *   security-trimmed or ambiguous read.
 * - **pass** — every active API in scope is versioned with a default
 *   version, or the instance reports the scope ships none.
 *
 * Messages carry API names, sys_ids and counts only.
 */
export const scriptedRestVersioning: Check = {
  name: NAME,
  description:
    "Every scripted REST API the app ships is versioned and names a default version.",
  meta: {
    requires: "scope",
    summary:
      "Every active scripted REST API (sys_ws_definition) in scope is versioned and has a default version. Advisory — never fails.",
    severity: "advisory",
    tables: [TABLE],
    remediation:
      "Enable versioning on each listed Scripted REST API and mark one of its versions as the default, so callers of the unversioned URI keep a stable contract.",
    verdicts: {
      pass: "Every active scripted REST API in scope is versioned with a default version, or the scope ships none.",
      warn: "An API is not versioned, has no default version or an unreadable flag, no scope, or a trimmed or ambiguous read.",
      fail: "Never — REST versioning stays advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(
        result,
        "scope",
        "the scripted REST versioning check",
      );
    }

    try {
      const resolved = await resolveScope(ctx, scope);
      // No `sysparm_limit`: auto-pagination inspects every API in the scope.
      const meta = await ctx.http.table(TABLE).queryWithMeta({
        sysparm_query: and(resolved.clause, eq("active", "true")),
        sysparm_fields: "sys_id,name,is_versioned,default_version",
      });

      if (meta.rows.length === 0) {
        switch (triageZeroRead(meta)) {
          case "trimmed":
            return result(
              "warn",
              `Cannot inspect the scripted REST APIs in scope "${scope}": ${
                meta.totalCount ?? "some"
              } match but 0 are visible — the read was security-trimmed. Grant the account read access to ${TABLE}; REST versioning was not verified.`,
            );
          case "empty":
            return result(
              "pass",
              `No active scripted REST APIs in scope "${scope}" — nothing to check.`,
            );
          case "ambiguous":
            return result(
              "warn",
              `No scripted REST APIs visible in scope "${scope}" and no pre-trim count arrived — either the app ships none, or the account cannot read ${TABLE}. Cannot confirm REST versioning.`,
            );
        }
      }

      const notVersioned: string[] = [];
      const noDefault: string[] = [];
      const flagUnknown: string[] = [];
      const defaultUnknown: string[] = [];
      const findings: Finding[] = [];
      let checked = 0;
      const flag = (
        row: Record<string, unknown>,
        kind: string,
        text: string,
      ): void => {
        findings.push(
          rowFinding(
            NAME,
            TABLE,
            row,
            kind,
            label,
            `${label(row)} (${TABLE}): ${text}`,
          ),
        );
      };

      for (const row of meta.rows) {
        const isVersioned = versioned(row);
        if (isVersioned === undefined) {
          flagUnknown.push(label(row));
          flag(
            row,
            "versioning-unknown",
            "is_versioned is empty or not readable",
          );
          continue;
        }
        if (!isVersioned) {
          checked += 1;
          notVersioned.push(label(row));
          flag(row, "not-versioned", "not versioned");
          continue;
        }
        if (row.default_version === undefined) {
          defaultUnknown.push(label(row));
          flag(
            row,
            "default-version-unknown",
            "default_version is not readable",
          );
          continue;
        }
        checked += 1;
        if (!VERSION_ID.test(str(row, "default_version").trim())) {
          noDefault.push(label(row));
          flag(
            row,
            "no-default-version",
            "versioned without a default version",
          );
        }
      }

      const api = (n: number): string =>
        count(n, "scripted REST API", "scripted REST APIs");
      const parts: string[] = [];
      if (notVersioned.length > 0) {
        parts.push(
          `${api(notVersioned.length)} ${
            notVersioned.length === 1 ? "is" : "are"
          } not versioned: ${notVersioned.join(", ")}.`,
        );
      }
      if (noDefault.length > 0) {
        parts.push(
          `${api(noDefault.length)} ${
            noDefault.length === 1 ? "is" : "are"
          } versioned but ${noDefault.length === 1 ? "has" : "have"} no default version: ${noDefault.join(", ")}.`,
        );
      }
      if (flagUnknown.length > 0) {
        parts.push(
          `${api(flagUnknown.length)} returned no readable is_versioned, so versioning could not be confirmed: ${flagUnknown.join(", ")}.`,
        );
      }
      if (defaultUnknown.length > 0) {
        parts.push(
          `${api(defaultUnknown.length)} returned no readable default_version, so the default version could not be confirmed: ${defaultUnknown.join(", ")}.`,
        );
      }
      if (meta.securityTrimmed) {
        parts.push(
          `The ${TABLE} read was security-trimmed — the APIs this account cannot see were not checked.`,
        );
      }
      if (parts.length > 0) {
        return withFindings(
          result("warn", `In scope "${scope}": ${parts.join(" ")}`),
          findings,
        );
      }

      return result(
        "pass",
        `Every in-scope scripted REST API is versioned (${count(checked, "API")}).`,
      );
    } catch (err) {
      return errorResult(NAME, "scripted REST versioning", err);
    }
  },
};
