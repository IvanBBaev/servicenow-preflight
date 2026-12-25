/**
 * The outputs of `holdshort diff`: pretty (a terminal), JSON (the
 * {@link DiffDocument} as it is) and Markdown (a pull-request comment). The
 * document's text was neutralised when the reports were read
 * (`parseDiffSide`); the Markdown output also escapes it exactly as the
 * Markdown report does.
 */
import type {
  CheckDiff,
  DiffDocument,
  DiffFinding,
  DiffIdentity,
  DiffIncomplete,
  UnconfirmedReason,
} from "../diff-report.js";
import { sanitizeText } from "../text.js";
import { recordLocator } from "./issues.js";
import { escapeCodeSpan, escapeMarkdownCell } from "./markdown.js";

/** Findings listed per group of one check in the pretty output. */
const PRETTY_LIMIT = 20;

/** Rows per table in the Markdown output. */
const MARKDOWN_LIMIT = 50;

const INCOMPLETE_TEXT: Readonly<Record<DiffIncomplete, string>> = {
  "old-truncated": "the old report",
  "new-truncated": "the new report",
};

const UNCONFIRMED_TEXT: Readonly<Record<UnconfirmedReason, string>> = {
  "not-run": "the check did not run in the new report",
  error: "the check's read failed in the new report",
  "not-examined": "the check examined nothing in the new report",
  truncated: "the new report's findings were cut at the cap",
};

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? "" : "s"}`;
}

/** "incomplete: findings were cut at the cap in the old report and …". */
function incompleteText(c: CheckDiff): string {
  const where = c.incomplete.map((i) => INCOMPLETE_TEXT[i]).join(" and ");
  return `incomplete: findings were cut at the cap in ${where}, so more may be new or still present than listed`;
}

/** The counts line every output ends (or starts) with. */
export function diffCounts(doc: DiffDocument): string {
  const t = doc.totals;
  const parts = [
    `${String(t.new)} new`,
    `${String(t.fixed)} fixed`,
    `${String(t.unchanged)} unchanged`,
  ];
  if (t.worsened > 0) parts.push(`${String(t.worsened)} of them now failing`);
  if (t.unconfirmed > 0) {
    parts.push(`${String(t.unconfirmed)} not confirmed fixed`);
  }
  return parts.join(", ");
}

function identityText(id: DiffIdentity): string {
  const target =
    id.instance !== undefined && id.url !== undefined
      ? `${id.instance} (${id.url})`
      : (id.instance ?? id.url);
  return [
    id.generatedAt,
    id.toolVersion !== undefined ? `holdshort ${id.toolVersion}` : undefined,
    target,
    id.partial ? `partial run${reasons(id)}` : undefined,
  ]
    .filter((p) => p !== undefined)
    .join(", ");
}

function reasons(id: DiffIdentity): string {
  return id.partialReasons.length > 0
    ? ` (${id.partialReasons.map((r) => `--${r}`).join(", ")})`
    : "";
}

/** The warnings above the lists: partial runs, different instances. */
function notes(doc: DiffDocument): string[] {
  const out: string[] = [];
  if (doc.old.partial) {
    out.push(
      `The old report is of a partial run${reasons(doc.old)}: a finding of a check it did not run counts as new.`,
    );
  }
  if (doc.new.partial) {
    out.push(
      `The new report is of a partial run${reasons(doc.new)}: a check it did not run is listed as not run, and its findings are not fixed.`,
    );
  }
  if (doc.sameInstance === false) {
    out.push(
      "The reports are of different instances (--allow-different-instances): a finding is matched by its record's sys_id, so most findings read as new or fixed.",
    );
  } else if (doc.sameInstance === null) {
    out.push(
      "The reports do not record enough to tell whether they are of one instance.",
    );
  }
  return out;
}

/** "fail → warn", "not run in the new report (was fail)", … */
function statusText(c: CheckDiff): string {
  if (c.newStatus === undefined) {
    return `not run in the new report (was ${c.oldStatus ?? "?"})`;
  }
  if (c.oldStatus === undefined) {
    return `not run in the old report (now ${c.newStatus})`;
  }
  return c.oldStatus === c.newStatus
    ? c.newStatus
    : `${c.oldStatus} → ${c.newStatus}`;
}

/** Whether a check has anything to show. */
function changedOrOpen(c: CheckDiff): boolean {
  return (
    c.new.length > 0 ||
    c.fixed.length > 0 ||
    c.unchanged.length > 0 ||
    c.unconfirmed.length > 0 ||
    c.statusChanged ||
    c.oldStatus === undefined ||
    c.newStatus === undefined ||
    c.incomplete.length > 0
  );
}

function findingText(f: DiffFinding): string {
  const where = recordLocator(f);
  return `${f.message}${where !== undefined ? ` — ${where}` : ""}`;
}

function prettyGroup(
  out: string[],
  mark: string,
  findings: readonly DiffFinding[],
  text: (f: DiffFinding) => string,
): void {
  for (const f of findings.slice(0, PRETTY_LIMIT)) {
    out.push(`  ${mark} ${text(f)}`);
  }
  if (findings.length > PRETTY_LIMIT) {
    out.push(
      `  ${mark} … ${String(findings.length - PRETTY_LIMIT)} more (--format json lists all)`,
    );
  }
}

/**
 * The diff for a terminal: the two reports, then one block per check that
 * has a finding or a change (new findings first: `+` new, `-` fixed, `?` not
 * confirmed fixed, `=` unchanged), then the counts line.
 */
export function formatDiffPretty(doc: DiffDocument): string {
  const out: string[] = [
    `holdshort diff: ${doc.old.path ?? "old"} → ${doc.new.path ?? "new"}`,
  ];
  for (const [label, id] of [
    ["old", doc.old],
    ["new", doc.new],
  ] as const) {
    const text = identityText(id);
    if (text !== "") out.push(`  ${label}: ${text}`);
  }
  for (const note of notes(doc)) out.push(`! ${note}`);
  const shown = doc.checks.filter(changedOrOpen);
  for (const c of shown) {
    out.push("", `${c.name}: ${statusText(c)}`);
    if (c.incomplete.length > 0) out.push(`  ! ${incompleteText(c)}`);
    prettyGroup(out, "+", c.new, (f) => `[${f.status}] ${findingText(f)}`);
    prettyGroup(out, "-", c.fixed, findingText);
    if (c.unconfirmed.length > 0 && c.unconfirmedReason !== undefined) {
      out.push(
        `  ? not confirmed fixed: ${UNCONFIRMED_TEXT[c.unconfirmedReason]}`,
      );
    }
    prettyGroup(out, "?", c.unconfirmed, findingText);
    prettyGroup(
      out,
      "=",
      c.unchanged,
      (f) => `${findingText(f)}${f.baselined === true ? " (baselined)" : ""}`,
    );
  }
  if (shown.length === 0) {
    out.push("", "No finding in either report, and no check changed.");
  }
  const t = doc.totals;
  const checks = [
    t.statusChanged > 0
      ? `${plural(t.statusChanged, "check")} changed status`
      : undefined,
    t.notRun > 0
      ? `${plural(t.notRun, "check")} not run in the new report`
      : undefined,
    t.added > 0
      ? `${plural(t.added, "check")} not run in the old report`
      : undefined,
    t.incomplete > 0
      ? `${plural(t.incomplete, "check")} incomplete`
      : undefined,
  ].filter((p) => p !== undefined);
  out.push("", `${diffCounts(doc)}${checks.map((p) => `; ${p}`).join("")}`);
  return `${out.join("\n")}\n`;
}

/** The {@link DiffDocument} as pretty JSON plus a trailing newline. */
export function formatDiffJson(doc: DiffDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function icon(status: string): string {
  if (status === "pass") return "✅";
  if (status === "warn") return "⚠️";
  if (status === "error") return "🛑";
  return "❌";
}

const cell = (text: string): string => escapeMarkdownCell(sanitizeText(text));
const code = (text: string): string =>
  `\`${escapeCodeSpan(sanitizeText(text))}\``;

