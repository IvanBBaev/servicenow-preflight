import { unexamined } from "./needs-input.js";
import type { Check, CheckResult, CheckStatus, Finding } from "../types.js";
import { o } from "../options/dsl.js";
import {
  errorResult,
  rowFinding,
  str,
  triageZeroRead,
  withFindings,
} from "./cert-common.js";

const NAME = "certificate-expiry";
const TABLE = "sys_certificate";
const DEFAULT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** At most this many certificates are named in the message; findings carry all. */
const LISTED = 20;

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** `n` with the singular or plural noun. */
function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/** Parsed `ctx.options.certificateExpiry`. */
type ExpiryOption =
  | { kind: "unset" }
  | { kind: "malformed"; note: string }
  | { kind: "set"; days: number };

/**
 * Parse `ctx.options.certificateExpiry` (`{ days?: integer >= 0 }`, default
 * 30). Absent means the check is not configured; any other shape, or a
 * `days` that is not a whole number of at least 0, is malformed.
 */
function parseOption(raw: unknown): ExpiryOption {
  if (raw === undefined) return { kind: "unset" };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      kind: "malformed",
      note: "options.certificateExpiry is malformed (expected { days?: number })",
    };
  }
  const days = (raw as { days?: unknown }).days;
  if (days === undefined) return { kind: "set", days: DEFAULT_DAYS };
  if (typeof days !== "number" || !Number.isInteger(days) || days < 0) {
    return {
      kind: "malformed",
      note: "options.certificateExpiry.days is not a whole number of days (0 or more)",
    };
  }
  return { kind: "set", days };
}

/**
 * Whether a certificate is switched off. Only an explicit `false` counts: an
 * empty or unrecognised value cannot be shown to be off, so the row is
 * inspected (fail closed).
 */
function isInactive(row: Record<string, unknown>): boolean {
  const value = row.active;
  if (typeof value === "boolean") return !value;
  return typeof value === "string" && value.trim().toLowerCase() === "false";
}

/** `expires_in_days` as a whole number, or `undefined` when empty or unparsable. */
function counterDays(row: Record<string, unknown>): number | undefined {
  const raw = str(row, "expires_in_days");
  if (!/^[+-]?\d{1,9}$/.test(raw)) return undefined;
  return Number(raw);
}

/**
 * Whole days from `now` until `expires` (`YYYY-MM-DD` or `YYYY-MM-DD
 * HH:MM:SS`, UTC as the Table API returns it), rounded down; negative once it
 * has passed. `undefined` when the field is absent or not in that form.
 */
function expiresDays(
  row: Record<string, unknown>,
  now: number,
): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?$/.exec(
    str(row, "expires"),
  );
  if (!m) return undefined;
  const [, y, mo, d, h = "0", mi = "0", s = "0"] = m;
  const at = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  );
  if (!Number.isFinite(at)) return undefined;
  return Math.floor((at - now) / DAY_MS);
}

/** One certificate that needs attention. */
interface Flagged {
  label: string;
  /** Effective days left; negative once expired. */
  days: number;
  /** The stored counter when `expires` showed fewer days (a stale counter). */
  staleCounter?: number;
}

/** `expires in 5 days`, `expires today`, `expired 3 days ago` (+ a stale note). */
function when(f: Flagged): string {
  const text =
    f.days < 0
      ? `expired ${count(-f.days, "day")} ago`
      : f.days === 0
        ? "expires today"
        : `expires in ${count(f.days, "day")}`;
  return f.staleCounter !== undefined
    ? `${text}; expires_in_days still says ${f.staleCounter}`
    : text;
}

function describe(f: Flagged): string {
  return `${f.label} (${when(f)})`;
}

