/**
 * `holdshort/checks` — the check contract, the bundled checks and
 * their registry, findings helpers, the check catalogue, `doctor` readiness
 * checks, severity policy and change-aware (incremental) selection.
 *
 * @packageDocumentation
 */
export type {
  Check,
  CheckMeta,
  CheckResult,
  CheckResultKind,
  CheckSeverity,
  CheckStatus,
  CheckSelection,
  Finding,
  FindingLocation,
  MissingInput,
  PreflightAuth,
  PreflightContext,
  PreflightReport,
  ReplayInfo,
} from "../types.js";
export { selectChecks } from "../index.js";
export {
  defaultChecks,
  instanceUrlConfigured,
  connectivityAuth,
  updateSetState,
  defaultSetLeakage,
  remoteSetPreview,
  atfEnablement,
  atfRun,
  scopedAppDeps,
  i18nCompleteness,
  aclRoleSanity,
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
  testDrift,
} from "../checks/index.js";
export {
  MAX_FINDINGS,
  ROW_FINDING_KIND,
  capFindings,
  effectiveFindings,
  findingId,
  makeFinding,
} from "../findings.js";
export {
  describeChecks,
  findCheck,
  type CheckDescriptor,
} from "../catalogue.js";
export {
  BASIC_AUTH_PROPERTIES,
  BASIC_AUTH_ROLE,
  doctorChecks,
  type DoctorOptions,
  type InstanceSource,
} from "../doctor.js";
export {
  changedTables,
  declaredTables,
  planIncremental,
  selectByTables,
  INCREMENTAL_ROW,
  STATE_TABLES,
  type ChangeSet,
  type ChangeSource,
  type IncrementalPlan,
  type IncrementalSelection,
  type SelectReason,
} from "../incremental.js";
export {
  applyPolicy,
  policySkips,
  validatePolicy,
  type SeverityOverride,
  type SeverityPolicy,
} from "../policy.js";
export { FAMILY_ORDER, compareFamilies, releaseFamily } from "../releases.js";
