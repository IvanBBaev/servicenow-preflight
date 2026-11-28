/**
 * Platform facts the suite branches on (RR-41: CI runs it on windows-latest
 * and macos-latest too). Each flag names a POSIX feature that Windows lacks,
 * so a test asserts the behaviour where it exists instead of being skipped
 * as a whole.
 */
import assert from "node:assert/strict";
import { statSync } from "node:fs";

const WINDOWS = process.platform === "win32";

/**
 * Windows has no POSIX permission bits: chmod only toggles read-only, and
 * stat reports 0o666 or 0o444 whatever mode was asked for.
 */
export const POSIX_MODES = !WINDOWS;

/**
 * `child.kill("SIGINT")` on Windows ends the child outright, so its SIGINT
 * handler never runs and there is no exit 130 to assert.
 */
export const POSIX_SIGNALS = !WINDOWS;

/**
 * The release workflow's shell steps run on ubuntu-latest only. On Windows
 * `bash` may be Git Bash or the WSL launcher, neither of which is the shell
 * those steps are written for.
 */
export const RELEASE_SHELL = !WINDOWS;

/** Assert `path`'s permission bits where the platform has them. */
export function assertMode(path, expected, message) {
  if (!POSIX_MODES) return;
  assert.equal(statSync(path).mode & 0o777, expected, message);
}
