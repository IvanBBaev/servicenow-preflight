/**
 * ServiceNow REST client used by every preflight check.
 *
 * Checks NEVER call `fetch` directly — they call `ctx.http` (an {@link SnClient}).
 * This keeps checks pure and unit-testable: production wires a real client via
 * {@link createSnClient}; tests wire an in-memory one via `createFakeSnClient`
 * (see `./fake.js`). The interface is intentionally small — a Table API surface,
 * a CI/CD helper, and a low-level `request` escape hatch — so a fake can
 * implement it fully.
 */

import { request as httpsRequest } from "node:https";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
} from "node:http";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { isIP, type Socket } from "node:net";
import { createSign } from "node:crypto";

import {
  abortReason,
  anySignal,
  raceAbort,
  systemClock,
  type Clock,
} from "./abort.js";
import { createLimiter, limitProblem, type Limiter } from "./limiter.js";
import { createReadCache, deepFreeze, readKey } from "./cache.js";
import { diagnoseAuthFailure } from "./diagnose.js";
import {
  decodeBase32,
  totpForWindow,
  totpOptionsProblem,
  totpWindow,
} from "./totp.js";
import { openProxyTunnel, parseProxyUrl, resolveProxy } from "./proxy.js";
import { MAX_DETAIL_LENGTH, sanitizeText } from "../text.js";
import {
  cacheScope,
  httpTraced,
  publishCacheHit,
  publishHttp,
} from "../trace.js";

/**
 * How the client authenticates to the instance.
 *
 * `basic`, `oauth` (a pre-issued bearer token) and `apikey` attach a header
 * directly and never touch the network to authenticate. The `oauth-*` grant
 * flows acquire a bearer token from the OAuth token endpoint
 * (`${instanceOrigin}/oauth_token.do` by default) on first use, then cache it
 * until it expires and re-acquire it on a 401. Mutual TLS is orthogonal — it is
 * configured via {@link SnClientConfig.tls} and composes with any of these.
 */
export type SnAuth =
  | { kind: "basic"; user: string; pass: string; mfa?: SnMfa }
  | { kind: "oauth"; token: string }
  | { kind: "apikey"; apiKey: string }
  | ({
      kind: "oauth-password";
      clientId: string;
      clientSecret: string;
      user: string;
      pass: string;
    } & OAuthGrantCommon)
  | ({
      kind: "oauth-client";
      clientId: string;
      clientSecret: string;
    } & OAuthGrantCommon)
  | ({
      kind: "oauth-refresh";
      clientId: string;
      clientSecret: string;
      refreshToken: string;
    } & OAuthGrantCommon)
  | ({
      kind: "oauth-jwt";
      clientId: string;
      clientSecret?: string;
      /** A pre-signed JWT assertion. When set, no signing is performed. */
      assertion?: string;
      /** PEM private key used to sign the assertion (RS256) when `assertion` is absent. */
      privateKey?: string;
      /** Optional `kid` header on the signed assertion. */
      keyId?: string;
      /** `sub` claim — the user the token acts as. */
      subject?: string;
      /** `aud` claim (default: the token endpoint URL). */
      audience?: string;
      /** `iss` claim (default: `clientId`). */
      issuer?: string;
    } & OAuthGrantCommon);

/**
 * An MFA one-time password for a basic-auth account (F-X-11). Give either a
 * base32 TOTP seed, from which the client computes the current RFC 6238 code
 * for every request, or a one-shot `code` for a manual run. The code rides as
 * a password suffix (`pass + code`); see {@link presentMfaCode}.
 */
export interface SnMfa {
  /** Base32 TOTP seed (what an authenticator app is enrolled with). */
  totpSecret?: string;
  /** A fixed one-time code, used when no `totpSecret` is set. */
  code?: string;
  /** TOTP code length, 6..8 (default 6). */
  digits?: number;
  /** TOTP time step in seconds (default 30). */
  period?: number;
  /** Clock in epoch milliseconds (default `Date.now`); for tests. */
  now?: () => number;
}

/** Options shared by every OAuth grant flow. */
export interface OAuthGrantCommon {
  /** Override the token endpoint (default `${instanceOrigin}/oauth_token.do`). */
  tokenUrl?: string;
}

/** Transport-level client certificate for mutual TLS. */
export interface SnTls {
  /** Client certificate (PEM). */
  cert: string;
  /** Client private key (PEM). */
  key: string;
  /** CA bundle to trust for the server certificate (PEM), optional. */
  ca?: string;
  /** Passphrase for an encrypted private key, optional. */
  passphrase?: string;
}

/**
 * A Table API query result plus the platform metadata a security-conscious
 * caller needs. `rows` is exactly what {@link SnTable.query} returns.
 *
 * `totalCount` is the value of the `X-Total-Count` response header when the
 * instance sends it — the number of rows matching the query as computed by the
 * platform BEFORE ACL security-trimming.
 *
 * `securityTrimmed` is `true` when `totalCount` exceeds the number of visible
 * `rows`: the account was denied some rows by ACLs, so a short/empty result is
 * a permissions signal, not "no data". A least-privilege CI account reading an
 * admin-scoped table (e.g. `sys_security_acl`) is the canonical case a
 * preflight gate must not misread as "clean".
 */
export interface TableQueryResult {
  /** The visible rows — identical to what {@link SnTable.query} resolves to. */
  rows: Record<string, unknown>[];
  /** Pre-trim match count from `X-Total-Count`, when the instance sent it. */
  totalCount?: number;
  /** `true` when `totalCount > rows.length` (rows were ACL-trimmed away). */
  securityTrimmed: boolean;
}

/** Table API surface scoped to a single table (`ctx.http.table("incident")`). */
export interface SnTable {
  /**
   * Fetch a single record by `sys_id`. Resolves to the record's fields, or
   * `null` when the record does not exist (HTTP 404). A 2xx answer without an
   * object `result` rejects with {@link SnResponseError} (RR-38).
   */
  get(
    sysId: string,
    params?: Record<string, string>,
    opts?: SnCallOptions,
  ): Promise<Record<string, unknown> | null>;
  /**
   * Query records with ServiceNow `sysparm_*` params (e.g.
   * `{ sysparm_query: "active=true", sysparm_limit: "10" }`). Resolves to the
   * matching rows (possibly empty).
   */
  query(
    params?: Record<string, string>,
    opts?: SnCallOptions,
  ): Promise<Record<string, unknown>[]>;
  /**
   * Like {@link SnTable.query}, but also surfaces the `X-Total-Count` header and
   * a `securityTrimmed` signal (see {@link TableQueryResult}). Same pagination
   * and `sysparm_*` contract as `query`; use it when the caller must tell "no
   * matching rows" apart from "rows hidden by ACLs".
   */
  queryWithMeta(
    params?: Record<string, string>,
    opts?: SnCallOptions,
  ): Promise<TableQueryResult>;
}

/** Result of kicking off / reading a CI/CD test suite run. */
export interface CicdTestSuiteResult {
  /**
   * Normalised, lower-cased run status: `"success"`, `"failure"`,
   * `"canceled"`, or a pending state (`"pending"` / `"running"`). Derived from
   * the CI/CD numeric `status` / `status_label`.
   */
  status: string;
  /**
   * The `sys_atf_test_result.parent` id to scope per-test rows by,
   * resolved from the CI/CD `links.results.id`. Absent when the run did not
   * settle or the results link was not exposed — callers must NOT fall back to
   * scanning the whole `sys_atf_test_result` table.
   */
  resultId?: string;
  /** Raw CI/CD payload, retained for diagnostics (opaque). */
  results?: unknown;
}

/** CI/CD (Automated Test Framework) surface. */
/** How long `runTestSuite` waits for an async CI/CD run to settle. */
export interface CicdPollBudget {
  /** Progress polls before the run is reported as still pending. */
  maxPolls: number;
  /** Milliseconds between polls. */
  intervalMs: number;
}

/** Per-call options of {@link SnCicd.runTestSuite}. */
export interface SnCicdRunOptions extends SnCallOptions {
  /**
   * How long this call waits for the run to settle, in milliseconds, in
   * place of the client's `cicdMaxPolls`: the run is polled
   * `ceil(waitMs / cicdPollIntervalMs)` times (at least once). It applies to
   * this call only; the client's own budget is unchanged. With a poll
   * interval of 0 there is no time to divide, so `cicdMaxPolls` applies.
   */
  waitMs?: number;
}

export interface SnCicd {
  /** Run an ATF test suite by `sys_id` and resolve to its status/results. */
  runTestSuite(
    suiteSysId: string,
    opts?: SnCicdRunOptions,
  ): Promise<CicdTestSuiteResult>;
  /**
   * The poll budget `runTestSuite` applies when the call names no `waitMs`,
   * so a pending verdict can quote it.
   * Set by the real client; a fake may omit it.
   */
  readonly pollBudget?: CicdPollBudget;
}

/** A raw REST response: the HTTP status, the parsed JSON body, and headers. */
export interface SnRawResponse {
  status: number;
  body: unknown;
  /**
   * Response headers with lower-cased keys (e.g. `x-total-count`). Present on
   * the real client; a fake may omit it.
   */
  headers?: Record<string, string>;
}

/** Per-call options every {@link SnClient} method accepts. */
export interface SnCallOptions {
  /**
   * Cancels the call: an in-flight request is aborted and the call rejects
   * with {@link SnNetworkError} (its `cause` is the abort reason). Combines
   * with the client's own per-request timeout.
   */
  signal?: AbortSignal;
}

/** Options for a low-level {@link SnClient.request} call. */
export interface SnRequestOptions extends SnCallOptions {
  query?: Record<string, string>;
  body?: unknown;
}

/**
 * The client every check depends on. `table` and `cicd` are convenience
 * wrappers over `request`, which is the low-level escape hatch for any endpoint
 * not covered by a helper.
 */
export interface SnClient {
  /** Table API access scoped to `name` (e.g. `sys_update_set`). */
  table(name: string): SnTable;
  /** CI/CD helpers (ATF test suites). */
  cicd: SnCicd;
  /**
   * Perform a raw authenticated request. `path` is an absolute API path under
   * the instance origin, e.g. `/api/now/table/incident`. Resolves with the
   * status and parsed body for ANY status (it does not throw on 4xx/5xx); use
   * this when a check needs to inspect the status itself. The `table`/`cicd`
   * helpers, by contrast, throw {@link SnHttpError} on non-2xx.
   */
  request(
    method: string,
    path: string,
    opts?: SnRequestOptions,
  ): Promise<SnRawResponse>;
}

/** Base class for every error this client raises. */
export class SnError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Authentication failed (HTTP 401/403, or missing credentials). */
export class SnAuthError extends SnError {
  readonly status?: number;
  /**
   * Likely causes, most likely first (F-X-10). Set on every 401/403 the
   * client raises; empty for a configuration error raised before any request.
   */
  readonly diagnosis: readonly string[];
  constructor(
    message: string,
    status?: number,
    diagnosis: readonly string[] = [],
  ) {
    super(message);
    this.status = status;
    this.diagnosis = diagnosis;
  }
}

/** The instance could not be reached (DNS, connection, timeout). */
export class SnNetworkError extends SnError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/**
 * DX-12: a replay run asked for a request the recording does not hold. It is
 * an `SnNetworkError` so every check still fails closed on it, but its
 * message names the recording rather than an unreachable instance.
 */
export class SnReplayMissError extends SnNetworkError {}

/**
 * N-29: the run's request budget (`--max-requests`) was spent, so the client
 * refused to send the request. It is an `SnNetworkError` so every check still
 * fails closed on it; the CLI also marks the whole run partial and exits `3`,
 * whatever a check made of the refusal (see `RequestBudget`).
 */
export class SnBudgetError extends SnNetworkError {}

