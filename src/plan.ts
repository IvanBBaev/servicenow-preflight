/**
 * `run --plan` (N-29): what a run would do, worked out from the check
 * registry and the resolved configuration alone. Pure and offline: nothing
 * here can reach an instance, and the plan says plainly what cannot be known
 * without one (access, verdicts, the request count) instead of guessing.
 *
 * A check in the plan **runs** (it reads its tables), **skips** (it runs but
 * reads nothing and returns its skip row, because a run input it needs is not
 * set) or is **not selected** (`--only` / `--skip`, the config's `select`, or
 * a severity policy of `off`). Its tables are `readTablesOf` (as the doctor's
 * access probe and the least-privilege recipe use them), and the roles are
 * the out-of-box roles observed with a read ACL on each table
 * (`ROLE_HINTS`): a hint, not a contract.
 */
import { CICD_ROLE, ROLE_HINTS } from "./access-roles.js";
import { resolveSuiteIds } from "./checks/atf-run.js";
import { readTablesOf } from "./doctor.js";
import type { Check, CheckSeverity, PreflightContext } from "./types.js";

/** What the run would do with one check. */
export type PlanState = "runs" | "skips" | "not selected";

/** One check in the plan. */
export interface PlannedCheck {
  name: string;
  state: PlanState;
  /** Why it skips or is not selected, or what it needs (and that it is set). */
  reason: string;
  severity?: CheckSeverity;
  /** The tables it reads when it runs (`readTablesOf`); empty unless it runs. */
  tables: string[];
  /** Roles it needs on top of its table reads (`atf-run`: the CI/CD API). */
  roles: string[];
}

/** One table the run would read, with its readers and the observed roles. */
export interface PlannedTable {
  table: string;
  /** The checks that read it, or `holdshort` for the run's own reads. */
  readers: string[];
  /** `true` when every reader lists it in `meta.optionalTables`. */
  optional: boolean;
  /**
   * Out-of-box roles observed with a read ACL on it (`ROLE_HINTS`). Empty
   * means none table-specific: the `*` ACLs decide (in practice `admin`).
   */
  roles: string[];
}

/** The plan of one instance's run. */
export interface RunPlan {
  /** The registry instance name, when the run names one. */
  instance?: string;
  /** Whether an instance URL resolved (the URL itself is never shown). */
  instanceConfigured: boolean;
  /** Whether credentials resolved (they are never shown). */
  credentials: boolean;
  scope?: string;
  updateSet?: string;
  /**
   * The config files the run reads, in the order they apply: the bases named
   * by `extends` first, the config file itself last. Empty with no config
   * file; absent when the caller did not say.
   */
  configFiles?: string[];
  /** The `--max-requests` budget, when given. */
  maxRequests?: number;
  checks: PlannedCheck[];
  /** The tables the running checks and the run itself read. */
  tables: PlannedTable[];
  /** The tables the run reads itself (the release seal and coverage). */
  runReads: string[];
  /** What cannot be known without contacting the instance. */
  unknown: string[];
}

/** Where a run's `only` and `skip` lists came from, for the reasons. */
export interface SelectionSource {
  only?: string;
  skip?: string;
}

/** The inputs of {@link planRun}: what `run` resolved, before any request. */
export interface PlanInput {
  /** The suite the run would run (the default checks). */
  checks: readonly Check[];
  ctx: Pick<
    PreflightContext,
    | "instanceUrl"
    | "auth"
    | "tls"
    | "scope"
    | "updateSetId"
    | "instance"
    | "manifest"
    | "options"
    | "checkOptions"
  >;
  /** The config files the run reads, bases first (see {@link RunPlan}). */
  configFiles?: readonly string[];
  /** The run's selection (`only` / `skip`, the policy's `off` checks included). */
  select: { only?: readonly string[]; skip?: readonly string[] };
  /** The checks a severity policy of `off` deselects. */
  offByPolicy: readonly string[];
  /** Labels for the reasons, e.g. `--only` or `select.only in the config file`. */
  source: SelectionSource;
  /** `--changed-since`, when given: the selection then narrows at run time. */
  changedSince?: Date;
  maxRequests?: number;
}

