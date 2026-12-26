/**
 * The shared shape of an advisory check that judges whole script bodies
 * (`unchecked-get`, `getrefrecord-guard`, `dotwalk-sys-id`,
 * `sync-outbound-rest`, `gliderecord-secure`) or markup fields
 * (`jelly-escaping`, `jelly-evaluate`, `external-sri`, `tabnabbing`):
 * resolve the scope, scan the sources with one rule, and word the verdict
 * the same way everywhere.
 *
 * - **fail** — a script table read was security-trimmed (the scripts the
 *   account cannot see are the ones the check cannot clear). A hit found next
 *   to it stays a `warn` finding.
 * - **warn** — a hit, no scope, an ambiguous zero-row read, or a script that
 *   could not be fully scanned.
 * - **pass** — no hit in any scanned script, or nothing to scan.
 */
import type { Check, CheckMeta, CheckResult, CheckStatus } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { resolveScope } from "../http/query.js";
import { errorResult } from "./cert-common.js";
import {
  blindNote,
  describeHits,
  hitsToFindings,
  missingNote,
  optionalSourceTables,
  scanScripts,
  sourceTables,
  type BodyInspection,
  type LexedLines,
  type ScriptSource,
} from "./script-scan.js";

/** What one advisory script check is, apart from the shared flow. */
export interface AdvisoryScanSpec {
  name: string;
  description: string;
  /** Certification rule id. */
  rule: string;
  sources: readonly ScriptSource[];
  /** The body rule of a script check; its hits are the findings. */
  inspect?: (lexed: LexedLines) => BodyInspection;
  /** The rule of a markup check: it gets each field's text as written. */
  inspectText?: (text: string) => BodyInspection;
  /** The findings, counted: "getRefRecord() call(s) without a guard". */
  counted: string;
  /** One finding, after "No": "unguarded getRefRecord() call". */
  single: string;
  /** What is looked for, after "for": "unguarded getRefRecord() calls". */
  subject: string;
  /** What is scanned: "server script", "UI Page", "UI Page and widget template". */
  scripts: string;
  /** The sentence a `warn` on a hit ends with: what to do instead. */
  advice: string;
  remediation: string;
  verdicts: NonNullable<CheckMeta["verdicts"]>;
}

/** The line (1-based) of `offset` in `code`. */
export function lineAt(code: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code[i] === "\n") line += 1;
  }
  return line;
}

/** `text` with every regex metacharacter escaped. */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The plain variables a script assigns a `new <constructor>(…)` to, where
 * `ctor` is a regex source (`GlideRecord(?:Secure)?`). A property
 * (`this.gr = new …`) is not a plain variable and is not collected.
 */
export function constructedNames(code: string, ctor: string): string[] {
  const assigned = new RegExp(
    String.raw`(?<![.\w$])([A-Za-z_$][\w$]*)\s*=\s*new\s+(?:${ctor})\s*\(`,
    "g",
  );
  return [...new Set([...code.matchAll(assigned)].map((m) => m[1]!))];
}

/** Build the check for `spec`. */
export function advisoryScanCheck(spec: AdvisoryScanSpec): Check {
  const { name } = spec;
  const result = (status: CheckStatus, message: string): CheckResult => ({
    name,
    status,
    message,
  });
  return {
    name,
    description: spec.description,
    meta: {
      requires: "scope",
      rule: spec.rule,
      severity: "advisory",
      tables: sourceTables(spec.sources),
      optionalTables: optionalSourceTables(spec.sources),
      remediation: spec.remediation,
      verdicts: spec.verdicts,
    },
    async run(ctx): Promise<CheckResult> {
      const scope = ctx.scope?.trim();
      if (!scope) {
        return skipForInput(result, "scope", `the scan for ${spec.subject}`);
      }

      try {
        const { clause } = await resolveScope(ctx, scope);
        const scan = await scanScripts(ctx, clause, spec.sources, [], {
          ...(spec.inspect ? { inspectBody: spec.inspect } : {}),
          ...(spec.inspectText ? { inspectText: spec.inspectText } : {}),
        });

        const total = scan.hits.length + scan.dropped;
        const findings = hitsToFindings(name, scan.hits, scan.dropped);
        const scanResult = (
          status: CheckStatus,
          message: string,
        ): CheckResult => {
          // A hit is advisory even on a row that fails for a trimmed read.
          if (status === "fail") {
            for (const f of findings.findings ?? []) f.status = "warn";
          }
          return {
            ...result(status, message + missingNote(scan.missing)),
            ...findings,
          };
        };
        const found =
          total > 0
            ? `${total} ${spec.counted} in ${scan.artifacts.length} artifact(s): ${describeHits(scan.hits, scan.dropped)}`
            : "";

        if (scan.trimmed.length > 0) {
          return scanResult(
            "fail",
            `Cannot fully scan the ${spec.scripts}s in scope "${scope}" for ${spec.subject} — the read of ${scan.trimmed.join(", ")} was security-trimmed. Grant the account read access; the records it cannot see are the ones this check cannot clear.` +
              (found ? ` (Found so far: ${found}.)` : ""),
          );
        }

        const blind = blindNote(scan.ambiguous, scan.unverified);
        if (total > 0) {
          return scanResult("warn", `${found}. ${spec.advice}${blind}`);
        }
        if (blind) {
          return scanResult(
            "warn",
            `No ${spec.single} in ${scan.scanned} ${spec.scripts} artifact(s) in scope "${scope}", but some could not be confirmed.${blind}`,
          );
        }
        if (scan.scanned === 0) {
          return scanResult(
            "pass",
            `No ${spec.scripts}s to scan in scope "${scope}".`,
          );
        }
        return scanResult(
          "pass",
          `No ${spec.single} across ${scan.scanned} ${spec.scripts} artifact(s) in scope "${scope}".`,
        );
      } catch (err) {
        return errorResult(name, spec.subject, err);
      }
    },
  };
}
