/**
 * Shared dot-separated version parsing and comparison.
 *
 * Extracted from the `scoped-app-deps` check so every consumer — the
 * dependency check and the sync/drift promote gate's app-version parity
 * (OPP-5) — compares versions with identical semantics (CC-43). Keep this
 * module dependency-free; it is pure string/number logic.
 */

/**
 * A version as read: an optional leading `v`, a dotted numeric core, an
 * optional semver pre-release and an optional build suffix (RR-65, CFG-19).
 * Whitespace around the core's segments is tolerated.
 */
const VERSION =
  /^[vV]?(\d+(?:\s*\.\s*\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** A parsed version: the exact numeric core and the pre-release identifiers. */
interface ParsedVersion {
  core: bigint[];
  prerelease?: string[];
}

/** Parse a version into its exact parts, or `null` when it is not one. */
function parseParts(version: string): ParsedVersion | null {
  const m = VERSION.exec(version.trim());
  if (!m) return null;
  const core = (m[1] as string).split(".").map((s) => BigInt(s.trim()));
  return m[2] === undefined ? { core } : { core, prerelease: m[2].split(".") };
}

/**
 * Parse a version into its numeric core segments, or `null` when it is not a
 * version (a non-numeric segment, an empty string, a malformed suffix).
 * Returning `null` — rather than silently coercing a non-numeric segment to 0
 * — lets the caller surface "cannot parse" instead of a misleading comparison
 * (CC-43). A leading `v`, a semver pre-release (`-rc.1`) and a build suffix
 * (`+42`) are accepted and dropped from the result (RR-65, CFG-19); use
 * {@link compareVersions} to order versions, which honours the pre-release and
 * compares segments of any size exactly (this result is a `number[]` and so
 * rounds a segment above 2^53).
 */
export function parseVersion(version: string): number[] | null {
  const parsed = parseParts(version);
  return parsed ? parsed.core.map((n) => Number(n)) : null;
}

/** Order two bigints as -1 / 0 / 1. */
function sign(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compare two semver pre-release tags; `undefined` (a release) sorts above any
 * pre-release, numeric identifiers below alphanumeric ones, numeric ones by
 * value and alphanumeric ones by code unit.
 */
function comparePrerelease(a?: string[], b?: string[]): number {
  if (a === undefined) return b === undefined ? 0 : 1;
  if (b === undefined) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const pa = a[i];
    const pb = b[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) {
      const order = sign(BigInt(pa), BigInt(pb));
      if (order !== 0) return order;
      continue;
    }
    if (na !== nb) return na ? -1 : 1;
    return pa < pb ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two versions. Returns `-1` when `a < b`, `0` when equal, `1` when
 * `a > b`, or `null` when either side is not a version {@link parseVersion}
 * reads (CC-43). The numeric core compares segment by segment, exactly at any
 * size (RR-65, ST-26), with shorter versions zero-padded (`"1.2"` equals
 * `"1.2.0"`); an equal core then orders by the semver pre-release, which sorts
 * below the release (`1.2.3-rc.1` < `1.2.3`). A build suffix is ignored.
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseParts(a);
  const pb = parseParts(b);
  if (pa === null || pb === null) return null;
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i++) {
    const order = sign(pa.core[i] ?? 0n, pb.core[i] ?? 0n);
    if (order !== 0) return order;
  }
  return comparePrerelease(pa.prerelease, pb.prerelease);
}