/** The run inputs a `meta.requires` token names, as the plan words them. */
const INPUT_LABEL: Readonly<Record<string, string>> = {
  scope: "a scope",
  updateSetId: "an update set",
  atfSuites:
    "ATF suites (options.atfSuites or atfSuiteId, or a synced manifest)",
  requiredApps: "options.requiredApps",
  languages: "options.languages",
  certificateExpiry: "options.certificateExpiry",
  sourceControl: "options.sourceControl.branch",
};

/** The check's options as it would see them (`checkOptions` over `options`). */
function optionsOf(input: PlanInput, name: string): Record<string, unknown> {
  const own = input.ctx.checkOptions;
  const base = input.ctx.options ?? {};
  return own && Object.hasOwn(own, name) ? { ...base, ...own[name] } : base;
}

function nonEmpty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Whether the run input `token` is set for `check`: `true` / `false`, or
 * `undefined` for a token this plan does not know (it is then reported as
 * not known offline, never assumed).
 */
function inputSet(
  input: PlanInput,
  check: Check,
  token: string,
): boolean | undefined {
  const options = optionsOf(input, check.name);
  switch (token) {
    case "scope":
      return nonEmpty(input.ctx.scope);
    case "updateSetId":
      return nonEmpty(input.ctx.updateSetId);
    case "atfSuites":
      return (
        resolveSuiteIds({
          options,
          ...(input.ctx.manifest ? { manifest: input.ctx.manifest } : {}),
        } as PreflightContext).length > 0
      );
    case "requiredApps":
      return nonEmpty(options.requiredApps);
    case "languages":
      return nonEmpty(options.languages);
    case "certificateExpiry":
      return (
        typeof options.certificateExpiry === "object" &&
        options.certificateExpiry !== null
      );
    case "sourceControl": {
      const sc = options.sourceControl;
      return (
        typeof sc === "object" &&
        sc !== null &&
        nonEmpty((sc as Record<string, unknown>).branch)
      );
    }
    default:
      return undefined;
  }
}

/**
 * What `meta.requires` asks for: groups that must all hold (`·`), each a
 * list of alternatives (`or`). `ALWAYS` and an empty value ask for nothing.
 */
function requirements(check: Check): string[][] {
  const raw = check.meta?.requires?.trim() ?? "";
  if (raw === "" || raw === "ALWAYS") return [];
  return raw
    .split("·")
    .map((group) =>
      group
        .split(/\bor\b/)
        .map((t) => t.trim())
        .filter((t) => t !== ""),
    )
    .filter((group) => group.length > 0);
}

function label(token: string): string {
  return INPUT_LABEL[token] ?? token;
}

/** Plan one selected check: it runs or skips itself, or is not known. */
function planSelected(input: PlanInput, check: Check): PlannedCheck {
  const missing: string[] = [];
  const unknown: string[] = [];
  const set: string[] = [];
  for (const group of requirements(check)) {
    const states = group.map((t) => inputSet(input, check, t));
    const shown = group.map(label).join(" or ");
    if (states.some((s) => s === true)) set.push(shown);
    else if (states.some((s) => s === undefined)) unknown.push(shown);
    else missing.push(shown);
  }
  const base = {
    name: check.name,
    ...(check.meta?.severity ? { severity: check.meta.severity } : {}),
  };
  if (missing.length > 0) {
    return {
      ...base,
      state: "skips",
      reason: `needs ${missing.join(" and ")}, which is not set, so it reads nothing and returns its skip row instead of a verdict`,
      tables: [],
      roles: [],
    };
  }
  const parts: string[] = [];
  if (set.length > 0) parts.push(`needs ${set.join(" and ")} (set)`);
  if (unknown.length > 0) {
    parts.push(
      `needs ${unknown.join(" and ")}, which cannot be checked offline`,
    );
  }
  return {
    ...base,
    state: "runs",
    reason: parts.length > 0 ? parts.join("; ") : "runs on every run",
    tables: readTablesOf(check),
    roles: check.name === "atf-run" ? [CICD_ROLE] : [],
  };
}

