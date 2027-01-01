/**
 * ServiceNow release families, oldest first (ADD-13 / F-C-19).
 *
 * The platform names each annual release after a city/region in alphabetical
 * order, so the position in this list is the release order. `glide.buildname`
 * carries the family name ("Xanadu", "Washingtondc"); {@link releaseFamily}
 * maps such a value onto an entry here. Keep this module dependency-free so
 * other checks (F-C-20 `deprecated-apis`) can import it.
 */
export const FAMILY_ORDER: readonly string[] = [
  "Aspen",
  "Berlin",
  "Calgary",
  "Dublin",
  "Eureka",
  "Fuji",
  "Geneva",
  "Helsinki",
  "Istanbul",
  "Jakarta",
  "Kingston",
  "London",
  "Madrid",
  "New York",
  "Orlando",
  "Paris",
  "Quebec",
  "Rome",
  "San Diego",
  "Tokyo",
  "Utah",
  "Vancouver",
  "Washington DC",
  "Xanadu",
  "Yokohama",
  "Zurich",
  "Australia",
  "Brazil",
];

/** Lowercase letters only: "Washington DC" and "Washingtondc" compare equal. */
function normalise(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, "");
}

const BY_KEY = new Map(FAMILY_ORDER.map((f) => [normalise(f), f]));
// The family is often written without its "DC" suffix.
BY_KEY.set("washington", "Washington DC");

/**
 * Map a release name (a `glide.buildname` value or a configured family) to its
 * canonical {@link FAMILY_ORDER} entry, or `undefined` when it is not a known
 * family. Matching ignores case, spaces and punctuation; when the whole value
 * does not match, the longest run of leading words that names a family wins,
 * so a suffix is ignored for one-word and multi-word families alike
 * ("Xanadu Patch 3" → "Xanadu", "San Diego Patch 3" → "San Diego",
 * "Washington DC Patch 1" → "Washington DC").
 */
export function releaseFamily(name: string): string | undefined {
  // A `glide.war` value names the family after a `glide-` prefix
  // ("glide-yokohama-12-18-2024__patch1-…"); drop it so the war reads too.
  const value = name.trim().replace(/^glide-/i, "");
  const whole = BY_KEY.get(normalise(value));
  if (whole) return whole;
  const words = value.split(/[^A-Za-z]+/).filter((w) => w !== "");
  for (let count = words.length - 1; count > 0; count--) {
    const family = BY_KEY.get(normalise(words.slice(0, count).join("")));
    if (family) return family;
  }
  return undefined;
}

/**
 * Compare two families by release order: negative when `a` is older than
 * `b`, zero when equal, positive when newer. Each side is read through
 * {@link releaseFamily} first, so case, spacing and a patch suffix do not
 * matter ("xanadu" equals "Xanadu Patch 3"). A side that names no known
 * family returns `null` — never an "oldest" ordering (RR-65, CFG-19).
 */
export function compareFamilies(a: string, b: string): number | null {
  const fa = releaseFamily(a);
  const fb = releaseFamily(b);
  if (fa === undefined || fb === undefined) return null;
  return FAMILY_ORDER.indexOf(fa) - FAMILY_ORDER.indexOf(fb);
}

/** The release position a `glide.war` value pins: family, patch and hotfix. */
export interface WarTuple {
  /** Canonical {@link FAMILY_ORDER} entry. */
  family: string;
  /** Patch number; `0` for the family's base build. */
  patch: number;
  /** Hotfix number within the patch; `0` when none. */
  hotfix: number;
}

const WAR = /^glide-([a-z]+(?:-[a-z]+)*)-\d{2}-\d{2}-\d{4}(.*)$/i;

/**
 * Read a `glide.war` value such as
 * `glide-yokohama-12-18-2024__patch1-hotfix2-02-03-2025_….zip` into its
 * {@link WarTuple}, or `undefined` when it does not have that shape or names
 * no known family (RR-65, ST-12). A war with no `__patch` marker is the
 * family's base build (patch 0).
 */
export function parseWar(war: string): WarTuple | undefined {
  const m = WAR.exec(war.trim());
  if (!m) return undefined;
  // The date delimits the complete family field. A leading-word match
  // intended for free-form build names would accept "yokohama-preview"
  // as proof of a release and could falsely block a promotion.
  const family = BY_KEY.get(normalise(m[1] as string));
  if (family === undefined) return undefined;
  const rest = m[2] as string;
  // Read one pair together. Independent matches could combine a patch with
  // another patch's hotfix and falsely identify a downgrade.
  const tag = /__patch(\d+)(?:-hotfix(\d+))?(?=$|[-_]|\.[a-z])/i.exec(rest);
  const other = tag ? rest.replace(tag[0], "") : rest;
  if (/patch|hotfix/i.test(other)) return undefined;
  const patch = Number(tag?.[1] ?? 0);
  const hotfix = Number(tag?.[2] ?? 0);
  if (!Number.isSafeInteger(patch) || !Number.isSafeInteger(hotfix)) {
    return undefined;
  }
  return { family, patch, hotfix };
}

/**
 * Order two war tuples: negative when `a` is older, zero when equal,
 * positive when newer.
 */
export function compareWars(a: WarTuple, b: WarTuple): number {
  return (
    FAMILY_ORDER.indexOf(a.family) - FAMILY_ORDER.indexOf(b.family) ||
    a.patch - b.patch ||
    a.hotfix - b.hotfix
  );
}
