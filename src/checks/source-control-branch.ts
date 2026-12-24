import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { o } from "../options/dsl.js";
import { skipForInput, unexamined } from "./needs-input.js";
import { eq, isSysId, resolveScope } from "../http/query.js";
import {
  errorResult,
  rowFinding,
  str,
  subjectFinding,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "source-control-branch";
const TABLE = "sys_repo_config";

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/**
 * A branch name the messages may show: the characters git branch names use
 * in practice, at most 100 of them. Anything else is described, never shown.
 */
const SHOWABLE_BRANCH = /^[A-Za-z0-9._/+-]{1,100}$/;

/** `"main"`, or a placeholder when the name is not safe to print. */
function shown(branch: string): string {
  return SHOWABLE_BRANCH.test(branch)
    ? `"${branch}"`
    : "a branch whose name is not shown";
}

/** Parsed `ctx.options.sourceControl`. */
type BranchOption =
  | { kind: "unset" }
  | { kind: "malformed"; note: string }
  | { kind: "set"; branch: string };

/**
 * Parse `ctx.options.sourceControl` (`{ branch: string }`). Absent means the
 * check is not configured; any other shape, or a branch that is not a
 * non-empty string, is malformed and never compared.
 */
function parseOption(raw: unknown): BranchOption {
  if (raw === undefined) return { kind: "unset" };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      kind: "malformed",
      note: "options.sourceControl is malformed (expected { branch: string })",
    };
  }
  const branch = (raw as { branch?: unknown }).branch;
  if (typeof branch !== "string" || branch.trim() === "") {
    return {
      kind: "malformed",
      note: "options.sourceControl.branch is missing or not a non-empty string",
    };
  }
  return { kind: "set", branch: branch.trim() };
}

/**
 * The app's source control branch. Studio links a scoped app to a Git
 * repository in a Repository Configuration record (`sys_repo_config`, keyed
 * on `sys_app`), whose `current_branch` names the branch the instance has
 * checked out. Deploying from an app that sits on a feature branch ships
 * whatever that branch holds, so the check compares it with the branch the
 * release expects, `options.sourceControl.branch` (exact, case-sensitive).
 *
 * The check is off until that option is set: with no option it warns with a
 * note and reads nothing. Only `sys_id`, `sys_app` and `current_branch` are
 * requested — never the repository URL or its credential. `current_branch`
 * is what the instance last recorded; uncommitted changes are not visible in
 * that record.
 *
 * - **warn** — the app is on another branch, or its branch is empty; no
 *   repository configuration is linked to the app; the scope is unset; the
 *   read was security-trimmed or ambiguous; or `options.sourceControl` is
 *   malformed or not set.
 * - **pass** — every repository configuration of the app is on the
 *   configured branch.
 *
 * Messages carry the scope, sys_ids, branch names (only when they are made of
 * the usual branch characters) and counts.
 */
