import type { Check, CheckResult, CheckStatus } from "../types.js";
import { skipForInput } from "./needs-input.js";
import { resolveScope } from "../http/query.js";
import { errorResult } from "./cert-common.js";
import {
  ALL_SCRIPT_SOURCES,
  blindNote,
  describeHits,
  hitsToFindings,
  missingNote,
  optionalSourceTables,
  scanScripts,
  sourceTables,
  type AcceptLine,
  type ScanPattern,
} from "./script-scan.js";

const NAME = "secret-in-scripts";

/** Secret-named key: the end of an identifier or a quoted key (`db_password`, `apiToken`). */
const SECRET_KEY = String.raw`(?:password|passwd|pwd|api[_-]?key|apikey|secret|token|credential)s?\d*`;

/** A quoted key ending in a secret name: `"password"`, `'db.api_key'`. */
const QUOTED_SECRET_KEY = String.raw`["'\`][\w$.-]*${SECRET_KEY}["'\`]`;

/** A non-empty string literal start in the raw view (not `""`, not `` `${ ``). */
const RAW_LITERAL = String.raw`(?:["'](?!["'])|\`(?![\`$]))`;

/** Well-known credential formats (never echoed). */
const TOKEN_SHAPE = new RegExp(
  [
    "AKIA[0-9A-Z]{16}", // AWS access key id
    "gh[pousr]_[A-Za-z0-9]{36}", // GitHub token
    "github_pat_[A-Za-z0-9_]{20,}", // GitHub fine-grained token
    "glpat-[A-Za-z0-9_-]{20}", // GitLab personal access token
    "(?:xox[baprs]|xapp)-[A-Za-z0-9-]{10,}", // Slack bot/user/app token
    "AIza[0-9A-Za-z_-]{35}", // Google API key
    "sk_live_[0-9a-zA-Z]{24,}", // Stripe live secret key
    "AccountKey=[A-Za-z0-9+/]{20,}", // Azure storage connection string
    "-----BEGIN [A-Z ]*PRIVATE KEY-----", // PEM private key
    String.raw`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.`, // JWT
  ].join("|"),
);

/** Shortest literal value that can count as a hard-coded secret. */
const MIN_SECRET_LENGTH = 4;

/**
 * Whole values that name an auth type, a field type or "no value" rather than
 * carry a secret (`credential = "basic_auth"`, `token: "none"`).
 */
const NON_SECRET_WORDS = new Set([
  "basic",
  "basic_auth",
  "basic-auth",
  "basicauth",
  "bearer",
  "oauth",
  "oauth2",
  "oauth_2_0",
  "oauth2.0",
  "jwt",
  "ntlm",
  "digest",
  "kerberos",
  "hmac",
  "saml",
  "mutual_auth",
  "api_key",
  "apikey",
  "password2",
  "none",
  "null",
  "nil",
  "undefined",
  "true",
  "false",
  "n/a",
  "empty",
  "hidden",
  "masked",
  "encrypted",
  "required",
  "optional",
  "string",
]);

/** The value is the key name itself, a label such as `"Password"` or `"API key"`. */
const KEY_WORD_VALUE =
  /^(?:password|passwd|pwd|api[ _-]?key|apikey|secret|token|credential)s?$/i;

