/**
 * The signature of a sealed run: an HMAC over the run as the JSON report
 * holds it, made with a key from the environment.
 *
 * The seal's digest (`src/seal.ts`) is not signed, so whoever can edit the
 * report can edit the seal, or turn a failed run into a passed one. With
 * `SNPF_SEAL_KEY` set, `run` signs every run that carries a seal and
 * `verify` refuses a report whose run is unsigned or does not match. The
 * signature covers the whole run object (instance, URL, report with its
 * results, summary and seal, timings, replay), so any edit breaks it. It
 * does not cover the envelope around the runs (`generatedAt`, `tool`, the
 * top-level `ok`).
 *
 * It is a shared-secret signature: whoever holds the key can sign. It says
 * the report was written by a holder of the key and not changed since; it
 * does not say who that was. The key is read from the real environment only,
 * never from `.env` or the config file, and is never printed.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { UsageError } from "./config.js";

/** The environment variable that holds the signing key. */
export const SEAL_KEY_ENV = "SNPF_SEAL_KEY";

/** The shortest key accepted, in characters. */
export const MIN_SEAL_KEY_LENGTH = 32;

/** The signature's algorithm id. */
export const SEAL_SIGNATURE_ALGORITHM = "hmac-sha256" as const;

/** The first line of the signed text: the encoding's version. */
const DOMAIN = "holdshort-seal-signature-v1";

/** How deep a run may nest (a report is untrusted input on `verify`). */
const MAX_DEPTH = 64;

const HEX = /^[0-9a-f]{64}$/;

/** A run cannot be encoded for signing (nested too deep). */
export class SealSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealSignatureError";
  }
}

/**
 * The signing key in `env`, or `undefined` when it is unset or empty. A key
 * shorter than {@link MIN_SEAL_KEY_LENGTH} characters is a usage error: a
 * short key would give a signature that looks like protection and is not.
 * The message never holds the key.
 */
export function sealKeyFrom(env: NodeJS.ProcessEnv): string | undefined {
  const key = env[SEAL_KEY_ENV];
  if (key === undefined || key === "") return undefined;
  if (key.length < MIN_SEAL_KEY_LENGTH) {
    throw new UsageError(
      `${SEAL_KEY_ENV} is shorter than ${String(MIN_SEAL_KEY_LENGTH)} characters. Use a random key, for example the output of "openssl rand -hex 32".`,
    );
  }
  return key;
}

/**
 * `value` as canonical JSON: object keys sorted, arrays in order, no
 * whitespace, `undefined` members dropped (as `JSON.stringify` drops them).
 */
function canonical(value: unknown, depth: number): string {
  if (depth > MAX_DEPTH) {
    throw new SealSignatureError("The run is nested too deep to sign.");
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonical(item === undefined ? null : item, depth + 1)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        (key) => `${JSON.stringify(key)}:${canonical(record[key], depth + 1)}`,
      );
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** `run` without `report.seal.signature`; nothing is modified. */
function withoutSignature(run: Record<string, unknown>): unknown {
  const report = run.report;
  if (typeof report !== "object" || report === null) return run;
  const seal = (report as Record<string, unknown>).seal;
  if (typeof seal !== "object" || seal === null) return run;
  const rest = Object.fromEntries(
    Object.entries(seal).filter(([key]) => key !== "signature"),
  );
  return { ...run, report: { ...report, seal: rest } };
}

/**
 * The signature of `run` under `key`: lower-case hex HMAC-SHA256 over the
 * version line and the run's canonical JSON, the run taken as it reads back
 * from the report (a JSON round trip) and without any signature it carries.
 */
export function signRun(run: object, key: string): string {
  const asWritten = JSON.parse(JSON.stringify(run)) as Record<string, unknown>;
  return createHmac("sha256", key)
    .update(`${DOMAIN}\n${canonical(withoutSignature(asWritten), 0)}`)
    .digest("hex");
}

/** What a run's signature turned out to be. */
export type SignatureState =
  /** The run carries no signature. */
  | "absent"
  /** The run is signed and no key was given to check it with. */
  | "unchecked"
  /** The signature matches the run under the key. */
  | "verified"
  /** The run is signed, and not with this key or not in this form. */
  | "mismatch";

/**
 * Check the signature of a run read from a report (untrusted input). A
 * signature that is not an `hmac-sha256` one of 64 hex digits is a
 * `mismatch`, as is a run that cannot be encoded.
 */
export function signatureState(
  run: Record<string, unknown>,
  key: string | undefined,
): SignatureState {
  const report = run.report as Record<string, unknown> | undefined;
  const seal = report?.seal as Record<string, unknown> | undefined;
  const signature = seal?.signature;
  if (signature === undefined) return "absent";
  if (key === undefined) return "unchecked";
  if (typeof signature !== "object" || signature === null) return "mismatch";
  const { algorithm, value } = signature as Record<string, unknown>;
  if (
    algorithm !== SEAL_SIGNATURE_ALGORITHM ||
    typeof value !== "string" ||
    !HEX.test(value)
  ) {
    return "mismatch";
  }
  let expected: string;
  try {
    expected = signRun(run, key);
  } catch (err) {
    // RangeError: nesting deep enough to exhaust the stack while encoding.
    if (err instanceof SealSignatureError || err instanceof RangeError) {
      return "mismatch";
    }
    throw err;
  }
  return timingSafeEqual(Buffer.from(expected), Buffer.from(value))
    ? "verified"
    : "mismatch";
}
