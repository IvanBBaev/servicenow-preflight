/**
 * `holdshort/report` — report envelope and output formats (JSON,
 * JUnit, SARIF, Markdown, HTML, GitHub annotations, Azure Pipelines logging
 * commands, GitLab Code Quality, Sonar generic issues), the control mapping
 * for the markdown and html reports, the findings baseline, the
 * gate verdict (`evaluate`), the release seal (`readReleaseSeal`,
 * `verifySeal`), the release content summary (`readReleaseContent`,
 * `formatRelease`), the partial-run marker (`withPartial`, `partialNote`),
 * the comparison of two reports (`diffReports`), and run tracing / timings.
 *
 * @packageDocumentation
 */
export {
  REPORT_SCHEMA_VERSION,
  toEnvelope,
  formatJson,
} from "../report/json.js";
export type {
  EnvelopeOptions,
  ReportEnvelope,
  ReportRun,
} from "../report/json.js";
export {
  formatJUnit,
  formatJUnitSuites,
  type NamedReport,
} from "../report/junit.js";
export { formatSarif } from "../report/sarif.js";
export {
  formatMarkdown,
  formatMarkdownAll,
  type MarkdownOptions,
} from "../report/markdown.js";
export {
  formatHtml,
  formatHtmlAll,
  type HtmlOptions,
  type HtmlRun,
} from "../report/html.js";
export {
  controlStates,
  parseControlMapping,
  type ControlMapping,
  type ControlState,
  type MappedCheckStatus,
  type MappedControl,
} from "../controls.js";
export {
  coverageLine,
  examinedTables,
  gateCoverage,
  readGateCoverage,
  rowExamines,
  withCoverage,
  type ReleaseRecords,
} from "../coverage.js";
export type { CoverageSource, CoverageType, GateCoverage } from "../types.js";
export {
  readReleaseSeal,
  SEAL_ALGORITHM,
  sealDigest,
  verifySeal,
  withSeal,
  type SealInput,
  type SealVerdict,
} from "../seal.js";
export {
  SEAL_KEY_ENV,
  SEAL_SIGNATURE_ALGORITHM,
  sealKeyFrom,
  signatureState,
  signRun,
  type SignatureState,
} from "../seal-signature.js";
export type { ReleaseSeal } from "../types.js";
export { isPartial, partialNote, withPartial } from "../report/partial.js";
export {
  diffReports,
  type CheckDiff,
  type DiffFinding,
  type DiffGate,
  type DiffIncomplete,
  type DiffTotals,
  type ReportDiff,
  type UnconfirmedReason,
} from "../diff-report.js";
export type { PartialReason } from "../types.js";
export {
  readReleaseContent,
  type ReleaseArtifact,
  type ReleaseContent,
} from "../release-content.js";
export {
  formatRelease,
  formatReleaseAll,
  SCHEMA_CLASSES,
  type ReleaseFormatOptions,
  type ReleaseRun,
} from "../report/release.js";
export {
  formatReleaseJson,
  RELEASE_SCHEMA_VERSION,
  releaseDocument,
  type ReleaseContentJson,
  type ReleaseCoverageJson,
  type ReleaseDocument,
  type ReleaseDocumentOptions,
  type ReleaseDocumentRun,
  type ReleaseJson,
  type ReleaseListStatus,
  type ReleaseRecordJson,
  type ReleaseSectionJson,
  type ReleaseVerdictJson,
} from "../report/release-json.js";
export {
  formatGitHubAnnotations,
  formatGitHubAnnotationsAll,
} from "../report/github.js";
export {
  formatAzureLogIssues,
  formatAzureLogIssuesAll,
} from "../report/azure.js";
export {
  formatGitLabCodeQuality,
  formatGitLabCodeQualityAll,
  type CodeQualityIssue,
} from "../report/gitlab.js";
export {
  formatSonarIssues,
  formatSonarIssuesAll,
  type SonarIssue,
  type SonarReport,
  type SonarRule,
} from "../report/sonar.js";
export {
  DEFAULT_REPORT_PATH,
  type AnchoredReportOptions,
} from "../report/issues.js";
export {
  applyBaseline,
  baselineFromReport,
  baselinePath,
  readBaseline,
  writeBaseline,
  BASELINE_ROW,
  type Baseline,
  type BaselineEntry,
  type BaselineTarget,
} from "../baseline.js";
export {
  evaluate,
  type EvaluateOptions,
  type Verdict,
} from "../core/evaluate.js";
export type { FailOn } from "../config.js";
export type { ReportFormatOptions } from "../report/verdict.js";
export {
  collectTimings,
  createTracer,
  formatTimings,
  TRACE_CHANNELS,
  type CheckTiming,
  type RunTimings,
  type TimingsCollector,
  type Tracer,
  type TraceRunFields,
} from "../trace.js";
