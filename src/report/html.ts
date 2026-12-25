/**
 * The HTML report: one self-contained file a release manager, an auditor or a
 * change advisory board opens in a browser or attaches to a change request.
 *
 * The document has inline CSS only: no script, no external resource and no
 * link. Every string of a report can come from the instance or from a check,
 * so all markup is built with the {@link h} template tag, which strips
 * control characters from and escapes every interpolated value. Report text
 * is emitted as element text only: never into an attribute, a `style`, a URL
 * or a comment. `class` values come from fixed tables in this file.
 */
import type { FailOn } from "../config.js";
import { coverageLine } from "../coverage.js";
import {
  controlStates,
  type ControlMapping,
  type MappedCheckStatus,
} from "../controls.js";
import { sanitizeText } from "../text.js";
import type {
  Check,
  CheckResult,
  CheckStatus,
  Finding,
  GateCoverage,
  PreflightReport,
  ReleaseSeal,
} from "../types.js";
import { reportUrl } from "./json.js";
import { isPartial, partialNote } from "./partial.js";
import {
  messageOf,
  renderedStatus,
  statusOf,
  type ReportFormatOptions,
} from "./verdict.js";

/** Options for the HTML reporter. */
export interface HtmlOptions extends ReportFormatOptions {
  /** Leading text of the heading and the `<title>`. Defaults to `holdshort`. */
  title?: string;
  /** The instance's registry name (`dev`…), shown in the heading. */
  instance?: string;
  /**
   * The instance URL. Only its origin is shown, as text: the report never
   * links to it.
   */
  url?: string;
  /** The tool version, shown under "Run". */
  version?: string;
  /**
   * When the report was generated, shown as given. The reporter reads no
   * clock: without this option the document carries no time.
   */
  generatedAt?: string;
  /**
   * The checks that produced the report. When given, a fail or warn row whose
   * check (matched by name) has `meta.remediation` shows it as `Fix: …`.
   */
  checks?: readonly Check[];
  /**
   * A control mapping (`parseControlMapping`). When given, a control table
   * follows the check results, with the statuses the markdown report shows.
   */
  controls?: ControlMapping;
}

/** One instance's run in {@link formatHtmlAll}. */
export interface HtmlRun {
  /** The instance's registry name. */
  name: string;
  report: PreflightReport;
  /** The instance URL; only its origin is shown. */
  url?: string;
  /** This instance's `--fail-on` threshold; overrides `opts.failOn`. */
  failOn?: FailOn;
}

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escape `value` for HTML text and for a quoted attribute value: `&`, `<`,
 * `>`, `"` and `'` become entities. Nothing else is changed.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

/** Markup that is already safe to emit; only {@link h} and `raw` make one. */
class Markup {
  constructor(readonly html: string) {}
}

type Part = Markup | readonly Markup[] | string | number | undefined;

/** A report value as text; a hand-built report may hold anything. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

/**
 * Build markup: the literal parts are emitted as written, every interpolated
 * string or number is neutralised (`sanitizeText`: control, escape and bidi
 * characters removed, line breaks turned into spaces) and escaped, and nested
 * {@link Markup} is emitted as it is.
 */
function h(strings: TemplateStringsArray, ...values: Part[]): Markup {
  let out = strings[0] ?? "";
  values.forEach((value, i) => {
    if (value instanceof Markup) out += value.html;
    else if (Array.isArray(value)) {
      for (const part of value as readonly Markup[]) out += part.html;
    } else if (value !== undefined) {
      out += escapeHtml(sanitizeText(textOf(value)));
    }
    out += strings[i + 1] ?? "";
  });
  return new Markup(out);
}

const EMPTY = new Markup("");

const DEFAULT_TITLE = "holdshort";