/** Why a check the selection drops is not selected. */
function deselection(input: PlanInput, name: string): string {
  if (input.offByPolicy.includes(name))
    return "the severity policy turns it off";
  const only = input.select.only;
  if (only && only.length > 0 && !only.includes(name)) {
    return `not in ${input.source.only ?? "the only list"}`;
  }
  return `in ${input.source.skip ?? "the skip list"}`;
}

/** The tables the run reads itself: the release seal and the coverage. */
function runReads(input: PlanInput): string[] {
  if (!input.ctx.instanceUrl?.trim()) return [];
  if (nonEmpty(input.ctx.updateSetId)) {
    return ["sys_db_object", "sys_update_set", "sys_update_xml"];
  }
  if (nonEmpty(input.ctx.scope)) return ["sys_metadata", "sys_scope"];
  return [];
}

/** Build the plan of one instance's run. Pure; makes no request. */
export function planRun(input: PlanInput): RunPlan {
  const only = input.select.only;
  const skip = new Set(input.select.skip ?? []);
  const checks = input.checks.map((check): PlannedCheck => {
    const selected =
      (!only || only.length === 0 || only.includes(check.name)) &&
      !skip.has(check.name);
    if (selected) return planSelected(input, check);
    return {
      name: check.name,
      state: "not selected",
      reason: deselection(input, check.name),
      ...(check.meta?.severity ? { severity: check.meta.severity } : {}),
      tables: [],
      roles: [],
    };
  });

  const own = runReads(input);
  const readers = new Map<string, string[]>();
  const optional = new Map<string, boolean>();
  const byName = new Map(input.checks.map((c) => [c.name, c]));
  for (const planned of checks) {
    const opt = new Set(byName.get(planned.name)?.meta?.optionalTables ?? []);
    for (const table of planned.tables) {
      readers.set(table, [...(readers.get(table) ?? []), planned.name]);
      optional.set(table, (optional.get(table) ?? true) && opt.has(table));
    }
  }
  for (const table of own) {
    readers.set(table, [...(readers.get(table) ?? []), "holdshort"]);
    optional.set(table, false);
  }
  const tables = [...readers]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([table, names]) => ({
      table,
      readers: names,
      optional: optional.get(table) === true,
      roles: [...(ROLE_HINTS[table] ?? [])],
    }));

  const instanceConfigured = nonEmpty(input.ctx.instanceUrl);
  const unknown = [
    "Whether the account can read these tables and holds these roles: run `holdshort doctor` against the instance.",
    "What the checks find, so every verdict.",
    "How many requests the run sends: pages, retries and the read cache depend on the instance's data.",
  ];
  if (nonEmpty(input.ctx.scope)) {
    unknown.push("Whether the scope resolves to an app on the instance.");
  }
  if (nonEmpty(input.ctx.updateSetId)) {
    unknown.push("Whether the update set exists on the instance.");
  }
  if (input.changedSince !== undefined) {
    unknown.push(
      `Which of the running checks --changed-since keeps: it reads what changed since ${input.changedSince.toISOString()} from the instance at run time.`,
    );
  }
  return {
    ...(input.ctx.instance !== undefined
      ? { instance: input.ctx.instance }
      : {}),
    instanceConfigured,
    credentials: input.ctx.auth !== undefined || input.ctx.tls !== undefined,
    ...(nonEmpty(input.ctx.scope) ? { scope: input.ctx.scope?.trim() } : {}),
    ...(nonEmpty(input.ctx.updateSetId)
      ? { updateSet: input.ctx.updateSetId?.trim() }
      : {}),
    ...(input.configFiles !== undefined
      ? { configFiles: [...input.configFiles] }
      : {}),
    ...(input.maxRequests !== undefined
      ? { maxRequests: input.maxRequests }
      : {}),
    checks,
    tables,
    runReads: own,
    unknown,
  };
}

/** A table read by more checks than this lists a count in the text plan. */
const READERS_SHOWN = 5;

function count(plan: RunPlan, state: PlanState): number {
  return plan.checks.filter((c) => c.state === state).length;
}

function roleList(roles: readonly string[]): string {
  if (roles.length === 0)
    return "none table-specific (* ACLs, in practice admin)";
  return roles.map((r) => (r.startsWith("(") ? r.slice(1, -1) : r)).join(", ");
}