export const sourceControlBranch: Check = {
  name: NAME,
  description:
    "The app's source control repository is on the branch the release expects.",
  optionsSchema: o.object({
    sourceControl: o.optional(
      o.object({
        branch: o.string({
          nonEmpty: true,
          description:
            "The Git branch the app must be on in Studio source control (exact, case-sensitive).",
        }),
      }),
    ),
  }),
  meta: {
    requires: "scope · sourceControl",
    summary:
      "The app's linked Git repository (sys_repo_config.current_branch) is on options.sourceControl.branch; off until that option is set. Advisory — never fails.",
    severity: "advisory",
    tables: [TABLE],
    remediation:
      "Switch the app to the expected branch in Studio (Source Control › Switch Branch) before deploying, or correct options.sourceControl.branch when the release really ships from another branch.",
    verdicts: {
      pass: "The app's repository is on the configured branch.",
      warn: "No branch configured, the app is on another or an empty branch, no repository is linked, no scope, a trimmed or ambiguous read, or a malformed options.sourceControl.",
      fail: "Never — the branch check stays advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const option = parseOption(ctx.options?.sourceControl);
    if (option.kind === "unset") {
      return unexamined(
        result(
          "warn",
          "Source control branch check not configured — set options.sourceControl.branch to the branch the app must be on; nothing was read.",
        ),
        "notConfigured",
      );
    }
    if (option.kind === "malformed") {
      return unexamined(
        result(
          "warn",
          `${option.note}; the check was skipped and the source control branch was not verified.`,
        ),
        "invalidOption",
      );
    }
    const expected = option.branch;

    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the source control branch check");
    }

    try {
      const resolved = await resolveScope(ctx, scope);
      // `sys_app` extends `sys_scope`, so the scope's sys_id is the app's. An
      // unresolved name dot-walks instead, and a wrong one matches nothing.
      const clause = resolved.sysId
        ? eq("sys_app", resolved.sysId)
        : isSysId(scope)
          ? eq("sys_app", scope)
          : eq("sys_app.scope", scope);
      // No `sysparm_limit`: auto-pagination returns every linked repository.
      const meta = await ctx.http.table(TABLE).queryWithMeta({
        sysparm_query: clause,
        sysparm_fields: "sys_id,sys_app,current_branch",
      });

      if (meta.rows.length === 0) {
        switch (triageZeroRead(meta)) {
          case "trimmed":
            return result(
              "warn",
              `Cannot read the source control configuration of scope "${scope}": ${
                meta.totalCount ?? "some"
              } match but 0 are visible — the account is security-trimmed. Grant it read access to ${TABLE} to enable this check.`,
            );
          case "empty":
            return withFindings(
              result(
                "warn",
                `No source control repository is linked to the app in scope "${scope}", but options.sourceControl.branch expects ${shown(
                  expected,
                )} — the branch cannot be confirmed. Link the app to its repository in Studio, or remove the option.`,
              ),
              [
                subjectFinding(
                  NAME,
                  `app:${scope}`,
                  scope,
                  "no-repository",
                  `${scope}: no ${TABLE} record links the app to a repository`,
                ),
              ],
            );
          case "ambiguous":
            return result(
              "warn",
              `No source control configuration visible for scope "${scope}" and no pre-trim count arrived — either the app is not linked to a repository, or the account cannot read ${TABLE}. Cannot confirm the branch.`,
            );
        }
      }

      const findings: Finding[] = [];
      const wrong: string[] = [];
      let unknown = 0;
      for (const row of meta.rows) {
        const id = str(row, "sys_id") || "(no sys_id)";
        const branch = str(row, "current_branch");
        if (branch === "") {
          unknown += 1;
          findings.push(
            rowFinding(
              NAME,
              TABLE,
              row,
              "branch-unknown",
              () => scope,
              `${scope} (${TABLE} ${id}): current_branch is empty`,
            ),
          );
        } else if (branch !== expected) {
          wrong.push(shown(branch));
          findings.push(
            rowFinding(
              NAME,
              TABLE,
              row,
              "branch-mismatch",
              () => scope,
              `${scope} (${TABLE} ${id}): on ${shown(branch)}, expected ${shown(expected)}`,
            ),
          );
        }
      }

      const parts: string[] = [];
      if (wrong.length > 0) {
        parts.push(
          `The app in scope "${scope}" is on ${[...new Set(wrong)].join(
            ", ",
          )} in source control, but options.sourceControl.branch expects ${shown(
            expected,
          )} — switch the branch before deploying.`,
        );
      }
      if (unknown > 0) {
        parts.push(
          `${unknown} repository configuration${unknown === 1 ? "" : "s"} of the app record${
            unknown === 1 ? "s" : ""
          } no current branch, so it cannot be compared with ${shown(expected)}.`,
        );
      }
      if (meta.securityTrimmed) {
        parts.push(
          `The ${TABLE} read was security-trimmed — a repository configuration this account cannot see was not checked.`,
        );
      }
      if (parts.length > 0) {
        return withFindings(result("warn", parts.join(" ")), findings);
      }

      return result(
        "pass",
        `The app in scope "${scope}" is on the expected branch ${shown(expected)} in source control${
          meta.rows.length > 1
            ? ` (${meta.rows.length} repository configurations)`
            : ""
        }.`,
      );
    } catch (err) {
      return errorResult(NAME, "the source control branch", err);
    }
  },
};
