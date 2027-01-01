import { RULE_TITLES } from "../catalogue.js";
import { defaultChecks, testDrift } from "../checks/index.js";
import type { Check, PreflightReport } from "../types.js";
import { MAX_MESSAGE_LENGTH, sanitizeText } from "../text.js";
import {
  recordLocator,
  reportIssues,
  reportPathOf,
  type AnchoredReportOptions,
  type IssueStatus,
  type ReportIssue,
} from "./issues.js";
import { optionsFor, type NamedReport } from "./junit.js";

/** The `engineId` every rule carries. */
const ENGINE = "holdshort";

/** A rule of the generic issue import format (SonarQube Server 10.3+). */
export interface SonarRule {
  id: string;
  name: string;
  description: string;
  engineId: string;
  type: "BUG";
  severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR";
  impacts: {
    softwareQuality: "RELIABILITY";
    severity: "HIGH" | "MEDIUM" | "LOW";
  }[];
}

/** An issue of the generic issue import format. */
export interface SonarIssue {
  ruleId: string;
  primaryLocation: { message: string; filePath: string };
}

/** The whole generic issue import document. */
export interface SonarReport {
  rules: SonarRule[];
  issues: SonarIssue[];
}

/**
 * A rule is per check AND rendered status: the format puts the severity on
 * the rule, not on the issue, so a check that fails one record and warns on
 * another needs two rules (`<check>.fail`, `<check>.warn`).
 */
function ruleIdOf(issue: Pick<ReportIssue, "check" | "status">): string {
  return `${issue.check}.${issue.status}`;
}

/**
 * The rule for one check and status. Standard Experience reads `type` and
 * `severity`, MQR mode reads `impacts`; both are given, with values that
 * every server since 10.3 accepts (`HIGH` / `MEDIUM` impacts).
 */
function ruleOf(
  check: string,
  status: IssueStatus,
  known: Check | undefined,
): SonarRule {
  const verdict =
    status === "fail"
      ? "failed"
      : status === "error"
        ? "could not verify (error)"
        : "warned";
  const meta = known?.meta;
  const title = meta?.rule && RULE_TITLES[meta.rule];
  const parts = [
    known?.description ?? `The holdshort check ${check}.`,
    `This rule is raised when the check ${verdict}.`,
  ];
  // A promoted warning and a failure can share one rule. Explain both
  // conditions there and leave the record-specific issue messages intact.
  if (meta?.rule && meta.verdicts && typeof title === "string") {
    parts.push(
      `Certification rule ${meta.rule} — ${title}.`,
      `Warning: ${meta.verdicts.warn}`,
      `Failure: ${meta.verdicts.fail}`,
    );
  }
  if (meta?.remediation) parts.push(`Fix: ${meta.remediation}`);
  return {
    id: ruleIdOf({ check, status }),
    name: `${check} (${status})`,
    description: sanitizeText(parts.join(" "), MAX_MESSAGE_LENGTH),
    engineId: ENGINE,
    type: "BUG",
    severity:
      status === "fail" ? "BLOCKER" : status === "error" ? "CRITICAL" : "MAJOR",
    impacts: [
      {
        softwareQuality: "RELIABILITY",
        severity: status === "warn" ? "MEDIUM" : "HIGH",
      },
    ],
  };
}

function messageOf(issue: ReportIssue, instance: string | undefined): string {
  const where = recordLocator(issue.finding);
  const head = instance ? `[${instance}] ` : "";
  const tail = where !== undefined ? ` — record: ${where}` : "";
  // An issue without a message is no use to a reader and may be refused.
  const text = issue.message.trim() || `${issue.check}: ${issue.status}`;
  return sanitizeText(`${head}${text}${tail}`, MAX_MESSAGE_LENGTH);
}

function build(
  parts: readonly {
    report: PreflightReport;
    instance: string | undefined;
    opts: AnchoredReportOptions | undefined;
  }[],
  checks: readonly Check[],
  path: string,
): SonarReport {
  const byName = new Map(checks.map((c) => [c.name, c]));
  const rules = new Map<string, SonarRule>();
  const issues: SonarIssue[] = [];
  for (const { report, instance, opts } of parts) {
    for (const issue of reportIssues(report, opts)) {
      const id = ruleIdOf(issue);
      if (!rules.has(id)) {
        rules.set(
          id,
          ruleOf(issue.check, issue.status, byName.get(issue.check)),
        );
      }
      issues.push({
        ruleId: id,
        // No `textRange`: a file-level issue. A finding's line is a line in
        // a ServiceNow field, not in the anchor file.
        primaryLocation: {
          message: messageOf(issue, instance),
          filePath: path,
        },
      });
    }
  }
  return { rules: [...rules.values()], issues };
}

/**
 * Format a report in SonarQube's generic issue import format — the
 * `rules` + `issues` document introduced in SonarQube Server 10.3 (the
 * current format as of the Server 2026.6 docs), for
 * `sonar.externalIssuesReportPaths`. Issues follow the SARIF rule (one per
 * non-pass finding, a row-level issue where needed), so a `fail` or `error`
 * row is always reported, and a failed report with no non-pass row gets one
 * issue saying so. Rules are per check and status, engine `holdshort`, type
 * `BUG` with severity `BLOCKER` (fail), `CRITICAL` (error) or `MAJOR` (warn)
 * and a `RELIABILITY` impact `HIGH` (fail, error) or `MEDIUM` (warn).
 *
 * Findings name ServiceNow records, not files, and the format requires a
 * file: every issue is a file-level issue on `opts.path` (default
 * `preflight.config.json`), the record in its message. The scanner drops
 * issues on a file it does not index, so the anchor must be inside
 * `sonar.sources`.
 */
export function formatSonarIssues(
  report: PreflightReport,
  instance?: string,
  opts?: AnchoredReportOptions,
  checks: readonly Check[] = [...defaultChecks, testDrift],
): string {
  const doc = build(
    [{ report, instance, opts }],
    checks,
    reportPathOf(opts?.path),
  );
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Several instance reports as ONE document; messages carry the instance. */
export function formatSonarIssuesAll(
  named: readonly NamedReport[],
  opts?: AnchoredReportOptions,
  checks: readonly Check[] = [...defaultChecks, testDrift],
): string {
  const doc = build(
    named.map((n) => ({
      report: n.report,
      instance: n.name,
      opts: optionsFor(n, opts),
    })),
    checks,
    reportPathOf(opts?.path),
  );
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Prepend an issue carrying `note` (a replayed run) under its own
 * `holdshort.note` rule, so the import is not mistaken for a live verdict.
 */
export function withSonarNote(
  out: string,
  note: string,
  path?: string,
): string {
  const doc = JSON.parse(out) as SonarReport;
  const id = "holdshort.note";
  if (!doc.rules.some((r) => r.id === id)) {
    doc.rules.unshift({
      id,
      name: "holdshort (note)",
      description:
        "A note about the run itself, such as a report replayed from a recording rather than read from a live instance.",
      engineId: ENGINE,
      type: "BUG",
      severity: "MINOR",
      impacts: [{ softwareQuality: "RELIABILITY", severity: "LOW" }],
    });
  }
  doc.issues.unshift({
    ruleId: id,
    primaryLocation: {
      message: sanitizeText(note, MAX_MESSAGE_LENGTH),
      filePath: reportPathOf(path),
    },
  });
  return `${JSON.stringify(doc, null, 2)}\n`;
}
