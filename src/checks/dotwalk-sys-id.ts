import {
  advisoryScanCheck,
  constructedNames,
  escapeRegex,
  lineAt,
} from "./advisory-scan.js";
import {
  SERVER_SCRIPT_SOURCES,
  type BodyInspection,
  type LexedLines,
} from "./script-scan.js";

/** The pattern id of a hit: one per `<record>.<field>.sys_id`. */
const PATTERN_ID = "dotwalk-sys-id";

/** The records every server script may be given. */
const GIVEN_RECORDS = ["current", "previous"];

/**
 * Body rule: `<record>.<field>.sys_id`, where `<record>` is `current`,
 * `previous` or a variable the script assigns a `new GlideRecord(…)` or
 * `new GlideRecordSecure(…)` to. The line is the one that names `sys_id`.
 */
export function dotWalkedSysIds(lexed: LexedLines): BodyInspection {
  const code = lexed.code.join("\n");
  const records = [
    ...GIVEN_RECORDS,
    ...constructedNames(code, "GlideRecord(?:Secure)?"),
  ];
  const walk = new RegExp(
    String.raw`(?<![.\w$])(?:${records.map(escapeRegex).join("|")})\s*\??\.\s*[A-Za-z_$][\w$]*\s*\??\.\s*sys_id(?![\w$])(?!\s*\()`,
    "g",
  );
  const hits: { line: number; patternId: string }[] = [];
  for (const match of code.matchAll(walk)) {
    hits.push({
      line: lineAt(code, match.index + match[0].length - "sys_id".length),
      patternId: PATTERN_ID,
    });
  }
  return { hits };
}

/**
 * Certification rule 3.2 (`ci/certification/CHECKLIST.md`) — Low: read a
 * reference's id with `getValue('field')`, not `field.sys_id`. The dot-walk
 * loads the referenced record to read a value the field already holds.
 *
 * Server sources are scanned for `<record>.<field>.sys_id`, where `<record>`
 * is `current`, `previous`, or a plain variable the same script field assigns
 * a `new GlideRecord(…)` or `new GlideRecordSecure(…)` to. Comments and
 * string, template and regex bodies are not code and never match. Messages
 * name the artifact, field and line, never the matched text.
 *
 * Known limits: a GlideRecord that reaches the script another way (a function
 * parameter, a property, a returned record) is not known to be one, so its
 * dot-walk is not seen; a variable named `current` or `previous` that is not
 * a record is reported; a longer walk (`current.a.b.sys_id`) is not judged.
 */
export const dotwalkSysId = advisoryScanCheck({
  name: "dotwalk-sys-id",
  description:
    "No server script dot-walks a reference field to .sys_id; getValue() reads the id without loading the record. Advisory.",
  rule: "3.2",
  sources: SERVER_SCRIPT_SOURCES,
  inspect: dotWalkedSysIds,
  counted: "dot-walk(s) to .sys_id",
  single: "dot-walk to .sys_id",
  subject: "dot-walks to .sys_id",
  scripts: "server script",
  advice:
    "The reference field already holds the id; read it with getValue('<field>') instead of loading the record.",
  remediation:
    "Read the id of a reference with getValue('<field>') (current.getValue('caller_id')) instead of <field>.sys_id, which loads the referenced record first.",
  verdicts: {
    pass: "No <record>.<field>.sys_id on current, previous or a GlideRecord the script creates in any in-scope server script, or the scope ships none.",
    warn: "A dot-walk to .sys_id, no scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
    fail: "A script table read was security-trimmed.",
  },
});
