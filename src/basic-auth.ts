/**
 * The instance's basic-auth API restriction: the names `doctor` and the
 * `auth-readiness` check read, kept in one dependency-free module.
 *
 * Per the ServiceNow "Basic authentication restriction" documentation, once
 * enforcement is on a basic-auth API request is refused unless the account is
 * Web Service Access Only, presents a valid MFA one-time password, or holds
 * {@link BASIC_AUTH_ROLE}. `restriction.enforce` (tracking vs enforcing) is
 * named there; the feature toggle is documented without its property name and
 * the enforcement date as a scheduled job, so `restriction.active` and
 * `restriction.enforcement_date` rest on public reads of real instances, not
 * on the docs.
 */

/** The role that exempts a basic-auth account from the API restriction. */
export const BASIC_AUTH_ROLE = "snc_basic_auth_api_access";

/** Basic-auth restriction properties (see the module doc for their sources). */
export const BASIC_AUTH_PROPERTIES = {
  active: "glide.authenticate.basic_auth.restriction.active",
  enforce: "glide.authenticate.basic_auth.restriction.enforce",
  enforcementDate: "glide.authenticate.basic_auth.restriction.enforcement_date",
} as const;

/**
 * The `YYYY-MM-DD` day of an enforcement date value (`2026-07-29 20:31:17`,
 * UTC as the Table API returns it), or `undefined` when the value does not
 * start with a real calendar day. Only this day is ever shown, never the raw
 * value.
 */
export function enforcementDay(value: string | undefined): string | undefined {
  const day = /^(\d{4}-\d{2}-\d{2})(?:$|[ T])/.exec(value?.trim() ?? "")?.[1];
  if (day === undefined) return undefined;
  const at = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) {
    return undefined;
  }
  return day;
}

/**
 * Whether a `YYYY-MM-DD…` enforcement date is today or earlier (UTC). An
 * unparseable date proves nothing and counts as not passed.
 */
export function enforcementPassed(
  date: string | undefined,
  now: Date,
): boolean {
  const day = enforcementDay(date);
  return day !== undefined && day <= now.toISOString().slice(0, 10);
}
