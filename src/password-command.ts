import { execFile, type ChildProcess } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { isAbsolute } from "node:path";

/**
 * N-30: the credential helper. `SNPF_PASSWORD_CMD` names a command that
 * prints the basic-auth password (Keychain, 1Password, `pass`, a vault CLI)
 * instead of keeping it in `.env`.
 *
 * The command is a repository-independent setting: it is read from the real
 * environment only, and `src/config.ts` refuses it in `.env` or the config
 * file, so a cloned repository cannot make the tool run a program. It runs
 * through `execFile` (no shell), with a timeout, stdin closed, and its stdout
 * and stderr captured: neither is ever printed, logged, traced or put into
 * an error message, and neither is the command line (it may hold a secret).
 * Errors name the variable and the exit status only.
 */

/** The variable that names the password command. */
export const PASSWORD_COMMAND = "SNPF_PASSWORD_CMD";

/** How long the command may run before it is stopped (interactive unlocks included). */
export const PASSWORD_COMMAND_TIMEOUT_MS = 60_000;

/** The most output accepted from the command. */
const MAX_OUTPUT_BYTES = 64 * 1024;

/** A failure of the password command; the message names the variable only. */
export class PasswordCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasswordCommandError";
  }
}

/**
 * Split a command line into argv without a shell. Whitespace separates
 * arguments; `'…'` is literal; `"…"` is literal except that `\"` is a quote;
 * a backslash anywhere else is an ordinary character (Windows paths keep
 * theirs); quoted and unquoted parts next to each other join into one
 * argument. Nothing is expanded: no `$VAR`, `~`, globs, pipes or
 * redirections. An unterminated quote or an empty line is an error.
 */
