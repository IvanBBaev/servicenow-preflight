import type { FailOn } from "../config.js";
import { coverageLine } from "../coverage.js";
import { CLASS_TABLE } from "../class-resolver.js";
import { GRANT_CLASSES } from "../checks/update-set-data-records.js";
import type { ReleaseArtifact, ReleaseContent } from "../release-content.js";
import { errorTail } from "../summary.js";
import type { PreflightReport } from "../types.js";
import { escapeCodeSpan, escapeMarkdownCell } from "./markdown.js";
import { isPartial, partialNote } from "./partial.js";

/**
 * `--format release` (N-24): a Markdown summary of what a release contains,
 * for a change advisory board or a Change Request — the gate verdict, the
 * records by class and action, the deletes, the schema changes, the data
 * records, the custom table definitions and the authors of each record.
 *
 * Pure: it renders a {@link ReleaseContent} that `readReleaseContent` read.
 * An incomplete read is said in a warning line before any list, never shown
 * as the whole release. Every piece of instance text (display names, author
 * names, record keys) is escaped like the Markdown reporter's cells, so it can
 * neither break a table nor render a link, an image or a mention.
 */

/** One run as the release reporter renders it. */
export interface ReleaseRun {
  /** The instance name, shown in the heading (registry runs). */
  name?: string;
  /** The gate's report (after policy, baseline and `--fail-on`). */
  report: PreflightReport;
  /**
   * The release content; `undefined` when the run named no update set and no
   * scope (unless {@link ReleaseRun.unread} says why nothing was read).
   */
  release?: ReleaseContent;
  /** Why no release content exists for this run at all (the run stopped). */
  unread?: string;
  /** The `--fail-on` threshold the run's `ok` was decided with. */
  failOn?: FailOn;
}

/** Options for the release reporter. */
export interface ReleaseFormatOptions {
  /** Leading text of each block heading. Defaults to `holdshort`. */
  title?: string;
}

/**
 * Classes whose records change the schema: table definitions, columns
 * (Dictionary), dictionary overrides and indexes.
 */
export const SCHEMA_CLASSES: readonly string[] = [
  CLASS_TABLE,
  "sys_dictionary",
  "sys_dictionary_override",
  "sys_index",
];

/** A custom table name: global (`u_`) or scoped (`x_<vendor>_<app>_`). */
export const CUSTOM_TABLE = /^(?:u|x)_/;

const DEFAULT_TITLE = "holdshort";

function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

function code(value: string): string {
  return `\`${escapeCodeSpan(value)}\``;
}

function cell(value: string): string {
  return value === "" ? "" : escapeMarkdownCell(value);
}

function person(value: string): string {
  return value === "" ? "_unknown_" : escapeMarkdownCell(value);
}

function klass(a: ReleaseArtifact): string {
  return a.table === undefined ? "_unclassified_" : code(a.table);
}

function action(value: string | undefined): string {
  return value === undefined || value === "" ? "_none_" : code(value);
}

