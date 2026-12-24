import type {
  Check,
  CheckResult,
  CheckStatus,
  PreflightContext,
} from "../types.js";
import type { TableQueryResult } from "../http/client.js";
import { and, eq, eqUserName, isSysId } from "../http/query.js";
import {
  BASIC_AUTH_PROPERTIES,
  BASIC_AUTH_ROLE,
  enforcementDay,
} from "../basic-auth.js";
import { readProperties } from "../state/sync.js";
import { errorResult, str, triageZeroRead } from "./cert-common.js";
import { unexamined } from "./needs-input.js";

const NAME = "auth-readiness";
const USER_TABLE = "sys_user";
const USER_ROLE_TABLE = "sys_user_has_role";

const ADVICE = `Grant the integration user the ${BASIC_AUTH_ROLE} role or mark it Web Service Access Only, or move the run to OAuth or mutual TLS, which the restriction does not cover.`;

const NOT_EXEMPT = `the integration user is neither web-service-only nor granted ${BASIC_AUTH_ROLE}`;

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/**
 * A ServiceNow boolean: `true` / `false` (string or real boolean). Anything
 * else — absent, ACL-stripped, blank or another word — is `undefined`, never
 * read as either.
 */
function flag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const text = value.trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  return undefined;
}

/** Why a zero-row or trimmed read proved nothing, or `undefined` when it did. */
function unreadable(table: string, read: TableQueryResult): string | undefined {
  if (read.rows.length > 0) return undefined;
  switch (triageZeroRead(read)) {
    case "trimmed":
      return `the ${table} read was security-trimmed`;
    case "ambiguous":
      return `the ${table} read returned no rows and no pre-trim count`;
    case "empty":
      return undefined;
  }
}

/** What the restriction properties show. */
type RestrictionState =
  | { kind: "off" }
  | { kind: "enforcing"; datePassed: boolean }
  | { kind: "tracking"; day?: string }
  | { kind: "unknown"; why: string };

/**
 * Read the restriction from the property values. "Off" needs
 * `restriction.active` to read `false`: an absent, hidden or unreadable
 * switch is unknown, never off. A passed enforcement date counts as enforced
 * whatever `restriction.enforce` says, since the platform switches
 * enforcement on at that date.
 */
function restrictionState(
  values: ReadonlyMap<string, string | undefined>,
  read: TableQueryResult,
  today: string,
): RestrictionState {
  const active = flag(values.get(BASIC_AUTH_PROPERTIES.active));
  if (active === false) return { kind: "off" };
  const trimmed = read.securityTrimmed
    ? "the sys_properties read was security-trimmed"
    : undefined;
  const zero = unreadable("sys_properties", read);
  if (active === undefined) {
    return {
      kind: "unknown",
      why:
        zero ??
        trimmed ??
        `${BASIC_AUTH_PROPERTIES.active} is not set or not readable as true or false`,
    };
  }
  const enforce = flag(values.get(BASIC_AUTH_PROPERTIES.enforce));
  const day = enforcementDay(values.get(BASIC_AUTH_PROPERTIES.enforcementDate));
  if (enforce === true) return { kind: "enforcing", datePassed: false };
  if (day !== undefined && day <= today) {
    return { kind: "enforcing", datePassed: true };
  }
  if (enforce === false)
    return day ? { kind: "tracking", day } : { kind: "tracking" };
  return {
    kind: "unknown",
    why:
      trimmed ??
      `${BASIC_AUTH_PROPERTIES.enforce} is not set or not readable as true or false`,
  };
}

/** The restriction state as the tail of a sentence. */
function statePhrase(
  state: Exclude<RestrictionState, { kind: "off" }>,
): string {
  switch (state.kind) {
    case "enforcing":
      return state.datePassed
        ? "is enforcing (its enforcement date has passed)"
        : "is enforcing";
    case "tracking":
      return state.day
        ? `is active in tracking mode, with enforcement from ${state.day}`
        : "is active in tracking mode";
    case "unknown":
      return `state is unreadable (${state.why})`;
  }
}