/** The config file and the bases it extends, as one plan line. */
function configLine(files: readonly string[]): string {
  const main = files.at(-1);
  if (main === undefined) return "Config: no config file (defaults apply).";
  const bases = files.slice(0, -1);
  if (bases.length === 0) return `Config: ${main}.`;
  return `Config: ${main}, extending ${bases.join(", ")} (applied first${bases.length > 1 ? ", in that order" : ""}).`;
}

/** One plan as text. */
function planBlock(plan: RunPlan): string[] {
  const lines: string[] = [];
  const where = plan.instance !== undefined ? ` for ${plan.instance}` : "";
  lines.push(`Plan${where}: no request was made and nothing was checked.`);
  lines.push(
    `Instance: ${plan.instanceConfigured ? "configured" : "not configured (the run would fail: no instance URL)"}. Credentials: ${plan.credentials ? "resolved" : "none resolved"}.`,
  );
  if (plan.instanceConfigured && !plan.credentials) {
    lines.push(
      "Without credentials the instance refuses the reads (HTTP 401) unless it allows anonymous access, so the checks that read would end in error.",
    );
  }
  lines.push(
    `Scope: ${plan.scope ?? "not set"}. Update set: ${plan.updateSet ?? "not set"}. Request budget: ${plan.maxRequests !== undefined ? `${String(plan.maxRequests)} (--max-requests)` : "none"}.`,
  );
  if (plan.configFiles !== undefined) lines.push(configLine(plan.configFiles));
  lines.push("");
  lines.push(
    `Checks: ${String(count(plan, "runs"))} run, ${String(count(plan, "skips"))} skip, ${String(count(plan, "not selected"))} not selected.`,
  );
  const width = Math.max(...plan.checks.map((c) => c.name.length), 0);
  for (const c of plan.checks) {
    const state = c.state.padEnd(12);
    const reads =
      c.state === "runs"
        ? c.tables.length > 0
          ? ` Reads ${c.tables.join(", ")}.`
          : " Reads no table."
        : "";
    const roles =
      c.roles.length > 0 ? ` Also needs ${c.roles.join(", ")}.` : "";
    lines.push(
      `  ${state} ${c.name.padEnd(width)}  ${c.reason}.${reads}${roles}`,
    );
  }
  if (plan.runReads.length > 0) {
    lines.push("");
    lines.push(
      `The run also reads ${plan.runReads.join(", ")} itself, to seal the release and summarise coverage.`,
    );
  }
  if (plan.tables.length > 0) {
    lines.push("");
    lines.push(
      `Tables and roles: out-of-box roles seen with a read ACL on each table on one instance, a hint and not a contract (ACLs differ by release, plugin and customisation):`,
    );
    for (const t of plan.tables) {
      const readers =
        t.readers.length > READERS_SHOWN
          ? `${String(t.readers.length)} readers`
          : t.readers.join(", ");
      const opt = t.optional ? "; optional" : "";
      lines.push(`  ${t.table} (${readers}${opt}): ${roleList(t.roles)}`);
    }
  }
  lines.push("");
  lines.push("Not known offline:");
  for (const u of plan.unknown) lines.push(`  - ${u}`);
  return lines;
}

/** Render one or more plans as text, one block per instance. */
export function formatPlan(plans: readonly RunPlan[]): string {
  return `${plans.map((p) => planBlock(p).join("\n")).join("\n\n")}\n`;
}

/** The `--plan --format json` document. */
export interface PlanDocument {
  /** Says this is a plan, not a report: it has no `ok` and no `runs`. */
  kind: "holdshort-plan";
  schemaVersion: 1;
  tool: { name: "holdshort"; version: string };
  /** Requests made to build the plan: always 0. */
  requests: 0;
  plans: RunPlan[];
}

/** Render plans as the JSON plan document. */
export function formatPlanJson(
  plans: readonly RunPlan[],
  version: string,
): string {
  const doc: PlanDocument = {
    kind: "holdshort-plan",
    schemaVersion: 1,
    tool: { name: "holdshort", version },
    requests: 0,
    plans: [...plans],
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}
