/** An ISO date-time (`2026-10-01T12:00`) that names no zone or offset. */
const ZONELESS = /T[\d:.]+$/;

/**
 * `Date.parse` for an ISO date or date-time, reading one without an offset as
 * UTC. The platform reads a date alone as UTC but a date-time as local time,
 * so the same file or flag would mean another moment on another machine.
 * `NaN` when the text is not a date.
 */
export function parseIsoUtc(text: string): number {
  return Date.parse(ZONELESS.test(text) ? `${text}Z` : text);
}
