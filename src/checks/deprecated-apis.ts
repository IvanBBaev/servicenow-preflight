import type { Check, CheckResult, CheckStatus } from "../types.js";
import { skipForInput } from "./needs-input.js";
import type { SnClient } from "../http/client.js";
import { resolveScope } from "../http/query.js";
import { errorResult, triageZeroRead } from "./cert-common.js";
import { FAMILY_ORDER, compareFamilies, releaseFamily } from "../releases.js";
import { readBuildInfo } from "../state/sync.js";
import {
  CLIENT_SCRIPT_SOURCES,
  MAX_SCAN_HITS,
  SERVER_SCRIPT_SOURCES,
  blindNote,
  describeHits,
  hitsToFindings,
  missingNote,
  optionalSourceTables,
  scanScripts,
  patternMatches,
  sourceTables,
  type AcceptLine,
  type BodyInspection,
  type LexedLines,
  type ScanHit,
  type ScanPattern,
  type ScanResult,
} from "./script-scan.js";

const NAME = "deprecated-apis";

/** Server-side APIs that do not exist in scoped apps — any hit fails. */
export const SERVER_DEPRECATED_PATTERNS: readonly ScanPattern[] = [
  // `Packages.java…`, `Packages .java…` and `Packages["java"]…`, also through
  // `this` / `global`; a `Packages` property of another object is plain data.
  {
    id: "packages",
    regex:
      /(?:(?<![\w$])(?<!\.\s*)|\b(?:this|global|globalThis)\s*\.\s*)Packages\s*[.[]/,
    view: "code",
  },
];

/**
 * Whether the call whose `(` ends `match` closes with at most one argument.
 * Nested brackets are skipped, so only the call's own commas count. A call
 * still open at the end of the text is not judged.
 */
function singleArgument(match: string, line: AcceptLine): boolean {
  let depth = 0;
  for (let i = line.index + match.length; i < line.text.length; i++) {
    const ch = line.text[i]!;
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      if (depth === 0) return true;
      depth -= 1;
    } else if (ch === "," && depth === 0) return false;
  }
  return false;
}

