/* eslint-disable no-control-regex -- matching control characters is this module's job. */
/**
 * Output neutralisation for text that may come from the instance (SEC-5).
 *
 * Record names, update-set names, ATF output and error details are authored by
 * whoever can write to the instance. Printed raw, they can forge GitHub Actions
 * workflow commands (`::error::…`, `::add-mask::…`, `::stop-commands::…`),
 * Azure Pipelines logging commands (`##vso[task.setvariable …]…`) or drive a
 * terminal with ESC / OSC sequences (rewrite earlier lines, set the
 * window title, emit hyperlinks). These helpers strip what a terminal or a CI
 * log parser would act on and keep the readable text. The format escapers
 * (JUnit, Markdown, GitHub annotations) stay as a second layer.
 */

/** Longest result message kept; the rest is cut with an ellipsis. */
export const MAX_MESSAGE_LENGTH = 4000;
/** Longest finding message, finding kind or location string kept. */
export const MAX_FIELD_LENGTH = 1000;
/** Longest error detail taken from a response body. */
export const MAX_DETAIL_LENGTH = 500;

/**
 * Escape sequences, removed whole: CSI (`ESC [` or C1 `0x9b`, parameters,
 * intermediates, final byte); OSC, DCS, SOS, PM and APC strings up to their
 * terminator (BEL, `ESC \` or C1 ST) or the end of the text; any other
 * two-byte `ESC x` escape; a lone ESC.
 */
const ESCAPES =
  /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?|(?:\u001b[\]P^_X]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|\u001b[ -~]?/g;

/** Line breaks: CRLF, CR, LF, VT, FF, NEL, LINE / PARAGRAPH SEPARATOR. */
const BREAKS = /\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/g;

/**
 * Other C0 controls (TAB kept), DEL, the rest of C1, and the bidirectional
 * formatting controls that reorder what a reader sees (Trojan Source).
 */
const CONTROLS =
  /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A line the Actions runner would read as a workflow command (`::name::`). */
const COMMAND_LINE = /^(\s*)::/gm;
/** The legacy `##[command]` form, which the runner matches anywhere in a line. */
const LEGACY_COMMAND = /##\[/g;
/**
 * An Azure Pipelines logging command (`##vso[area.action …]`): the agent finds
 * its prefix anywhere in a stdout line (`IndexOf`, ordinal), not only at the
 * start. Matched case-insensitively here; defanging more is harmless.
 */
const AZURE_COMMAND = /##vso\[/gi;

/** Quick test: is there anything to rewrite at all? */
const SUSPECT =
  /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]|^\s*::|##\[|##vso\[/im;

/**
 * A zero-width space: not whitespace to the Actions runner, so `\u200b::x::` is
 * no longer a command, and invisible where the text is read.
 */
const DEFANG = "\u200b";

/** Cut `text` to `max` characters without splitting a surrogate pair. */
function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function neutralise(text: string, breaks: string): string {
  return text
    .replace(ESCAPES, "")
    .replace(BREAKS, breaks)
    .replace(CONTROLS, "")
    .replace(COMMAND_LINE, `$1${DEFANG}::`)
    .replace(LEGACY_COMMAND, `#${DEFANG}#[`)
    .replace(AZURE_COMMAND, (m) => `#${DEFANG}${m.slice(1)}`);
}

/**
 * One line of instance-sourced text, safe to print: ESC / CSI / OSC sequences
 * and C0 / C1 controls (TAB kept) and bidi controls are removed, every line
 * break becomes a space, a leading `::`, any `##[` and any `##vso[` are
 * defanged so a CI log parser never reads a workflow or logging command, and
 * the result is capped at `max` characters. Text with none of these is
 * returned unchanged.
 */
export function sanitizeText(
  text: string,
  max: number = MAX_MESSAGE_LENGTH,
): string {
  // A non-string (a malformed result read from a file) is left for the
  // caller's own validation rather than thrown on here.
  if (typeof text !== "string") return text;
  const clean = SUSPECT.test(text) ? neutralise(text, " ") : text;
  return cap(clean, max);
}

/**
 * Like {@link sanitizeText}, but line breaks are kept (as `\n`) and each line
 * is defanged on its own, for multi-line messages such as a top-level error.
 * Not capped.
 */
export function sanitizeLines(text: string): string {
  if (typeof text !== "string") return text;
  return SUSPECT.test(text) ? neutralise(text, "\n") : text;
}

/** `1 warning`, `2 warnings`: a count with its noun in the right number. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}
