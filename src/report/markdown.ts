import type {
  Check,
  CheckResult,
  GateCoverage,
  PreflightReport,
} from "../types.js";
import { coverageLine } from "../coverage.js";
import {
  controlStates,
  type ControlMapping,
  type MappedCheckStatus,
} from "../controls.js";
import { plural, sanitizeText } from "../text.js";
import { atfUnconfirmed, errorTail, lacksAtfEvidence } from "../summary.js";
import type { NamedReport } from "./junit.js";
import { isPartial, partialNote } from "./partial.js";
import { messageOf } from "./verdict.js";

/** Options for the Markdown reporter. */
export interface MarkdownOptions {
  /**
   * Leading text of each block heading. Defaults to `holdshort`;
   * the instance name and the verdict always follow it.
   */
  title?: string;
  /**
   * The checks that produced the report. When given, a fail or warn row whose
   * check (matched by name) has `meta.remediation` gets a second line in its
   * result cell: `<br><sub>Fix: …</sub>`. Pass rows never do. Omitted, no
   * remediation hints are rendered.
   */
  checks?: readonly Check[];
  /**
   * A control mapping (`parseControlMapping`). When given, each block gets a
   * control table after the check results: every control with its status
   * and each mapped check's status. A control passes only when every mapped
   * check ran and passed.
   */
  controls?: ControlMapping;
}

/** Remediation text by check name; only checks that carry one are included. */
type RemediationIndex = ReadonlyMap<string, string>;

function remediationIndex(
  checks: readonly Check[] | undefined,
): RemediationIndex {
  const index = new Map<string, string>();
  for (const check of checks ?? []) {
    const fix = check.meta?.remediation;
    if (fix) index.set(check.name, fix);
  }
  return index;
}

/** Pass rows beyond this count are folded into a `<details>` element. */
const PASS_FOLD_THRESHOLD = 5;

const DEFAULT_TITLE = "holdshort";
export const ATF_NOTICE = "ATF pass unconfirmed";

/**
 * Make arbitrary text safe inside one GitHub-flavoured Markdown table cell: a
 * raw `|` would split the cell, a newline would end the row, `<` / `>` / `&`
 * could open HTML or an entity, and a backtick could break the code span the
 * check name sits in. Instance-controlled text must not turn into markup in a
 * PR comment either (RR-70, REL-9): `[ ] ( ) !` (links and tracking images),
 * `* _ ~` (emphasis) and a backslash (which would undo an escape) are escaped,
 * and an `@` gets an empty HTML comment after it, so `@user` / `@org/team`
 * notify no one. A bare `https://…` or `www.…`, which GitHub links without any
 * link syntax, is broken up the same way. Also used by the release reporter.
 */
export function escapeMarkdownCell(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "'")
    .replace(/[\\[\]()!*_~|]/g, "\\$&")
    .replace(/@/g, "@<!-- -->")
    .replace(/:\/\//g, ":<!-- -->//")
    .replace(/www\./gi, (m) => `${m.slice(0, 3)}<!-- -->.`);
}

/**
 * Make text safe inside a code span in a table cell. A code span shows its
 * content literally (no links, emphasis, mentions or entities), so only what
 * would end the span or the cell is changed: newlines, `|` and backticks.
 */
export function escapeCodeSpan(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'");
}

/** Status icon; an unknown status renders as a failure (the runner counts it as one). */
function icon(status: string): string {
  if (status === "pass") return "✅";
  if (status === "warn") return "⚠️";
  if (status === "error") return "🛑";
  return "❌";
}

/** Sort rank: error, then fail (and unknown), then warn, then pass. */
function rank(status: string): number {
  if (status === "pass") return 3;
  if (status === "warn") return 2;
  if (status === "error") return 0;
  return 1;
}

/** A gate pass without an ATF run must stay visible outside the folded passes. */
function skippedAtf(row: CheckResult): boolean {
  return row.status === "pass" && lacksAtfEvidence(row);
}