/** Synchronous or server-only calls in browser-side scripts — hits warn. */
export const CLIENT_DEPRECATED_PATTERNS: readonly ScanPattern[] = [
  { id: "xml-wait", regex: /\.getXMLWait\s*\(/, view: "code" },
  // A single argument (no callback) makes getReference synchronous.
  {
    id: "get-reference-sync",
    regex: /\bg_form\s*\.\s*getReference\s*\(/,
    accept: singleArgument,
    view: "code",
  },
  { id: "g-user-roles-sync", regex: /\bgs\s*\.\s*hasRole\b/, view: "code" },
];

/**
 * Body rule for the calls the per-line scan cannot see because they are split
 * over lines: each code-view pattern is matched against the whole code view,
 * and a match is reported on its first line unless that line already hit.
 */
function splitCalls(
  patterns: readonly ScanPattern[],
): (lexed: LexedLines) => BodyInspection {
  return (lexed) => {
    const body = lexed.code.join("\n");
    const hits: { line: number; patternId: string }[] = [];
    for (const pattern of patterns) {
      if ((pattern.view ?? "code") !== "code") continue;
      const flags = pattern.regex.flags.replace(/[gy]/g, "");
      const seen = new Set<number>();
      let line = 1;
      let from = 0;
      for (const match of body.matchAll(
        new RegExp(pattern.regex.source, `${flags}g`),
      )) {
        for (; from < match.index; from++) if (body[from] === "\n") line += 1;
        if (seen.has(line)) continue;
        const at = { index: match.index, text: body, code: body, raw: body };
        if (pattern.accept && !pattern.accept(match[0], at)) continue;
        seen.add(line);
        if (patternMatches(pattern, lexed.code[line - 1]!)) continue;
        hits.push({ line, patternId: pattern.id });
      }
    }
    return { hits };
  };
}

/**
 * A pattern keyed to the release family that deprecated or removed the API
 * (F-C-20). Family names are {@link FAMILY_ORDER} entries. Against the
 * instance's running family a hit fails when `removedIn` is that family or an
 * older one, and warns when `removedIn` is the next family or `deprecatedIn`
 * is the running family or an older one; a family-keyed pattern that is not
 * yet due is not scanned. When the running family is unknown, every
 * family-keyed pattern is scanned and only warns.
 */
export interface FamilyPattern extends ScanPattern {
  deprecatedIn?: string;
  removedIn?: string;
}

/**
 * Server-side APIs the release notes deprecate or remove, keyed to the
 * family that did it. Every entry cites the release note it rests on.
 */
export const SERVER_FAMILY_PATTERNS: readonly FamilyPattern[] = [
  // Zurich, under Deprecations: GlideEncrypter no longer supports 3DES;
  // upgraded instances keep it (now on the Key Management Framework), new
  // Zurich instances no longer support it.
  // https://www.servicenow.com/docs/r/delta-xanadu-brazil/brazil-xanadu-api-release-notes.html
  // https://www.servicenow.com/docs/r/api-reference/server-api-reference/GlideEncrypterAPI.html
  {
    id: "glide-encrypter",
    regex: /\bGlideEncrypter\b/,
    view: "code",
    deprecatedIn: "Zurich",
  },
  // Australia: "GlideElementDynamicAttribute has been removed. Use other
  // GlideElement instances corresponding to an attribute's type instead."
  // (GlideElementDynamicAttributeStore is a current API and does not match.)
  // https://www.servicenow.com/docs/r/delta-washingtondc-australia/australia-washingtondc-api-release-notes.html
  {
    id: "glide-element-dynamic-attribute",
    regex: /\bGlideElementDynamicAttribute\b/,
    view: "code",
    removedIn: "Australia",
  },
  // Discovery: findOrCreateRelationshipType is deprecated "beginning with
  // Zurich Patch 10, Australia Patch 2 Hotfix 2a, Australia Patch 3, and
  // Brazil"; it no longer creates CI relationship types — use
  // findCIRelationshipType. Keyed to Zurich as a whole: on an earlier patch
  // the next patch update already changes what the call does.
  // https://www.servicenow.com/docs/r/release-notes/rn-summary-deprecated-info.html
  {
    id: "find-or-create-relationship-type",
    regex: /\bfindOrCreateRelationshipType\s*\(/,
    view: "code",
    deprecatedIn: "Zurich",
  },
];

/** Browser-side APIs keyed to a release family; none confirmed yet. */
export const CLIENT_FAMILY_PATTERNS: readonly FamilyPattern[] = [];

/** How a family-keyed pattern is judged against the running family. */
type FamilyVerdict = "removed" | "removed-next" | "deprecated" | "unknown";

/** A family-keyed pattern that is due, with the id and verdict it scans under. */
interface DuePattern {
  pattern: ScanPattern;
  base: string;
  family: string;
  verdict: FamilyVerdict;
}

/** The canonical family of a pattern field; throws on a name we do not know. */
function patternFamily(pattern: FamilyPattern, field: string): string {
  const raw = (pattern as unknown as Record<string, unknown>)[field];
  const family = typeof raw === "string" ? releaseFamily(raw) : undefined;
  if (!family) {
    throw new Error(
      `deprecated-apis: pattern "${pattern.id}" names an unknown release family in ${field}.`,
    );
  }
  return family;
}

/**
 * The family-keyed patterns due on `running` (`undefined`: the family is
 * unknown, so every pattern is due and warns). Each scans under the id
 * `<id>@<family>`, the family being the one that triggers its verdict.
 */
function duePatterns(
  patterns: readonly FamilyPattern[],
  running: string | undefined,
): DuePattern[] {
  const out: DuePattern[] = [];
  const next =
    running === undefined
      ? undefined
      : FAMILY_ORDER[FAMILY_ORDER.indexOf(running) + 1];
  for (const pattern of patterns) {
    const removedIn =
      pattern.removedIn !== undefined
        ? patternFamily(pattern, "removedIn")
        : undefined;
    const deprecatedIn =
      pattern.deprecatedIn !== undefined
        ? patternFamily(pattern, "deprecatedIn")
        : undefined;
    let due: { family: string; verdict: FamilyVerdict } | undefined;
    if (running === undefined) {
      const family = removedIn ?? deprecatedIn;
      if (family) due = { family, verdict: "unknown" };
    } else if (removedIn && (compareFamilies(running, removedIn) ?? -1) >= 0) {
      due = { family: removedIn, verdict: "removed" };
    } else if (removedIn && next === removedIn) {
      due = { family: removedIn, verdict: "removed-next" };
    } else if (
      deprecatedIn &&
      (compareFamilies(running, deprecatedIn) ?? -1) >= 0
    ) {
      due = { family: deprecatedIn, verdict: "deprecated" };
    }
    if (!due) continue;
    out.push({
      pattern: { ...pattern, id: `${pattern.id}@${due.family}` },
      base: pattern.id,
      ...due,
    });
  }
  return out;
}

/** The release family the instance runs, or why it is unknown. */
interface RunningFamily {
  family?: string;
  /** Why the family is unknown (a phrase), when it is. */
  unknown?: string;
}

/**
 * Read the running family from `glide.buildname`, as `platform-release`
 * does. A failed, trimmed or empty read, or a value that names no known
 * family, leaves it unknown; it never blocks the script scan.
 */
async function runningFamily(http: SnClient): Promise<RunningFamily> {
  try {
    const { buildName, read } = await readBuildInfo(http);
    const family = buildName ? releaseFamily(buildName) : undefined;
    if (family) return { family };
    if (read.securityTrimmed) {
      return { unknown: "the sys_properties read was security-trimmed" };
    }
    if (read.rows.length === 0 && triageZeroRead(read) === "ambiguous") {
      return {
        unknown:
          "the sys_properties read returned no rows and no pre-trim count",
      };
    }
    return {
      unknown: "glide.buildname is not set or not a known release family",
    };
  } catch {
    return { unknown: "the sys_properties read failed" };
  }
}

/** Hits (kept and dropped past the cap) of a scan whose id is in `ids`. */
function countHits(scan: ScanResult, ids: ReadonlySet<string>): number {
  let n = scan.hits.filter((h: ScanHit) => ids.has(h.patternId)).length;
  for (const [id, dropped] of Object.entries(scan.droppedByPattern)) {
    if (ids.has(id)) n += dropped;
  }
  return n;
}

/** The pattern ids in `ids` that a scan hit (kept or dropped past the cap). */
function hitAny(scan: ScanResult, ids: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>();
  for (const h of scan.hits) if (ids.has(h.patternId)) seen.add(h.patternId);
  for (const [id, dropped] of Object.entries(scan.droppedByPattern)) {
    if (dropped > 0 && ids.has(id)) seen.add(id);
  }
  return seen;
}

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/** The family-keyed patterns a {@link deprecatedApisCheck} scans. */
export interface FamilyPatterns {
  server?: readonly FamilyPattern[];
  client?: readonly FamilyPattern[];
}

/** `glide-encrypter deprecated in Zurich`, … for the due patterns that hit. */
function familyNotes(due: readonly DuePattern[], running?: string): string {
  return due
    .map((d) => {
      switch (d.verdict) {
        case "removed":
          return `${d.base} removed in ${d.family}`;
        case "removed-next":
          return `${d.base} removed in ${d.family}, the release after ${running ?? "this one"}`;
        case "deprecated":
          return `${d.base} deprecated in ${d.family}`;
        case "unknown":
          return `${d.base} deprecated or removed in ${d.family}`;
      }
    })
    .join("; ");
}

/**
 * Build the `deprecated-apis` check over the given family-keyed patterns
 * (the registered check uses {@link SERVER_FAMILY_PATTERNS} and
 * {@link CLIENT_FAMILY_PATTERNS}; tests inject their own). Every family name
 * is checked up front: an unknown one throws.
 */
export function deprecatedApisCheck(families: FamilyPatterns = {}): Check {
  const serverFamily = families.server ?? [];
  const clientFamily = families.client ?? [];
  // Resolves every family name now, so a typo throws at load, not mid-run.
  duePatterns([...serverFamily, ...clientFamily], undefined);
  return {
    name: NAME,
    description:
      "No Packages.* Java calls in server scripts, and no synchronous getXMLWait, callback-less g_form.getReference or gs.hasRole in client scripts; APIs the release notes deprecate or remove are judged against the instance's release family.",
    meta: {
      requires: "scope",
      rule: "4.7",
      severity: "blocker",
      tables: [
        ...sourceTables([...SERVER_SCRIPT_SOURCES, ...CLIENT_SCRIPT_SOURCES]),
        "sys_properties",
      ],
      // Service Portal widgets: an instance without the plugin has no table.
      optionalTables: optionalSourceTables([
        ...SERVER_SCRIPT_SOURCES,
        ...CLIENT_SCRIPT_SOURCES,
      ]),
      remediation:
        "Replace Packages.* Java calls with the scoped Glide APIs; on the client use asynchronous GlideAjax (getXMLAnswer or getXML with a callback) instead of getXMLWait, pass a callback to g_form.getReference (or use g_scratchpad / GlideAjax), and use g_user.hasRole instead of gs.hasRole. Move APIs the release notes deprecate or remove to their replacement: the Key Management Framework instead of GlideEncrypter, the GlideElement of the attribute's type instead of GlideElementDynamicAttribute, findCIRelationshipType instead of findOrCreateRelationshipType.",
      verdicts: {
        pass: "No deprecated or scope-unavailable API call in any in-scope script, or the scope ships none.",
        warn: "Only synchronous or server-only calls in client scripts (getXMLWait, callback-less g_form.getReference, gs.hasRole), an API deprecated in the instance's release family (or removed in the next one, or keyed to a family while the instance's is unknown), no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
        fail: "A Packages.* call in a server script, an API removed in the instance's release family, or a script table read was security-trimmed.",
      },
    },
    async run(ctx): Promise<CheckResult> {
      const scope = ctx.scope?.trim();
      if (!scope) {
        return skipForInput(result, "scope", "the deprecated API scan");
      }

      try {
        const { clause } = await resolveScope(ctx, scope);
        const running = await runningFamily(ctx.http);
        const serverDue = duePatterns(serverFamily, running.family);
        const clientDue = duePatterns(clientFamily, running.family);
        // Server first, so the blocking hits lead the (capped) list.
        const serverPatterns = [
          ...SERVER_DEPRECATED_PATTERNS,
          ...serverDue.map((d) => d.pattern),
        ];
        const clientPatterns = [
          ...CLIENT_DEPRECATED_PATTERNS,
          ...clientDue.map((d) => d.pattern),
        ];
        const server = await scanScripts(
          ctx,
          clause,
          SERVER_SCRIPT_SOURCES,
          serverPatterns,
          { inspectBody: splitCalls(serverPatterns) },
        );
        const client = await scanScripts(
          ctx,
          clause,
          CLIENT_SCRIPT_SOURCES,
          clientPatterns,
          { inspectBody: splitCalls(clientPatterns) },
        );

        const due = [...serverDue, ...clientDue];
        const idsOf = (verdicts: FamilyVerdict[]): Set<string> =>
          new Set(
            due
              .filter((d) => verdicts.includes(d.verdict))
              .map((d) => d.pattern.id),
          );
        const removedIds = idsOf(["removed"]);
        const packages = countHits(server, new Set(["packages"]));
        const removed =
          countHits(server, removedIds) + countHits(client, removedIds);
        const blocking = packages + removed;
        const familyIds = new Set(due.map((d) => d.pattern.id));
        const familyHit = new Set([
          ...hitAny(server, familyIds),
          ...hitAny(client, familyIds),
        ]);
        const merged = [...server.hits, ...client.hits];
        const hits = merged.slice(0, MAX_SCAN_HITS);
        const dropped =
          server.dropped + client.dropped + (merged.length - hits.length);
        const total = hits.length + dropped;
        const findings = hitsToFindings(NAME, hits, dropped);
        // A failing row also lists hits that only warn: mark those as such.
        const blockingKinds = new Set(
          ["packages", ...removedIds].map((id) => `pattern:${id}`),
        );
        const warnOnly = (findings.findings ?? []).filter(
          (f) => !blockingKinds.has(f.kind),
        );
        const skipped = missingNote([...server.missing, ...client.missing]);
        const scanResult = (
          status: CheckStatus,
          message: string,
        ): CheckResult => {
          if (status === "fail") for (const f of warnOnly) f.status = "warn";
          return { ...result(status, message + skipped), ...findings };
        };
        const artifacts = new Set([...server.artifacts, ...client.artifacts]);
        const trimmed = [...server.trimmed, ...client.trimmed];
        const ambiguous = [...server.ambiguous, ...client.ambiguous];
        const unverified = [...server.unverified, ...client.unverified];
        const scanned = server.scanned + client.scanned;
        const hitDue = due.filter((d) => familyHit.has(d.pattern.id));
        const releaseNote =
          hitDue.length > 0
            ? ` Release notes: ${familyNotes(hitDue, running.family)}` +
              (running.family
                ? ` (the instance runs ${running.family}).`
                : ` (release family unknown: ${running.unknown ?? "not read"}, so these only warn).`)
            : "";
        const found =
          total > 0
            ? `${total} deprecated API call(s) in ${artifacts.size} artifact(s)` +
              (packages > 0
                ? `, ${packages} of them Packages.* (not available in scoped apps)`
                : "") +
              (removed > 0
                ? `, ${removed} of them removed in the instance's release family`
                : "") +
              `: ${describeHits(hits, dropped)}`
            : "";
        const advice =
          "Use the scoped Glide APIs instead of Packages.*, asynchronous GlideAjax and a getReference callback on the client, and g_user.hasRole instead of gs.hasRole." +
          (hitDue.length > 0
            ? " Move release-keyed calls to the replacement their release notes name."
            : "");

        if (trimmed.length > 0) {
          return scanResult(
            "fail",
            `Cannot fully scan scripts in scope "${scope}" for deprecated APIs — the read of ${trimmed.join(", ")} was security-trimmed. Grant the account read access; the scripts it cannot see are the ones this check cannot clear.` +
              (found ? ` (Found so far: ${found}.)` : "") +
              releaseNote,
          );
        }

        const blind = blindNote(ambiguous, unverified);
        if (total > 0) {
          return scanResult(
            blocking > 0 ? "fail" : "warn",
            `${found}.${releaseNote} ${advice}${blind}`,
          );
        }
        if (blind) {
          return scanResult(
            "warn",
            `No deprecated API calls in ${scanned} script artifact(s) in scope "${scope}", but some scripts could not be confirmed.${blind}`,
          );
        }
        if (scanned === 0) {
          return scanResult(
            "pass",
            `No active scripts in scope "${scope}" — nothing to scan.`,
          );
        }
        return scanResult(
          "pass",
          `No Packages.* calls in server scripts and no getXMLWait, callback-less g_form.getReference or gs.hasRole in client scripts across ${scanned} script artifact(s) in scope "${scope}".`,
        );
      } catch (err) {
        return errorResult(NAME, "deprecated APIs in scripts", err);
      }
    },
  };
}

/**
 * Deprecated and scope-unavailable API calls in in-scope scripts.
 *
 * Server sources (business rules, Script Includes, UI Action scripts,
 * scheduled jobs, scripted REST operations, transform maps and scripts,
 * Service Portal widgets, fix scripts, script actions, inbound email actions
 * and UI Page processing scripts) are
 * scanned for `Packages.` / `Packages[` — direct Java calls, not available in
 * scoped apps.
 * Client sources (client scripts, UI Scripts, UI Policy scripts, UI Action
 * client scripts, widget client scripts and link functions, and UI Page
 * client scripts) are scanned for synchronous GlideAjax (`getXMLWait(`), a
 * callback-less `g_form.getReference(…)` (synchronous; certification rule
 * 4.7) and the server-only `gs.hasRole` (use `g_user.hasRole`). Comment lines
 * are ignored. Messages name the artifact, field and line, never the matched
 * text.
 *
 * F-C-20: APIs the release notes deprecate or remove
 * ({@link SERVER_FAMILY_PATTERNS}) are judged against the release family the
 * instance runs (`glide.buildname`, read as `platform-release` reads it); a
 * hit names the pattern with its family (`glide-encrypter@Zurich`). The
 * property read never blocks the scan: when it fails or names no known
 * family, every family-keyed pattern is scanned and only warns.
 *
 * - **fail** — a `Packages.` call, an API removed in the running family, or
 *   any script table read was security-trimmed.
 * - **warn** — only synchronous / server-only client calls, an API
 *   deprecated in the running family or removed in the next one, a
 *   family-keyed hit while the family is unknown, the scope is unset, a
 *   zero-row read was ambiguous, or a script could not be fully scanned.
 * - **pass** — none of the patterns in any in-scope script.
 */
export const deprecatedApis: Check = deprecatedApisCheck({
  server: SERVER_FAMILY_PATTERNS,
  client: CLIENT_FAMILY_PATTERNS,
});
