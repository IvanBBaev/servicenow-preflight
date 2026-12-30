import { RULE_TITLES } from "../catalogue.js";
import { defaultChecks, testDrift } from "../checks/index.js";
import { CWE_NAMES, CWE_VERSION, cweUri } from "../cwe.js";
import { atfUnconfirmed } from "../summary.js";
import type {
  Check,
  CheckResult,
  CheckStatus,
  Finding,
  PreflightReport,
} from "../types.js";
import {
  findingMessage,
  messageOf,
  renderedStatus,
  statusOf,
  withRunFailure,
  type ReportFormatOptions,
} from "./verdict.js";
import { partialNote, partialReasonsOf } from "./partial.js";

/** SARIF result severity levels we emit (a subset of the spec's enum). */
type SarifLevel = "error" | "warning";

/**
 * The SARIF level of a non-pass rendered status ({@link renderedStatus}):
 * `fail` (which covers an unknown status and a warn that gated the run under
 * `failOn: "warn"`) and `error` -> `"error"`, `warn` -> `"warning"`.
 */
function levelOf(status: Exclude<CheckStatus, "pass">): SarifLevel {
  return status === "warn" ? "warning" : "error";
}

/** The run-anchored physical location every result carries. */
const RUN_LOCATION = {
  physicalLocation: { artifactLocation: { uri: "holdshort" } },
} as const;

/** One SARIF `result` as this reporter emits it. */
interface SarifResult {
  ruleId: string;
  level: SarifLevel;
  message: { text: string };
  partialFingerprints?: Record<string, string>;
  properties?: Record<string, unknown>;
  locations: Record<string, unknown>[];
}

/**
 * The SARIF location of a finding: the run anchor plus, when the finding names
 * a record or subject, a `logicalLocations[]` entry. The fully qualified name
 * is `table/sys_id[.field][:line]` (or the finding's `logicalId`).
 */
function findingLocation(finding: Finding): Record<string, unknown> {
  const loc = finding.location;
  if (!loc) return RUN_LOCATION;
  const target =
    loc.table !== undefined && loc.sysId !== undefined
      ? `${loc.table}/${loc.sysId}`
      : (loc.logicalId ?? loc.sysId ?? loc.table);
  if (target === undefined) return RUN_LOCATION;
  const fq =
    target +
    (loc.field !== undefined ? `.${loc.field}` : "") +
    (loc.line !== undefined ? `:${loc.line}` : "");
  return {
    ...RUN_LOCATION,
    logicalLocations: [
      {
        name: loc.recordName ?? loc.sysId ?? target,
        fullyQualifiedName: fq,
        kind: "resource",
      },
    ],
  };
}

/** The finding fields a SARIF consumer can filter on, as result properties. */
function findingProperties(finding: Finding): Record<string, unknown> {
  const props: Record<string, unknown> = { findingKind: finding.kind };
  const loc = finding.location;
  if (loc) {
    for (const key of ["table", "sysId", "field", "line"] as const) {
      if (loc[key] !== undefined) props[key] = loc[key];
    }
  }
  return props;
}

/**
 * The SARIF results of one non-pass row. A row without findings is one
 * result. A row with findings is one result per non-pass finding, fingerprinted
 * by `finding.id` (RR-70, REL-4); the row's own result is kept as well when no
 * finding carries the row's status (so the verdict that gated is still an
 * alert) or when the runner dropped findings past its cap.
 */
function rowResults(
  result: CheckResult,
  status: Exclude<CheckStatus, "pass">,
  opts: ReportFormatOptions | undefined,
): SarifResult[] {
  const level = levelOf(status);
  const rowProps =
    result.kind !== undefined ? { properties: { kind: result.kind } } : {};
  const row = (text: string): SarifResult => ({
    ruleId: result.name,
    level,
    message: { text },
    ...rowProps,
    // The report is not tied to a source file; anchor every result to the run
    // itself so the required physical location is well-formed rather than fake.
    locations: [RUN_LOCATION],
  });
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const out: SarifResult[] = [];
  const baselined = result.kind === "baseline";
  let carriesVerdict = false;
  for (const finding of findings) {
    const own = statusOf(finding.status ?? result.status, baselined, opts);
    if (own === "pass") continue;
    // Both failed checks and execution errors map to SARIF "error". A record
    // failure does not explain an incomplete read, or vice versa.
    if (own === status) carriesVerdict = true;
    out.push({
      ruleId: result.name,
      level: levelOf(own),
      message: { text: findingMessage(result, finding) },
      ...(typeof finding.id === "string" && finding.id !== ""
        ? { partialFingerprints: { "findingId/v1": finding.id } }
        : {}),
      properties: {
        ...(result.kind !== undefined ? { kind: result.kind } : {}),
        ...findingProperties(finding),
      },
      locations: [findingLocation(finding)],
    });
  }
  const message = messageOf(result);
  const truncated = result.findingsTruncated ?? 0;
  if (truncated > 0) {
    out.push(row(`${message} (${truncated} more finding(s) not listed)`));
  } else if (!carriesVerdict) {
    out.push(row(message));
  }
  return out;
}