interface Listed {
  check: CheckDiff;
  finding: DiffFinding;
}

function listed(
  doc: DiffDocument,
  pick: (c: CheckDiff) => readonly DiffFinding[],
): Listed[] {
  return doc.checks.flatMap((check) =>
    pick(check).map((finding) => ({ check, finding })),
  );
}

/** One findings table under a heading; `undefined` when there is no row. */
function findingsTable(
  title: string,
  rows: readonly Listed[],
  extra?: { head: string; cell: (row: Listed) => string },
): string | undefined {
  if (rows.length === 0) return undefined;
  const lines = [
    `#### ${title} (${String(rows.length)})`,
    "",
    `| | Check | Finding | Where |${extra ? ` ${extra.head} |` : ""}`,
    `|---|---|---|---|${extra ? "---|" : ""}`,
  ];
  for (const row of rows.slice(0, MARKDOWN_LIMIT)) {
    const f = row.finding;
    lines.push(
      `| ${icon(f.status)} | ${code(row.check.name)} | ${cell(f.message)} | ${cell(recordLocator(f) ?? "")} |${extra ? ` ${extra.cell(row)} |` : ""}`,
    );
  }
  if (rows.length > MARKDOWN_LIMIT) {
    lines.push(
      "",
      `_… ${String(rows.length - MARKDOWN_LIMIT)} more; the JSON output lists all._`,
    );
  }
  return lines.join("\n");
}

