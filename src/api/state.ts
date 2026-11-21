/**
 * `servicenow-preflight/state` — the multi-instance registry, per-instance
 * state manifests, `sync` and the drift / promotion gate (`runDrift`).
 *
 * @packageDocumentation
 */
export {
  loadRegistry,
  resolveInstance,
  instanceNames,
  registryPath,
  promotionChain,
  RegistryNotFoundError,
  PREFLIGHT_DIR,
  REGISTRY_BASENAME,
  type InstanceDef,
  type InstanceRegistry,
  type ResolvedInstance,
} from "../registry.js";
export {
  loadManifest,
  writeManifest,
  withManifestLock,
  mergeManifest,
  emptyManifest,
  manifestPath,
  logicalId,
  STATE_DIR,
  MANIFEST_VERSION,
  type StateManifest,
  type AtfTestState,
  type AtfSuiteState,
  type AtfCoverage,
  type AtfRunRef,
  type InstanceIdentity,
  type InstalledAppState,
  type ManifestLockOptions,
} from "../state/manifest.js";
export {
  pullManifest,
  syncManifest,
  EmptySnapshotError,
  IncompleteSnapshotError,
  readBuildInfo,
  type BuildInfo,
  type SyncOptions,
} from "../state/sync.js";
export {
  computeDrift,
  stalenessResults,
  versionParityResults,
  promotionOrderResult,
  identityResults,
  lastRunResults,
  FRESHNESS_CHECK,
  INSTANCE_VERSION_CHECK,
  APP_VERSION_CHECK,
  PROMOTION_ORDER_CHECK,
  IDENTITY_CHECK,
  SOURCE_RUNS_CHECK,
  DEFAULT_STALE_WARN_MS,
  FUTURE_SYNC_SKEW_MS,
  type DriftReport,
  type DriftEntry,
  type DriftManifestRef,
  type StalenessOptions,
  type PromotionOrderOptions,
  type IdentitySide,
  type LastRunOptions,
} from "../state/drift.js";
export {
  runDrift,
  type DriftSide,
  type RunDriftOptions,
} from "../state/gate.js";