/** The instance returned a non-2xx HTTP status (other than 401/403). */
export class SnHttpError extends SnError {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * A response arrived with a successful (2xx) status but a body that is not the
 * expected JSON — the hallmark of a hibernating PDI's wake-up page or an
 * SSO/proxy interstitial answering `200` with HTML. It is raised instead of
 * letting the body degrade into `{ raw: text }` and then an empty result set: a
 * preflight gate that read "zero rows" from an instance it never actually
 * reached would pass against nothing. Fail closed and say so.
 */
export class SnResponseError extends SnError {
  /** The (successful-looking) HTTP status the non-JSON body arrived with. */
  readonly status: number;
  /** A short, secret-free snippet of the unexpected body, for diagnostics. */
  readonly bodySnippet: string;
  constructor(message: string, status: number, body: string) {
    super(message);
    this.status = status;
    this.bodySnippet = body.slice(0, 200);
  }
}

/**
 * Auto-pagination reached its safety cap before exhausting the result set. It is
 * raised instead of silently returning a truncated page: a caller acting on a
 * partial result (e.g. a preflight gate comparing state) would draw a wrong
 * conclusion, so the client fails closed and lets the caller narrow the query.
 */
export class SnTruncationError extends SnError {
  /** The row cap that was hit before the result set was exhausted. */
  readonly cap: number;
  constructor(message: string, cap: number) {
    super(message);
    this.cap = cap;
  }
}

/** Configuration for {@link createSnClient}. */
export interface SnClientConfig {
  /** Base URL of the instance, e.g. `https://dev12345.service-now.com`. */
  instanceUrl: string;
  /**
   * How to authenticate. Optional: when omitted the client sends no auth header
   * (valid when {@link tls} alone identifies the caller, or for an unauthenticated
   * probe that expects a 401).
   */
  auth?: SnAuth;
  /** Client certificate for mutual TLS (optional; composes with `auth`). */
  tls?: SnTls;
  /** Request timeout in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Poll interval while waiting for an async CI/CD run (default 2000). */
  cicdPollIntervalMs?: number;
  /**
   * Maximum CI/CD progress polls before giving up and reporting the run as
   * still pending (default 450). At the default 2000ms interval that is a
   * ~15-minute budget — chosen to cover a realistic ATF suite rather than the
   * old 2-minute ceiling, which abandoned any suite longer than a smoke test.
   * A longer suite should raise this (e.g. 900 ≈ 30 min); a fast CI lane can
   * lower it. Independent of the per-poll transient-error tolerance.
   */
  cicdMaxPolls?: number;
  /**
   * Maximum rows an auto-paginated `table().query()` will accumulate before it
   * fails closed with an {@link SnTruncationError} rather than silently
   * truncating (default 100000). A caller that genuinely wants more should page
   * explicitly with `sysparm_limit`/`sysparm_offset`.
   */
  maxRows?: number;
  /**
   * Most requests in flight at once, 1..64 (default: unlimited). Requests over
   * the cap queue in FIFO order (F-X-1).
   */
  maxInFlight?: number;
  /**
   * Requests started per second, 0.5..100 (default: unlimited). A 429 also
   * holds back every queued request for its `Retry-After` window.
   */
  rps?: number;
  /**
   * Share identical `table().query` / `queryWithMeta` reads for the client's
   * lifetime (F-X-2; default `false`). Concurrent identical reads make one
   * fetch, failures are never cached, and every caller gets its own rows array
   * over shared, frozen row objects. Use one client per run with it on.
   */
  cache?: boolean;
  /**
   * Outbound HTTP(S) forward proxy for reaching the instance (SR-5), e.g.
   * `http://proxy.example.com:3128` (Basic credentials may ride in the URL
   * userinfo — never logged, never echoed into errors). When set it outranks
   * every proxy environment variable; when omitted the standard variables
   * apply (`SNPF_PROXY`, then `HTTPS_PROXY`/`https_proxy` — see `./proxy.js`
   * for the full contract). `NO_PROXY`-style bypassing applies either way.
   */
  proxy?: string;
  /**
   * Extra proxy-bypass entries merged with `SNPF_NO_PROXY` and
   * `NO_PROXY`/`no_proxy`: comma-separated hostnames or host suffixes, each
   * with an optional `:port`, or `*` to force direct connections.
   */
  noProxy?: string;
  /**
   * Environment for the standard `HTTPS_PROXY`/`NO_PROXY` variables (default
   * `process.env`). Pass `loadConfig()`'s `env` so `.env` values apply.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * Accept a cleartext `http:` {@link instanceUrl} while {@link auth} or
   * {@link tls} is configured (SEC-7; default `false`). Without it such a
   * client is refused at construction, because the first request would send
   * the credentials unencrypted. Loopback hosts (`localhost`, `127.0.0.0/8`,
   * `[::1]`) are always accepted. CLI: `--allow-insecure-http` or
   * `SNPF_ALLOW_INSECURE_HTTP=1`.
   */
  allowInsecureHttp?: boolean;
}

/** Minimal response shape the client consumes (a subset of `fetch`'s Response). */
export interface TransportResponse {
  status: number;
  statusText: string;
  /** Response headers with lower-cased keys (both transports normalise to this). */
  headers: Record<string, string>;
  text(): Promise<string>;
}

/** Options for a transport call (a subset of `RequestInit`). */
export interface TransportInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Redirect policy handed to `fetch` (the client always sets `"error"`). */
  redirect?: RequestRedirect;
}

/**
 * The richer response the internal request pipeline threads through
 * ({@link createSnClient}). Adds the response headers and how many 429
 * Retry-After retries preceded this response (0 when none), on top of the
 * public {@link SnRawResponse} fields.
 */
interface RawResult {
  status: number;
  body: unknown;
  headers: Record<string, string>;
  rateLimitAttempts: number;
}

/**
 * A single HTTP round-trip. The default transport is the global `fetch`; when a
 * client cert is configured a `node:https` transport is used instead so the
 * client presents the certificate on the TLS socket.
 */
export type Transport = (
  url: string,
  init: TransportInit,
) => Promise<TransportResponse>;

/**
 * F-X-6: the internal transport seam. A config carrying this key has its
 * composed transport (proxy routing included) passed through the function, so
 * record mode can wrap it and replay mode can replace it. The key is a symbol
 * that `src/index.ts` does not export, so the public {@link SnClientConfig}
 * shape is unchanged.
 */
export const TRANSPORT_WRAP: unique symbol = Symbol("snpf.transportWrap");

/**
 * E-1: the internal clock seam. Retry-After and CI/CD poll waits, the limiter's
 * pacing and Retry-After HTTP-date parsing read this clock (default
 * {@link systemClock}), so tests can assert the waits a client requests without
 * measuring real time. Not exported from `src/index.ts`.
 */
export const CLOCK: unique symbol = Symbol("snpf.clock");

/**
 * N-29: the internal request-budget seam. A config carrying this key counts
 * every request the client sends (each page, each retry, each OAuth token
 * request, each CI/CD poll) against the budget, and refuses the request with
 * {@link SnBudgetError} once it is spent. The caller keeps the budget, so it
 * can tell afterwards that a request was refused even when a check turned
 * the refusal into a pass. Not exported from `src/index.ts`.
 */
export const REQUEST_BUDGET: unique symbol = Symbol("snpf.requestBudget");

/** The request budget a client counts against ({@link REQUEST_BUDGET}). */
export interface RequestCounter {
  /** Count one request, or throw {@link SnBudgetError} when spent. */
  take(): void;
}

/** {@link SnClientConfig} plus the internal transport, clock and budget seams. */
export type InternalClientConfig = SnClientConfig & {
  [TRANSPORT_WRAP]?: (inner: Transport) => Transport;
  [CLOCK]?: Clock;
  [REQUEST_BUDGET]?: RequestCounter;
};

/**
 * Normalise a set of response headers — a `fetch` `Headers`, a Node headers
 * object, or a plain record from a test fake — into a `Record` with lower-cased
 * keys. Tolerates `undefined` so a transport that reports no headers is fine.
 */
function headersToRecord(source: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!source || typeof source !== "object") return out;
  // A `fetch`/undici `Headers` exposes `forEach((value, key) => …)`.
  const iterable = source as {
    forEach?: (cb: (value: string, key: string) => void) => void;
  };
  if (typeof iterable.forEach === "function") {
    iterable.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  // A Node `IncomingHttpHeaders` / plain object: values are strings or string
  // arrays (a set-cookie style multi-value). Anything else is not a header value
  // and is skipped rather than coerced to `[object Object]`.
  for (const [key, value] of Object.entries(
    source as Record<string, unknown>,
  )) {
    if (typeof value === "string") {
      out[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      out[key.toLowerCase()] = value.join(", ");
    } else if (typeof value === "number" || typeof value === "boolean") {
      out[key.toLowerCase()] = String(value);
    }
  }
  return out;
}

/** The default transport — the global `fetch`, resolved at call time. */
const fetchTransport: Transport = async (url, init) => {
  const res = await globalThis.fetch(url, init);
  return {
    status: res.status,
    statusText: res.statusText,
    headers: headersToRecord(res.headers),
    text: () => res.text(),
  };
};

/**
 * Adapt a node `IncomingMessage` to the {@link TransportResponse} shape.
 * `node:https` never follows a redirect, so a 3xx is handed back as is — just
 * like the fetch path's `redirect: "manual"` — and the client refuses it in one
 * place ({@link redirectRefusal}, CC-31). Shared by the direct `node:https`
 * transport and the proxied tunnel transport (SR-5) so both keep identical
 * semantics.
 */
function nodeResponseAdapter(
  resolve: (res: TransportResponse) => void,
  reject: (err: Error) => void,
): (res: IncomingMessage) => void {
  return (res) => {
    const status = res.statusCode ?? 0;
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => {
      // RR-60 (HTTP-12): `fetch`'s `text()` strips a leading UTF-8 BOM (WHATWG
      // decode); do the same here, or `JSON.parse` fails on a BOM-prefixed body
      // and the mTLS/proxy transports reject what the fetch path accepts.
      const decoded = Buffer.concat(chunks).toString("utf8");
      const text =
        decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
      resolve({
        status,
        statusText: res.statusMessage ?? "",
        headers: headersToRecord(res.headers),
        text: () => Promise.resolve(text),
      });
    });
    // CC-8: a mid-body socket failure emits an 'error' on the response
    // stream. Without this listener Node throws it as an unhandled
    // 'error' event and crashes the process; route it to the same reject
    // path the request-level error uses (→ SnNetworkError).
    res.on("error", (err) => reject(err));
  };
}

/**
 * Wire an `AbortSignal` to destroy an in-flight node request, preserving the
 * reason's `name` (TimeoutError/AbortError) so the caller's timeout mapping
 * works identically to the fetch path. Shared by both node transports. The
 * listener is detached once the request closes (RR-60, HTTP-18), so a
 * long-lived signal does not collect one dead listener per request.
 */