/** A rule's link to one CWE taxon (a `reportingDescriptorRelationship`). */
interface SarifRelationship {
  target: {
    id: string;
    index: number;
    toolComponent: { name: string; guid: string };
  };
  kinds: string[];
}

/** A SARIF `reportingDescriptor` as this reporter emits it. */
interface SarifRule {
  id: string;
  shortDescription?: { text: string };
  fullDescription?: { text: string };
  help?: { text: string };
  relationships?: SarifRelationship[];
  properties?: {
    rule?: string;
    severity?: string;
    tables?: string[];
    tags?: string[];
  };
}

/** A CWE taxon (`reportingDescriptor` in `taxonomies[].taxa`). */
interface SarifTaxon {
  id: string;
  shortDescription: { text: string };
  helpUri: string;
}

/** The CWE taxonomy's name and the stable guid this tool gives it. */
const CWE_TAXONOMY = {
  name: "CWE",
  guid: "a87e82ca-49b1-42dc-9272-200bee42554d",
} as const;

/**
 * The CWE taxa of one log: one per distinct id the log's rules declare, in
 * first-seen order. `index` gives a taxon's position, which each rule's
 * relationship target carries.
 */
class CweTaxa {
  readonly taxa: SarifTaxon[] = [];
  private readonly positions = new Map<number, number>();

  /** The taxon index of `id`, adding the taxon on first use. */
  index(id: number): number {
    const known = this.positions.get(id);
    if (known !== undefined) return known;
    const at = this.taxa.length;
    this.positions.set(id, at);
    this.taxa.push({
      id: String(id),
      shortDescription: { text: CWE_NAMES[id] ?? `CWE-${String(id)}` },
      helpUri: cweUri(id),
    });
    return at;
  }

  /** The run's `taxonomies` entry, or `undefined` when no rule maps to CWE. */
  taxonomy(): Record<string, unknown> | undefined {
    if (this.taxa.length === 0) return undefined;
    return {
      ...CWE_TAXONOMY,
      organization: "MITRE",
      version: CWE_VERSION,
      informationUri: "https://cwe.mitre.org/",
      shortDescription: { text: "The MITRE Common Weakness Enumeration" },
      isComprehensive: false,
      taxa: this.taxa,
    };
  }
}

/** The declared CWE ids of a check: distinct positive integers, in order. */
function cweIds(check: Check): number[] {
  const ids: unknown = check.meta?.cwe;
  if (!Array.isArray(ids)) return [];
  const valid = (ids as unknown[]).filter(
    (id): id is number => Number.isInteger(id) && (id as number) > 0,
  );
  return [...new Set(valid)];
}

/** Build the rule descriptor for `id`, enriched when the check is known. */
function ruleFor(
  id: string,
  check: Check | undefined,
  cwe: CweTaxa,
): SarifRule {
  if (!check) return { id };
  const rule: SarifRule = {
    id,
    shortDescription: { text: check.description },
  };
  const meta = check.meta;
  if (meta?.remediation) rule.fullDescription = { text: meta.remediation };
  const properties: NonNullable<SarifRule["properties"]> = {};
  if (meta?.rule !== undefined) {
    properties.rule = meta.rule;
    // Keep record-specific messages and fingerprints intact. SARIF viewers
    // can show the shared certification guidance for every affected record.
    const title = RULE_TITLES[meta.rule];
    if (typeof title === "string" && meta.verdicts && meta.remediation) {
      rule.help = {
        text: [
          `Certification rule ${meta.rule} — ${title}`,
          `Warning — ${meta.verdicts.warn}`,
          `Failure — ${meta.verdicts.fail}`,
          `How to fix it — ${meta.remediation}`,
        ].join("\n\n"),
      };
    }
  }
  if (meta?.severity !== undefined) properties.severity = meta.severity;
  if (meta?.tables !== undefined) properties.tables = [...meta.tables];
  const ids = cweIds(check);
  if (ids.length > 0) {
    rule.relationships = ids.map((n) => ({
      target: {
        id: String(n),
        index: cwe.index(n),
        toolComponent: { ...CWE_TAXONOMY },
      },
      kinds: ["relevant"],
    }));
    // GitHub code scanning reads CWE from these tags, not from taxonomies.
    properties.tags = ids.map((n) => `external/cwe/cwe-${String(n)}`);
  }
  if (Object.keys(properties).length > 0) rule.properties = properties;
  return rule;
}