/**
 * The only script-free policy the page needs: nothing may load, inline
 * styles apply, and no `<base>` or form can redirect anything.
 */
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** A fixed stylesheet; no report value is ever written into it. */
const CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--mute:#555;--line:#c4c4c4;--soft:#f3f4f6;--pass:#0b6b2b;--warn:#8a5300;--fail:#a4161a;--error:#7a1fa2;--skip:#44546a}
@media (prefers-color-scheme:dark){:root{--bg:#16181c;--fg:#e8e8e8;--mute:#b4b4b4;--line:#4a4f57;--soft:#23262c;--pass:#6fdc8c;--warn:#ffc35c;--fail:#ff8a8a;--error:#dba6ff;--skip:#a9bdd6}}
*{box-sizing:border-box}
body{margin:0 auto;padding:1.5rem;max-width:72rem;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.25;margin:1.5rem 0 .5rem}
h1{font-size:1.5rem;margin-top:0}
h2{font-size:1.2rem}
h3{font-size:1rem}
code{font-family:ui-monospace,monospace;font-size:.9em}
table{border-collapse:collapse;width:100%;margin:.5rem 0}
th,td{border:1px solid var(--line);padding:.35rem .6rem;text-align:left;vertical-align:top}
th{background:var(--soft)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.2rem 1rem;margin:.5rem 0}
dt{color:var(--mute)}
dd{margin:0}
.banner{border:2px solid var(--c);border-left-width:.75rem;background:var(--soft);padding:1rem;margin:0 0 1rem}
.verdict{font-size:1.4rem;font-weight:700;color:var(--c);margin:0}
.badge{display:inline-block;border:1px solid var(--c);color:var(--c);font-weight:700;padding:0 .4rem;white-space:nowrap}
.counts{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;list-style:none;padding:0;margin:.5rem 0}
.counts b{font-size:1.25rem}
.note,.fix{color:var(--mute);margin:.25rem 0}
.run{border-top:2px solid var(--line);margin-top:2rem;padding-top:1rem}
.sub>td{background:var(--soft)}
summary{cursor:pointer;font-weight:600}
.s-pass{--c:var(--pass)}.s-warn{--c:var(--warn)}.s-fail{--c:var(--fail)}.s-error{--c:var(--error)}.s-skip{--c:var(--skip)}
@media print{:root{--bg:#fff;--fg:#000;--mute:#333;--line:#666;--soft:transparent;--pass:#000;--warn:#000;--fail:#000;--error:#000;--skip:#000}
body{padding:0;max-width:none;font-size:11pt}
.banner,th,.sub>td{background:none}
details::details-content{content-visibility:visible;display:block}
summary{list-style:none}
tr{break-inside:avoid}}`;

/** What a row, a finding or a control is shown as; also its CSS class. */
type Tone = CheckStatus | "skip";

const TONE_CLASS: Readonly<Record<Tone, string>> = {
  pass: "s-pass",
  warn: "s-warn",
  fail: "s-fail",
  error: "s-error",
  skip: "s-skip",
};

/** A text mark next to every label, so no status is told by colour alone. */
const TONE_MARK: Readonly<Record<Tone, string>> = {
  pass: "✓",
  warn: "!",
  fail: "✗",
  error: "✗",
  skip: "–",
};

const STATUS_LABEL: Readonly<Record<CheckStatus, string>> = {
  pass: "Pass",
  warn: "Warning",
  fail: "Fail",
  error: "Error",
};

/** Fixed markup for a tone's class attribute. */
function cls(tone: Tone, extra = ""): Markup {
  return new Markup(` class="${extra}${extra ? " " : ""}${TONE_CLASS[tone]}"`);
}

function badge(tone: Tone, label: string): Markup {
  return h`<span${cls(tone, "badge")}>${TONE_MARK[tone]} ${label}</span>`;
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? "" : "s"}`;
}

/** A count from a report; anything that is not a count reads as 0. */
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

/** The verdict of one report, as the banner states it. */
interface VerdictView {
  tone: Tone;
  label: string;
}

/**
 * `report.ok` is the gate decision (after policy, baseline and `--fail-on`),
 * as in the markdown and pretty reports. A partial run (N-29) is never shown
 * as passed: its `ok` covers only the checks that ran.
 */
function verdictOf(report: PreflightReport): VerdictView {
  const partial = isPartial(report);
  if (report.ok !== true) {
    return { tone: "fail", label: partial ? "Failed (partial run)" : "Failed" };
  }
  return partial
    ? { tone: "warn", label: "Partial run" }
    : { tone: "pass", label: "Passed" };
}

/** The host of `url`, or `undefined` when it does not parse. */
function hostOf(url: string | undefined): string | undefined {
  const origin = reportUrl(url);
  if (origin === undefined) return undefined;
  try {
    return new URL(origin).host || undefined;
  } catch {
    return undefined;
  }
}

/** Sort rank: fail (and unknown), then error, then warn, then pass. */
function rank(status: CheckStatus): number {
  if (status === "fail") return 0;
  if (status === "error") return 1;
  if (status === "warn") return 2;
  return 3;
}

/** The status cell of a result row. */
function rowBadge(result: CheckResult, status: CheckStatus): Markup {
  const unexamined = (result as { examined?: unknown }).examined === false;
  if (status === "pass") {
    // A row that examined nothing is no evidence: never a plain pass.
    return unexamined ? badge("skip", "Not examined") : badge("pass", "Pass");
  }
  const gated = status === "fail" && result.status === "warn";
  const label = gated ? "Fail (warning, --fail-on warn)" : STATUS_LABEL[status];
  return badge(status, unexamined ? `${label}, not examined` : label);
}

/**
 * The record a finding names: its name with its sys_id, either alone when
 * the other is missing, else its logical id.
 */
function recordOf(finding: Finding): string {
  const loc = finding.location;
  const name = textOf(loc?.recordName);
  const sysId = textOf(loc?.sysId);
  if (name !== "" && sysId !== "" && name !== sysId) {
    return `${name} (${sysId})`;
  }
  return name || sysId || textOf(loc?.logicalId);
}

function findingsBlock(
  result: CheckResult,
  status: CheckStatus,
  opts: ReportFormatOptions | undefined,
): Markup {
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const truncated = count(result.findingsTruncated);
  if (findings.length === 0 && truncated === 0) return EMPTY;
  const baselineRow = result.kind === "baseline";
  const rows = findings.map((finding) => {
    const own = statusOf(finding.status ?? result.status, baselineRow, opts);
    const state =
      finding.baselined === true
        ? badge("skip", "Accepted (baseline)")
        : badge(own, STATUS_LABEL[own]);
    const loc = finding.location;
    const line = typeof loc?.line === "number" ? String(loc.line) : "";
    return h`<tr><td>${state}</td><td><code>${textOf(finding.kind)}</code></td><td>${messageOf(finding)}</td><td>${textOf(loc?.table)}</td><td>${recordOf(finding)}</td><td>${textOf(loc?.field)}</td><td>${line}</td></tr>
`;
  });
  const more =
    truncated > 0
      ? h`<p class="note">! ${plural(truncated, "more finding")} not listed: the report keeps the first findings of a check and counts the rest.</p>
`
      : EMPTY;
  const table =
    rows.length > 0
      ? h`<table>
<thead><tr><th scope="col">Status</th><th scope="col">Kind</th><th scope="col">Message</th><th scope="col">Table</th><th scope="col">Record</th><th scope="col">Field</th><th scope="col">Line</th></tr></thead>
<tbody>
${rows}</tbody>
</table>
`
      : EMPTY;
  const total = findings.length + truncated;
  const open = status === "pass" ? EMPTY : new Markup(" open");
  return h`<tr class="sub"><td colspan="3"><details${open}><summary>${plural(total, "finding")} of ${textOf(result.name)}</summary>
${table}${more}</details></td></tr>
`;
}

/** Remediation text by check name; only checks that carry one are included. */
function remediationIndex(
  checks: readonly Check[] | undefined,
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const check of checks ?? []) {
    const fix = check.meta?.remediation;
    if (fix) index.set(check.name, fix);
  }
  return index;
}

function checksSection(
  report: PreflightReport,
  opts: HtmlOptions | undefined,
): Markup {
  const results = Array.isArray(report.results) ? report.results : [];
  if (results.length === 0) {
    return h`<h2>Checks</h2>
<p>No checks ran.</p>
`;
  }
  const fixes = remediationIndex(opts?.checks);
  // Stable sort: failures lead, run order is kept within each status group.
  const sorted = results
    .map((r, i) => ({ r, i, status: renderedStatus(r, opts) }))
    .sort((a, b) => rank(a.status) - rank(b.status) || a.i - b.i);
  const rows = sorted.map(({ r, status }) => {
    // A read that failed found nothing, so a finding's remediation does not apply.
    const fix =
      r.status === "pass" || r.status === "error"
        ? undefined
        : fixes.get(r.name);
    const hint = fix === undefined ? EMPTY : h`<p class="fix">Fix: ${fix}</p>`;
    return h`<tr><td>${rowBadge(r, status)}</td><td><code>${textOf(r.name)}</code></td><td>${messageOf(r)}${hint}</td></tr>
${findingsBlock(r, status, opts)}`;
  });
  return h`<h2>Checks</h2>
<table>
<thead><tr><th scope="col">Status</th><th scope="col">Check</th><th scope="col">Result</th></tr></thead>
<tbody>
${rows}</tbody>
</table>
`;
}

/** The word a control's status reads as (the markdown report's wording). */
const CONTROL_WORD: Readonly<Record<MappedCheckStatus, string>> = {
  pass: "passed",
  warn: "warning",
  fail: "failed",
  error: "error",
  "not run": "not run",
};

function controlBadge(status: MappedCheckStatus): Markup {
  return badge(status === "not run" ? "skip" : status, CONTROL_WORD[status]);
}

/**
 * The control table (N-27), from the same `controlStates` the markdown
 * report uses: a summary line that counts only fully passed controls as
 * passed, then one row per control in file order.
 */
function controlsSection(
  report: PreflightReport,
  mapping: ControlMapping | undefined,
): Markup {
  if (!mapping || mapping.length === 0) return EMPTY;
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
  const rows = states.map((s) => {
    const checks = s.checks.map(
      (c) => h`<div>${controlBadge(c.status)} <code>${c.name}</code></div>`,
    );
    return h`<tr><td>${sanitizeText(s.name, 200)}</td><td>${controlBadge(s.status)}</td><td>${checks}</td></tr>
`;
  });
  return h`<h2>Controls</h2>
<p><strong>${passed === states.length ? "" : "! "}${line}</strong></p>
<table>
<thead><tr><th scope="col">Control</th><th scope="col">Status</th><th scope="col">Checks</th></tr></thead>
<tbody>
${rows}</tbody>
</table>
`;
}

/**
 * The gate coverage section (N-22): the one-line summary, marked when the
 * read was incomplete, and every record type in a folded table.
 */
function coverageSection(c: GateCoverage | undefined): Markup {
  const line = coverageLine(c);
  if (!c || !line) return EMPTY;
  const head = h`<h2>Coverage</h2>
<p><strong>${c.complete ? "" : "! "}${line}</strong></p>
`;
  const types = Array.isArray(c.types) ? c.types : [];
  if (types.length === 0) return head;
  const rows = types.map(
    (
      t,
    ) => h`<tr><td><code>${textOf(t.table)}</code></td><td>${count(t.records)}</td><td>${t.examined ? "yes" : "no"}</td></tr>
`,
  );
  const unclassified =
    count(c.unclassified) > 0
      ? h`<tr><td>unclassified</td><td>${count(c.unclassified)}</td><td>no</td></tr>
`
      : EMPTY;
  return h`${head}<details><summary>${plural(types.length, "record type")}</summary>
<table>
<thead><tr><th scope="col">Record type</th><th scope="col">Records</th><th scope="col">Examined</th></tr></thead>
<tbody>
${rows}${unclassified}</tbody>
</table>
</details>
`;
}

/** "update set <sys_id>" or "scope <name>": what the run sealed. */
function sealTarget(seal: ReleaseSeal): string {
  return `${textOf(seal.source)} ${textOf(seal.target)}`.trim();
}

/** The release seal (N-23) as the report carries it. */
function sealSection(seal: ReleaseSeal | undefined): Markup {
  if (!seal || typeof seal !== "object") return EMPTY;
  const records =
    plural(count(seal.records), "record") +
    (seal.sets === undefined
      ? ""
      : ` in ${plural(count(seal.sets), "update set")}`);
  const digest =
    seal.complete === true && textOf(seal.digest) !== ""
      ? h`<dt>Digest</dt><dd><code>${textOf(seal.digest)}</code></dd>
`
      : h`<dt>Digest</dt><dd>! Not sealed: ${textOf(seal.note) || "the release could not be read in full"}.</dd>
`;
  return h`<h2>Release seal</h2>
<dl>
<dt>Sealed</dt><dd>${sealTarget(seal)}</dd>
<dt>Algorithm</dt><dd>${textOf(seal.algorithm)}</dd>
${digest}<dt>Records</dt><dd>${records}</dd>
</dl>
`;
}

/** Who and what the run was: only what the caller and the report carry. */
function identitySection(
  report: PreflightReport,
  opts: HtmlOptions | undefined,
  shared: boolean,
): Markup {
  const rows: Markup[] = [];
  const add = (name: string, value: string | undefined): void => {
    if (value !== undefined && value !== "") {
      rows.push(h`<dt>${name}</dt><dd>${value}</dd>
`);
    }
  };
  add("Instance", opts?.instance);
  add("Instance URL", reportUrl(opts?.url));
  if (report.seal && typeof report.seal === "object") {
    add("Release", sealTarget(report.seal));
  }
  if (opts?.failOn === "warn") add("Fails on", "warnings (--fail-on warn)");
  if (!shared) {
    add("Tool", toolOf(opts));
    add("Generated", opts?.generatedAt);
  }
  if (rows.length === 0) return EMPTY;
  return h`<h2>Run</h2>
<dl>
${rows}</dl>
`;
}

function toolOf(opts: HtmlOptions | undefined): string | undefined {
  return opts?.version === undefined ? undefined : `holdshort ${opts.version}`;
}

function summarySection(report: PreflightReport): Markup {
  const s = (report.summary ?? {}) as Partial<Record<CheckStatus, unknown>>;
  const item = (n: unknown, word: string): Markup =>
    h`<li><b>${count(n)}</b> ${word}</li>`;
  return h`<h2>Summary</h2>
<ul class="counts">${item(s.pass, "passed")}${item(s.warn, "warnings")}${item(s.fail, "failed")}${item(s.error, "errors")}</ul>
`;
}

/** The verdict banner of one report; `tag` and `heading` are fixed names. */
function banner(
  tag: "header" | "div",
  heading: "h1" | "h2",
  title: string,
  report: PreflightReport,
): Markup {
  const verdict = verdictOf(report);
  const note = partialNote(report);
  const open = new Markup(`<${tag}`);
  const close = new Markup(`</${tag}>`);
  const hOpen = new Markup(`<${heading}>`);
  const hClose = new Markup(`</${heading}>`);
  return h`${open}${cls(verdict.tone, "banner")}>
${hOpen}${title}${hClose}
<p class="verdict">${TONE_MARK[verdict.tone]} ${verdict.label}</p>
${
  note === undefined
    ? EMPTY
    : h`<p>! ${note}</p>
`
}${close}
`;
}

/** Everything below the banner of one report. */
function body(
  report: PreflightReport,
  opts: HtmlOptions | undefined,
  shared: boolean,
): Markup {
  return h`${summarySection(report)}${identitySection(report, opts, shared)}${checksSection(report, opts)}${controlsSection(report, opts?.controls)}${coverageSection(report.coverage)}${sealSection(report.seal)}`;
}

function page(title: string, content: Markup): string {
  return h`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${new Markup(CSP)}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
${new Markup(CSS)}
</style>
</head>
<body>
${content}</body>
</html>
`.html;
}

/**
 * Format a report as one self-contained HTML document: the verdict banner,
 * the summary counts, the run's identity, the checks (fail, error, warn,
 * pass) with their findings in `<details>`, then the control table
 * (`opts.controls`), the coverage summary and the release seal when the
 * report carries them. The document has no script, loads nothing and links
 * nowhere; report text is escaped ({@link escapeHtml}) after control
 * characters are stripped. Output depends only on the arguments.
 */
export function formatHtml(
  report: PreflightReport,
  opts?: HtmlOptions,
): string {
  const title = opts?.title ?? DEFAULT_TITLE;
  const target = opts?.instance ?? hostOf(opts?.url) ?? "preflight";
  const host = hostOf(opts?.url) ?? opts?.instance ?? "preflight";
  const verdict = verdictOf(report);
  return page(
    `${title} — ${host} — ${verdict.label}`,
    h`${banner("header", "h1", `${title} — ${target}`, report)}<main>
${body(report, opts, false)}</main>
`,
  );
}

/**
 * Format several instance reports as one HTML document: an overall verdict
 * with one line per instance, then a section per instance as
 * {@link formatHtml} renders it. `opts.instance` and `opts.url` are ignored;
 * each run names its own.
 */
export function formatHtmlAll(
  runs: readonly HtmlRun[],
  opts?: HtmlOptions,
): string {
  const title = opts?.title ?? DEFAULT_TITLE;
  const overall: PreflightReport = {
    ok: runs.every((r) => r.report.ok === true),
    results: [],
    summary: { pass: 0, warn: 0, fail: 0, error: 0 },
    ...(runs.some((r) => isPartial(r.report)) ? { partial: true } : {}),
  };
  const verdict = verdictOf(overall);
  const heading = `${title} — ${plural(runs.length, "instance")}`;
  const rollup = runs.map((r) => {
    const v = verdictOf(r.report);
    return h`<li><strong>${r.name}</strong> ${badge(v.tone, v.label)}</li>
`;
  });
  const shared: [string, string | undefined][] = [
    ["Tool", toolOf(opts)],
    ["Generated", opts?.generatedAt],
  ];
  const identity = shared
    .filter(([, value]) => value !== undefined && value !== "")
    .map(
      ([name, value]) => h`<dt>${name}</dt><dd>${value}</dd>
`,
    );
  const sections = runs.map((r) => {
    const own: HtmlOptions = {
      ...opts,
      instance: r.name,
      ...(r.failOn !== undefined ? { failOn: r.failOn } : {}),
    };
    if (r.url === undefined) delete own.url;
    else own.url = r.url;
    return h`<section class="run">
${banner("div", "h2", `${title} — ${r.name}`, r.report)}${body(r.report, own, true)}</section>
`;
  });
  return page(
    `${heading} — ${verdict.label}`,
    h`<header${cls(verdict.tone, "banner")}>
<h1>${heading}</h1>
<p class="verdict">${TONE_MARK[verdict.tone]} ${verdict.label}</p>
<ul>
${rollup}</ul>
</header>
<main>
${
  identity.length > 0
    ? h`<dl>
${identity}</dl>
`
    : EMPTY
}${sections}</main>
`,
  );
}

/**
 * Add a note (the replay notice) to an HTML report, as a paragraph right
 * after the document's banner. The note is neutralised and escaped like any
 * other text.
 */
export function withHtmlNote(doc: string, note: string): string {
  const para = h`<p class="note">${note}</p>
`.html;
  return doc.replace("</header>\n", () => `</header>\n${para}`);
}