/** The first {@link LISTED} entries, then how many more. */
function listing(entries: readonly string[]): string {
  const shown = entries.slice(0, LISTED).join(", ");
  const rest = entries.length - LISTED;
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/**
 * Certificates about to expire. Every active certificate on the instance
 * (`sys_certificate`) whose expiry is less than
 * `options.certificateExpiry.days` days away (default 30) warns, and so does
 * one that has already expired — an integration that presents or trusts it
 * stops working on that day, whatever the release carries.
 *
 * The check is off until `options.certificateExpiry` is set (`{}` takes the
 * default): with no option it warns with a note and reads nothing.
 *
 * Every row is read and compared in the client, not filtered on the server:
 * an `active=true` or `expires_in_days<N` filter would silently drop a row
 * whose flag or counter is empty or not in the expected form, and a dropped
 * row reads as "nothing expires". Only an explicit `active=false` skips a
 * certificate. `expires_in_days` is a stored counter the platform refreshes
 * on a schedule, so it can lag; when `expires` is returned and parses, the
 * smaller of the two counts wins, so a stale counter never hides an expiry.
 * An empty or unparsable `expires_in_days` warns. Only `sys_id`, `name`,
 * `active`, `expires_in_days` and `expires` are requested — never the
 * certificate itself, its key store or any other content.
 *
 * - **warn** — a certificate has expired, expires within the window or has
 *   no readable `expires_in_days`; the read was security-trimmed or
 *   ambiguous; or `options.certificateExpiry` is malformed or not set.
 * - **pass** — no active certificate expires within the window, or the
 *   instance holds none.
 *
 * Messages carry certificate names, sys_ids, day counts and counts only.
 */
export const certificateExpiry: Check = {
  name: NAME,
  description:
    "No active certificate on the instance has expired or expires within the configured window.",
  optionsSchema: o.object({
    certificateExpiry: o.optional(
      o.object({
        days: o.optional(
          o.int({
            min: 0,
            default: DEFAULT_DAYS,
            description:
              "Warn when an active certificate expires in fewer than this many days.",
          }),
        ),
      }),
    ),
  }),
  meta: {
    requires: "certificateExpiry",
    summary:
      "No active certificate (sys_certificate) has expired or expires within options.certificateExpiry.days (default 30); off until that option is set. Advisory — never fails.",
    severity: "advisory",
    tables: [TABLE],
    remediation:
      "Renew or replace each listed certificate and update every integration that presents or trusts it, or deactivate a certificate that is no longer used.",
    verdicts: {
      pass: "No active certificate expires within the window, or the instance holds none.",
      warn: "The check is not configured, a certificate has expired, expires within the window or has no readable expiry, a trimmed or ambiguous read, or a malformed options.certificateExpiry.",
      fail: "Never — certificate expiry stays advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const option = parseOption(ctx.options?.certificateExpiry);
    if (option.kind === "unset") {
      return unexamined(
        result(
          "warn",
          "Certificate expiry check not configured — set options.certificateExpiry (for example { days: 30 }) to enable it; nothing was read.",
        ),
        "notConfigured",
      );
    }
    if (option.kind === "malformed") {
      return unexamined(
        result(
          "warn",
          `${option.note}; the check was skipped and certificate expiry was not verified.`,
        ),
        "invalidOption",
      );
    }
    const { days } = option;

    try {
      // No `sysparm_query` and no `sysparm_limit`: every row is read and
      // judged here (see above), and auto-pagination returns them all.
      const meta = await ctx.http.table(TABLE).queryWithMeta({
        sysparm_fields: "sys_id,name,active,expires_in_days,expires",
      });

      if (meta.rows.length === 0) {
        switch (triageZeroRead(meta)) {
          case "trimmed":
            return result(
              "warn",
              `Cannot inspect certificates: ${
                meta.totalCount ?? "some"
              } exist but 0 are visible — the account is security-trimmed. Grant it read access to ${TABLE} to enable this check.`,
            );
          case "empty":
            return result(
              "pass",
              "The instance holds no certificates — nothing to check.",
            );
          case "ambiguous":
            return result(
              "warn",
              `No certificates visible and no pre-trim count arrived — either the instance holds none, or the account cannot read ${TABLE}. Cannot confirm certificate expiry.`,
            );
        }
      }

      const now = Date.now();
      const expired: Flagged[] = [];
      const expiring: Flagged[] = [];
      const unknown: string[] = [];
      const findings: Finding[] = [];
      let inspected = 0;
      let inactive = 0;
      const labelOf = (row: Record<string, unknown>): string =>
        str(row, "name") || str(row, "sys_id") || "(unnamed)";

      for (const row of meta.rows) {
        if (isInactive(row)) {
          inactive += 1;
          continue;
        }
        inspected += 1;
        const label = labelOf(row);
        const counter = counterDays(row);
        if (counter === undefined) {
          unknown.push(label);
          findings.push(
            rowFinding(
              NAME,
              TABLE,
              row,
              "expiry-unknown",
              labelOf,
              `${label} (${TABLE}): expires_in_days is empty or not a number`,
            ),
          );
          continue;
        }
        const fromDate = expiresDays(row, now);
        const effective =
          fromDate !== undefined ? Math.min(counter, fromDate) : counter;
        if (effective >= days) continue;
        const flagged: Flagged = {
          label,
          days: effective,
          ...(fromDate !== undefined && fromDate < counter
            ? { staleCounter: counter }
            : {}),
        };
        const kind = effective < 0 ? "expired" : "expiring";
        (effective < 0 ? expired : expiring).push(flagged);
        findings.push(
          rowFinding(
            NAME,
            TABLE,
            row,
            kind,
            labelOf,
            `${label} (${TABLE}): ${when(flagged)}`,
          ),
        );
      }

      const byDays = (a: Flagged, b: Flagged): number =>
        a.days - b.days || a.label.localeCompare(b.label);
      expired.sort(byDays);
      expiring.sort(byDays);

      const parts: string[] = [];
      if (expired.length > 0) {
        parts.push(
          `${count(expired.length, "active certificate")} ${
            expired.length === 1 ? "has" : "have"
          } expired: ${listing(expired.map(describe))}.`,
        );
      }
      if (expiring.length > 0) {
        parts.push(
          `${count(expiring.length, "active certificate")} ${
            expiring.length === 1 ? "expires" : "expire"
          } within ${count(days, "day")}: ${listing(expiring.map(describe))}.`,
        );
      }
      if (unknown.length > 0) {
        parts.push(
          `${count(unknown.length, "active certificate")} ${
            unknown.length === 1 ? "has" : "have"
          } no readable expires_in_days, so ${
            unknown.length === 1 ? "its" : "their"
          } expiry cannot be confirmed: ${listing(unknown)}.`,
        );
      }
      if (meta.securityTrimmed) {
        parts.push(
          `The ${TABLE} read was security-trimmed — the certificates this account cannot see were not checked.`,
        );
      }
      if (parts.length > 0) {
        return withFindings(result("warn", parts.join(" ")), findings);
      }

      return result(
        "pass",
        `No active certificate expires within ${count(days, "day")} (${count(
          inspected,
          "certificate",
        )} checked${inactive > 0 ? `, ${inactive} inactive skipped` : ""}).`,
      );
    } catch (err) {
      return errorResult(NAME, "certificate expiry", err);
    }
  },
};