/**
 * Keep run evidence separate from record findings. A missing ATF result
 * can coincide with a partial run. Report both on the same invocation.
 */
function runEvidence(report: PreflightReport): Record<string, unknown> {
  const note = partialNote(report);
  const unconfirmed = atfUnconfirmed(report);
  if (!note && !unconfirmed) return {};
  const reasons = partialReasonsOf(report);
  const stopped = reasons.includes("max-requests");
  const notices = [];
  if (note) {
    notices.push({
      level: stopped ? "error" : "warning",
      message: { text: note },
    });
  }
  if (unconfirmed) {
    notices.push({
      level: "warning",
      message: { text: "ATF pass unconfirmed" },
    });
  }
  return {
    invocations: [
      {
        executionSuccessful: !stopped,
        toolExecutionNotifications: notices,
      },
    ],
    properties: {
      ...(note ? { partial: true, partialReasons: reasons } : {}),
      ...(unconfirmed ? { atfPassUnconfirmed: true } : {}),
    },
  };
}

/**
 * Format a {@link PreflightReport} as a SARIF 2.1.0 JSON string (for
 * code-scanning / GitHub Advanced Security ingestion).
 *
 * The log contains a single run whose tool driver is `holdshort`.
 * Every non-pass row yields results (`pass` rows are omitted): one per
 * non-pass finding when the row carries `findings[]` — with
 * `partialFingerprints["findingId/v1"]` from `finding.id` and a
 * `logicalLocations[]` entry for the record — else one for the row. Levels:
 * `fail`, `error` and an unknown status -> `"error"`, `warn` -> `"warning"`;
 * with `opts.failOn: "warn"` a warn no baseline accepted is `"error"` too, so
 * the log agrees with the exit code. Each result carries `ruleId` = check
 * name, `message.text` and a run-anchored `locations[]` entry so consumers
 * that require a physical location accept it. The driver also advertises a
 * `rules[]` entry per distinct `ruleId`, which strict SARIF viewers expect.
 *
 * When a result's check is found in `checks` (by name), its rule descriptor is
 * enriched from the check: `shortDescription` (the check description),
 * `fullDescription` (its `meta.remediation`, when declared) and `properties`
 * (`rule`, `severity`, `tables`, when declared). Certification rules also
 * include `help.text` with the checklist title, verdicts and remediation.
 * An unknown name keeps the bare `{ id }` descriptor.
 *
 * A known check that declares `meta.cwe` also gets rule `relationships` (kind
 * `relevant`) to taxa of a `CWE` entry in the run's `taxonomies`, and
 * `properties.tags` of the form `external/cwe/cwe-<id>`. The taxonomy lists
 * only the CWE ids the log's rules reference and is omitted when there are
 * none. Rule ids, results and fingerprints do not change.
 */
export function formatSarif(
  report: PreflightReport,
  checks: readonly Check[] = [...defaultChecks, testDrift],
  opts?: ReportFormatOptions,
): string {
  const byName = new Map(checks.map((check) => [check.name, check]));
  const nonPass: {
    result: CheckResult;
    status: Exclude<CheckStatus, "pass">;
  }[] = [];
  for (const result of withRunFailure(report).results) {
    const status = renderedStatus(result, opts);
    if (status !== "pass") nonPass.push({ result, status });
  }

  const results = nonPass.flatMap(({ result, status }) =>
    rowResults(result, status, opts),
  );

  // One rule descriptor per distinct check name that produced a result, in
  // first-seen order. `results[].ruleId` references these by `id`.
  const seen = new Set<string>();
  const rules: SarifRule[] = [];
  const cwe = new CweTaxa();
  for (const { result } of nonPass) {
    if (!seen.has(result.name)) {
      seen.add(result.name);
      rules.push(ruleFor(result.name, byName.get(result.name), cwe));
    }
  }
  const taxonomy = cwe.taxonomy();

  const log = {
    version: "2.1.0",
    $schema:
      "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json",
    runs: [
      {
        tool: {
          driver: {
            name: "holdshort",
            rules,
          },
        },
        results,
        ...(taxonomy ? { taxonomies: [taxonomy] } : {}),
        ...runEvidence(report),
      },
    ],
  };

  return JSON.stringify(log, null, 2);
}
