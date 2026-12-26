import type { Check } from "../types.js";
import { connectivityAuth } from "./connectivity-auth.js";
import { updateSetState } from "./update-set-state.js";
import { defaultSetLeakage } from "./default-set-leakage.js";
import { remoteSetPreview } from "./remote-set-preview.js";
import { atfEnablement } from "./atf-enablement.js";
import { atfRun } from "./atf-run.js";
import { scopedAppDeps } from "./scoped-app-deps.js";
import { i18nCompleteness } from "./i18n-completeness.js";
import { aclRoleSanity } from "./acl-role-sanity.js";
import { tableCrudAcl } from "./table-crud-acl.js";
import { uiPageAcl } from "./ui-page-acl.js";
import { uiActionGating } from "./ui-action-gating.js";
import { tableNamespace } from "./table-namespace.js";
import { portalRoles } from "./portal-roles.js";
import { aclOutOfScope } from "./acl-out-of-scope.js";
import { moduleRoles } from "./module-roles.js";
import { scriptHygiene } from "./script-hygiene.js";
import { clientCallableAcl } from "./client-callable-acl.js";
import { restEndpointSecurity } from "./rest-endpoint-security.js";
import { scriptFieldExposure } from "./script-field-exposure.js";
import { scheduledJobRunAs } from "./scheduled-job-run-as.js";
import { mobileMenuHygiene } from "./mobile-menu-hygiene.js";
import { hardcodedIdentifiers } from "./hardcoded-identifiers.js";
import { clientScriptSafety } from "./client-script-safety.js";
import { propertyPrivacy } from "./property-privacy.js";
import { inactiveArtifacts } from "./inactive-artifacts.js";
import { notificationConditions } from "./notification-conditions.js";
import { logLeftovers } from "./log-leftovers.js";
import { deprecatedApis } from "./deprecated-apis.js";
import { platformRelease } from "./platform-release.js";
import { corsRules } from "./cors-rules.js";
import { tableAccessSettings } from "./table-access-settings.js";
import { crossScopePrivileges } from "./cross-scope-privileges.js";
import { updateSetCollisions } from "./update-set-collisions.js";
import { connectionCredentials } from "./connection-credentials.js";
import { secretInScripts } from "./secret-in-scripts.js";
import { publicPages } from "./public-pages.js";
import { roleContainment } from "./role-containment.js";
import { updateSetDataRecords } from "./update-set-data-records.js";
import { notificationRecipients } from "./notification-recipients.js";
import { sourceControlBranch } from "./source-control-branch.js";
import { certificateExpiry } from "./certificate-expiry.js";
import { atfTestQuality } from "./atf-test-quality.js";
import { oobTableArtifacts } from "./oob-table-artifacts.js";
import { scriptedRestVersioning } from "./scripted-rest-versioning.js";
import { beforeBrRecursion } from "./before-br-recursion.js";
import { onchangeIsloading } from "./onchange-isloading.js";
import { transformMapCoalesce } from "./transform-map-coalesce.js";
import { flowHygiene } from "./flow-hygiene.js";
import { authReadiness } from "./auth-readiness.js";
import { storeReadiness } from "./store-readiness.js";
import { aiArtifacts } from "./ai-artifacts.js";
import { rowcountForCount } from "./rowcount-for-count.js";
import { dynamicEncodedQuery } from "./dynamic-encoded-query.js";
import { uncheckedGet } from "./unchecked-get.js";
import { getrefrecordGuard } from "./getrefrecord-guard.js";
import { dotwalkSysId } from "./dotwalk-sys-id.js";
import { syncOutboundRest } from "./sync-outbound-rest.js";
import { gliderecordSecure } from "./gliderecord-secure.js";
import { jellyEscaping } from "./jelly-escaping.js";
import { jellyEvaluate } from "./jelly-evaluate.js";
import { externalSri } from "./external-sri.js";
import { tabnabbing } from "./tabnabbing.js";

