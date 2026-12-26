import { advisoryScanCheck, lineAt } from "./advisory-scan.js";
import {
  REST_OPERATIONS,
  UI_PAGES_SERVER,
  WIDGETS_SERVER,
  type BodyInspection,
  type LexedLines,
} from "./script-scan.js";

/** The pattern id of a hit: one per `new GlideRecord(`. */
const PATTERN_ID = "plain-glide-record";

const PLAIN = /(?<![.\w$])new\s+GlideRecord\s*\(/g;

/** Body rule: every `new GlideRecord(`, on the line that names the class. */
export function plainGlideRecords(lexed: LexedLines): BodyInspection {
  const code = lexed.code.join("\n");
  return {
    hits: [...code.matchAll(PLAIN)].map((match) => ({
      line: lineAt(code, match.index + match[0].indexOf("GlideRecord")),
      patternId: PATTERN_ID,
    })),
  };
}

/**
 * Certification rule 2.3 (`ci/certification/CHECKLIST.md`) — Medium: code
 * that runs on behalf of a user reads and writes through `GlideRecordSecure`,
 * which enforces ACLs; a plain `GlideRecord` does not.
 *
 * Scripted REST operations, Service Portal widget server scripts and UI Page
 * processing scripts are scanned for `new GlideRecord(`. `GlideRecordSecure`
 * and `GlideAggregate` are never a hit. Comments and string, template and
 * regex bodies are not code and never match. Messages name the artifact,
 * field and line, never the matched text.
 *
 * Known limits: a plain GlideRecord in a Script Include these scripts call is
 * not seen, and a query the script guards itself (`canRead()` on each row) is
 * reported all the same: justify it or switch the class.
 */
export const gliderecordSecure = advisoryScanCheck({
  name: "gliderecord-secure",
  description:
    "Scripted REST operations, widget server scripts and UI Page processing scripts query with GlideRecordSecure, not a plain GlideRecord that skips ACLs. Advisory.",
  rule: "2.3",
  sources: [REST_OPERATIONS, WIDGETS_SERVER, UI_PAGES_SERVER],
  inspect: plainGlideRecords,
  counted: "plain GlideRecord(s) in user-facing server code",
  single: "plain GlideRecord",
  subject: "plain GlideRecord use in user-facing server code",
  scripts: "user-facing server script",
  advice:
    "A plain GlideRecord does not enforce ACLs; use GlideRecordSecure in code that runs on behalf of a user.",
  remediation:
    "Replace new GlideRecord(…) with new GlideRecordSecure(…) in scripted REST operations, Service Portal widget server scripts and UI Page processing scripts, so the caller's ACLs apply; where a plain GlideRecord is needed, check access in the script and record the reason.",
  verdicts: {
    pass: "No new GlideRecord( in any in-scope scripted REST operation, widget server script or UI Page processing script, or the scope ships none.",
    warn: "A plain GlideRecord in user-facing server code, no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
    fail: "A script table read was security-trimmed.",
  },
});