/**
 * The diff as GitHub-flavoured Markdown for a pull-request comment: the
 * counts, the new findings, the fixed ones, those not confirmed fixed, the
 * checks whose status changed or that ran in one report only, and the
 * incomplete checks. Unchanged findings are counted, not listed. Text from
 * the reports is escaped as in the Markdown report (`escapeMarkdownCell`,
 * `escapeCodeSpan`): no link, mention, image or HTML survives.
 */
export function formatDiffMarkdown(doc: DiffDocument): string {
  const parts: string[] = [
    `### holdshort diff — ${diffCounts(doc)}`,
    `${code(doc.old.path ?? "old")} → ${code(doc.new.path ?? "new")}`,
  ];
  const ids = (
    [
      ["Old", doc.old],
      ["New", doc.new],
    ] as const
  )
    .map(([label, id]) => [label, identityText(id)] as const)
    .filter(([, text]) => text !== "")
    .map(([label, text]) => `- ${label}: ${cell(text)}`);
  if (ids.length > 0) parts.push(ids.join("\n"));
  const warnings = [
    ...notes(doc),
    ...doc.checks
      .filter((c) => c.incomplete.length > 0)
      .map((c) => `${c.name} is ${incompleteText(c)}.`),
  ];
  if (warnings.length > 0) {
    parts.push(warnings.map((w) => `> ⚠️ ${cell(w)}`).join("\n>\n"));
  }
  const tables = [
    findingsTable(
      "New findings",
      listed(doc, (c) => c.new),
    ),
    findingsTable(
      "Fixed",
      listed(doc, (c) => c.fixed),
    ),
    findingsTable(
      "Not confirmed fixed",
      listed(doc, (c) => c.unconfirmed),
      {
        head: "Why",
        cell: (row) =>
          row.check.unconfirmedReason !== undefined
            ? cell(UNCONFIRMED_TEXT[row.check.unconfirmedReason])
            : "",
      },
    ),
  ].filter((t) => t !== undefined);
  parts.push(...tables);
  const moved = doc.checks.filter(
    (c) =>
      c.statusChanged || c.oldStatus === undefined || c.newStatus === undefined,
  );
  if (moved.length > 0) {
    const lines = [
      `#### Checks that changed (${String(moved.length)})`,
      "",
      "| Check | Old | New |",
      "|---|---|---|",
    ];
    for (const c of moved.slice(0, MARKDOWN_LIMIT)) {
      const side = (status: string | undefined): string =>
        status === undefined ? "not run" : `${icon(status)} ${status}`;
      lines.push(
        `| ${code(c.name)} | ${side(c.oldStatus)} | ${side(c.newStatus)} |`,
      );
    }
    if (moved.length > MARKDOWN_LIMIT) {
      lines.push(
        "",
        `_… ${String(moved.length - MARKDOWN_LIMIT)} more; the JSON output lists all._`,
      );
    }
    parts.push(lines.join("\n"));
  }
  const baselined = doc.checks.reduce(
    (n, c) => n + c.unchanged.filter((f) => f.baselined === true).length,
    0,
  );
  if (doc.totals.unchanged > 0) {
    parts.push(
      `_${plural(doc.totals.unchanged, "unchanged finding")}${baselined > 0 ? ` (${String(baselined)} baselined)` : ""}._`,
    );
  }
  return `${parts.join("\n\n")}\n`;
}
