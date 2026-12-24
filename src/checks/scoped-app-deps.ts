import { unexamined } from "./needs-input.js";
import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { SnAuthError, SnHttpError, SnNetworkError } from "../http/client.js";
import { compareVersions } from "../versions.js";
import { o } from "../options/dsl.js";
import { makeFinding } from "../findings.js";
import {
  isMissingTable,
  missingTableResult,
  withFindings,
  unreachableMessage,
} from "./cert-common.js";

const NAME = "scoped-app-deps";

/**
 * A single declared dependency the scoped application requires on the target
 * instance. Supplied via `ctx.options.requiredApps`.
 */
interface RequiredApp {
  /**
   * Identifier of the required plugin / scoped app. Matched against the common
   * identity fields of `sys_store_app` / `sys_app` (`scope`, `source`, `name`,
   * `sys_id`) and `sys_plugins` (`id`, `source`, `name`, `sys_id`).
   */
  id: string;
  /** Optional minimum acceptable version (dot-separated, e.g. `"2.1.0"`). */
  minVersion?: string;
}

/** Outcome of resolving one {@link RequiredApp} against the instance. */
type ResolutionStatus =
  | "satisfied"
  | "missing"
  | "inactive"
  | "outdated"
  | "unknown-version"
  | "unparseable-version";

interface Resolution {
  id: string;
  status: ResolutionStatus;
  detail: string;
}

/** The identity fields we try, in order, when matching a required id to a row. */
const STORE_ID_FIELDS = ["scope", "source", "name", "sys_id"] as const;
const PLUGIN_ID_FIELDS = ["source", "name", "sys_id"] as const;

/** Columns read from `sys_store_app` / `sys_app` (identity, flag, version). */
const APP_READ_FIELDS = [...STORE_ID_FIELDS, "active", "version"].join(",");
/** Columns read from `sys_plugins` (identity, flag, version). */
const PLUGIN_READ_FIELDS = [...PLUGIN_ID_FIELDS, "active", "version"].join(",");

/** Read a row field as a trimmed string, or `undefined` when absent/blank. */
function str(row: Record<string, unknown>, field: string): string | undefined {
  const value = row[field];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** True when `row` identifies as `id` on any of the given identity `fields`. */
function rowMatchesId(
  row: Record<string, unknown>,
  fields: readonly string[],
  id: string,
): boolean {
  const wanted = id.toLowerCase();
  for (const field of fields) {
    const value = str(row, field);
    if (value !== undefined && value.toLowerCase() === wanted) return true;
  }
  return false;
}

/**
 * Classify a row's `active` flag client-side. `active` is a boolean surfaced as
 * `"true"` / `"false"`. Live check (2026-11-25, role-review §8 Q4): all three
 * tables inherit it from `sys_package`, where it is `boolean`, and neither
 * `sys_plugins` nor `sys_scope` redefines it (`sys_plugins` → `sys_package`;
 * `sys_store_app` / `sys_app` → `sys_scope` → `sys_package`). The string-choice
 * spelling `"active"` / `"inactive"` that SN-13 suspected is still accepted
 * defensively. An UNSPECIFIED flag — an empty string, an explicit `null`, or a
 * row with no `active` column — is treated as active, so every "not disabled"
 * shape reads consistently (CC-44). Any other explicit non-empty value
 * (`"false"`, `"inactive"`) is inactive.
 */
function isActive(row: Record<string, unknown>): boolean {
  const value = row.active;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "" || v === "true" || v === "active";
  }
  // Absent (undefined) or explicitly null: unspecified → active.
  return true;
}

/**
 * The row's INSTALLED version. Only the `version` column counts — never
 * `latest_version` (the store's newest available), which would let an
 * uninstalled/empty version borrow the store's number and falsely satisfy a
 * minimum (SN-5). An empty installed version therefore reads as unknown.
 */
function rowVersion(row: Record<string, unknown>): string | undefined {
  return str(row, "version");
}

// `parseVersion` / `compareVersions` were extracted verbatim to
// `src/versions.ts` (CC-43) so the sync/drift promote gate (OPP-1/OPP-5)
// compares versions with exactly the same semantics as this check.

/**
 * Resolve one required app against the fetched scoped-app rows (`sys_store_app`
 * + `sys_app`) and plugin rows (`sys_plugins`).
 */