export { connectivityAuth } from "./connectivity-auth.js";
export { updateSetState } from "./update-set-state.js";
export { defaultSetLeakage } from "./default-set-leakage.js";
export { remoteSetPreview } from "./remote-set-preview.js";
export { atfEnablement } from "./atf-enablement.js";
export { atfRun } from "./atf-run.js";
export { scopedAppDeps } from "./scoped-app-deps.js";
export { i18nCompleteness } from "./i18n-completeness.js";
export { aclRoleSanity } from "./acl-role-sanity.js";
export { tableCrudAcl } from "./table-crud-acl.js";
export { uiPageAcl } from "./ui-page-acl.js";
export { uiActionGating } from "./ui-action-gating.js";
export { tableNamespace } from "./table-namespace.js";
export { portalRoles } from "./portal-roles.js";
export { aclOutOfScope } from "./acl-out-of-scope.js";
export { moduleRoles } from "./module-roles.js";
export { scriptHygiene } from "./script-hygiene.js";
export { clientCallableAcl } from "./client-callable-acl.js";
export { restEndpointSecurity } from "./rest-endpoint-security.js";
export { scriptFieldExposure } from "./script-field-exposure.js";
export { scheduledJobRunAs } from "./scheduled-job-run-as.js";
export { mobileMenuHygiene } from "./mobile-menu-hygiene.js";
export { hardcodedIdentifiers } from "./hardcoded-identifiers.js";
export { clientScriptSafety } from "./client-script-safety.js";
export { propertyPrivacy } from "./property-privacy.js";
export { inactiveArtifacts } from "./inactive-artifacts.js";
export { notificationConditions } from "./notification-conditions.js";
export { logLeftovers } from "./log-leftovers.js";
export { deprecatedApis } from "./deprecated-apis.js";
export { platformRelease } from "./platform-release.js";
export { corsRules } from "./cors-rules.js";
export { tableAccessSettings } from "./table-access-settings.js";
export { crossScopePrivileges } from "./cross-scope-privileges.js";
export { updateSetCollisions } from "./update-set-collisions.js";
export { connectionCredentials } from "./connection-credentials.js";
export { secretInScripts } from "./secret-in-scripts.js";
export { publicPages } from "./public-pages.js";
export { roleContainment } from "./role-containment.js";
export { updateSetDataRecords } from "./update-set-data-records.js";
export { notificationRecipients } from "./notification-recipients.js";
export { sourceControlBranch } from "./source-control-branch.js";
export { certificateExpiry } from "./certificate-expiry.js";
export { atfTestQuality } from "./atf-test-quality.js";
export { oobTableArtifacts } from "./oob-table-artifacts.js";
export { scriptedRestVersioning } from "./scripted-rest-versioning.js";
export { beforeBrRecursion } from "./before-br-recursion.js";
export { onchangeIsloading } from "./onchange-isloading.js";
export { transformMapCoalesce } from "./transform-map-coalesce.js";
export { flowHygiene } from "./flow-hygiene.js";
export { authReadiness } from "./auth-readiness.js";
export { storeReadiness } from "./store-readiness.js";
export { aiArtifacts } from "./ai-artifacts.js";
export { rowcountForCount } from "./rowcount-for-count.js";
export { dynamicEncodedQuery } from "./dynamic-encoded-query.js";
export { uncheckedGet } from "./unchecked-get.js";
export { getrefrecordGuard } from "./getrefrecord-guard.js";
export { dotwalkSysId } from "./dotwalk-sys-id.js";
export { syncOutboundRest } from "./sync-outbound-rest.js";
export { gliderecordSecure } from "./gliderecord-secure.js";
export { jellyEscaping } from "./jelly-escaping.js";
export { jellyEvaluate } from "./jelly-evaluate.js";
export { externalSri } from "./external-sri.js";
export { tabnabbing } from "./tabnabbing.js";
export { testDrift } from "./test-drift.js";

/**
 * Verifies that a target instance URL was provided and is well-formed.
 *
 * This is a starter check that ships with the scaffold. Real checks —
 * update-set state, ATF results, scoped-app dependencies, missing
 * translations, and so on — are added alongside it and registered in
 * {@link defaultChecks}.
 */