function grid(head: readonly string[], rows: readonly string[][]): string {
  return [
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

function section(title: string, body: string): string {
  return `#### ${title}\n\n${body}`;
}

/** The gate verdict line. */
function verdictLine(report: PreflightReport, failOn: FailOn | undefined) {
  const { pass, warn, fail } = report.summary;
  const counts = `${String(pass)} passed, ${plural(warn, "warning")}, ${String(fail)} failed${errorTail(report.summary)}`;
  const threshold =
    failOn === "warn" ? " (`--fail-on warn`: warnings fail the gate)" : "";
  // N-29: a partial run never shows a gate verdict, only how the checks that
  // ran ended, and says why on the next line.
  const note = partialNote(report);
  if (note !== undefined) {
    const ran = report.ok ? "✅ the checks that ran passed" : "❌ failed";
    return `**Partial run, not the gate verdict: ${ran}** — ${counts}${threshold}\n\n> ⚠️ ${escapeMarkdownCell(note)}`;
  }
  return `**Gate verdict: ${report.ok ? "✅ passed" : "❌ failed"}** — ${counts}${threshold}`;
}

/** "update set `<id>` and 2 batched child sets" / "scope `x_app`". */
function subject(release: ReleaseContent): string {
  const head = `${release.source} ${code(release.target)}`;
  const children = (release.sets ?? 1) - 1;
  return children > 0
    ? `${head} and ${plural(children, "batched child set")}`
    : head;
}

/** Records by class, one column per action (update set mode). */
function byClass(release: ReleaseContent): string {
  const scope = release.source === "scope";
  const actions = scope
    ? []
    : [...new Set(release.artifacts.map((a) => a.action ?? ""))].sort(
        (a, b) => actionRank(a) - actionRank(b) || (a < b ? -1 : a > b ? 1 : 0),
      );
  const classes = new Map<string, ReleaseArtifact[]>();
  for (const a of release.artifacts) {
    const key = a.table ?? "";
    classes.set(key, [...(classes.get(key) ?? []), a]);
  }
  const rows = [...classes]
    .sort(([a, x], [b, y]) => {
      if ((a === "") !== (b === "")) return a === "" ? 1 : -1;
      return y.length - x.length || (a < b ? -1 : a > b ? 1 : 0);
    })
    .map(([, items]) => {
      const first = items[0] as ReleaseArtifact;
      const counts = actions.map((act) =>
        String(items.filter((i) => (i.action ?? "") === act).length),
      );
      return [klass(first), ...counts, String(items.length)];
    });
  const head = ["Class", ...actions.map(action), scope ? "Files" : "Total"];
  return grid(head, rows);
}

function actionRank(value: string): number {
  if (value === "INSERT_OR_UPDATE") return 0;
  if (value === "DELETE") return 1;
  if (value === "") return 3;
  return 2;
}

/** Key, display name, and (update set mode) the action, per record. */
function recordRows(
  items: readonly ReleaseArtifact[],
  scope: boolean,
  extra: (a: ReleaseArtifact) => string[] = () => [],
): string[][] {
  return items.map((a) => [
    klass(a),
    code(a.name),
    cell(a.label),
    ...(scope ? [] : [action(a.action)]),
    ...extra(a),
  ]);
}

function recordHead(scope: boolean, extra: readonly string[] = []): string[] {
  return ["Class", "Record", "Name", ...(scope ? [] : ["Action"]), ...extra];
}

function deletes(release: ReleaseContent): string {
  if (release.source === "scope") {
    return "Not visible in scope mode: a scope lists the application files that exist, so a deleted file is not in it.";
  }
  const items = release.artifacts.filter((a) => a.action === "DELETE");
  if (items.length === 0) return "None.";
  return grid(
    ["Class", "Record", "Name", "Deleted by"],
    items.map((a) => [
      klass(a),
      code(a.name),
      cell(a.label),
      person(a.updatedBy),
    ]),
  );
}

function schema(release: ReleaseContent): string {
  const scope = release.source === "scope";
  const items = release.artifacts.filter(
    (a) => a.table !== undefined && SCHEMA_CLASSES.includes(a.table),
  );
  if (items.length === 0) {
    return "None: no table definition, Dictionary, dictionary override or index record.";
  }
  return grid(recordHead(scope), recordRows(items, scope));
}

function dataRecords(release: ReleaseContent): string {
  const scope = release.source === "scope";
  if (scope) {
    return "None in scope mode: a scope lists application files (`sys_metadata` records) only.";
  }
  const data = release.artifacts.filter((a) => a.metadata === false);
  const untraced = release.artifacts.filter(
    (a) => a.table !== undefined && a.metadata === undefined,
  );
  const unclassified = release.artifacts.filter((a) => a.table === undefined);
  const parts: string[] = [];
  if (data.length === 0) {
    parts.push("No record of a class outside `sys_metadata`.");
  } else {
    parts.push(
      `${plural(data.length, "record")} of a class outside \`sys_metadata\` (copied onto the target by sys_id):`,
      grid(
        recordHead(false, ["Grants access"]),
        recordRows(data, false, (a) => [
          a.table !== undefined && GRANT_CLASSES.includes(a.table)
            ? a.action === "DELETE"
              ? "revokes"
              : "**yes**"
            : "",
        ]),
      ),
    );
  }
  if (untraced.length > 0) {
    parts.push(
      `${plural(untraced.length, "record")} of a class whose \`super_class\` chain could not be traced to \`sys_metadata\`, so ${untraced.length === 1 ? "it" : "they"} may be data: ${[
        ...new Set(untraced.map((a) => code(a.table ?? ""))),
      ].join(", ")}.`,
    );
  }
  if (unclassified.length > 0) {
    parts.push(
      `${plural(unclassified.length, "record")} could not be classified (no \`sys_db_object\` table matches the name), so ${unclassified.length === 1 ? "it" : "they"} may be data.`,
    );
  }
  return parts.join("\n\n");
}

function customTables(release: ReleaseContent): string {
  const scope = release.source === "scope";
  const defs = release.artifacts.filter((a) => a.table === CLASS_TABLE);
  if (defs.length === 0) {
    return "None: the release carries no table definition (`sys_db_object` record).";
  }
  const custom = defs.filter(
    (a) => a.definesTable !== undefined && CUSTOM_TABLE.test(a.definesTable),
  );
  const other = defs.filter(
    (a) => a.definesTable !== undefined && !CUSTOM_TABLE.test(a.definesTable),
  );
  const unresolved = defs.filter((a) => a.definesTable === undefined);
  const parts: string[] = [];
  if (custom.length > 0) {
    parts.push(
      `${plural(custom.length, "custom table")} (\`u_\` / \`x_\` prefix) ${custom.length === 1 ? "has its" : "have their"} table definition in this release:`,
      grid(
        ["Table", "Name", ...(scope ? [] : ["Action"])],
        custom.map((a) => [
          code(a.definesTable ?? ""),
          cell(a.label),
          ...(scope ? [] : [action(a.action)]),
        ]),
      ),
    );
  } else {
    parts.push("No custom (`u_` / `x_`) table definition.");
  }
  parts.push(
    "A table definition travels both when a table is created and when it is changed, so this does not tell which tables are new on the target.",
  );
  if (other.length > 0) {
    parts.push(
      `${plural(other.length, "other table definition")} (not \`u_\` / \`x_\`): ${other
        .map((a) => code(a.definesTable ?? ""))
        .join(", ")}.`,
    );
  }
  if (unresolved.length > 0) {
    parts.push(
      `${plural(unresolved.length, "table definition")} could not be resolved to a table name (the \`sys_db_object\` row is gone or not readable), so ${unresolved.length === 1 ? "it" : "they"} may define a custom table: ${unresolved
        .map((a) => code(a.name))
        .join(", ")}.`,
    );
  }
  return parts.join("\n\n");
}

function authors(release: ReleaseContent): string {
  const tally = new Map<string, { created: number; updated: number }>();
  const bump = (who: string, field: "created" | "updated"): void => {
    const entry = tally.get(who) ?? { created: 0, updated: 0 };
    entry[field] += 1;
    tally.set(who, entry);
  };
  for (const a of release.artifacts) {
    bump(a.createdBy, "created");
    bump(a.updatedBy, "updated");
  }
  const rows = [...tally]
    .sort(([a, x], [b, y]) => {
      if ((a === "") !== (b === "")) return a === "" ? 1 : -1;
      return (
        y.created + y.updated - (x.created + x.updated) ||
        (a < b ? -1 : a > b ? 1 : 0)
      );
    })
    .map(([who, n]) => [person(who), String(n.created), String(n.updated)]);
  return `Who created and who last updated each record (\`sys_created_by\` / \`sys_updated_by\`${
    release.source === "update set" ? " of its customer update" : ""
  }), for a separation-of-duties review:\n\n${grid(["Author", "Created", "Last updated"], rows)}`;
}

function everyRecord(release: ReleaseContent): string {
  const scope = release.source === "scope";
  const table = grid(
    recordHead(scope, ["Created by", "Updated by"]),
    recordRows(release.artifacts, scope, (a) => [
      person(a.createdBy),
      person(a.updatedBy),
    ]),
  );
  return `<details><summary>${plural(release.artifacts.length, "record")}</summary>\n\n${table}\n\n</details>`;
}

/** The content part of a block: status line, then the sections. */
function content(run: ReleaseRun): string[] {
  const release = run.release;
  if (!release) {
    return [
      run.unread !== undefined
        ? `⚠️ **Release content not available: ${escapeMarkdownCell(run.unread)}.**`
        : "_No release to describe: the run named no update set (`--update-set`) and no scope (`--scope`)._",
    ];
  }
  const what = subject(release);
  const total = release.artifacts.length;
  const parts: string[] = [];
  if (!release.complete && total === 0) {
    parts.push(
      `⚠️ **Release content not available for ${what}: ${escapeMarkdownCell(release.note ?? "the release read was incomplete")}. No record is listed, which does not mean the release is empty.**`,
    );
    return parts;
  }
  if (!release.complete) {
    parts.push(
      `⚠️ **Incomplete: ${escapeMarkdownCell(release.note ?? "the release read was incomplete")}. The lists below hold only the ${plural(total, "record")} that could be read, not the whole release.**`,
    );
  }
  if (total === 0) {
    parts.push(`The release (${what}) carries no records.`);
    return parts;
  }
  const deleted = release.artifacts.filter((a) => a.action === "DELETE").length;
  const counts =
    release.source === "scope"
      ? plural(total, "application file")
      : `${plural(total, "record")}, ${plural(deleted, "delete")}`;
  parts.push(
    `**Release:** ${what} — ${counts}${release.complete ? "" : " (of those read)"}.`,
    section("Artifacts by class and action", byClass(release)),
    section("Deletes", deletes(release)),
    section("Schema changes", schema(release)),
    section("Data records", dataRecords(release)),
    section("Custom tables", customTables(release)),
    section("Authors", authors(release)),
    section("Authors per artifact", everyRecord(release)),
  );
  return parts;
}

/** Render one run as a Markdown block (no trailing newline). */
function block(run: ReleaseRun, opts: ReleaseFormatOptions | undefined) {
  const title = escapeMarkdownCell(opts?.title ?? DEFAULT_TITLE);
  const target = escapeMarkdownCell(run.name ?? "preflight");
  const parts = [
    `### ${title} release content — ${target}`,
    verdictLine(run.report, run.failOn),
  ];
  const covered = coverageLine(run.report.coverage);
  if (covered) {
    parts.push(
      run.report.coverage?.complete
        ? escapeMarkdownCell(covered)
        : `⚠️ ${escapeMarkdownCell(covered)}`,
    );
  }
  parts.push(...content(run));
  return parts.join("\n\n");
}

/**
 * Format one run's release content as GitHub-flavoured Markdown: the gate
 * verdict, the coverage line, then the sections. The verdict is the report's
 * own `ok`; this format never changes it.
 */
export function formatRelease(
  run: ReleaseRun,
  opts?: ReleaseFormatOptions,
): string {
  return `${block(run, opts)}\n`;
}

/**
 * Format several instances' release content as one Markdown document: a
 * one-line roll-up of the verdicts (`**dev** ✅ · **test** ❌`), then one
 * block per instance.
 */
export function formatReleaseAll(
  runs: readonly (ReleaseRun & { name: string })[],
  opts?: ReleaseFormatOptions,
): string {
  const rollup = runs
    .map(
      (r) =>
        `**${escapeMarkdownCell(r.name)}** ${r.report.ok ? "✅" : "❌"}${isPartial(r.report) ? " (partial)" : ""}`,
    )
    .join(" · ");
  return `${[rollup, ...runs.map((r) => block(r, opts))].join("\n\n")}\n`;
}