function table(rows: readonly CheckResult[], fixes: RemediationIndex): string {
  const lines = ["| | Check | Result |", "|---|---|---|"];
  for (const r of rows) {
    // A read that failed found nothing, so a finding's remediation does not apply.
    const fix =
      r.status === "pass" || r.status === "error"
        ? undefined
        : fixes.get(r.name);
    const hint =
      fix === undefined ? "" : `<br><sub>Fix: ${escapeMarkdownCell(fix)}</sub>`;
    const mark = skippedAtf(r) ? controlIcon("not run") : icon(r.status);
    lines.push(
      `| ${mark} | \`${escapeCodeSpan(r.name)}\` | ${escapeMarkdownCell(messageOf(r))}${hint} |`,
    );
  }
  return lines.join("\n");
}

/**
 * The gate coverage section (N-22): the one-line summary, a warning when the
 * read was incomplete, and every record type in a folded table. `undefined`
 * when there is nothing to say.
 */
function coverageSection(c: GateCoverage | undefined): string | undefined {
  const line = coverageLine(c);
  if (!c || !line) return undefined;
  const head = c.complete
    ? `**${escapeMarkdownCell(line)}**`
    : `⚠️ **${escapeMarkdownCell(line)}**`;
  if (c.types.length === 0) return head;
  const rows = ["| Record type | Records | Examined |", "|---|---|---|"];
  for (const t of c.types) {
    rows.push(
      `| \`${escapeCodeSpan(t.table)}\` | ${String(t.records)} | ${t.examined ? "yes" : "no"} |`,
    );
  }
  if (c.unclassified > 0) {
    rows.push(`| _unclassified_ | ${String(c.unclassified)} | no |`);
  }
  return `${head}\n\n<details><summary>${plural(c.types.length, "record type")}</summary>\n\n${rows.join("\n")}\n\n</details>`;
}

/** Icon of a control or mapped-check status; `not run` has its own. */
function controlIcon(status: MappedCheckStatus): string {
  return status === "not run" ? "⏸️" : icon(status);
}

/** The word a control's status reads as. */
const CONTROL_WORD: Readonly<Record<MappedCheckStatus, string>> = {
  pass: "passed",
  warn: "warning",
  fail: "failed",
  error: "error",
  "not run": "not run",
};

/**
 * The control table (N-27): a summary line, then one row per control in file
 * order with its status and every mapped check's status. The summary counts
 * only fully passed controls as passed and names every other outcome, so a
 * partial run never reads as a pass.
 */
function controlsSection(
  report: PreflightReport,
  mapping: ControlMapping | undefined,
): string | undefined {
  if (!mapping || mapping.length === 0) return undefined;
  const states = controlStates(report, mapping);
  const counts = new Map<MappedCheckStatus, number>();
  for (const s of states) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  const passed = counts.get("pass") ?? 0;
  const others = (["fail", "error", "not run", "warn"] as const)
    .filter((k) => (counts.get(k) ?? 0) > 0)
    .map((k) => `${String(counts.get(k))} ${CONTROL_WORD[k]}`);
  const line = `Controls: ${String(passed)} of ${String(states.length)} passed${
    others.length > 0 ? ` (${others.join(", ")})` : ""
  }`;
  const head = passed === states.length ? `**${line}**` : `⚠️ **${line}**`;
  const rows = ["| | Control | Status | Checks |", "|---|---|---|---|"];
  for (const s of states) {
    const name = escapeMarkdownCell(sanitizeText(s.name, 200));
    const checks = s.checks
      .map(
        (c) =>
          `${controlIcon(c.status)} \`${escapeCodeSpan(c.name)}\` ${CONTROL_WORD[c.status]}`,
      )
      .join("<br>");
    rows.push(
      `| ${controlIcon(s.status)} | ${name} | ${CONTROL_WORD[s.status]} | ${checks} |`,
    );
  }
  return `${head}\n\n${rows.join("\n")}`;
}