export const instanceUrlConfigured: Check = {
  name: "instance-url-configured",
  description: "A ServiceNow instance URL is configured and well-formed.",
  meta: {
    requires: "ALWAYS",
    summary:
      "An instance URL is present and well-formed, and preferably uses https.",
    severity: "blocker",
    tables: [],
    remediation:
      "Pass --instance <url>, set SNPF_INSTANCE, or set instanceUrl in the config file to the full https origin of the target instance (for example https://<instance>.service-now.com).",
    verdicts: {
      pass: "A well-formed https URL.",
      warn: "A valid URL that is not https.",
      fail: "No URL provided, or the value is not a valid URL.",
    },
  },
  run(ctx) {
    const url = ctx.instanceUrl?.trim();
    if (!url) {
      return {
        name: "instance-url-configured",
        status: "fail",
        message:
          'No instance URL set, so nothing was checked. Pass --instance <url>, set SNPF_INSTANCE, or add "instanceUrl" to the config file.',
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return {
        name: "instance-url-configured",
        status: "fail",
        message: `Instance URL is not a valid URL: ${url}`,
      };
    }

    if (parsed.protocol !== "https:") {
      return {
        name: "instance-url-configured",
        status: "warn",
        message: `Instance URL should use https, got ${parsed.protocol.replace(":", "")}.`,
      };
    }

    return {
      name: "instance-url-configured",
      status: "pass",
      message: `Instance URL looks good: ${parsed.origin}`,
    };
  },
};

/**
 * The default set of checks run when no explicit list is supplied.
 *
 * `testDrift` is intentionally NOT here: it is a promote gate that needs a
 * second instance's manifest to compare against, and would otherwise `warn` on
 * every single-instance run. The CLI adds it only when a promote target is
 * resolved (`snpf drift`, or a `run` with a downstream target).
 */
export const defaultChecks: Check[] = [
  instanceUrlConfigured,
  connectivityAuth,
  updateSetState,
  // Update-set hygiene on top of the basic state gate: work stranded in a
  // "Default" set never ships (OPP-3), and a retrieved-but-unpreviewed or
  // collision-ridden remote set blocks the target side (OPP-4).
  defaultSetLeakage,
  remoteSetPreview,
  // Verify ATF is enabled before atf-run burns its poll budget on a runner
  // that can never start (OPP-2) — so it must sort before atfRun.
  atfEnablement,
  atfRun,
  scopedAppDeps,
  i18nCompleteness,
  aclRoleSanity,
  // ServiceNow Store certification gates — live-instance versions of the
  // recurring reviewer findings in ci/certification/CHECKLIST.md; the
  // metadata rules the text scanner (ci/certification/scan.sh) cannot cover.
  clientCallableAcl,
  restEndpointSecurity,
  scriptFieldExposure,
  scheduledJobRunAs,
  mobileMenuHygiene,
  tableCrudAcl,
  uiPageAcl,
  uiActionGating,
  tableNamespace,
  portalRoles,
  aclOutOfScope,
  moduleRoles,
  scriptHygiene,
  hardcodedIdentifiers,
  clientScriptSafety,
  propertyPrivacy,
  inactiveArtifacts,
  notificationConditions,
  logLeftovers,
  deprecatedApis,
  platformRelease,
  corsRules,
  tableAccessSettings,
  crossScopePrivileges,
  updateSetCollisions,
  connectionCredentials,
  secretInScripts,
  publicPages,
  roleContainment,
  updateSetDataRecords,
  notificationRecipients,
  sourceControlBranch,
  certificateExpiry,
  atfTestQuality,
  oobTableArtifacts,
  scriptedRestVersioning,
  beforeBrRecursion,
  onchangeIsloading,
  transformMapCoalesce,
  flowHygiene,
  authReadiness,
  storeReadiness,
  aiArtifacts,
  rowcountForCount,
  dynamicEncodedQuery,
  uncheckedGet,
  getrefrecordGuard,
  dotwalkSysId,
  syncOutboundRest,
  gliderecordSecure,
  jellyEscaping,
  jellyEvaluate,
  externalSri,
  tabnabbing,
];
