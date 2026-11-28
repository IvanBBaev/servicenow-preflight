/**
 * RR-35 (DX-6): `servicenow-preflight demo` — the default checks replayed
 * offline against `recordings/demo/`, a recording of a small synthetic scoped
 * app shipped in the package. No config, credentials, environment or network
 * is read: the run is the same on every machine. The recording is regenerated
 * by `scripts/record-demo.mjs` (`npm run record:demo`).
 */
import { fileURLToPath } from "node:url";
import { defaultChecks } from "./checks/index.js";
import { evaluate } from "./core/evaluate.js";
import { readRecording } from "./fixtures/recording.js";
import { PLACEHOLDER_ORIGIN } from "./fixtures/redact.js";
import { createReplayClient } from "./fixtures/replay.js";
import { runPreflight } from "./index.js";
import type { PreflightContext, PreflightReport, ReplayInfo } from "./types.js";

/** The scope of the synthetic app the demo recording holds. */
export const DEMO_SCOPE = "x_demo_app";

/** The synthetic update set the demo app ships in. */
export const DEMO_UPDATE_SET = "de000000000000000000000000000500";

/** The banner every demo output starts with. */
export const DEMO_BANNER =
  "DEMO: offline run against bundled synthetic sample data (scope x_demo_app); no instance, credentials or network are used.";

/** What a replay answers when the recording lacks a request. */
const MISS = "No recorded response";

/** The bundled recording's directory (`recordings/demo/` in the package). */
export function demoDir(): string {
  return fileURLToPath(new URL("../recordings/demo/", import.meta.url));
}

/** A demo run: the evaluated report and where it was replayed from. */
export interface DemoRun {
  report: PreflightReport;
  replay: ReplayInfo;
}

/**
 * Run the default checks against the bundled demo recording. Throws when the
 * recording is missing, malformed or lacks a request a check makes — the
 * package is then broken, and a half-answered demo would mislead.
 */
export async function runDemo(): Promise<DemoRun> {
  const dir = demoDir();
  const replay: ReplayInfo = {
    dir: "recordings/demo (bundled)",
    recordedAt: readRecording(dir).recordedAt,
  };
  const ctx: PreflightContext = {
    instanceUrl: PLACEHOLDER_ORIGIN,
    http: createReplayClient(dir, { cache: true }),
    scope: DEMO_SCOPE,
    updateSetId: DEMO_UPDATE_SET,
    replay,
    select: {},
  };
  const raw = await runPreflight(ctx, defaultChecks);
  const missed = raw.results.filter((r) => r.message.includes(MISS));
  if (missed.length > 0) {
    const names = missed.map((r) => r.name).join(", ");
    throw new Error(
      `The bundled demo recording is incomplete: ${names} made a request it does not hold. Re-record it with "npm run record:demo".`,
    );
  }
  // The default threshold, and no policy or baseline: the sample shows what
  // a plain first run reports.
  const { report } = evaluate(raw, { failOn: "fail", now: new Date() });
  return { report, replay };
}

/**
 * The closing lines of the pretty demo output: what the failures would mean
 * on a real run, and where to go next.
 */
export function demoFooter(report: PreflightReport): string {
  const { fail } = report.summary;
  const outcome =
    fail > 0
      ? `The sample app fails ${fail} check${fail === 1 ? "" : "s"} on purpose. A real run would exit 1;\nthe demo always exits 0.`
      : "Every check passed.";
  return [
    "",
    outcome,
    "Read about a check: servicenow-preflight explain <check>",
    "Now point it at your instance: servicenow-preflight init",
    "",
  ].join("\n");
}