/** Render one report as a Markdown block (no trailing newline). */
function block(
  report: PreflightReport,
  instance: string | undefined,
  opts: MarkdownOptions | undefined,
): string {
  const title = escapeMarkdownCell(opts?.title ?? DEFAULT_TITLE);
  const target = escapeMarkdownCell(instance ?? "preflight");
  const verdict = report.ok ? "✅ passed" : "❌ failed";
  // N-29: a partial run's verdict covers only the checks that ran.
  const note = partialNote(report);
  const { pass, warn, fail } = report.summary;
  const parts = [
    `### ${title} — ${target} — ${verdict}${note === undefined ? "" : " (partial run)"}`,
    ...(note === undefined ? [] : [`> ⚠️ ${escapeMarkdownCell(note)}`]),
    `**${pass} passed, ${plural(warn, "warning")}, ${fail} failed${errorTail(report.summary)}**`,
  ];
  if (atfUnconfirmed(report)) {
    parts.push(`> ⚠️ ${ATF_NOTICE}. See the \`atf-run\` result below.`);
  }

  const coverage = coverageSection(report.coverage);
  const controls = controlsSection(report, opts?.controls);
  if (report.results.length === 0) {
    parts.push("_No checks ran._");
    if (controls) parts.push(controls);
    if (coverage) parts.push(coverage);
    return parts.join("\n\n");
  }

  // Stable sort: the failure is visible without scrolling, run order is kept
  // within each status group.
  const sorted = report.results
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r.status) - rank(b.r.status) || a.i - b.i)
    .map(({ r }) => r);
  const fixes = remediationIndex(opts?.checks);
  const passes: CheckResult[] = [];
  const others: CheckResult[] = [];
  for (const row of sorted) {
    if (row.status === "pass" && !skippedAtf(row)) passes.push(row);
    else others.push(row);
  }

  if (passes.length <= PASS_FOLD_THRESHOLD) {
    parts.push(table([...others, ...passes], fixes));
  } else {
    if (others.length > 0) parts.push(table(others, fixes));
    parts.push(
      `<details><summary>${passes.length} passed</summary>\n\n${table(passes, fixes)}\n\n</details>`,
    );
  }
  if (controls) parts.push(controls);
  if (coverage) parts.push(coverage);
  return parts.join("\n\n");
}

/**
 * Format a report as GitHub-flavoured Markdown, suitable for a pull-request
 * comment (`gh pr comment --body-file`). Rows are ordered error → fail → warn → pass;
 * more than five pass rows are folded into a `<details>` element. With
 * `opts.checks`, fail and warn rows also carry the check's remediation hint;
 * with `opts.controls`, a control table follows the results.
 */
export function formatMarkdown(
  report: PreflightReport,
  instance?: string,
  opts?: MarkdownOptions,
): string {
  return `${block(report, instance, opts)}\n`;
}

/** Both Markdown formats must qualify each instance's verdict identically. */
export function markdownRollup(named: readonly NamedReport[]): string {
  return named
    .map(({ name, report }) => {
      const verdict = report.ok ? "✅" : "❌";
      const partial = isPartial(report) ? " (partial)" : "";
      const atf = atfUnconfirmed(report) ? ` (${ATF_NOTICE})` : "";
      return `**${escapeMarkdownCell(name)}** ${verdict}${partial}${atf}`;
    })
    .join(" · ");
}

/**
 * Format several instance reports as one Markdown document: a one-line
 * roll-up (`**dev** ✅ · **test** ❌`) followed by one block per instance.
 */
export function formatMarkdownAll(
  named: readonly NamedReport[],
  opts?: MarkdownOptions,
): string {
  const rollup = markdownRollup(named);
  const blocks = named.map((n) => block(n.report, n.name, opts));
  return `${[rollup, ...blocks].join("\n\n")}\n`;
}