function resolveApp(
  req: RequiredApp,
  scopedRows: Record<string, unknown>[],
  pluginRows: Record<string, unknown>[],
): Resolution {
  const scopedMatch = scopedRows.find((r) =>
    rowMatchesId(r, STORE_ID_FIELDS, req.id),
  );
  const pluginMatch = pluginRows.find((r) =>
    rowMatchesId(r, PLUGIN_ID_FIELDS, req.id),
  );
  const match = scopedMatch ?? pluginMatch;

  if (!match) {
    return { id: req.id, status: "missing", detail: "not installed" };
  }

  if (!isActive(match)) {
    return { id: req.id, status: "inactive", detail: "installed but inactive" };
  }

  if (req.minVersion === undefined) {
    return { id: req.id, status: "satisfied", detail: "present and active" };
  }

  const version = rowVersion(match);
  if (version === undefined) {
    return {
      id: req.id,
      status: "unknown-version",
      detail: `present, but the installed version is unknown (need >= ${req.minVersion})`,
    };
  }

  const order = compareVersions(version, req.minVersion);
  if (order === null) {
    return {
      id: req.id,
      status: "unparseable-version",
      detail: `version "${version}" cannot be compared to the required "${req.minVersion}" (non-numeric segment)`,
    };
  }

  if (order < 0) {
    return {
      id: req.id,
      status: "outdated",
      detail: `version ${version} is below the required ${req.minVersion}`,
    };
  }

  return {
    id: req.id,
    status: "satisfied",
    detail: `version ${version} satisfies >= ${req.minVersion}`,
  };
}

/**
 * Parse and validate `ctx.options.requiredApps` into a clean list. Entries that
 * are not `{ id: string, minVersion?: string }` are dropped (they surface as a
 * warn via `invalid` count, never a silent pass).
 */
function parseRequiredApps(raw: unknown): {
  apps: RequiredApp[];
  invalid: number;
  malformed: boolean;
} {
  // Nothing declared and declared-with-the-wrong-shape are different mistakes.
  // Collapsing them answers a misconfigured `requiredApps` with "none declared",
  // which reads as confirmation that there was nothing to verify — when in fact
  // the dependencies the caller asked about went unchecked.
  if (raw === undefined || raw === null) {
    return { apps: [], invalid: 0, malformed: false };
  }
  if (!Array.isArray(raw)) return { apps: [], invalid: 0, malformed: true };
  const apps: RequiredApp[] = [];
  let invalid = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      invalid++;
      continue;
    }
    const o = entry as { id?: unknown; minVersion?: unknown };
    if (typeof o.id !== "string" || o.id.trim() === "") {
      invalid++;
      continue;
    }
    const app: RequiredApp = { id: o.id.trim() };
    if (typeof o.minVersion === "string" && o.minVersion.trim() !== "") {
      app.minVersion = o.minVersion.trim();
    }
    apps.push(app);
  }
  return { apps, invalid, malformed: false };
}

function result(
  status: CheckStatus,
  message: string,
  findings: readonly Finding[] = [],
): CheckResult {
  return withFindings({ name: NAME, status, message }, findings);
}

/** Finding kind per unsatisfied resolution status (F-R-4). */
const FINDING_KIND: Partial<Record<ResolutionStatus, string>> = {
  missing: "missing-dependency",
  inactive: "inactive-dependency",
  outdated: "outdated-dependency",
  "unparseable-version": "unparseable-version",
  "unknown-version": "unknown-version",
};

/**
 * One finding per unsatisfied dependency, on `sys_scope` keyed by the
 * declared id (`logicalId "app:<id>"`).
 */
function dependencyFindings(resolutions: readonly Resolution[]): Finding[] {
  const findings: Finding[] = [];
  for (const r of resolutions) {
    const kind = FINDING_KIND[r.status];
    if (kind === undefined) continue;
    findings.push(
      makeFinding(NAME, kind, `${r.id}: ${r.detail}`, {
        table: "sys_scope",
        logicalId: `app:${r.id}`,
        recordName: r.id,
      }),
    );
  }
  return findings;
}

/**
 * Verifies the scoped application's declared dependencies (plugins / other
 * scoped apps) are present, active, and at or above their required version on
 * the target instance.
 *
 * Dependencies are declared via `ctx.options.requiredApps`, a list of
 * `{ id, minVersion? }`. Each id is looked up across `sys_store_app` (store
 * apps), `sys_app` (custom/scoped apps) and `sys_plugins` (platform plugins).
 *
 * - **fail** — a required app is missing, installed-but-inactive, below its
 *   `minVersion`, or carries a version that cannot be parsed/compared — or a
 *   `minVersion` is declared but the installed version is blank, so the
 *   minimum the config asked for cannot be confirmed (DEL-16).
 * - **warn** — no requirements were declared, or some entries were malformed.
 * - **pass** — every declared dependency is present, active, and up to date.
 *
 * Never throws: `SnAuthError` / `SnNetworkError` map to `fail`, other transport
 * errors map to `warn`.
 */