/** What the integration user's record shows. */
type UserFacts =
  | { kind: "exempt"; how: string }
  | { kind: "not-exempt" }
  | { kind: "unknown"; why: string };

/**
 * Look up the run's basic-auth user: `sys_user` by `user_name` for the Web
 * Service Access Only flag, then, unless that already exempts it, its
 * {@link BASIC_AUTH_ROLE} grant in `sys_user_has_role`. Every read that shows
 * nothing it can prove — no row, several rows, a trimmed or ambiguous read, an
 * unreadable flag or sys_id — is unknown, never "not exempt" or "exempt".
 * Only `sys_id` and `web_service_access_only` are requested; the user name is
 * sent in the query but never put in a message.
 */
async function userFacts(
  ctx: PreflightContext,
  userName: string,
): Promise<UserFacts> {
  let clause: string;
  try {
    clause = eqUserName("user_name", userName);
  } catch {
    return {
      kind: "unknown",
      why: "the integration user name cannot be queried safely",
    };
  }
  const users = await ctx.http.table(USER_TABLE).queryWithMeta({
    sysparm_query: clause,
    sysparm_fields: "sys_id,web_service_access_only",
  });
  if (users.rows.length === 0) {
    return {
      kind: "unknown",
      why:
        unreadable(USER_TABLE, users) ??
        `no ${USER_TABLE} record matches the integration user name`,
    };
  }
  if (users.rows.length > 1) {
    return {
      kind: "unknown",
      why: `more than one ${USER_TABLE} record matches the integration user name`,
    };
  }
  const user = users.rows[0] as Record<string, unknown>;
  const wsao = flag(user.web_service_access_only);
  if (wsao === true)
    return { kind: "exempt", how: "is Web Service Access Only" };
  const sysId = str(user, "sys_id");
  if (!isSysId(sysId)) {
    return { kind: "unknown", why: `${USER_TABLE} returned no usable sys_id` };
  }
  const roles = await ctx.http.table(USER_ROLE_TABLE).queryWithMeta({
    sysparm_query: and(eq("user", sysId), eq("role.name", BASIC_AUTH_ROLE)),
    sysparm_fields: "sys_id",
  });
  if (roles.rows.length > 0) {
    return { kind: "exempt", how: `holds ${BASIC_AUTH_ROLE}` };
  }
  const hidden = unreadable(USER_ROLE_TABLE, roles);
  if (hidden) return { kind: "unknown", why: hidden };
  if (wsao === undefined) {
    return {
      kind: "unknown",
      why: `its ${USER_TABLE}.web_service_access_only is not readable as true or false`,
    };
  }
  return { kind: "not-exempt" };
}

/**
 * F-C-27 — basic-auth readiness. ServiceNow's basic-auth API restriction
 * (Basic Auth Restriction, documented from the Yokohama release on) refuses a
 * basic-auth API call once it is enforced, unless the account is Web Service
 * Access Only, presents a valid MFA one-time password, or holds
 * `snc_basic_auth_api_access`. This check tells CI before that day whether the
 * run's own basic-auth user will keep working.
 *
 * It applies only when the run authenticates with basic auth; any other auth
 * kind passes and reads nothing. Otherwise it reads the restriction
 * properties (`restriction.active`, `.enforce`, `.enforcement_date`); with the
 * restriction off it passes. A basic-auth run that presents a TOTP-derived
 * one-time password with every request is exempt. Otherwise it looks the user
 * up by `user_name` (Web Service Access Only) and then its role grant. The
 * Internal Integration User flag is not an exemption, so it is not read.
 *
 * - **warn** — the restriction is enforcing, or active in tracking mode, or
 *   its state cannot be read, and the user is not shown to be exempt; or the
 *   user's exemption cannot be confirmed; or no credentials are configured; or
 *   the run is a replay, whose recording does not keep the auth kind.
 * - **pass** — the run does not use basic auth, the restriction is off, or
 *   the user is exempt.
 * - **fail** — never: an enforced restriction would already have refused the
 *   run at connectivity.
 *
 * The password and the MFA seed are never read; messages never carry the
 * user name or a property value other than the enforcement day.
 */
