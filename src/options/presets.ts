/**
 * Built-in presets: policies that ship with the tool, named in `extends` as
 * `holdshort:<name>` next to (or instead of) local base files.
 *
 * A preset is a config object like any base, so the merge rules of
 * `src/options/extends.ts` apply to it unchanged: list it first and the
 * repository's own file still wins. A preset holds policy only (`severity`,
 * `failOn`), never a target, a credential, a proxy or a baseline.
 *
 * The content is derived from the check catalogue, not listed by hand, so a
 * check added later is covered without touching this file. `config presets`
 * prints what each one holds in the installed version.
 */
import type { Check } from "../types.js";
import { PRESET_PREFIX } from "./extends.js";

/** One built-in preset. */
export interface Preset {
  /** One sentence on what the preset is for. */
  description: string;
  /** The config it contributes. */
  config: Record<string, unknown>;
}

/**
 * The built-in presets for a set of checks, keyed by the name after
 * {@link PRESET_PREFIX}.
 *
 * - `store`: every advisory check that maps to a rule of the certification
 *   checklist is reported as `fail`. A Store submission is reviewed against
 *   that checklist, so a finding there is a reason for rejection, not a note.
 *   Advisory checks without a rule id, and every blocker, stay as they are.
 * - `strict`: `failOn: "warn"`, so a warning no baseline accepted fails the
 *   run. Rows keep their statuses.
 */
export function builtinPresets(
  checks: readonly Check[],
): Record<string, Preset> {
  const severity: Record<string, string> = {};
  for (const check of checks) {
    if (check.meta?.severity === "advisory" && check.meta.rule !== undefined) {
      severity[check.name] = "fail";
    }
  }
  return {
    store: {
      description:
        "Store certification: every advisory check that maps to a certification checklist rule is reported as fail.",
      config: { severity },
    },
    strict: {
      description:
        'A warning that no baseline accepted fails the run (failOn: "warn").',
      config: { failOn: "warn" },
    },
  };
}

/** The presets as `config presets` prints them: full names, then content. */
export function renderPresets(
  checks: readonly Check[],
): Record<string, Preset> {
  return Object.fromEntries(
    Object.entries(builtinPresets(checks)).map(([name, preset]) => [
      `${PRESET_PREFIX}${name}`,
      preset,
    ]),
  );
}