export const scopedAppDeps: Check = {
  name: NAME,
  description:
    "The scoped application's dependencies are present on the target instance.",
  optionsSchema: o.object({
    requiredApps: o.optional(
      o.array(
        o.object({
          id: o.string({
            nonEmpty: true,
            description:
              "Scope, plugin id, name or sys_id of the app or plugin.",
          }),
          minVersion: o.optional(
            o.string({ description: "Lowest acceptable version." }),
          ),
        }),
        { description: "Apps and plugins that must be installed and active." },
      ),
    ),
  }),
  meta: {
    requires: "requiredApps",
    summary:
      "Required scoped apps and plugins are installed, active, and meet any minVersion.",
    severity: "blocker",
    tables: ["sys_store_app", "sys_app", "sys_plugins"],
    remediation:
      "Install or activate each required scoped app or plugin on the target instance and upgrade any below its declared minVersion; correct malformed requiredApps entries in the config.",
    verdicts: {
      pass: "Every dependency present, active, and up to date.",
      warn: "None declared, or entries malformed.",
      fail: "A required app is missing, inactive, below its declared minVersion, or its installed version is unknown or unparseable while a minVersion is declared.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const { apps, invalid, malformed } = parseRequiredApps(
      ctx.options?.requiredApps,
    );

    if (malformed) {
      return unexamined(
        result(
          "warn",
          `options.requiredApps must be an array of { id, minVersion? } objects, but a ${typeof ctx
            .options?.requiredApps} was supplied; no dependency was verified.`,
        ),
        "invalidOption",
      );
    }

    if (apps.length === 0) {
      return unexamined(
        result(
          "warn",
          invalid > 0
            ? `No valid required apps declared (${invalid} malformed entr${
                invalid === 1 ? "y" : "ies"
              } ignored); nothing to verify.`
            : "No required apps declared (set options.requiredApps to verify dependencies); skipping.",
        ),
        invalid > 0 ? "invalidOption" : "notConfigured",
      );
    }

    let storeRows: Record<string, unknown>[];
    let appRows: Record<string, unknown>[];
    let pluginRows: Record<string, unknown>[];
    try {
      // Fetch plugins, installed store apps and scoped apps in parallel.
      // `sys_app` (custom/scoped apps on this instance) is part of the lookup
      // union so a dependency shipped as a scoped app — not a store app — still
      // resolves (SN-5). All three are read UNFILTERED on `active`: a server-side
      // `active=true` would hide a disabled dependency (reported as "missing",
      // not "inactive"), and on a string-choice column it would match nothing
      // (SN-13). `isActive` classifies the flag instead.
      // Each read is projected to the columns the lookup uses.
      [pluginRows, storeRows, appRows] = await Promise.all([
        ctx.http
          .table("sys_plugins")
          .query({ sysparm_fields: PLUGIN_READ_FIELDS }),
        ctx.http
          .table("sys_store_app")
          .query({ sysparm_fields: APP_READ_FIELDS }),
        ctx.http.table("sys_app").query({ sysparm_fields: APP_READ_FIELDS }),
      ]);
    } catch (err) {
      if (err instanceof SnAuthError) {
        return result(
          "error",
          "Authentication failed while reading sys_plugins / sys_store_app; cannot verify dependencies.",
        );
      }
      if (err instanceof SnNetworkError) {
        return result("error", unreachableMessage("verify dependencies", err));
      }
      if (isMissingTable(err)) {
        return missingTableResult(NAME, "dependencies", err);
      }
      if (err instanceof SnHttpError) {
        // An unreadable table verified nothing: error, never a demotable warn.
        return result(
          "error",
          `Could not read dependency tables (HTTP ${err.status}); dependencies are unverified.`,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return result(
        "warn",
        `Unexpected error while verifying dependencies: ${message}`,
      );
    }

    const scopedRows = [...storeRows, ...appRows];
    const resolutions = apps.map((app) =>
      resolveApp(app, scopedRows, pluginRows),
    );

    const hardFailures = resolutions.filter(
      (r) =>
        r.status === "missing" ||
        r.status === "inactive" ||
        r.status === "outdated" ||
        r.status === "unparseable-version" ||
        // Only reachable with a minVersion: the minimum cannot be confirmed.
        r.status === "unknown-version",
    );

    if (hardFailures.length > 0) {
      const detail = hardFailures
        .map((r) => `${r.id} (${r.detail})`)
        .join("; ");
      return result(
        "fail",
        `${hardFailures.length} of ${apps.length} required app(s) not satisfied: ${detail}.`,
        dependencyFindings(resolutions),
      );
    }

    if (invalid > 0) {
      return result(
        "warn",
        `All required apps present, but with advisories: ${invalid} malformed requiredApps entr${
          invalid === 1 ? "y" : "ies"
        } ignored.`,
      );
    }

    return result(
      "pass",
      `All ${apps.length} required app(s) present, active, and up to date.`,
    );
  },
};
