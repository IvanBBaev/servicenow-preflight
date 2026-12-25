/**
 * The duration format every flag and option shares: `<number><unit>` with
 * unit `ms`, `s`, `m`, `h`, `d` or `w` (`500ms`, `30s`, `45m`, `1.5h`).
 */

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** The format as a pattern (surrounding whitespace is ignored). */
export const DURATION_PATTERN = /^\s*\d+(?:\.\d+)?(?:ms|s|m|h|d|w)\s*$/;

/** `text` in milliseconds, or `undefined` when it is not a duration. */
export function parseDurationMs(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/.exec(text.trim());
  const amount = match?.[1];
  const unitMs = match?.[2] !== undefined ? UNIT_MS[match[2]] : undefined;
  if (amount === undefined || unitMs === undefined) return undefined;
  return Number.parseFloat(amount) * unitMs;
}
