import type { PreflightReport } from "../types.js";
import { MAX_MESSAGE_LENGTH, sanitizeText } from "../text.js";
import { summaryLine } from "./github.js";
import { nonPassRows } from "./issues.js";
import { optionsFor, type NamedReport } from "./junit.js";
import { partialNote } from "./partial.js";
import { messageOf, type ReportFormatOptions } from "./verdict.js";

/**
 * Escape a logging-command property value or message for the Azure Pipelines
 * agent. The agent unescapes both with the same table
 * (`CommandStringConvertor` in microsoft/azure-pipelines-agent): `%` is
 * written `%AZP25` (decoded unless the job sets `DECODE_PERCENTS=false`),
 * then `;` → `%3B`, CR → `%0D`, LF → `%0A` and `]` → `%5D`. `%` goes first so
 * the encodings introduced after it are not re-encoded.
 */
export function escapeAzure(value: string): string {
  return value
    .replace(/%/g, "%AZP25")
    .replace(/;/g, "%3B")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/]/g, "%5D");
}

/**
 * One value made safe for a logging command: neutralised first (escape
 * sequences and controls removed, line breaks flattened, `##vso[` and `##[`
 * defanged, length capped), then escaped for the agent.
 */
function commandText(value: string): string {
  return escapeAzure(sanitizeText(value, MAX_MESSAGE_LENGTH));
}

function issues(
  report: PreflightReport,
  instance: string | undefined,
  opts: ReportFormatOptions | undefined,
): string[] {
  const lines = nonPassRows(report, opts).map(({ result, status }) => {
    // `fail`, `error`, an unknown status and a warn that gated the run under
    // `failOn: "warn"` are errors; a plain warn is a warning.
    const type = status === "warn" ? "warning" : "error";
    const title = instance ? `${result.name} (${instance})` : result.name;
    return (
      `##vso[task.logissue type=${type};code=${commandText(result.name)}]` +
      commandText(`${title}: ${messageOf(result)}`)
    );
  });
  if (lines.length === 0 && report.ok === false) {
    // A failed report with no non-pass row still renders as a failure.
    const where = instance ? ` on ${instance}` : "";
    lines.push(
      `##vso[task.logissue type=error;code=holdshort]` +
        commandText(
          `holdshort: the run${where} failed, but no row in the report says why; see the job log.`,
        ),
    );
  }
  // N-29: a partial run leads with a warning that says so.
  const note = partialNote(report);
  if (note !== undefined) {
    const where = instance ? ` (${instance})` : "";
    lines.unshift(
      `##vso[task.logissue type=warning;code=holdshort]` +
        commandText(`holdshort${where}: ${note}`),
    );
  }
  return lines;
}

/**
 * Format a report as Azure Pipelines logging commands, the counterpart of
 * {@link formatGitHubAnnotations}: one `##vso[task.logissue]` line per
 * non-pass row — `type=error` for fail, error and an unknown status (and,
 * with `opts.failOn: "warn"`, a warn no baseline accepted), `type=warning`
 * for warn — with the check name as `code` and `<check>[ (<instance>)]:
 * <message>` as the message, then the plain summary line. No `sourcepath` is
 * set: a finding names a ServiceNow record, not a file in the repository.
 * The issues appear on the run's summary and timeline; the job's result
 * still comes from the exit code.
 */
export function formatAzureLogIssues(
  report: PreflightReport,
  instance?: string,
  opts?: ReportFormatOptions,
): string {
  return `${[...issues(report, instance, opts), summaryLine(report, opts)].join("\n")}\n`;
}

/**
 * Format several instance reports as logging commands: every instance's
 * issues (messages carry the instance name), then one `<name>: <summary>`
 * line per instance.
 */
export function formatAzureLogIssuesAll(
  named: readonly NamedReport[],
  opts?: ReportFormatOptions,
): string {
  const lines = named.flatMap((n) =>
    issues(n.report, n.name, optionsFor(n, opts)),
  );
  for (const n of named) {
    lines.push(
      `${sanitizeText(n.name)}: ${summaryLine(n.report, optionsFor(n, opts))}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