export const authReadiness: Check = {
  name: NAME,
  description:
    "The run's basic-auth user will keep working under ServiceNow's basic-auth API restriction (Web Service Access Only, an MFA one-time password, or snc_basic_auth_api_access). Advisory.",
  meta: {
    requires: "ALWAYS",
    severity: "advisory",
    summary:
      "A basic-auth run's user is exempt from the basic-auth API restriction (Web Service Access Only, a TOTP one-time password, or snc_basic_auth_api_access), or the restriction is off; other auth kinds pass. Advisory — never fails.",
    tables: ["sys_properties", USER_TABLE, USER_ROLE_TABLE],
    remediation: ADVICE,
    verdicts: {
      pass: "The run does not use basic auth, the restriction is off, or the integration user is exempt.",
      warn: "The restriction is enforcing, active in tracking mode or unreadable and the user is not shown to be exempt, the user's exemption cannot be confirmed, or the run is a replay (a recording does not keep the auth kind).",
      fail: "Never — basic-auth readiness stays advisory.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const auth = ctx.auth;
    // A recording deliberately keeps no credentials, so a replay cannot tell
    // whether the recorded run used basic auth: unknown, never "does not apply".
    if (!auth && ctx.replay) {
      return unexamined(
        result(
          "warn",
          "Skipped: a recording does not keep how the run authenticated, so basic-auth readiness cannot be checked from a replay. Run against the instance to check it.",
        ),
        "noCredentials",
      );
    }
    if (!auth && !ctx.tls) {
      return unexamined(
        result(
          "warn",
          "No credentials configured; cannot check basic-auth readiness (set SNPF_USER/SNPF_PASS, SNPF_TOKEN, SNPF_API_KEY, an OAuth grant, or SNPF_MTLS_CERT/KEY).",
        ),
        "noCredentials",
      );
    }
    if (auth?.kind !== "basic") {
      const how = auth
        ? `Run authenticates with ${auth.kind}`
        : "Run authenticates with mutual TLS";
      return unexamined(
        result(
          "pass",
          `${how}; the basic-auth restriction does not apply — nothing was read.`,
        ),
        "notApplicable",
      );
    }

    try {
      const { values, read } = await readProperties(
        ctx.http,
        Object.values(BASIC_AUTH_PROPERTIES),
      );
      const today = new Date().toISOString().slice(0, 10);
      const state = restrictionState(values, read, today);
      if (state.kind === "off") {
        return result(
          "pass",
          "The basic-auth API restriction is not active on this instance.",
        );
      }
      const phrase = `The basic-auth API restriction ${statePhrase(state)}`;
      if (typeof auth.mfa?.totpSecret === "string") {
        return result(
          "pass",
          `${phrase}; the run presents a fresh MFA one-time password with every request, which the restriction accepts.`,
        );
      }

      const facts = await userFacts(ctx, auth.user);
      if (facts.kind === "exempt") {
        return result(
          "pass",
          `${phrase}; the integration user ${facts.how}, so its basic-auth API calls stay allowed.`,
        );
      }
      if (facts.kind === "unknown") {
        return result(
          "warn",
          `${phrase}, and the integration user's exemption cannot be confirmed: ${facts.why}. ${ADVICE}`,
        );
      }
      switch (state.kind) {
        case "enforcing":
          return result(
            "warn",
            `Basic-auth restriction is enforcing${state.datePassed ? " (its enforcement date has passed)" : ""} and ${NOT_EXEMPT}. ${ADVICE}`,
          );
        case "tracking":
          return result(
            "warn",
            `${phrase}; ${NOT_EXEMPT}, so its basic-auth API calls will be blocked ${state.day ? `from ${state.day}` : "once enforcement begins"}. ${ADVICE}`,
          );
        case "unknown":
          return result(
            "warn",
            `${phrase}, and ${NOT_EXEMPT}; once the restriction is enforced its basic-auth API calls will be refused. ${ADVICE}`,
          );
      }
    } catch (err) {
      return errorResult(NAME, "basic-auth readiness", err);
    }
  },
};