/** One character repeated or a mask: `xxxxxxxx`, `********`, `00000000`, `xxx-xxx`. */
const MASK_VALUE = /^(?:(.)\1*|[*•·#x._-]+)$/isu;

/**
 * Template or substitution syntax standing in for a value: `<password>`,
 * `{{token}}`, `${API_KEY}`, `$(secret)`, `%PASSWORD%`, `[your key]`,
 * `$API_TOKEN`.
 */
const TEMPLATE_VALUE =
  /^(?:<[^<>]+>|\{\{?[^{}]+\}?\}|\$\{[^{}]+\}|\$\([^()]+\)|%[\w.-]+%|\[[A-Za-z _-]+\]|\$[A-Z_][A-Z0-9_]*)$/;

/** Placeholder words that no real secret carries: `changeme`, `your_token_here`, `<your-key>`. */
const PLACEHOLDER_TEXT =
  /change[_-]?me|change[_-]?it|placeholder|redacted|replace[_-]?me|your[_ -]|<your|insert[_ -]|enter[_ -]|dummy|example|sample|notreal|not[_-]a[_-]real|xxxx|todo|tbd|fixme/i;

/** Test values: `test`, `test123`, `foo`, `demo_password`, `fake-token`. */
const TEST_VALUE =
  /^(?:test|testing|demo|foo|bar|foobar|baz|qux|mock|fake)(?:[_.-]?(?:\d+|password|pass|pwd|token|secret|key|value))?$/i;

/**
 * A sys_property or dotted config name, not a secret: `x_acme.api_key`,
 * `glide.oauth.token` — read at run time with `gs.getProperty`.
 */
const PROPERTY_NAME_VALUE = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+$/;

/** One word of prose: letters (with an inner `'` or `-`), or a short number, with punctuation. */
const PROSE_TOKEN = /^[("'[]*(?:[A-Za-z][A-Za-z'’-]*|\d{1,4})[)"'\].,:;!?]*$/u;

/** A UI label or message rather than a secret: `"Enter your password"`. */
function isProse(value: string): boolean {
  const tokens = value.split(/\s+/).filter((t) => t !== "");
  if (tokens.length < 2) return false;
  let words = 0;
  for (const token of tokens) {
    if (!PROSE_TOKEN.test(token)) return false;
    if (/[A-Za-z]/.test(token)) words++;
  }
  return words >= 2;
}

/**
 * True when a literal assigned to a secret-named key (or passed as a
 * password) is plainly not a secret, so the hit is dropped (RR-25, SA-2):
 * shorter than {@link MIN_SECRET_LENGTH}, a prefix that ends in white space
 * (`"Bearer "` + token), prose such as a UI label, an auth-type or field-type
 * name, the key name itself, a mask or repeated character, template syntax,
 * a placeholder or test value, or a dotted property name. The value is only
 * inspected in memory and never echoed. Well-known token shapes never reach
 * this gate.
 */
export function isPlaceholderSecret(value: string): boolean {
  const v = value.trim();
  if (v.length < MIN_SECRET_LENGTH) return true;
  if (/\s$/u.test(value)) return true;
  if (TEMPLATE_VALUE.test(v) || PLACEHOLDER_TEXT.test(v)) return true;
  if (/\s/u.test(v)) return KEY_WORD_VALUE.test(v) || isProse(v);
  return (
    NON_SECRET_WORDS.has(v.toLowerCase()) ||
    KEY_WORD_VALUE.test(v) ||
    MASK_VALUE.test(v) ||
    TEST_VALUE.test(v) ||
    PROPERTY_NAME_VALUE.test(v)
  );
}

const QUOTES = "\"'`";

/**
 * The body of the string literal whose opening quote is the last quote in
 * `match` (every value pattern ends at or just after that quote). A literal in
 * code keeps its delimiters in the code view and has its body blanked there,
 * so the body runs to the next non-blank code character and is read from the
 * raw view; in a comment it runs to the next same quote. A template body stops
 * at its first `${`. An unterminated literal runs to the line end.
 */
export function literalAfterMatch(match: string, line: AcceptLine): string {
  let offset = match.length - 1;
  while (offset >= 0 && !QUOTES.includes(match[offset]!)) offset--;
  if (offset < 0) return match;
  const open = line.index + offset;
  const quote = line.text[open]!;
  const start = open + 1;
  let value: string;
  if (line.code[open] === quote) {
    let end = start;
    while (end < line.code.length && line.code[end] === " ") end++;
    value = line.raw.slice(start, end);
  } else {
    const end = line.text.indexOf(quote, start);
    value = line.text.slice(start, end < 0 ? undefined : end);
  }
  if (quote === "`") {
    const expr = value.indexOf("${");
    if (expr >= 0) value = value.slice(0, expr);
  }
  return value;
}

/** `accept` for a value pattern: the assigned literal looks like a real secret. */
function secretValue(match: string, line: AcceptLine): boolean {
  return !isPlaceholderSecret(literalAfterMatch(match, line));
}

/** `accept` for `auth-header-value`: the credential after `Basic ` / `Bearer `. */
function secretHeaderValue(match: string): boolean {
  return !isPlaceholderSecret(match.replace(/^\S+\s+/u, ""));
}

/**
 * Hard-coded secret patterns. None of them echo what they match: hits carry
 * only the artifact, field, line and pattern id. Code-view patterns come
 * before their comment-view twins, so a line with both a live and a
 * commented-out secret reports the live one.
 *
 * - `key-assign` (code view): an identifier that ends in a secret name
 *   (`password`, `db_password`, `apiToken`, `clientSecret`, …) assigned a
 *   non-empty string literal. The code view keeps the quote delimiters and
 *   replaces the literal body by same-length spaces, so a space right after
 *   the opening quote means a non-empty body — `password = ""` and
 *   `token = \`${x}\`` do not match, nor does a string concatenation such as
 *   `"token=" + x` (the key name sits inside the blanked literal). The
 *   comment-view twin matches the same shape inside a comment
 *   (`// var pwd = "…"`).
 * - `quoted-key-assign` (raw view): the same with a quoted key — `{"password": "…"}`
 *   or `cfg['api_key'] = '…'` — whose value is a non-empty literal; also in a
 *   comment.
 * - `secret-setter` (raw view, starting in code): a literal secret-named key
 *   passed with a literal value to `setValue`, `setDisplayValue` or
 *   `setProperty` — `gr.setValue('password', '…')`.
 * - `known-token-shape` (string and comment views): well-known credential
 *   formats — AWS access key ids, GitHub and GitLab tokens, Slack tokens,
 *   Google API keys, Stripe live keys, Azure storage account keys, PEM
 *   private keys and JWTs.
 * - `basic-auth-header` (code view): `setBasicAuth(` with a non-empty literal
 *   second (password) argument; a literal user name alone does not match.
 * - `auth-header-value` (string view): a literal `Basic <credentials>` or
 *   `Bearer <token>` header value (the credential part has a digit or one of
 *   `+ / = . _ ~ -`, so prose such as "Basic authentication" does not match).
 *   This covers `setRequestHeader("Authorization", "Basic …")`.
 *
 * Every pattern except `known-token-shape` also gates the value (RR-25,
 * SA-2): a literal that {@link isPlaceholderSecret} judges plainly not a
 * secret — a UI label, a `"Bearer "` prefix, an auth-type name, a placeholder
 * or test value, a mask, a property name — does not hit.
 */
export const SECRET_PATTERNS: readonly ScanPattern[] = [
  {
    id: "key-assign",
    regex: new RegExp(String.raw`${SECRET_KEY}\s*[:=]\s*["'\`] `, "i"),
    view: "code",
    accept: secretValue,
  },
  {
    id: "key-assign",
    regex: new RegExp(
      String.raw`${SECRET_KEY}\s*[:=]\s*(["'\`])(?!\1|\s*$)`,
      "i",
    ),
    view: "comment",
    accept: secretValue,
  },
  {
    id: "quoted-key-assign",
    regex: new RegExp(
      String.raw`${QUOTED_SECRET_KEY}\s*\]?\s*[:=]\s*${RAW_LITERAL}`,
      "i",
    ),
    view: "raw",
    accept: secretValue,
  },
  {
    id: "quoted-key-assign",
    regex: new RegExp(
      String.raw`${QUOTED_SECRET_KEY}\s*\]?\s*[:=]\s*${RAW_LITERAL}`,
      "i",
    ),
    view: "comment",
    accept: secretValue,
  },
  {
    id: "secret-setter",
    regex: new RegExp(
      String.raw`\bset(?:Value|DisplayValue|Property)\s*\(\s*${QUOTED_SECRET_KEY}\s*,\s*${RAW_LITERAL}`,
      "i",
    ),
    view: "raw",
    startInCode: true,
    accept: secretValue,
  },
  {
    id: "known-token-shape",
    regex: TOKEN_SHAPE,
    view: "string",
  },
  {
    id: "known-token-shape",
    regex: TOKEN_SHAPE,
    view: "comment",
  },
  {
    id: "basic-auth-header",
    // First argument: anything without a top-level comma (one level of
    // parentheses, e.g. `gs.getProperty("u")`); literal bodies are blanked.
    regex: /\bsetBasicAuth\s*\(\s*(?:[^,()]|\([^()]*\))*,\s*["'`] /,
    view: "code",
    accept: secretValue,
  },
  {
    id: "auth-header-value",
    regex:
      /\b(?:Basic|Bearer)\s+(?=[A-Za-z0-9+/=._~-]*[0-9+/=._~-])[A-Za-z0-9+/=._~-]{12,}/,
    view: "string",
    accept: secretHeaderValue,
  },
];

/** Build a well-formed result for this check. */
function result(status: CheckStatus, message: string): CheckResult {
  return { name: NAME, status, message };
}

/**
 * Hard-coded secrets in in-scope scripts (certification rule 1.7, the live
 * counterpart of the offline `ci/certification/scan.sh` secret scan).
 *
 * Every standard script source — server and client — is scanned for
 * {@link SECRET_PATTERNS}, inactive records included (RR-24: an inactive
 * record still ships in the application, the update set and the Store
 * package). Comments are scanned for secret assignments and token shapes, for
 * the same reason. Messages name the artifact, field, line and pattern id —
 * plus `inactive record` / `in a comment` where it applies — never the matched
 * text or any value.
 *
 * - **fail** — any hit (in an active or inactive record, in code or in a
 *   comment), or a script table read was security-trimmed. Placeholder and
 *   test values, labels and prefixes are not hits (RR-25).
 * - **warn** — the scope is unset, a zero-row read was ambiguous, or a script could
 *   not be fully scanned (field not returned, unterminated literal).
 * - **pass** — no secret pattern in any in-scope script.
 */
export const secretInScripts: Check = {
  name: NAME,
  description:
    "No hard-coded passwords, API keys, tokens or private keys in in-scope scripts.",
  meta: {
    requires: "scope",
    rule: "1.7",
    severity: "blocker",
    cwe: [798],
    tables: sourceTables(ALL_SCRIPT_SOURCES),
    // Service Portal widgets: an instance without the plugin has no table.
    optionalTables: optionalSourceTables(ALL_SCRIPT_SOURCES),
    remediation:
      "Move secrets out of scripts: store them in a Connection & Credential alias or a password2-typed system property, read them at run time (for example through sn_cc.ConnectionInfoProvider or gs.getProperty), and rotate any secret that has already shipped.",
    verdicts: {
      pass: "No hard-coded secret pattern in any in-scope script (active or inactive, code or comments), or the scope ships no scripts.",
      warn: "No scope, an ambiguous zero-row read, or a script that could not be fully scanned (field not returned, unterminated literal).",
      fail: "A possible hard-coded secret in an in-scope script — inactive records and comments included, since they ship too — or a script table read was security-trimmed.",
    },
  },
  async run(ctx): Promise<CheckResult> {
    const scope = ctx.scope?.trim();
    if (!scope) {
      return skipForInput(result, "scope", "the hard-coded secret scan");
    }

    try {
      const { clause } = await resolveScope(ctx, scope);
      const scan = await scanScripts(
        ctx,
        clause,
        ALL_SCRIPT_SOURCES,
        SECRET_PATTERNS,
        { includeInactive: true },
      );
      const total = scan.hits.length + scan.dropped;
      const skipped = missingNote(scan.missing);
      const scanResult = (
        status: CheckStatus,
        message: string,
      ): CheckResult => ({
        ...result(status, message + skipped),
        ...hitsToFindings(NAME, scan.hits, scan.dropped),
      });
      const found =
        total > 0
          ? `${total} possible hard-coded secret(s) in in-scope scripts: ${describeHits(scan.hits, scan.dropped)}`
          : "";

      if (scan.trimmed.length > 0) {
        return scanResult(
          "fail",
          `Cannot fully scan scripts in scope "${scope}" for hard-coded secrets — the read of ${scan.trimmed.join(", ")} was security-trimmed. Grant the account read access; the scripts it cannot see are the ones this check cannot clear.` +
            (found ? ` (Found so far: ${found}.)` : ""),
        );
      }

      const blind = blindNote(scan.ambiguous, scan.unverified);
      if (total > 0) {
        return scanResult(
          "fail",
          `${found}. Move secrets to a Connection & Credential alias or a password2 property and rotate them.${blind}`,
        );
      }
      if (blind) {
        return scanResult(
          "warn",
          `No hard-coded secret pattern in ${scan.scanned} script artifact(s) in scope "${scope}", but some scripts could not be confirmed.${blind}`,
        );
      }
      if (scan.scanned === 0) {
        return scanResult(
          "pass",
          `No scripts in scope "${scope}" — nothing to scan.`,
        );
      }
      return scanResult(
        "pass",
        `No hard-coded secret pattern in any in-scope script (${scan.scanned} script artifact(s) in scope "${scope}", inactive records and comments included).`,
      );
    } catch (err) {
      return errorResult(NAME, "hard-coded secrets in scripts", err);
    }
  },
};