function wireAbort(req: ClientRequest, signal: AbortSignal | undefined): void {
  if (!signal) return;
  const onAbort = (): void => {
    const reason = signal.reason as { name?: string; message?: string };
    const err = new Error(reason?.message ?? "The operation was aborted.");
    err.name = reason?.name ?? "AbortError";
    req.destroy(err);
  };
  if (signal.aborted) {
    onAbort();
    return;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  req.once("close", () => signal.removeEventListener("abort", onAbort));
}

/**
 * Build a `node:https` transport that presents `tls`'s client certificate. It
 * adapts an `https.request` round-trip to the same {@link TransportResponse}
 * shape the fetch path yields, and mirrors the abort/timeout signalling so the
 * caller's `SnNetworkError` mapping works identically.
 */
function createHttpsTransport(tls: SnTls): Transport {
  return (url, init) =>
    new Promise<TransportResponse>((resolve, reject) => {
      const u = new URL(url);
      const req = httpsRequest(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || 443,
          path: `${u.pathname}${u.search}`,
          method: init.method,
          headers: init.headers,
          cert: tls.cert,
          key: tls.key,
          ca: tls.ca,
          passphrase: tls.passphrase,
        },
        nodeResponseAdapter(resolve, reject),
      );
      wireAbort(req, init.signal);
      req.on("error", (err) => reject(err));
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
}

/** Strip the WHATWG-URL brackets off an IPv6 hostname for node dial options. */
function dialHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/**
 * Layer the end-to-end TLS session to the TARGET over an established proxy
 * tunnel. Full certificate + hostname verification applies exactly as on a
 * direct connection — the default `rejectUnauthorized` is untouched (OPP-5) —
 * and the mTLS client certificate (when configured) is presented on this inner
 * session, so the proxy never terminates the target TLS and never sees the
 * client key.
 *
 * An abort/timeout on `signal` is honoured during the handshake too: `tlsConnect`
 * has no built-in timeout and the tunnel socket would otherwise keep the inner
 * handshake hanging past the request deadline. On abort the half-open TLS socket
 * is destroyed and the promise rejects, preserving the reason's `name`
 * (TimeoutError/AbortError) so the client's timeout mapping is identical to a
 * direct connection. The listener is removed once the handshake settles, so a
 * later abort during the HTTP exchange is handled by the request, not here.
 */
function tlsOverTunnel(
  tunnel: Socket,
  hostname: string,
  tls: SnTls | undefined,
  signal?: AbortSignal,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    const host = dialHost(hostname);

    const abortError = (): Error => {
      const reason = signal?.reason as { name?: string; message?: string };
      const err = new Error(reason?.message ?? "The operation was aborted.");
      // Preserve the reason's name (TimeoutError/AbortError) so a handshake
      // timeout maps exactly like a direct-connection one.
      err.name = reason?.name ?? "AbortError";
      return err;
    };

    // Already aborted before the handshake even starts: reject without opening
    // the inner session (the caller destroys the tunnel).
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    let settled = false;
    let onAbort: (() => void) | undefined;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
      fn();
    };

    const tlsSocket = tlsConnect(
      {
        socket: tunnel,
        // `host` drives the certificate identity check (an IP target is
        // verified against the certificate's IP SANs).
        host,
        // SNI only for names — RFC 6066 forbids IP literals in server_name.
        servername: isIP(host) ? undefined : host,
        cert: tls?.cert,
        key: tls?.key,
        ca: tls?.ca,
        passphrase: tls?.passphrase,
      },
      () => {
        settle(() => resolve(tlsSocket));
      },
    );
    // Kept attached after settling as a guard against an unhandled 'error'
    // event in the window before the request wires its own listener; the
    // request's listener receives the same event and surfaces it.
    tlsSocket.on("error", (err: Error) => {
      settle(() => reject(err));
    });
    if (signal) {
      onAbort = (): void => {
        // Stop the hanging handshake and reject; settle() has already detached
        // this listener by the time it runs on a normal completion.
        tlsSocket.destroy();
        settle(() => reject(abortError()));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Perform one round-trip through an HTTP(S) forward proxy (SR-5): CONNECT
 * tunnel, end-to-end TLS to the target, then the HTTP exchange over the
 * tunneled TLS session. The exchange goes through `node:http` — the TLS
 * session already exists, so the plain-HTTP writer is simply handed the
 * secured socket via `createConnection`. Redirect refusal (CC-31), abort
 * mapping and body handling are shared with the direct node transport, so a
 * proxied request behaves identically to a direct one.
 */
async function proxiedNodeRequest(
  url: string,
  init: TransportInit,
  proxy: URL,
  tls: SnTls | undefined,
): Promise<TransportResponse> {
  const u = new URL(url);
  const port = u.port ? Number(u.port) : 443;
  const tunnel = await openProxyTunnel(
    proxy,
    { host: u.hostname, port },
    init.signal,
  );
  let tlsSocket: TLSSocket;
  try {
    tlsSocket = await tlsOverTunnel(tunnel, u.hostname, tls, init.signal);
  } catch (cause) {
    tunnel.destroy();
    throw cause;
  }
  return new Promise<TransportResponse>((resolve, reject) => {
    let req: ClientRequest;
    try {
      req = httpRequest(
        {
          method: init.method,
          host: u.hostname,
          port,
          // `node:http` would otherwise treat 80 as the default port and render
          // `Host: example.com:443`; the tunneled scheme is https.
          defaultPort: 443,
          path: `${u.pathname}${u.search}`,
          headers: init.headers,
          // The socket is already connected AND secured end-to-end; without an
          // `agent`, node uses this connection as-is (one shot, no keep-alive).
          createConnection: () => tlsSocket,
        },
        nodeResponseAdapter(resolve, reject),
      );
    } catch (cause) {
      // RR-60 (HTTP-18): a synchronous throw (e.g. an invalid header value)
      // would otherwise leave the established tunnel + TLS session open.
      tlsSocket.destroy();
      reject(cause instanceof Error ? cause : new Error(String(cause)));
      return;
    }
    wireAbort(req, init.signal);
    req.on("error", (err) => reject(err));
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/** Base64url-encode a string or buffer (no padding). */
function base64url(input: string | Buffer): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Auth kinds that acquire a token from the OAuth token endpoint. */
type OAuthGrantAuth = Extract<SnAuth, { kind: `oauth-${string}` }>;

/**
 * A URL's safe-to-echo form: everything except the userinfo, which may carry a
 * password. Errors that must name a URL (its path is the actionable part) go
 * through this rather than echoing the raw configured string.
 */
/**
 * A loopback host (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`) as
 * `URL.hostname` spells it: traffic to it never leaves the machine (SEC-7).
 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function redactedUrl(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}${url.search}${url.hash}`;
}

/** The token endpoint URL for a grant flow (config override or the default). */
function tokenEndpoint(auth: OAuthGrantAuth, origin: string): string {
  if (auth.tokenUrl === undefined) return `${origin}/oauth_token.do`;
  let parsed: URL;
  try {
    parsed = new URL(auth.tokenUrl);
  } catch {
    throw new SnError(
      "The configured OAuth tokenUrl is not a valid URL. Configure the token " +
        "endpoint as an absolute https URL.",
    );
  }
  // The grant POSTs the client secret — and, for the password grant, the
  // user's password — in the request body. Over http: that is cleartext on the
  // wire, so a downgrade is refused rather than honoured.
  if (parsed.protocol !== "https:") {
    throw new SnError(
      `The OAuth tokenUrl "${redactedUrl(parsed)}" uses ${parsed.protocol}//; ` +
        `the grant sends the client secret in the request body and must not ` +
        `leave the process unencrypted. Configure an https endpoint.`,
    );
  }
  return auth.tokenUrl;
}

/**
 * Build (or pass through) the signed JWT assertion for the `oauth-jwt` grant.
 * Signs with RS256 over `{iss,sub,aud,iat,nbf,exp}` using the configured PEM key.
 */
function jwtAssertion(
  auth: Extract<SnAuth, { kind: "oauth-jwt" }>,
  origin: string,
): string {
  if (auth.assertion) return auth.assertion;
  if (!auth.privateKey) {
    throw new SnAuthError(
      "oauth-jwt requires either a pre-signed assertion or a private key to sign one.",
    );
  }
  const header: Record<string, string> = { alg: "RS256", typ: "JWT" };
  if (auth.keyId) header.kid = auth.keyId;
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    iss: auth.issuer ?? auth.clientId,
    aud: auth.audience ?? tokenEndpoint(auth, origin),
    iat: now,
    nbf: now,
    exp: now + 300,
  };
  if (auth.subject) claims.sub = auth.subject;
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(
    JSON.stringify(claims),
  )}`;
  let signature: Buffer;
  try {
    signature = createSign("RSA-SHA256")
      .update(signingInput)
      .end()
      .sign(auth.privateKey);
  } catch (cause) {
    // RR-60 (HTTP-16): a malformed PEM throws an OpenSSL error from deep in
    // `crypto`; report it as the auth problem it is. Only the error code is
    // kept — never the key material or the raw decoder message.
    const code = (cause as { code?: unknown }).code;
    throw new SnAuthError(
      `oauth-jwt could not sign the assertion with the configured private key` +
        `${typeof code === "string" ? ` (${code})` : ""}; check that it is an ` +
        `unencrypted RSA private key in PEM form.`,
    );
  }
  return `${signingInput}.${base64url(signature)}`;
}

/** Build the `application/x-www-form-urlencoded` body for a grant's token request. */
function tokenRequestBody(auth: OAuthGrantAuth, origin: string): string {
  const params = new URLSearchParams();
  switch (auth.kind) {
    case "oauth-password":
      params.set("grant_type", "password");
      params.set("client_id", auth.clientId);
      params.set("client_secret", auth.clientSecret);
      params.set("username", auth.user);
      params.set("password", auth.pass);
      break;
    case "oauth-client":
      params.set("grant_type", "client_credentials");
      params.set("client_id", auth.clientId);
      params.set("client_secret", auth.clientSecret);
      break;
    case "oauth-refresh":
      params.set("grant_type", "refresh_token");
      params.set("client_id", auth.clientId);
      params.set("client_secret", auth.clientSecret);
      params.set("refresh_token", auth.refreshToken);
      break;
    case "oauth-jwt":
      params.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
      params.set("assertion", jwtAssertion(auth, origin));
      params.set("client_id", auth.clientId);
      if (auth.clientSecret) params.set("client_secret", auth.clientSecret);
      break;
  }
  return params.toString();
}

/** A newly acquired access token and its lifetime (seconds), if reported. */
interface AcquiredToken {
  accessToken: string;
  expiresIn?: number;
  /** A rotated `refresh_token` the endpoint returned, if any (HTTP-14). */
  refreshToken?: string;
}

/**
 * The detail a transport failure is reported with. undici's `fetch` rejects
 * with a bare "fetch failed" and keeps the real reason (`ECONNREFUSED`,
 * `ENOTFOUND`, a TLS error …) on `cause`; append it so the message says what
 * actually went wrong (RR-60, HTTP-9).
 */
function networkDetail(err: Error): string {
  const inner = (err as { cause?: unknown }).cause;
  if (inner && typeof inner === "object") {
    const code = (inner as { code?: unknown }).code;
    const message = (inner as { message?: unknown }).message;
    const extra =
      typeof code === "string" && code
        ? code
        : typeof message === "string" && message
          ? message
          : undefined;
    if (extra && !err.message.includes(extra)) {
      return `${err.message} (${extra})`;
    }
  }
  return err.message;
}

/**
 * CC-31: an API call never follows a redirect — a 3xx to an SSO/login host
 * would otherwise re-send the credential off-instance. Every transport hands a
 * 3xx back unfollowed (`redirect: "manual"`), and this names it: the status and
 * where it pointed (origin + path only — a `Location` query can carry tokens).
 */
function redirectRefusal(
  status: number,
  headers: Record<string, string>,
  requestUrl: string,
): SnNetworkError {
  const from = new URL(requestUrl).origin;
  let target = "";
  const location = headers["location"];
  if (location) {
    try {
      const to = new URL(location, requestUrl);
      target = ` to ${to.origin}${to.pathname}`;
    } catch {
      target = " (unparseable Location header)";
    }
  }
  return new SnNetworkError(
    `Refusing to follow a ${status} redirect from ${from}${target} ` +
      `(API requests must not redirect).`,
  );
}

/** Whether a token-endpoint status is transient and worth retrying (HTTP-10). */
function retryableTokenStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * POST a grant's token request to the OAuth token endpoint and parse the access
 * token out of the response. Authenticates via the request body (no bearer
 * header). A 4xx (or a missing token) surfaces as {@link SnAuthError}; secrets
 * are never placed into the error message.
 *
 * RR-60 (HTTP-10): a 429 or 5xx from the endpoint is a capacity problem, not a
 * credential one — it is retried (honouring `Retry-After`) up to
 * {@link RATE_LIMIT_MAX_RETRIES} times, and an exhausted budget surfaces as
 * {@link SnHttpError} so it is never mistaken for bad credentials. The body is
 * rebuilt per attempt, so a JWT assertion is never replayed.
 */
async function acquireToken(
  auth: OAuthGrantAuth,
  transport: Transport,
  origin: string,
  timeoutMs: number,
  clock: Clock,
): Promise<AcquiredToken> {
  const url = tokenEndpoint(auth, origin);
  const endpointOrigin = new URL(url).origin;
  let status: number;
  let statusText: string;
  let headers: Record<string, string>;
  let text: string;
  for (let attempt = 0; ; attempt += 1) {
    // Build the body first: JWT signing/config errors are auth problems and
    // must surface as SnAuthError, not be masked by the network catch.
    const requestBody = tokenRequestBody(auth, origin);
    try {
      const res = await transport(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: requestBody,
        // A token endpoint that redirects is not something to chase — the 3xx
        // comes back unfollowed and is refused below.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      statusText = res.statusText;
      headers = res.headers;
      // CC-7: read the body inside the try — a mid-body ECONNRESET/timeout
      // rejects here and must surface as SnNetworkError, not escape unmapped.
      text = await res.text();
    } catch (cause) {
      // N-29: a refused request never reached the endpoint; keep its text.
      if (cause instanceof SnBudgetError) throw cause;
      const err = cause instanceof Error ? cause : new Error(String(cause));
      const timedOut = err.name === "TimeoutError" || err.name === "AbortError";
      throw new SnNetworkError(
        timedOut
          ? `OAuth token request to ${endpointOrigin} timed out after ${timeoutMs}ms.`
          : `Could not reach the OAuth token endpoint at ${endpointOrigin}: ${networkDetail(err)}`,
        { cause: err },
      );
    }
    if (!retryableTokenStatus(status) || attempt >= RATE_LIMIT_MAX_RETRIES) {
      break;
    }
    await clock.sleep(retryAfterMs(headers["retry-after"], clock.now()));
  }

  if (status >= 300 && status < 400) {
    throw redirectRefusal(status, headers, url);
  }

  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
  }

  if (retryableTokenStatus(status)) {
    const detail = extractErrorDetail(body) ?? statusText;
    throw new SnHttpError(
      status,
      `OAuth token endpoint at ${endpointOrigin} answered ${status} after ` +
        `${RATE_LIMIT_MAX_RETRIES + 1} attempts${detail ? `: ${detail}` : ""}. ` +
        `This is a server or rate-limit condition, not a credential problem.`,
      body,
    );
  }

  if (status < 200 || status >= 300) {
    const detail = extractErrorDetail(body) ?? statusText;
    throw new SnAuthError(
      `OAuth token request failed (${status})${detail ? `: ${detail}` : ""}.`,
      status,
      diagnoseAuthFailure({
        status,
        authKind: auth.kind,
        tokenEndpoint: true,
        ...(detail ? { detail } : {}),
      }),
    );
  }

  const field = (name: string): unknown =>
    body && typeof body === "object"
      ? (body as Record<string, unknown>)[name]
      : undefined;
  const token = field("access_token");
  if (typeof token !== "string" || !token) {
    throw new SnAuthError(
      "OAuth token endpoint did not return an access_token.",
    );
  }
  assertSendable(token, "The OAuth access_token");
  const expiresRaw = field("expires_in");
  const expiresIn =
    typeof expiresRaw === "number"
      ? expiresRaw
      : typeof expiresRaw === "string" && expiresRaw.trim()
        ? Number(expiresRaw)
        : undefined;
  const rotated = field("refresh_token");
  return {
    accessToken: token,
    expiresIn: Number.isFinite(expiresIn) ? expiresIn : undefined,
    ...(typeof rotated === "string" && rotated
      ? { refreshToken: rotated }
      : {}),
  };
}

/** A request-time credential: the header to attach, plus a re-auth escape hatch. */
interface AuthProvider {
  /**
   * The header to attach to each request (name + value), or `undefined` when the
   * client sends none (no auth configured, or TLS-only identity).
   */
  header(
    signal?: AbortSignal,
  ): Promise<{ name: string; value: string } | undefined>;
  /**
   * Discard the cached credential so the next {@link header} re-acquires it, but
   * only when it still matches `usedValue` — the header value the failing
   * request actually sent. This makes invalidation token-aware: a 401 from a
   * request that carried an already-superseded token must not evict the newer
   * token a concurrent acquisition just cached. Returns `true` when a retry is
   * worthwhile (grant flows), `false` for static credentials where a 401 is
   * terminal.
   */
  invalidate(usedValue?: string): boolean;
}

/** A provider that always returns the same header and cannot be refreshed. */
function staticHeader(name: string, value: string): AuthProvider {
  return {
    header: () => Promise.resolve({ name, value }),
    invalidate: () => false,
  };
}

/**
 * How a basic-auth request presents its MFA one-time password. The platform
 * documents only that basic-auth accounts "presenting a valid MFA one-time
 * password" pass its restriction policy, not the wire format; the password
 * suffix is the widely reported mechanism. Kept in one function so a
 * confirmed alternative is a one-line switch (F-X-11, to verify on a PDI).
 */
export function presentMfaCode(pass: string, code: string): string {
  return pass + code;
}

function basicHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

/**
 * Basic auth with an MFA code. A TOTP seed yields the current window's code
 * on every request. After a 401 the next attempt moves one window ahead when
 * the clock is still in the rejected window, so a code that expired in transit
 * is retried once with the next one; a fixed code cannot be retried.
 */
function basicMfaProvider(
  auth: { user: string; pass: string },
  mfa: SnMfa,
): AuthProvider {
  const options = {
    ...(mfa.digits !== undefined ? { digits: mfa.digits } : {}),
    ...(mfa.period !== undefined ? { period: mfa.period } : {}),
  };
  const problem = totpOptionsProblem(options);
  if (problem) throw new SnError(`SnAuth basic mfa: ${problem}.`);
  if (mfa.totpSecret === undefined) {
    const code = mfa.code?.trim();
    if (!code || !/^\d{6,8}$/.test(code)) {
      throw new SnError(
        "SnAuth basic mfa needs a totpSecret or a 6 to 8 digit code.",
      );
    }
    return staticHeader(
      "Authorization",
      basicHeader(auth.user, presentMfaCode(auth.pass, code)),
    );
  }
  let key: Buffer;
  try {
    key = decodeBase32(mfa.totpSecret);
  } catch (cause) {
    throw new SnError(
      `SnAuth basic mfa: ${cause instanceof Error ? cause.message : "invalid TOTP secret."}`,
    );
  }
  const now = mfa.now ?? Date.now;
  const period = mfa.period ?? 30;
  const sent = new Map<string, number>();
  let rejectedWindow: number | undefined;
  return {
    header() {
      let window = totpWindow(now(), period);
      if (rejectedWindow !== undefined && window <= rejectedWindow) {
        window = rejectedWindow + 1;
      }
      const value = basicHeader(
        auth.user,
        presentMfaCode(auth.pass, totpForWindow(key, window, options)),
      );
      // Remember which window each value carried, so a 401 can name it. Two
      // live windows at most matter; keep the map from growing.
      if (sent.size > 4) sent.clear();
      sent.set(value, window);
      return Promise.resolve({ name: "Authorization", value });
    },
    invalidate(usedValue) {
      const window = usedValue === undefined ? undefined : sent.get(usedValue);
      if (window === undefined) return false;
      if (rejectedWindow === undefined || window > rejectedWindow) {
        rejectedWindow = window;
      }
      return true;
    },
  };
}

/** Longest delay a Node timer honours; above it the timer fires after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/** RR-52: whole-number {@link SnClientConfig} options and their bounds. */
const NUMERIC_OPTIONS = [
  ["timeoutMs", 1, MAX_TIMER_MS],
  ["cicdPollIntervalMs", 0, MAX_TIMER_MS],
  ["cicdMaxPolls", 1, Number.MAX_SAFE_INTEGER],
  ["maxRows", 1, Number.MAX_SAFE_INTEGER],
] as const;

/**
 * RR-52 (HTTP-4): a header value with a control character (a token read from
 * a file with an interior newline) or a character outside Latin-1 cannot be
 * sent, and the transport's error message would quote the whole value.
 */
function unsendable(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code > 0xff) return true;
  }
  return false;
}

/**
 * Throw a value-free {@link SnAuthError} when `value` cannot travel as a
 * header value. The message names the field, never the value.
 */
function assertSendable(value: string, field: string): void {
  if (unsendable(value)) {
    throw new SnAuthError(
      `${field} contains a control character or a non-Latin-1 character and cannot be sent in an HTTP header (value not shown).`,
    );
  }
}

/**
 * HTTP-4, defence in depth: remove the credential header value, and its token
 * part, from a transport error message before it is quoted.
 */
function withoutSecret(message: string, headerValue?: string): string {
  if (!headerValue) return message;
  let out = message.split(headerValue).join("[redacted]");
  const token = headerValue.replace(/^(?:Bearer|Basic) /, "");
  if (token.length >= 8) out = out.split(token).join("[redacted]");
  return out;
}

/**
 * Build the {@link AuthProvider} for the configured auth. Static credentials
 * yield a fixed header; grant flows lazily acquire, cache (until ~30s before
 * expiry) and — on {@link AuthProvider.invalidate} — re-acquire a bearer token.
 */
function buildAuthProvider(
  auth: SnAuth | undefined,
  transport: Transport,
  origin: string,
  timeoutMs: number,
  clock: Clock,
): AuthProvider {
  if (!auth) {
    return {
      header: () => Promise.resolve(undefined),
      invalidate: () => false,
    };
  }
  switch (auth.kind) {
    case "basic":
      return auth.mfa
        ? basicMfaProvider(auth, auth.mfa)
        : staticHeader("Authorization", basicHeader(auth.user, auth.pass));
    case "oauth":
      assertSendable(auth.token, "SnAuth oauth token");
      return staticHeader("Authorization", `Bearer ${auth.token}`);
    case "apikey":
      assertSendable(auth.apiKey, "SnAuth apikey");
      return staticHeader("x-sn-apikey", auth.apiKey);
    default: {
      // RR-60 (HTTP-14): `let`, so a refresh token the endpoint rotates
      // replaces the spent one for the next exchange.
      let grant: OAuthGrantAuth = auth;
      let cached: { value: string; expiresAt: number } | undefined;
      // CC-34: a single in-flight acquisition shared by every concurrent
      // caller. Without it, N requests that all miss the cache each POST the
      // token endpoint N times — wasteful, and unsafe when the grant is
      // single-use (a refresh-token rotation would fail on the second POST).
      let inFlight: Promise<string> | undefined;

      async function acquire(): Promise<string> {
        const started = Date.now();
        const { accessToken, expiresIn, refreshToken } = await acquireToken(
          grant,
          transport,
          origin,
          timeoutMs,
          clock,
        );
        if (refreshToken && grant.kind === "oauth-refresh") {
          grant = { ...grant, refreshToken };
        }
        const ttlMs = (expiresIn && expiresIn > 0 ? expiresIn : 1800) * 1000;
        cached = {
          value: `Bearer ${accessToken}`,
          // Refresh ~30s early, but always cache for at least a second so a
          // short-lived token can't trigger a re-acquire on every request.
          expiresAt: Math.max(started + ttlMs - 30_000, started + 1_000),
        };
        return cached.value;
      }

      return {
        async header(signal) {
          const now = Date.now();
          if (cached && now < cached.expiresAt) {
            return { name: "Authorization", value: cached.value };
          }
          // Coalesce concurrent cache misses onto one acquisition. Assign
          // `inFlight` synchronously (before any await) so a second caller in
          // the same tick sees it and awaits the same promise. The shared
          // acquisition runs under no caller's signal; each caller races it
          // with its own, so one cancelled check neither fails the others nor
          // waits out a token-endpoint Retry-After (RR-60, HTTP-10).
          if (!inFlight) {
            inFlight = acquire().finally(() => {
              inFlight = undefined;
            });
          }
          const value = await raceAbort(inFlight, signal);
          return { name: "Authorization", value };
        },
        invalidate(usedValue) {
          // Only evict when the failing request used the token we still hold.
          // If a concurrent acquisition already replaced it, keep the newer one
          // and let the retry pick it up — never discard a fresher token.
          if (usedValue === undefined || cached?.value === usedValue) {
            cached = undefined;
          }
          return true;
        },
      };
    }
  }
}

/**
 * Extract a human-readable message from an error body. Handles both the
 * ServiceNow REST envelope (`{ error: { message, detail } }`) and the RFC 6749
 * OAuth shape (`{ error: "invalid_grant", error_description: "…" }`), so a
 * failed grant reports the actual reason instead of a bare status.
 */
function extractErrorDetail(body: unknown): string | undefined {
  const raw = rawErrorDetail(body);
  // SEC-5: the body is server-authored; keep it to one printable line.
  return raw === undefined ? undefined : sanitizeText(raw, MAX_DETAIL_LENGTH);
}

function rawErrorDetail(body: unknown): string | undefined {
  if (body && typeof body === "object" && "error" in body) {
    const err = (body as { error?: unknown }).error;
    // RFC 6749: `error` is a short string code, optionally paired with a longer
    // human-readable `error_description`.
    if (typeof err === "string" && err) {
      const desc = (body as { error_description?: unknown }).error_description;
      return typeof desc === "string" && desc ? `${err}: ${desc}` : err;
    }
    if (err && typeof err === "object") {
      const o = err as { message?: unknown; detail?: unknown };
      if (typeof o.message === "string" && o.message) return o.message;
      if (typeof o.detail === "string" && o.detail) return o.detail;
    }
  }
  return undefined;
}

/** A short, whitespace-collapsed preview of an unexpected response body. */
function bodyPreview(text: string): string {
  const collapsed = sanitizeText(text, Number.POSITIVE_INFINITY)
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length > 80 ? `${collapsed.slice(0, 80)}…` : collapsed;
}

/**
 * Parse an `X-Total-Count` header (pre-trim match count) if present and valid.
 * RR-46: only a plain run of digits is a count. `Number("")` and
 * `Number("  ")` are `0`, so an empty or blank header would otherwise read as
 * "no rows" and end the auto-paginated walk after page 1; it is absent instead.
 */
function parseTotalCount(
  headers: Record<string, string> | undefined,
): number | undefined {
  const raw = headers?.["x-total-count"]?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Assemble a {@link TableQueryResult}, deriving the security-trimmed signal. */
function toQueryResult(
  rows: Record<string, unknown>[],
  totalCount: number | undefined,
): TableQueryResult {
  return {
    rows,
    totalCount,
    // A pre-trim count above the visible rows means ACLs hid some rows.
    securityTrimmed: totalCount !== undefined && totalCount > rows.length,
  };
}

/**
 * Pull the record out of a 2xx Table API single-record (`get`) response.
 * RR-38: a 404 is the only "not found" answer; a 2xx body whose `result` is
 * missing, `null`, an array or a scalar (a proxy error page served as JSON
 * with status 200, an empty body, a schema change) is not "no such record".
 * Reading it as `null` would let a check conclude a record is absent from an
 * instance it never actually read, so fail closed with an
 * {@link SnResponseError}, as {@link tableRows} does for lists (RR-7).
 */
function recordResult(
  res: { status: number; body: unknown },
  table: string,
): Record<string, unknown> {
  const body = res.body;
  const hasResult =
    body !== null && typeof body === "object" && "result" in body;
  const result = hasResult ? body.result : undefined;
  if (result !== null && typeof result === "object" && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  const kind = Array.isArray(result)
    ? "array"
    : result === null
      ? "null"
      : typeof result;
  const shape = !hasResult
    ? "has no result object"
    : `has a non-object result (${kind})`;
  const raw = body === undefined ? "" : JSON.stringify(body);
  throw new SnResponseError(
    `Table API record response for "${table}" ${shape} (status ${res.status}); ` +
      `refusing to read it as a missing record. A proxy or gateway may have ` +
      `answered instead of ServiceNow.` +
      (raw ? ` Body began: ${bodyPreview(raw)}` : ""),
    res.status,
    raw,
  );
}

/**
 * Pull the rows out of a 2xx Table API list response. RR-7: a body without a
 * `result` array (a proxy error page served as JSON with status 200, a
 * Scripted REST answer, a schema change) is not an empty table. Coercing it to
 * `[]` would let every metadata check read "zero rows" and pass against data it
 * never saw, so fail closed with an {@link SnResponseError}.
 */
function tableRows(
  res: { status: number; body: unknown },
  table: string,
): Record<string, unknown>[] {
  const body = res.body;
  const hasResult =
    body !== null && typeof body === "object" && "result" in body;
  const result = hasResult ? body.result : undefined;
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  const shape = !hasResult
    ? "has no result array"
    : `has a non-array result (${result === null ? "null" : typeof result})`;
  const raw = body === undefined ? "" : JSON.stringify(body);
  throw new SnResponseError(
    `Table API response for "${table}" ${shape} (status ${res.status}); ` +
      `refusing to read it as zero rows. A proxy or gateway may have answered ` +
      `instead of ServiceNow.` +
      (raw ? ` Body began: ${bodyPreview(raw)}` : ""),
    res.status,
    raw,
  );
}

/**
 * A `sysparm_*` value counts as supplied only when it is a non-empty string.
 * An empty string is treated as absent so `sysparm_limit: ""` behaves exactly
 * like omitting it (auto-paginate), rather than accidentally pinning a page.
 */
function paramPresent(value: string | undefined): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Rows per auto-paginated window (the Table API's practical page size). */
const PAGE_SIZE = 1000;

/**
 * RR-55: how many times an auto-paginated walk runs before a result set that
 * keeps changing underneath it fails the query. The first walk plus one re-walk.
 */
const PAGINATION_ATTEMPTS = 2;

/**
 * A ServiceNow order clause is `ORDERBY<field>` / `ORDERBYDESC<field>` at the
 * start of the query or after a `^` operator boundary.
 */
const ORDER_CLAUSE = /(?:^|\^)ORDERBY/;

/**
 * Offset windows need a stable total order or rows can be skipped or repeated
 * across pages. Without an `ORDERBY` of the caller's own, pin one on `sys_id`
 * (unique and always present). RR-55 (HTTP-15): a caller ordering on a
 * non-unique field (`ORDERBYDESCsys_created_on`) gets `sys_id` as the final
 * tiebreak, unless `sys_id` already is one of its order keys.
 */
function withStableOrder(query: string): string {
  if (!ORDER_CLAUSE.test(query)) {
    return query ? `${query}^ORDERBYsys_id` : "ORDERBYsys_id";
  }
  if (/(?:^|\^)ORDERBY(?:DESC)?sys_id(?:\^|$)/.test(query)) return query;
  return `${query}^ORDERBYsys_id`;
}

/**
 * RR-55 (HTTP-2): whether the walk can use a `sys_id` keyset instead of offset
 * windows. Not when the caller orders the rows (the keyset needs `sys_id`
 * order), and not when the query has a `^NQ` (new query) part: a `sys_id>`
 * condition appended to it would bind only to the last OR-ed query.
 */
function keysetPaginable(query: string): boolean {
  return !ORDER_CLAUSE.test(query) && !/(?:^|\^)NQ/.test(query);
}

/** The encoded query of one keyset window: rows after `cursor`, in id order. */
function keysetQuery(filter: string, cursor: string | undefined): string {
  return [
    filter,
    cursor === undefined ? "" : `sys_id>${cursor}`,
    "ORDERBYsys_id",
  ]
    .filter(Boolean)
    .join("^");
}

/**
 * The `sys_id` of a row, as a plain string. A `sysparm_display_value=all` row
 * carries `{ value, display_value }`; the raw value is the key.
 */
function rowSysId(row: Record<string, unknown>): string | undefined {
  const raw = row.sys_id;
  if (typeof raw === "string") return raw;
  if (raw !== null && typeof raw === "object" && "value" in raw) {
    const value = raw.value;
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * The walk keys on `sys_id` (keyset cursor, duplicate detection), so a caller
 * `sysparm_fields` list without it gets `sys_id` added; `added` tells the walk
 * to strip it again so the caller sees exactly the fields it asked for.
 */
function fieldsWithSysId(raw: string | undefined): {
  fields: string | undefined;
  added: boolean;
} {
  if (!paramPresent(raw)) return { fields: raw, added: false };
  const listed = raw.split(",").map((f) => f.trim());
  if (listed.includes("sys_id")) return { fields: raw, added: false };
  return { fields: `${raw.trim()},sys_id`, added: true };
}

/** One auto-pagination request: a window of `limit` rows at `offset`. */
type FetchPage = (
  query: string,
  offset: number,
  limit: number,
) => Promise<{ rows: Record<string, unknown>[]; count?: number }>;

/**
 * A finished walk, or (RR-55) a sentence saying how the result set changed
 * underneath it, so the caller re-walks instead of returning the rows.
 */
type WalkOutcome = TableQueryResult | string;

/** A `sys_id` is safe to put into an encoded query as a keyset cursor. */
const CURSOR_SAFE = /^[0-9A-Za-z_-]+$/;

/**
 * RR-55 (HTTP-2): walk the set as a `sys_id` keyset — each window asks for the
 * rows after the last id received (`sys_id>last^ORDERBYsys_id`), so a row
 * deleted or inserted elsewhere in the set cannot shift a later window: every
 * row that exists for the whole walk comes back exactly once.
 *
 * RR-1 still holds per window: ServiceNow cuts the window before it drops
 * ACL-denied rows, and `X-Total-Count` is the pre-trim count of the rows after
 * the cursor. A window with visible rows moves the cursor past its last one (a
 * trimmed tail is read again, and denied again, by the next window); an empty
 * window keeps the cursor and steps `sysparm_offset` past it. With a count,
 * the walk ends once a window reaches it; without one, at a short window.
 *
 * The pre-trim total is the first window's count. When the rows do not add up
 * to it, the set may have changed mid-walk rather than been trimmed, so one
 * cheap request re-reads the count: a different count is a change.
 */
async function keysetWalk(
  filter: string,
  fetchPage: FetchPage,
  checkCap: (walked: number) => void,
): Promise<WalkOutcome> {
  const all: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let skip = 0;
  let firstCount: number | undefined;
  // RR-46: set once a window held more rows than its own count allows; from
  // then on the header is ignored and window length decides.
  let contradicted = false;
  let windows = 0;
  for (;;) {
    const { rows, count } = await fetchPage(
      keysetQuery(filter, cursor),
      skip,
      PAGE_SIZE,
    );
    windows += 1;
    if (windows === 1) firstCount = count;
    let last: string | undefined;
    for (const row of rows) {
      const id = rowSysId(row);
      if (id === undefined || !CURSOR_SAFE.test(id)) {
        throw new SnResponseError(
          `Table API row without a usable sys_id (${JSON.stringify(id ?? null)}); ` +
            `the keyset pagination cannot continue past it.`,
          200,
          "",
        );
      }
      // `sys_id>cursor` can never return a row already seen: the instance
      // ignored the cursor, or the set is not what it was.
      if (seen.has(id)) return `sys_id ${id} came back twice`;
      seen.add(id);
      all.push(row);
      last = id;
    }
    if (count !== undefined && skip + rows.length > count) contradicted = true;
    const remaining = contradicted ? undefined : count;
    if (remaining !== undefined) {
      if (skip + PAGE_SIZE >= remaining) break;
    } else if (rows.length < PAGE_SIZE) {
      break;
    }
    if (last === undefined) {
      skip += PAGE_SIZE;
    } else {
      cursor = last;
      skip = 0;
    }
    checkCap(windows * PAGE_SIZE);
  }
  if (contradicted) return toQueryResult(all, undefined);
  if (windows > 1 && firstCount !== undefined && all.length !== firstCount) {
    const { count: now } = await fetchPage(
      keysetQuery(filter, undefined),
      0,
      1,
    );
    if (now !== undefined && now !== firstCount) {
      return `X-Total-Count moved from ${firstCount} to ${now}`;
    }
  }
  // RR-46: more rows than a steady count is proof the count is wrong.
  if (firstCount !== undefined && all.length > firstCount) {
    return toQueryResult(all, undefined);
  }
  return toQueryResult(all, firstCount);
}

/**
 * Offset windows, for a caller-ordered query (or one with `^NQ`). RR-55
 * (HTTP-2): every window carries the current `X-Total-Count`, so a count that
 * differs from the first one, or a `sys_id` seen twice, means the set changed
 * mid-walk and a row may have been skipped or repeated.
 */
async function offsetWalk(
  query: string,
  fetchPage: FetchPage,
  checkCap: (walked: number) => void,
): Promise<WalkOutcome> {
  const all: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  // X-Total-Count is the pre-trim match count; it rides every page, so
  // capture it from the first response that carries it (SN-1).
  let totalCount: number | undefined;
  let firstCount: number | undefined;
  // RR-46: set once the instance delivered more rows than its own count
  // claims; from then on the header is ignored and page length decides.
  let countContradicted = false;
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { rows, count } = await fetchPage(query, offset, PAGE_SIZE);
    if (count !== undefined) {
      if (firstCount === undefined) firstCount = count;
      else if (count !== firstCount) {
        return `X-Total-Count moved from ${firstCount} to ${count}`;
      }
    }
    if (totalCount === undefined && !countContradicted) totalCount = count;
    for (const row of rows) {
      const id = rowSysId(row);
      if (id !== undefined) {
        if (seen.has(id)) return `sys_id ${id} came back twice`;
        seen.add(id);
      }
      all.push(row);
    }
    const nextOffset = offset + PAGE_SIZE;
    if (totalCount !== undefined && all.length > totalCount) {
      // RR-46: trimming only ever lowers the visible rows below the pre-trim
      // count, so more rows than the count is proof the count is wrong.
      // Trusting it would end the walk early and report the truncated set as
      // untrimmed; drop it and walk by page length.
      totalCount = undefined;
      countContradicted = true;
    }
    if (totalCount !== undefined) {
      // RR-1: ServiceNow cuts the offset window *before* it drops ACL-denied
      // rows, so a page can come back short (or even empty) while later
      // windows still hold readable rows. With a count, the windows — not the
      // page length — decide: walk every window up to the count.
      if (nextOffset >= totalCount) break;
    } else if (rows.length < PAGE_SIZE) {
      // No count arrived: a short page is the only end signal there is.
      break;
    }
    checkCap(nextOffset);
  }
  return toQueryResult(all, totalCount);
}

/**
 * How many times a 429 (rate-limited) response is retried, honouring its
 * `Retry-After`, before the request gives up and the 429 surfaces as an
 * {@link SnHttpError}. Bounded so a persistently throttling instance cannot
 * hang the run.
 */
const RATE_LIMIT_MAX_RETRIES = 3;

/**
 * Ceiling (ms) on any single `Retry-After` wait, so a hostile or mistaken
 * header (e.g. `Retry-After: 86400`) cannot stall the process for hours.
 */
const RETRY_AFTER_CEILING_MS = 30_000;

/**
 * How many consecutive transient poll failures (a 5xx, or an early 404 while
 * the progress record lags creation, or a network blip) a CI/CD run tolerates
 * before giving up. A suite that keeps running server-side must not be
 * abandoned on one hiccup.
 */
const CICD_POLL_ERROR_TOLERANCE = 5;

/**
 * Parse a `Retry-After` header into a wait in milliseconds, clamped to
 * {@link RETRY_AFTER_CEILING_MS}. Supports both RFC 7231 forms: a delta-seconds
 * integer and an HTTP-date (measured from `now`, epoch ms). Falls back to 1s
 * when the header is absent or unparseable.
 */
function retryAfterMs(raw: string | undefined, now: number): number {
  const fallback = 1_000;
  if (!raw) return fallback;
  const trimmed = raw.trim();
  // RR-60 (HTTP-7): a number (`5`, and the out-of-spec `1.5` / `+5` some
  // proxies send) is seconds. `Date.parse` reads `1.5` and `+5` as dates in
  // 2001, which made the wait 0 ms and burned the retry budget at once.
  if (/^\+?\d+(?:\.\d+)?$/.test(trimmed)) {
    return clampRetryWait(Math.ceil(Number(trimmed) * 1_000));
  }
  // Only an HTTP-date shape (it names a month or a day) is read as a date.
  if (/[a-z]/i.test(trimmed)) {
    const when = Date.parse(trimmed);
    if (!Number.isNaN(when)) return clampRetryWait(when - now);
  }
  return fallback;
}

/**
 * RR-60 (HTTP-7): the shortest wait a 429 gets. A throttling instance that
 * says "retry now" (`0`, or a date already past) is still given a moment,
 * so three retries cannot fire within a few milliseconds.
 */
const RETRY_AFTER_FLOOR_MS = 250;

/** Clamp a Retry-After wait to {@link RETRY_AFTER_FLOOR_MS}…{@link RETRY_AFTER_CEILING_MS}. */
function clampRetryWait(ms: number): number {
  return Math.min(Math.max(ms, RETRY_AFTER_FLOOR_MS), RETRY_AFTER_CEILING_MS);
}

/**
 * CI/CD progress `status` codes → a normalised, lower-cased status string.
 * ServiceNow reports `0` Pending, `1` Running, `2` Successful, `3` Failed,
 * `4` Canceled either as the numeric code or the matching `status_label`.
 */
const CICD_STATUS_BY_CODE: Record<string, string> = {
  "0": "pending",
  "1": "running",
  "2": "success",
  "3": "failure",
  "4": "canceled",
};

/** Terminal (settled) CI/CD statuses — polling stops once one is reached. */
const CICD_TERMINAL = new Set(["success", "failure", "canceled"]);

/** Normalise a raw CI/CD `status` / `status_label` field to our status string. */
function cicdStatus(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "unknown";
  const p = payload as { status?: unknown; status_label?: unknown };
  if (typeof p.status === "number") {
    return CICD_STATUS_BY_CODE[String(p.status)] ?? "unknown";
  }
  if (typeof p.status === "string" && p.status.trim()) {
    const raw = p.status.trim();
    return CICD_STATUS_BY_CODE[raw] ?? raw.toLowerCase();
  }
  if (typeof p.status_label === "string" && p.status_label.trim()) {
    return p.status_label.trim().toLowerCase();
  }
  return "unknown";
}

/**
 * The path to poll for a CI/CD run, from `links.progress`. RR-60 (HTTP-3): the
 * instance writes the absolute `url` from `glide.servlet.uri`, which differs
 * from the configured host behind a vanity URL or on a clone, and the origin
 * pin would then refuse every poll of a suite that already started. So the
 * path is built from `id`; without one, only the `url`'s path and query are
 * used, always against the configured instance.
 */
function cicdProgressUrl(payload: unknown): string | undefined {
  const link = cicdLink(payload, "progress");
  if (link?.id?.trim()) {
    return `/api/sn_cicd/progress/${encodeURIComponent(link.id.trim())}`;
  }
  if (link?.url) {
    let parsed: URL;
    try {
      parsed = new URL(link.url, "http://instance.invalid");
    } catch {
      return undefined;
    }
    return `${parsed.pathname}${parsed.search}`;
  }
  return undefined;
}

/** The `sys_atf_test_result.parent` id from `links.results.id`. */
function cicdResultId(payload: unknown): string | undefined {
  return cicdLink(payload, "results")?.id;
}

/** Read one `links.<name>` entry ({ id, url }) from a CI/CD payload. */
function cicdLink(
  payload: unknown,
  name: "progress" | "results",
): { id?: string; url?: string } | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const links = (payload as { links?: unknown }).links;
  if (!links || typeof links !== "object") return undefined;
  const entry = (links as Record<string, unknown>)[name];
  if (!entry || typeof entry !== "object") return undefined;
  const e = entry as { id?: unknown; url?: unknown };
  return {
    id: typeof e.id === "string" ? e.id : undefined,
    url: typeof e.url === "string" ? e.url : undefined,
  };
}

/** Build a full URL from the instance origin, a path, and optional query. */
function buildUrl(
  origin: string,
  path: string,
  query?: Record<string, string>,
): string {
  const url = new URL(path, origin);
  // `path` can be server-supplied — a CI/CD payload's `links.progress.url` is
  // followed verbatim — and an absolute URL silently overrides `origin`, which
  // would carry the Authorization header to whatever host the payload names.
  // Every request is pinned to the configured instance instead.
  if (url.origin !== new URL(origin).origin) {
    throw new SnError(
      `Refusing to send an authenticated request to "${url.origin}": ` +
        `it is not the configured instance origin "${origin}".`,
    );
  }
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

/**
 * Create a real {@link SnClient} backed by Node's global `fetch`. Zero runtime
 * dependencies. Secrets are never logged and never placed into error messages.
 *
 * @example
 * ```ts
 * const http = createSnClient({
 *   instanceUrl: "https://dev12345.service-now.com",
 *   auth: { kind: "basic", user: "admin", pass: "***" },
 * });
 * const rec = await http.table("sys_update_set").get(sysId);
 * ```
 */
export function createSnClient(cfg: SnClientConfig): SnClient {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cfg.instanceUrl);
  } catch {
    throw new SnError(
      `instanceUrl "${String(cfg.instanceUrl).replace(/^([^/]*\/\/)?[^/@]*@/, "$1***@")}" ` +
        `is not a valid URL. ` +
        `Configure the instance origin, e.g. https://<instance>.service-now.com.`,
    );
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new SnError(
      `instanceUrl "${redactedUrl(parsedUrl)}" uses the scheme ` +
        `"${parsedUrl.protocol}"; only https:// is supported.`,
    );
  }
  // CC-11: `URL.origin` silently drops any path/query/fragment. If the
  // configured instance URL carries one (a reverse-proxy prefix like
  // `/servicenow`, say), every request would quietly hit the origin root
  // instead. Fail closed at construction with an actionable message rather than
  // send traffic to the wrong place.
  if (
    (parsedUrl.pathname && parsedUrl.pathname !== "/") ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new SnError(
      `instanceUrl "${redactedUrl(parsedUrl)}" carries a path/query/fragment ` +
        `("${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}") that ` +
        `URL.origin would silently drop, sending every request to ` +
        `"${parsedUrl.origin}" instead. Configure the bare instance origin ` +
        `(scheme + host [+ port]) only.`,
    );
  }
  // `URL.origin` drops userinfo just as silently as it drops a path. Credentials
  // embedded in the instance URL would be quietly ignored — the run would
  // authenticate as someone else, or not at all — so they are refused here.
  if (parsedUrl.username !== "" || parsedUrl.password !== "") {
    throw new SnError(
      `instanceUrl "${redactedUrl(parsedUrl)}" carries credentials in its ` +
        `userinfo, which URL.origin would silently drop. Supply them through ` +
        `SNPF_USER / SNPF_PASS (or another SNPF_* auth variable) instead.`,
    );
  }
  // SEC-7: with credentials configured, a cleartext origin would send them
  // unencrypted on the very first request (before any https redirect could
  // help, and `redirect: "error"` then fails the run anyway). Refuse it unless
  // the caller opted in; loopback stays open for local fakes and tunnels.
  if (
    parsedUrl.protocol === "http:" &&
    (cfg.auth !== undefined || cfg.tls !== undefined) &&
    cfg.allowInsecureHttp !== true &&
    !isLoopbackHost(parsedUrl.hostname)
  ) {
    throw new SnError(
      `Refusing to send credentials over cleartext http to ` +
        `"${parsedUrl.origin}". Use https://${parsedUrl.host}, or accept the ` +
        `risk with --allow-insecure-http (SNPF_ALLOW_INSECURE_HTTP=1; ` +
        `library: allowInsecureHttp: true).`,
    );
  }
  const origin = parsedUrl.origin;
  const timeoutMs = cfg.timeoutMs ?? 30_000;
  const clock = (cfg as InternalClientConfig)[CLOCK] ?? systemClock;
  for (const name of ["maxInFlight", "rps"] as const) {
    const value = cfg[name];
    const problem = value === undefined ? undefined : limitProblem(name, value);
    if (problem) {
      throw new SnError(`SnClientConfig.${name} ${problem} (got ${value}).`);
    }
  }
  // RR-52 (HTTP-5, HTTP-6): a NaN, negative, fractional or oversized option
  // would throw a raw RangeError per request, disable the row cap, or turn the
  // CI/CD poll budget into zero or unbounded polling. Refuse it here instead.
  for (const [name, min, max] of NUMERIC_OPTIONS) {
    const value: unknown = cfg[name];
    if (value === undefined) continue;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    ) {
      throw new SnError(
        `SnClientConfig.${name} must be a whole number between ${min} and ${max} (got ${typeof value === "number" ? value : typeof value}).`,
      );
    }
  }
  // F-X-1: no limiter at all unless one is configured, so the default path
  // adds nothing.
  const limiter: Limiter | undefined =
    cfg.maxInFlight !== undefined || cfg.rps !== undefined
      ? createLimiter({
          ...(cfg.maxInFlight !== undefined
            ? { maxInFlight: cfg.maxInFlight }
            : {}),
          ...(cfg.rps !== undefined ? { rps: cfg.rps } : {}),
          now: () => clock.now(),
          sleep: (ms) => clock.sleep(ms),
        })
      : undefined;
  const cache = cfg.cache ? createReadCache() : undefined;
  // OPP-4: validate an explicitly configured proxy URL at construction — a
  // malformed value must fail fast here, never silently bypass the proxy.
  if (typeof cfg.proxy === "string" && cfg.proxy.trim() !== "") {
    try {
      parseProxyUrl(cfg.proxy, "SnClientConfig.proxy");
    } catch (cause) {
      throw new SnError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  // Mutual TLS routes over a `node:https` transport (to present the client
  // cert); every other case uses the global `fetch`.
  const directTransport: Transport = cfg.tls
    ? createHttpsTransport(cfg.tls)
    : fetchTransport;
  // SR-5: honour HTTP(S) proxy configuration on BOTH transports. The verdict
  // is re-evaluated for every request URL — so the OAuth token endpoint (which
  // may live on another host) gets its own NO_PROXY decision, and since the
  // client never follows redirects (CC-31), per-request is also per-hop. When
  // a proxy applies, the request routes through the CONNECT-tunnel transport
  // regardless of which direct transport would otherwise serve it; a malformed
  // env-sourced proxy value throws here and surfaces as SnNetworkError (OPP-7)
  // rather than ever silently bypassing the proxy (OPP-4).
  const composed: Transport = async (url, init) => {
    const proxy = resolveProxy(url, {
      proxy: cfg.proxy,
      noProxy: cfg.noProxy,
      ...(cfg.env ? { env: cfg.env } : {}),
    });
    if (!proxy) return directTransport(url, init);
    return proxiedNodeRequest(url, init, proxy, cfg.tls);
  };
  const wrap = (cfg as InternalClientConfig)[TRANSPORT_WRAP];
  const wrapped: Transport = wrap ? wrap(composed) : composed;
  // N-29: the budget counts outside the record / replay seam, so a refused
  // request is never recorded and a replay spends the budget like a live run.
  const budget = (cfg as InternalClientConfig)[REQUEST_BUDGET];
  const transport: Transport = budget
    ? async (url, init) => {
        budget.take();
        return wrapped(url, init);
      }
    : wrapped;
  const authProvider = buildAuthProvider(
    cfg.auth,
    transport,
    origin,
    timeoutMs,
    clock,
  );

  async function request(
    method: string,
    path: string,
    opts: SnRequestOptions = {},
  ): Promise<SnRawResponse> {
    // `allowRefresh` lets a grant flow re-acquire its token once on a 401
    // (expired token) and retry; static credentials cannot be refreshed.
    const res = await sendRequest(method, path, opts, true);
    return { status: res.status, body: res.body, headers: res.headers };
  }

  async function sendRequest(
    method: string,
    path: string,
    opts: SnRequestOptions,
    allowRefresh: boolean,
  ): Promise<RawResult> {
    const url = buildUrl(origin, path, opts.query);
    const caller = opts.signal;
    if (caller?.aborted) throw abortedError(caller);
    const headers: Record<string, string> = { Accept: "application/json" };
    const credential = async (): Promise<
      { name: string; value: string } | undefined
    > => {
      try {
        return await authProvider.header(caller);
      } catch (err) {
        if (caller?.aborted) throw abortedError(caller);
        throw err;
      }
    };
    let cred = await credential();
    if (cred) headers[cred.name] = cred.value;
    const init: TransportInit = {
      method,
      headers,
      // CC-31: never follow redirects on an API call — a 3xx to an SSO/login
      // host would otherwise re-send the Authorization header off-instance.
      // `manual` hands the 3xx back so it is refused with its real status and
      // target (RR-60, HTTP-9) instead of undici's opaque "fetch failed".
      redirect: "manual",
    };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }

    let rateLimitAttempts = 0;
    for (;;) {
      let status: number;
      let statusText: string;
      let resHeaders: Record<string, string>;
      let text: string;
      // F-X-1: wait for a limiter slot before the clock starts, so time spent
      // queued never counts against the per-request timeout.
      let release: (() => void) | undefined;
      if (limiter) {
        try {
          release = await limiter.acquire(caller);
        } catch {
          throw abortedError(caller as AbortSignal);
        }
      }
      const startedAt = performance.now();
      try {
        // HTTP-5: inside the try, so a throw here still frees the slot.
        init.signal = anySignal([AbortSignal.timeout(timeoutMs), caller]);
        // Race the signal too, so a transport that ignores it cannot hang us.
        const res = await raceAbort(transport(url, init), init.signal);
        status = res.status;
        statusText = res.statusText;
        resHeaders = res.headers;
        // CC-7: read the body inside the try — a mid-body ECONNRESET or timeout
        // rejects here, and must surface as SnNetworkError rather than escape.
        text = await raceAbort(res.text(), init.signal);
        // A 429 holds back every queued request too, not only this one — so
        // pause before `finally` releases the slot to the next waiter.
        if (status === 429) {
          limiter?.pause(retryAfterMs(resHeaders["retry-after"], clock.now()));
        }
      } catch (cause) {
        // N-29: a refused request never reached the instance; keep its text.
        if (cause instanceof SnBudgetError) throw cause;
        const err = cause instanceof Error ? cause : new Error(String(cause));
        const timedOut =
          err.name === "TimeoutError" || err.name === "AbortError";
        publishHttp({
          method,
          path,
          ms: performance.now() - startedAt,
          attempt: rateLimitAttempts + 1,
          error: caller?.aborted ? "aborted" : timedOut ? "timeout" : "network",
        });
        if (caller?.aborted) throw abortedError(caller);
        // DX-12: a replay miss is not a network failure; keep its own text.
        if (err instanceof SnReplayMissError) throw err;
        // The URL includes the instance origin only (no query/secret leakage).
        throw new SnNetworkError(
          timedOut
            ? `Request to ${origin} timed out after ${timeoutMs}ms.`
            : `Could not reach ServiceNow at ${origin}: ${withoutSecret(networkDetail(err), cred?.value)}`,
          { cause: err },
        );
      } finally {
        release?.();
      }
      if (httpTraced()) {
        publishHttp({
          method,
          path,
          status,
          ms: performance.now() - startedAt,
          attempt: rateLimitAttempts + 1,
          ...(status === 429
            ? {
                retryAfterMs: retryAfterMs(
                  resHeaders["retry-after"],
                  clock.now(),
                ),
              }
            : {}),
        });
      }

      if (status >= 300 && status < 400) {
        throw redirectRefusal(status, resHeaders, url);
      }

      // SN-6: honour Retry-After on a 429, up to a bounded number of attempts.
      // An exhausted budget falls through and becomes an SnHttpError below.
      if (status === 429 && rateLimitAttempts < RATE_LIMIT_MAX_RETRIES) {
        rateLimitAttempts += 1;
        const waitMs = retryAfterMs(resHeaders["retry-after"], clock.now());
        try {
          await clock.sleep(waitMs, caller);
        } catch {
          throw abortedError(caller as AbortSignal);
        }
        // F-X-11: a Retry-After wait can outlast an MFA code's window, so
        // take the credential afresh (a static or cached one is unchanged).
        cred = await credential();
        if (cred) headers[cred.name] = cred.value;
        continue;
      }

      let body: unknown = undefined;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          // CC-1: a successful (2xx) response whose body is not JSON is the most
          // dangerous corner case — a hibernating PDI's wake page, or an
          // SSO/proxy interstitial answering 200 with HTML. Never let it degrade
          // into `{ raw: text }` → an empty result set (a gate would "pass"
          // against an instance it never reached). Fail closed. A non-2xx body
          // is left raw so the status-based error path can still report it.
          if (status >= 200 && status < 300) {
            throw new SnResponseError(
              `ServiceNow returned a non-JSON ${status} response from ` +
                `${origin}${path} — the instance may be hibernating or an ` +
                `SSO/proxy returned an interstitial page instead of API data. ` +
                `Body began: ${bodyPreview(text)}`,
              status,
              text,
            );
          }
          body = { raw: text };
        }
      }

      if (status === 401 || status === 403) {
        // On a 401, a grant flow may hold a stale (expired) token — drop it,
        // re-acquire once and retry. Any other case (403, static creds, or a
        // second 401) is terminal. `invalidate` is token-aware: it will not
        // evict a token a concurrent acquisition already refreshed.
        if (
          status === 401 &&
          allowRefresh &&
          authProvider.invalidate(cred?.value)
        ) {
          return sendRequest(method, path, opts, false);
        }
        const detail = extractErrorDetail(body) ?? statusText;
        throw new SnAuthError(
          `ServiceNow authentication failed (${status})${detail ? `: ${detail}` : ""}.`,
          status,
          diagnoseAuthFailure({
            status,
            authKind: cfg.auth?.kind ?? (cfg.tls ? "mtls" : "none"),
            path,
            ...(cfg.auth?.kind === "basic" && cfg.auth.mfa
              ? { mfa: true }
              : {}),
            ...(detail ? { detail } : {}),
          }),
        );
      }

      return { status, body, headers: resHeaders, rateLimitAttempts };
    }
  }

  /** The {@link SnNetworkError} a caller-cancelled call rejects with. */
  function abortedError(signal: AbortSignal): SnNetworkError {
    return new SnNetworkError(`Request to ${origin} was aborted.`, {
      cause: abortReason(signal),
    });
  }

  /** Build the {@link SnHttpError} for a non-2xx result, noting 429 retries. */
  function httpErrorFor(res: RawResult): SnHttpError {
    const detail = extractErrorDetail(res.body) ?? `HTTP ${res.status}`;
    // SN-6: an exhausted-budget 429 keeps its retry context so the operator sees
    // the client already backed off and the instance stayed throttled.
    const rateNote =
      res.status === 429 && res.rateLimitAttempts > 0
        ? ` after ${res.rateLimitAttempts} Retry-After retries`
        : "";
    return new SnHttpError(
      res.status,
      `ServiceNow API error (${res.status})${rateNote}: ${detail}`,
      res.body,
    );
  }

  /** Like `request`, but throws {@link SnHttpError} on any non-2xx status. */
  async function requestOk(
    method: string,
    path: string,
    opts: SnRequestOptions = {},
  ): Promise<RawResult> {
    const res = await sendRequest(method, path, opts, true);
    if (res.status < 200 || res.status >= 300) {
      throw httpErrorFor(res);
    }
    return res;
  }

  /** Pull the `result` payload out of a ServiceNow Table API response. */
  function unwrapResult(body: unknown): unknown {
    if (body && typeof body === "object" && "result" in body) {
      return body.result;
    }
    return undefined;
  }

  const pollIntervalMs = cfg.cicdPollIntervalMs ?? 2_000;
  // CC-32: ~15 min at the default 2s interval — a realistic ATF-suite budget,
  // up from the old 60-poll (~2 min) ceiling that abandoned any real suite.
  const maxPolls = cfg.cicdMaxPolls ?? 450;
  const maxRows = cfg.maxRows ?? 100_000;

  /**
   * Follow a CI/CD run's `links.progress` link until the run settles (or we run
   * out of polls). Returns the last payload seen — terminal when possible, the
   * latest pending snapshot otherwise (atf-run maps that to `fail`, or to
   * `warn` with `atfPending: "warn"`).
   */
  async function pollCicdRun(
    payload: unknown,
    signal: AbortSignal | undefined,
    polls: number,
  ): Promise<unknown> {
    let current = payload;
    let consecutiveErrors = 0;
    for (let attempt = 0; attempt < polls; attempt++) {
      if (CICD_TERMINAL.has(cicdStatus(current))) return current;
      const url = cicdProgressUrl(current);
      if (!url) return current;
      try {
        await clock.sleep(pollIntervalMs, signal);
      } catch {
        throw abortedError(signal as AbortSignal);
      }
      // CC-13: a suite that is genuinely running can answer a progress poll with
      // a transient 5xx, or an early 404 before its progress record is
      // committed. Tolerate a bounded run of consecutive failures rather than
      // abandon a suite that keeps executing server-side.
      let res: RawResult;
      try {
        res = await requestOk("GET", url, { signal });
        consecutiveErrors = 0;
      } catch (err) {
        if (
          !signal?.aborted &&
          !(err instanceof SnBudgetError) &&
          (err instanceof SnHttpError || err instanceof SnNetworkError) &&
          (consecutiveErrors += 1) <= CICD_POLL_ERROR_TOLERANCE
        ) {
          continue;
        }
        throw err;
      }
      current = unwrapResult(res.body) ?? current;
    }
    return current;
  }

  /**
   * The polls one `runTestSuite` call makes: the client's `cicdMaxPolls`, or
   * the call's own `waitMs` divided by the poll interval (rounded up, at
   * least one). Computed per call, so one call's wait never reaches another.
   */
  function pollsFor(waitMs: number | undefined): number {
    if (waitMs === undefined) return maxPolls;
    if (typeof waitMs !== "number" || !Number.isFinite(waitMs) || waitMs <= 0) {
      throw new SnError(
        "cicd.runTestSuite: waitMs must be a positive number of milliseconds.",
      );
    }
    if (pollIntervalMs <= 0) return maxPolls;
    return Math.max(1, Math.ceil(waitMs / pollIntervalMs));
  }

  /** Distil a settled CI/CD payload into the {@link CicdTestSuiteResult}. */
  function normalizeCicdRun(payload: unknown): CicdTestSuiteResult {
    return {
      status: cicdStatus(payload),
      resultId: cicdResultId(payload),
      results: payload,
    };
  }

  return {
    table(name: string): SnTable {
      const base = `/api/now/table/${encodeURIComponent(name)}`;

      // Shared by `query` and `queryWithMeta`: return the visible rows plus the
      // pre-trim `X-Total-Count` (SN-1), applying the same `sysparm_*` contract.
      async function runQuery(
        params: Record<string, string> | undefined,
        signal: AbortSignal | undefined,
      ): Promise<TableQueryResult> {
        // When the caller bounds the result set (`sysparm_limit`), honour it
        // verbatim — a single page, their offset and ordering included. An
        // empty-string limit is treated as absent (auto-paginate).
        if (paramPresent(params?.sysparm_limit)) {
          const res = await requestOk("GET", base, {
            query: { ...params, sysparm_limit: params.sysparm_limit.trim() },
            signal,
          });
          return toQueryResult(
            tableRows(res, name),
            parseTotalCount(res.headers),
          );
        }
        // A `sysparm_offset` without a `sysparm_limit` is ambiguous: the
        // auto-paginator walks from offset 0 and would silently ignore the
        // caller's offset. Fail closed rather than return the wrong window.
        if (paramPresent(params?.sysparm_offset)) {
          throw new SnError(
            `Table API query on "${name}" supplied sysparm_offset=` +
              `"${params.sysparm_offset.trim()}" without a sysparm_limit. ` +
              `Pair an offset with an explicit sysparm_limit to page manually, ` +
              `or drop the offset to let the client auto-paginate.`,
          );
        }
        // Auto-paginate. RR-55 (HTTP-2): offset windows over a set that
        // changes mid-walk skip an existing row (a delete before the offset)
        // or repeat one (an insert). Without a caller ordering the walk is a
        // `sys_id` keyset, which no change can shift; with one, offset windows
        // with a `sys_id` tiebreak, checked for duplicates and a moving count.
        // A walk that saw the set change runs once more, then fails closed.
        const filter =
          typeof params?.sysparm_query === "string"
            ? params.sysparm_query.trim()
            : "";
        const { fields, added } = fieldsWithSysId(params?.sysparm_fields);
        const fetchPage = async (
          query: string,
          offset: number,
          limit: number,
        ): Promise<{ rows: Record<string, unknown>[]; count?: number }> => {
          const res = await requestOk("GET", base, {
            query: {
              ...params,
              ...(fields === undefined ? {} : { sysparm_fields: fields }),
              sysparm_query: query,
              sysparm_limit: String(limit),
              sysparm_offset: String(offset),
            },
            signal,
          });
          return {
            rows: tableRows(res, name),
            count: parseTotalCount(res.headers),
          };
        };
        // More windows remain but the cap is reached: fail closed rather than
        // silently drop them, so the caller learns to narrow the query instead
        // of trusting a truncated result. The cap counts walked windows (equal
        // to rows when nothing is trimmed), so a heavily trimmed set cannot
        // walk past it either.
        const checkCap = (walked: number): void => {
          if (walked < maxRows) return;
          throw new SnTruncationError(
            `Table API query on "${name}" exceeded the ${maxRows}-row ` +
              `pagination cap without reaching the end of the result set; ` +
              `refusing to return a silently truncated result. Narrow ` +
              `sysparm_query, or page explicitly with sysparm_limit/` +
              `sysparm_offset.`,
            maxRows,
          );
        };
        const walk = keysetPaginable(filter)
          ? () => keysetWalk(filter, fetchPage, checkCap)
          : () => offsetWalk(withStableOrder(filter), fetchPage, checkCap);
        let changed = "";
        for (let attempt = 1; attempt <= PAGINATION_ATTEMPTS; attempt++) {
          const result = await walk();
          if (typeof result === "string") {
            changed = result;
            continue;
          }
          if (added) for (const row of result.rows) delete row.sys_id;
          return result;
        }
        throw new SnError(
          `Table API query on "${name}" saw the result set change during ` +
            `pagination on ${PAGINATION_ATTEMPTS} walks (last: ${changed}); ` +
            `refusing to return rows that may be missing or repeated. Retry ` +
            `when the table is quiet, or narrow sysparm_query.`,
        );
      }

      // F-X-2: with the cache on, the whole paginated result is the cached
      // unit — never a partial page — and each caller gets a fresh array.
      async function cachedQuery(
        params: Record<string, string> | undefined,
        signal: AbortSignal | undefined,
      ): Promise<TableQueryResult> {
        if (!cache) return runQuery(params, signal);
        let shared: TableQueryResult;
        let loaded = false;
        try {
          shared = await cache.get(
            readKey(name, params),
            (loadSignal) => {
              loaded = true;
              // F-X-5: requests made to fill the cache are traced as `miss`.
              return cacheScope.run("miss", async () =>
                deepFreeze(await runQuery(params, loadSignal)),
              );
            },
            signal,
          );
        } catch (err) {
          if (signal?.aborted) throw abortedError(signal);
          throw err;
        }
        if (!loaded) publishCacheHit("GET", base);
        return { ...shared, rows: [...shared.rows] };
      }

      return {
        async get(sysId, params, opts) {
          const res = await sendRequest(
            "GET",
            `${base}/${encodeURIComponent(sysId)}`,
            { query: params, signal: opts?.signal },
            true,
          );
          if (res.status === 404) return null;
          if (res.status < 200 || res.status >= 300) {
            throw httpErrorFor(res);
          }
          return recordResult(res, name);
        },
        async query(params, opts) {
          return (await cachedQuery(params, opts?.signal)).rows;
        },
        async queryWithMeta(params, opts) {
          // `securityTrimmed` is derived from `totalCount > rows.length`, which
          // only means "ACLs hid rows" when the client fetched every page. Under
          // a caller-pinned `sysparm_limit` a short result is just the page
          // ending, so the signal would fire on a perfectly readable table —
          // and callers treat it as a permissions failure. This method exists to
          // answer a question a single page cannot, so refuse it rather than
          // answer with a coin flip.
          if (paramPresent(params?.sysparm_limit)) {
            throw new SnError(
              `Table API queryWithMeta on "${name}" supplied sysparm_limit=` +
                `"${params.sysparm_limit.trim()}". The security-trimmed signal ` +
                `compares the pre-trim X-Total-Count against the rows fetched, ` +
                `which is only meaningful across the full result set. Drop the ` +
                `limit to auto-paginate, or use query() if you only need a page.`,
            );
          }
          return cachedQuery(params, opts?.signal);
        },
      };
    },
    cicd: {
      async runTestSuite(
        suiteSysId: string,
        opts?: SnCicdRunOptions,
      ): Promise<CicdTestSuiteResult> {
        // Checked before the kickoff, so an invalid wait starts no suite.
        const polls = pollsFor(opts?.waitMs);
        // Kick off the (asynchronous) suite run, then poll its progress link
        // until the run reaches a terminal state before reading the result.
        const res = await requestOk("POST", `/api/sn_cicd/testsuite/run`, {
          query: { test_suite_sys_id: suiteSysId },
          signal: opts?.signal,
        });
        const settled = await pollCicdRun(
          unwrapResult(res.body),
          opts?.signal,
          polls,
        );
        return normalizeCicdRun(settled);
      },
      pollBudget: { maxPolls, intervalMs: pollIntervalMs },
    },
    request,
  };
}

/**
 * A view of `client` whose every call is also cancelled by `signal` (combined
 * with any signal the caller passes). The runner hands each check one bound to
 * its own timeout, so existing checks get cancellation without code changes.
 */
export function withSignal(client: SnClient, signal: AbortSignal): SnClient {
  const merge = <T extends SnCallOptions>(opts?: T): T =>
    ({ ...opts, signal: anySignal([signal, opts?.signal]) }) as T;
  return {
    table(name) {
      const table = client.table(name);
      return {
        get: (sysId, params, opts) => table.get(sysId, params, merge(opts)),
        query: (params, opts) => table.query(params, merge(opts)),
        queryWithMeta: (params, opts) =>
          table.queryWithMeta(params, merge(opts)),
      };
    },
    cicd: {
      runTestSuite: (suiteSysId, opts) =>
        client.cicd.runTestSuite(suiteSysId, merge(opts)),
      // Read lazily: like every other member, `client` is only touched on use.
      get pollBudget() {
        return client.cicd.pollBudget;
      },
    },
    request: (method, path, opts) => client.request(method, path, merge(opts)),
  };
}