export function splitCommandLine(value: string, label: string): string[] {
  const argv: string[] = [];
  let current = "";
  let inArg = false;
  let i = 0;
  while (i < value.length) {
    const ch = value[i]!;
    if (/\s/.test(ch)) {
      if (inArg) argv.push(current);
      current = "";
      inArg = false;
      i += 1;
      continue;
    }
    inArg = true;
    if (ch === "'" || ch === '"') {
      const close = scanQuoted(value, i, ch);
      if (close === undefined) {
        throw new PasswordCommandError(
          `${label} has an unterminated ${ch} quote.`,
        );
      }
      current += close.text;
      i = close.end + 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (inArg) argv.push(current);
  if (argv.length === 0 || argv[0] === "") {
    throw new PasswordCommandError(`${label} names no program.`);
  }
  return argv;
}

/** The text of the quoted run starting at `start`, and its closing index. */
function scanQuoted(
  value: string,
  start: number,
  quote: string,
): { text: string; end: number } | undefined {
  let text = "";
  for (let i = start + 1; i < value.length; i++) {
    const ch = value[i]!;
    if (quote === '"' && ch === "\\" && value[i + 1] === '"') {
      text += '"';
      i += 1;
      continue;
    }
    if (ch === quote) return { text, end: i };
    text += ch;
  }
  return undefined;
}

/**
 * Why `program` (argv[0]) may not be run, or `undefined`. It must be an
 * absolute path or a bare name looked up on `PATH`: a relative path such as
 * `./get-pass` or `bin/get-pass` would resolve inside whatever repository the
 * tool runs in. On Windows a `.cmd` / `.bat` file cannot run without a shell
 * (Node refuses it since CVE-2024-27980), so it is refused here with a hint.
 */
export function programProblem(
  program: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const windows = platform === "win32";
  const absolute = windows
    ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(program)
    : isAbsolute(program);
  const hasSeparator = windows ? /[\\/]/.test(program) : program.includes("/");
  if (!absolute && hasSeparator) {
    return "must name the program by absolute path or by a bare name on PATH, not by a relative path";
  }
  if (windows && /\.(?:cmd|bat)$/i.test(program)) {
    return "names a .cmd or .bat file, which cannot run without a shell; point it at the .exe, or run a script through its interpreter (node, powershell -File, python)";
  }
  return undefined;
}

/** The program's output as the password: trailing line breaks removed. */
function passwordOf(stdout: Buffer, label: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  } catch {
    throw new PasswordCommandError(
      `${label} printed output that is not UTF-8.`,
    );
  }
  const value = text.replace(/[\r\n]+$/, "");
  if (value.trim() === "") {
    throw new PasswordCommandError(`${label} printed no password.`);
  }
  if (/[\r\n]/.test(value)) {
    // A whole entry (`pass show` prints the password, then metadata) is
    // refused rather than guessed at.
    throw new PasswordCommandError(
      `${label} printed more than one line; it must print the password only.`,
    );
  }
  return value;
}

/**
 * The argv of the password command `value`, checked without starting it: a
 * {@link PasswordCommandError} when it does not parse or names a program that
 * may not be run (see {@link programProblem}).
 */
export function parsePasswordCommand(
  value: string,
  label: string,
): [string, ...string[]] {
  const argv = splitCommandLine(value, label) as [string, ...string[]];
  const problem = programProblem(argv[0]);
  if (problem) throw new PasswordCommandError(`${label} ${problem}.`);
  return argv;
}

/** Options for {@link runPasswordCommand}. */
export interface PasswordCommandOptions {
  /** The variable name, for messages (e.g. `SNPF_DEV_PASSWORD_CMD`). */
  label: string;
  /** The environment the command runs with: the real one, never `.env`. */
  env: NodeJS.ProcessEnv;
  /** Default {@link PASSWORD_COMMAND_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * Run the password command `value` and resolve to the password it prints.
 * Rejects with a {@link PasswordCommandError} — naming `opts.label` and the
 * exit status or error code, never the command, its arguments or its output
 * — when the program cannot start, exits non-zero or on a signal, runs past
 * the timeout (it is then killed), prints more than 64 KiB, prints nothing
 * but whitespace, or prints more than one line.
 *
 * The working directory is the user's home directory, not the project: on
 * Windows a bare program name is looked up in the working directory first.
 */
export async function runPasswordCommand(
  value: string,
  opts: PasswordCommandOptions,
): Promise<string> {
  const { label } = opts;
  const [program, ...args] = parsePasswordCommand(value, label);
  const timeoutMs = opts.timeoutMs ?? PASSWORD_COMMAND_TIMEOUT_MS;

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    let child: ChildProcess;
    try {
      child = execFile(
        program,
        args,
        {
          cwd: homedir() || tmpdir(),
          env: { ...opts.env },
          encoding: "buffer",
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
          shell: false,
        },
        (err, stdout) => {
          settle(() => {
            if (err) {
              reject(failure(err, label));
              return;
            }
            try {
              resolve(passwordOf(stdout, label));
            } catch (e) {
              reject(
                e instanceof Error
                  ? e
                  : new PasswordCommandError(`${label} failed.`),
              );
            }
          });
        },
      );
    } catch (err) {
      // A synchronous spawn failure (EINVAL for an argument Node refuses).
      reject(failure(err as { code?: unknown }, label));
      return;
    }
    // The command gets no input: a helper that reads stdin sees EOF rather
    // than waiting for a terminal it does not have.
    child.stdin?.end();
    child.stdin?.on("error", () => {});
    // Set before any callback of the child can run: those are asynchronous.
    const timer = setTimeout(() => {
      settle(() => {
        // Stop it and drop the pipes, so a grandchild that keeps them open
        // cannot hold the run either.
        child.kill("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(
          new PasswordCommandError(
            `${label} did not finish within ${Math.ceil(timeoutMs / 1000)} s and was stopped.`,
          ),
        );
      });
    }, timeoutMs);
  });
}

/**
 * The error for a failed run. `execFile`'s own message holds the command line
 * and the program's stderr, so it is never used: only the code or status.
 */
function failure(
  err: { code?: unknown; signal?: NodeJS.Signals | null },
  label: string,
): PasswordCommandError {
  const code: unknown = err.code;
  if (typeof code === "number") {
    return new PasswordCommandError(
      `${label} exited with status ${code}; its output is not shown.`,
    );
  }
  if (err.signal) {
    return new PasswordCommandError(
      `${label} was stopped by ${err.signal}; its output is not shown.`,
    );
  }
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new PasswordCommandError(
      `${label} printed more than ${MAX_OUTPUT_BYTES / 1024} KiB; it must print the password only.`,
    );
  }
  if (code === "ENOENT") {
    return new PasswordCommandError(
      `${label} could not be started: the program was not found (ENOENT).`,
    );
  }
  if (code === "EACCES") {
    return new PasswordCommandError(
      `${label} could not be started: the program is not executable (EACCES).`,
    );
  }
  return new PasswordCommandError(
    `${label} could not be started (${typeof code === "string" ? code : "unknown error"}).`,
  );
}
