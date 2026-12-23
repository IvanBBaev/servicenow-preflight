import type {
  Check,
  CheckResult,
  GateCoverage,
  PreflightReport,
} from "../types.js";
import { coverageLine } from "../coverage.js";
import { errorTail } from "../summary.js";
import type { NamedReport } from "./junit.js";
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

/**
 * Make arbitrary text safe inside one GitHub-flavoured Markdown table cell: a
 * raw `|` would split the cell, a newline would end the row, `<` / `>` / `&`
 * could open HTML or an entity, and a backtick could break the code span the
 * check name sits in. Instance-controlled text must not turn into markup in a
 * PR comment either (RR-70, REL-9): `[ ] ( ) !` (links and tracking images),
 * `* _ ~` (emphasis) and a backslash (which would undo an escape) are escaped,
 * and an `@` gets an empty HTML comment after it, so `@user` / `@org/team`
 * notify no one. Also used by the release reporter.
 */
export function escapeMarkdownCell(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "'")
    .replace(/[\\[\]()!*_~|]/g, "\\$&")
    .replace(/@/g, "@<!-- -->");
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

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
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
    lines.push(
      `| ${icon(r.status)} | \`${escapeCodeSpan(r.name)}\` | ${escapeMarkdownCell(messageOf(r))}${hint} |`,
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

/** Render one report as a Markdown block (no trailing newline). */
function block(
  report: PreflightReport,
  instance: string | undefined,
  opts: MarkdownOptions | undefined,
): string {
  const title = escapeMarkdownCell(opts?.title ?? DEFAULT_TITLE);
  const target = escapeMarkdownCell(instance ?? "preflight");
  const verdict = report.ok ? "✅ passed" : "❌ failed";
  const { pass, warn, fail } = report.summary;
  const parts = [
    `### ${title} — ${target} — ${verdict}`,
    `**${pass} passed, ${plural(warn, "warning")}, ${fail} failed${errorTail(report.summary)}**`,
  ];

  const coverage = coverageSection(report.coverage);
  if (report.results.length === 0) {
    parts.push("_No checks ran._");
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
  const passes = sorted.filter((r) => r.status === "pass");
  const others = sorted.filter((r) => r.status !== "pass");

  if (passes.length <= PASS_FOLD_THRESHOLD) {
    parts.push(table(sorted, fixes));
  } else {
    if (others.length > 0) parts.push(table(others, fixes));
    parts.push(
      `<details><summary>${passes.length} passed</summary>\n\n${table(passes, fixes)}\n\n</details>`,
    );
  }
  if (coverage) parts.push(coverage);
  return parts.join("\n\n");
}

/**
 * Format a report as GitHub-flavoured Markdown, suitable for a pull-request
 * comment (`gh pr comment --body-file`). Rows are ordered error → fail → warn → pass;
 * more than five pass rows are folded into a `<details>` element. With
 * `opts.checks`, fail and warn rows also carry the check's remediation hint.
 */
export function formatMarkdown(
  report: PreflightReport,
  instance?: string,
  opts?: MarkdownOptions,
): string {
  return `${block(report, instance, opts)}\n`;
}

/**
 * Format several instance reports as one Markdown document: a one-line
 * roll-up (`**dev** ✅ · **test** ❌`) followed by one block per instance.
 */
export function formatMarkdownAll(
  named: readonly NamedReport[],
  opts?: MarkdownOptions,
): string {
  const rollup = named
    .map(
      (n) => `**${escapeMarkdownCell(n.name)}** ${n.report.ok ? "✅" : "❌"}`,
    )
    .join(" · ");
  const blocks = named.map((n) => block(n.report, n.name, opts));
  return `${[rollup, ...blocks].join("\n\n")}\n`;
}
