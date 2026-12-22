import {
  connectedAppDisplayName,
  isConnectedAppKey,
} from "@/features/rooms/cards/connected-app-names";
import { routineEventRules } from "@/features/rooms/task-sidebar/routine-cadence";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

export type AutomationSourceDiagnosticKind =
  | "auth_credential"
  | "transient_service"
  | "unknown";

export interface AutomationSourceDiagnostic {
  readonly kind: AutomationSourceDiagnosticKind;
  readonly sourceName: string | null;
  readonly sanitizedDetail: string | null;
}

const REDACTED_SECRET = "[REDACTED]";
const REDACTED_PATH = "[redacted-path]";

// All redaction regexes are strictly flat (zero nested quantifiers) so
// client-side sanitization runs in linear time even on long single-line inputs.
const HOST_PATH_PATTERNS: readonly RegExp[] = [
  /\bfile:\/\/\/?[^\s"'`<>|;,)\]}]+/giu,
  /\b[A-Za-z]:[/\\]+Users[/\\]+[^\s"'`<>|;,)\]}]+/giu,
  /(?:\/Users|\/home|\/private|\/var\/folders)\/(?:[^/\s"'`<>|;,)\]}]+\/Library\/Application Support(?:\/[^\s"'`<>|;,)\]}]+)?|[^\s"'`<>|;,)\]}]+)/giu,
  /(?:%2f(?:Users|home|private|var%2ffolders)%2f|[A-Za-z](?:%3a|:)(?:%5c|%2f)+Users(?:%5c|%2f)+)(?:[A-Za-z0-9._~+-]|%[0-9a-f]{2})+/giu,
];

const HOME_RELATIVE_PATH_RE =
  /(^|[\s"'`<>|;,([{=:])~(?:[A-Za-z_][A-Za-z0-9._-]{0,63})?\/[^\s"'`<>|;,)\]}]+/giu;

const WINDOWS_UNC_PATH_RE =
  /(^|[\s"'`<>|;,([{=:])\\{2,4}[A-Za-z0-9._-]{1,128}\\[^\s"'`<>|;,)\]}]+/gu;

const PEM_BEGIN_PREFIX = "-----begin ";
const PEM_END_PREFIX = "-----end ";
const PEM_PRIVATE_KEY_HEADER_RE =
  /^-----begin [a-z0-9 -]{0,40}private key(?: block)?-----/iu;
const PEM_PRIVATE_KEY_END_RE =
  /^-----end [a-z0-9 -]{0,40}private key(?: block)?-----/iu;
const PEM_END_LINE_RE =
  /^[ \t]*-----end [a-z0-9 -]{0,40}private key(?: block)?-----[ \t]*\r?$/iu;
const PEM_BASE64_LINE_RE = /^[ \t]*[A-Za-z0-9+/=_-]{4,}[ \t]*\r?$/u;

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\/(?:hooks\/v1|ingest)\/[^\s"'<>)}\],;]+/giu,
  /\bwhsec_[A-Za-z0-9+/=_-]{6,}/giu,
  /\bwh_[A-Za-z0-9_-]{8,}\b/giu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b/gu,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/gu,
  /\b(?:github_pat_[A-Za-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,})\b/giu,
  /\bxox[abprsec]-[A-Za-z0-9-]{10,}\b/giu,
  /\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\b/giu,
  /\blin_api_[A-Za-z0-9_-]{8,}\b/giu,
  /\b(?:secret|ntn)_[A-Za-z0-9]{16,}\b/gu,
  /\bAIza[0-9A-Za-z_-]{20,}\b/gu,
  /\bya29\.[0-9A-Za-z._-]{16,}\b/gu,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/giu,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}\b/giu,
  /\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\b/gu,
];

const URL_USERINFO_RE = /(https?:\/\/)([^/\s:@]{1,128}:[^/\s@]{1,256})@/giu;
const URL_QUERY_SENSITIVE_PARAM_RE =
  /([?&](?:(?:access|refresh|id|auth|session)[_-]?token|token|(?:x[_-])?api[_-]?key|apikey|(?:client|webhook|signing)[_-]?secret|(?:secret|private)[_-]?key|secret|password|passwd|auth|code|key|sig|signature|jwt)=)(?:\[REDACTED\]|([^\s&#,;'"}\])]+))/giu;
const SECRET_FIELD_KEY_BODY =
  "(?:(?:access|refresh|id|auth|session)[_-]?token|token|(?:x[_-])?api[_-]?key|apikey|x[_-]auth[_-]token|(?:client|webhook|signing)[_-]?secret|(?:secret|private)[_-]?key|secret|password|passwd|(?:proxy[_-])?authorization|(?:set[_-])?cookie)";
const QUOTED_SECRET_KEY_PREFIX_RE = new RegExp(
  `(?:(\\\\?)(["'])${SECRET_FIELD_KEY_BODY}\\1\\2|\\b${SECRET_FIELD_KEY_BODY}\\b)[ \\t\\r\\n]*[:=][ \\t\\r\\n]*(\\\\?)(["'])`,
  "giu",
);
const AUTH_SCHEME_NAMES = "Bearer|Token|Basic|Digest|ApiKey|API-Key|Bot|OAuth";
const AUTH_HEADER_SECRET_RE = new RegExp(
  `\\b((?:Proxy-)?Authorization)([ \\t]*[:=][ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s,;'"}\\])]+))`,
  "giu",
);
const OTHER_HEADER_SECRET_RE = new RegExp(
  `\\b(X-Api-Key|X-Auth-Token|Cookie|Set-Cookie)([ \\t]*[:=][ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s,;'"}\\])]+))`,
  "giu",
);
const QUERY_ASSIGNMENT_SECRET_RE = new RegExp(
  `\\b(access_token|refresh_token|id_token|api_key|apikey|client_secret|webhook_secret|signing_secret|secret_key|private_key|session_token|auth_token|password|passwd|token|secret)([ \\t]*=[ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s&,;'"}\\])]+))`,
  "giu",
);
const COLON_SECRET_RE = new RegExp(
  `\\b(access_token|refresh_token|id_token|api_key|apikey|client_secret|webhook_secret|signing_secret|secret_key|private_key|session_token|auth_token|password|passwd|token|secret)([ \\t]*:[ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s,;'"}\\])]+))`,
  "giu",
);
const COLON_HTTP_STATUS_FOLLOW_RE = /^HTTP(?:\/\d(?:\.\d)?)?[ \t]+\d{3}\b/iu;
const BEARER_BASIC_TOKEN_RE =
  /\b(Bearer|Basic)[ \t]+(?:\[REDACTED\]|([^\s,;'"}\])]+))/giu;
const STANDALONE_TOKEN_VALUE_RE =
  /\b(token)[ \t]+(?:\[REDACTED\]|([A-Za-z0-9._~+/=-]+))/giu;

const NON_SECRET_STATUS_WORDS = new Set([
  "denied",
  "empty",
  "expired",
  "failed",
  "invalid",
  "missing",
  "none",
  "null",
  "redacted",
  "rejected",
  "required",
  "revoked",
  "unauthorized",
  "undefined",
  "unknown",
  "[redacted]",
]);

const LOWERCASE_TOKEN_PROSE_WORDS = new Set([
  "and",
  "attached",
  "available",
  "configured",
  "denied",
  "empty",
  "error",
  "errors",
  "expired",
  "failed",
  "failure",
  "failures",
  "for",
  "found",
  "from",
  "given",
  "has",
  "in",
  "invalid",
  "is",
  "missing",
  "needed",
  "not",
  "or",
  "present",
  "provided",
  "rejected",
  "required",
  "revoked",
  "set",
  "supplied",
  "to",
  "unauthorized",
  "was",
  "were",
]);

const EXTRA_SOURCE_NAMES: Readonly<Record<string, string>> = {
  calendar: "Calendar",
  feishu: "Feishu",
  gcal: "Google Calendar",
  webhook: "Webhook",
  wechat: "WeChat",
};

// Strict numeric boundaries prevent splitting decimals (401.5), thousands
// separators (500,000), or larger numbers/identifiers (1401, 4010, 401ms).
const STATUS_CODE_LEFT = "(?<![\\dA-Za-z_.,])";
const STATUS_CODE_RIGHT = "(?![\\dA-Za-z_]|[.,]\\d)";

const HYPHENATED_NON_PREFIX_RE = /\bnon-[A-Za-z0-9_-]+\b/giu;
const NEGATION_LEAD_RE =
  /\b(?:no|not|without|never|neither|nor|zero|wasn't|weren't|didn't|isn't|aren't|haven't|hasn't)\b/giu;

// Idiomatic positive missing/unauthenticated error phrases ("no healthy upstream",
// "No valid token", "not logged in") describe real failures rather than negating
// an error; exempt them from negation stripping and classify them directly only
// when followed by a strong clause terminator or explicit missing-credential
// predicate (never commas or brackets) so prose like "(no API key required)",
// "No access token required.", or "No credentials, API keys or tokens were
// rejected" stays negated, while conflicting pairs ("No valid token: HTTP 503")
// still resolve honestly to "unknown".
const PHRASE_END_LOOKAHEAD =
  "(?=$|[:;.\\)\\r\\n\\u2014]|-(?=$|[\\s-])| [(\\-\\u2014])";
const POSITIVE_NO_AUTH_TAIL = `(?: (?:(?:found|provided|supplied|configured|available|present|set|given|attached)(?: in (?:the )?request)?|in (?:the )?request)${PHRASE_END_LOOKAHEAD}|${PHRASE_END_LOOKAHEAD})`;
const POSITIVE_NO_TRANSIENT_TAIL = `(?: (?:available|found)${PHRASE_END_LOOKAHEAD}|${PHRASE_END_LOOKAHEAD})`;
const POSITIVE_NO_AUTH_PHRASE = `(?:valid (?:(?:oauth|access|refresh|auth(?:entication)?|bearer)[ _-])?(?:tokens?|credentials?|api[ _-]keys?|authorization (?:header|tokens?|credentials?))|(?:oauth|access|refresh|auth(?:entication)?|bearer)[ _-]tokens?|(?:oauth |auth(?:entication)? )?credentials?|api[ _-]keys?|authorization (?:header|tokens?|credentials?))\\b${POSITIVE_NO_AUTH_TAIL}`;
const POSITIVE_NO_TRANSIENT_PHRASE = `(?:(?:healthy|available) (?:upstreams?|backends?|hosts?|servers?|endpoints?)|(?:upstreams?|backends?) available|route to host|such host)\\b${POSITIVE_NO_TRANSIENT_TAIL}`;
const POSITIVE_NOT_AUTH_PHRASE =
  "(?:authorized|authenticated|logged in|signed in)\\b";

const POSITIVE_NO_FOLLOW_RE = new RegExp(
  `^ (?:${POSITIVE_NO_AUTH_PHRASE}|${POSITIVE_NO_TRANSIENT_PHRASE})`,
  "iu",
);
const POSITIVE_NOT_FOLLOW_RE = new RegExp(
  `^ ${POSITIVE_NOT_AUTH_PHRASE}`,
  "iu",
);

const AUTH_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\bhttp(?:/\\d(?:\\.\\d)?)? *(?:status(?:[ _-]?code)? *)?[:=]? *${STATUS_CODE_LEFT}(?:401|403)${STATUS_CODE_RIGHT}`,
    "iu",
  ),
  new RegExp(
    `\\b(?:(?:http|response)[ _-]?)?(?:status(?:[ _-]?code)?|statusCode|httpStatus(?:Code)?|error_code) *[:=] *${STATUS_CODE_LEFT}(?:401|403)${STATUS_CODE_RIGHT}`,
    "iu",
  ),
  new RegExp(
    `\\b(?:http )?status(?: code)? ${STATUS_CODE_LEFT}(?:401|403)${STATUS_CODE_RIGHT}`,
    "iu",
  ),
  new RegExp(`${STATUS_CODE_LEFT}(?:401 unauthorized|403 forbidden)\\b`, "iu"),
  /\b(?:auth_expired|auth_failed|authentication_required|authentication_failed|reauth_required|reauthorization_required|needs_reauth|unauthorized|unauthenticated|invalid_token|token_expired|expired_token|revoked_token|token_revoked|invalid_grant|invalid_credentials|bad_credentials|invalid_api_key|missing_api_key|expired_api_key|access_denied|permission_denied|insufficient_scope|insufficient_permissions|oauth_expired|oauth_revoked|credential_revoked|credential_expired|credentials_expired|connection_expired|connection_revoked)\b/iu,
  /\b(?:oauth|access|refresh|api|auth(?:entication)?|bearer)? ?(?:token|credential|credentials|api[ _-]+key|authorization|auth)(?: *[:=] *| )(?:has )?(?:expired|revoked|invalid|missing|rejected|denied)\b/iu,
  /\b(?:expired|revoked|invalid|missing) (?:oauth|access|refresh|api|auth(?:entication)?|bearer)? ?(?:token|credential|credentials|api[ _-]+key|authorization|auth)\b/iu,
  /\bbad credentials\b/iu,
  new RegExp(`\\bnot ${POSITIVE_NOT_AUTH_PHRASE}`, "iu"),
  new RegExp(`\\bno ${POSITIVE_NO_AUTH_PHRASE}`, "iu"),
  /\brequires? (?:re-?auth(?:orization|entication)?|authentication)\b/iu,
  /\b(?:connection|channel) status is (?:expired|revoked|unauthorized|needs_reauth)\b/iu,
];

const TRANSIENT_SERVICE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\bhttp(?:/\\d(?:\\.\\d)?)? *(?:status(?:[ _-]?code)? *)?[:=]? *${STATUS_CODE_LEFT}(?:408|429|500|502|503|504|520|521|522|523|524)${STATUS_CODE_RIGHT}`,
    "iu",
  ),
  new RegExp(
    `\\b(?:(?:http|response)[ _-]?)?(?:status(?:[ _-]?code)?|statusCode|httpStatus(?:Code)?|error_code) *[:=] *${STATUS_CODE_LEFT}(?:408|429|500|502|503|504|520|521|522|523|524)${STATUS_CODE_RIGHT}`,
    "iu",
  ),
  new RegExp(
    `\\b(?:http )?status(?: code)? ${STATUS_CODE_LEFT}(?:408|429|500|502|503|504|520|521|522|523|524)${STATUS_CODE_RIGHT}`,
    "iu",
  ),
  new RegExp(
    `${STATUS_CODE_LEFT}(?:408 request time-?out|429 too many requests|500 internal server error|502 bad gateway|503 service unavailable|504 gateway time-?out)\\b`,
    "iu",
  ),
  /\b(?:http 5xx|5xx (?:error|errors|response|responses|status))\b/iu,
  /\b(?:outbound_circuit_open|circuit_open|circuit_breaker_open|service_unavailable|temporarily_unavailable|upstream_unavailable|provider_unavailable|bad_gateway|gateway_timeout|internal_server_error|upstream_error|upstream_5xx|rate_limit|rate_limited|rate_limit_exceeded|too_many_requests|request_timeout|deadline_exceeded|network_error|connection_reset|connection_refused|connection_closed|dns_error|timed_out)\b/iu,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ERR_NETWORK|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT)\b/u,
  /\b(?:circuit (?:breaker )?(?:is )?open|temporarily unavailable|service unavailable|bad gateway|gateway time-?out|internal server error|too many requests|rate limit(?: exceeded)?|timed out|i\/o time-?out|client\.time-?out exceeded|(?:request|connect|connection|read|write|upstream|socket|operation|tls handshake) time-?out|time-?out (?:exceeded|reached|waiting|after|error)|(?:error|failed): ?time-?out|context deadline exceeded|network error|connection (?:reset|refused|closed|aborted)|dns lookup failed|temporary failure in name resolution|unexpected eof|socket hang up)\b/iu,
  new RegExp(`\\bno ${POSITIVE_NO_TRANSIENT_PHRASE}`, "iu"),
  /^time-?out$/iu,
  /\( ?time-?out ?\)/iu,
];

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code !== 0x7f)
    ) {
      out += value[i];
    }
  }
  return out;
}

/**
 * Case-insensitive ASCII prefix match directly at a UTF-16 offset in `input`,
 * avoiding `.toLowerCase()` length-expansion drift on Unicode characters like U+0130.
 */
function asciiEqualsAt(
  input: string,
  offset: number,
  lowerAsciiNeedle: string,
): boolean {
  if (offset < 0 || offset + lowerAsciiNeedle.length > input.length) {
    return false;
  }
  for (let i = 0; i < lowerAsciiNeedle.length; i += 1) {
    let code = input.charCodeAt(offset + i);
    if (code >= 0x41 && code <= 0x5a) code += 0x20;
    if (code !== lowerAsciiNeedle.charCodeAt(i)) return false;
  }
  return true;
}

function indexOfAsciiIgnoreCase(
  input: string,
  lowerAsciiNeedle: string,
  fromIndex = 0,
): number {
  const limit = input.length - lowerAsciiNeedle.length;
  for (let pos = Math.max(0, fromIndex); pos <= limit; pos += 1) {
    if (asciiEqualsAt(input, pos, lowerAsciiNeedle)) return pos;
  }
  return -1;
}

/**
 * Redacts full, tail-truncated, and head-truncated PEM private key blocks in
 * guaranteed O(n) linear time without nested regex quantifiers or Unicode
 * case-folding index drift.
 */
function redactPemPrivateKeys(input: string): string {
  let intermediate = input;

  if (indexOfAsciiIgnoreCase(input, PEM_BEGIN_PREFIX) !== -1) {
    const chunks: string[] = [];
    let cursor = 0;
    while (cursor < input.length) {
      const beginIdx = indexOfAsciiIgnoreCase(input, PEM_BEGIN_PREFIX, cursor);
      if (beginIdx === -1) {
        chunks.push(input.slice(cursor));
        break;
      }
      const headerWindow = input.slice(beginIdx, beginIdx + 80);
      const beginMatch = PEM_PRIVATE_KEY_HEADER_RE.exec(headerWindow);
      if (!beginMatch) {
        chunks.push(input.slice(cursor, beginIdx + PEM_BEGIN_PREFIX.length));
        cursor = beginIdx + PEM_BEGIN_PREFIX.length;
        continue;
      }
      chunks.push(input.slice(cursor, beginIdx), REDACTED_SECRET);
      const afterHeader = beginIdx + beginMatch[0].length;
      let searchPos = afterHeader;
      let endAfter = -1;
      while (searchPos < input.length) {
        const endIdx = indexOfAsciiIgnoreCase(input, PEM_END_PREFIX, searchPos);
        if (endIdx === -1) break;
        const endWindow = input.slice(endIdx, endIdx + 80);
        const endMatch = PEM_PRIVATE_KEY_END_RE.exec(endWindow);
        if (endMatch) {
          endAfter = endIdx + endMatch[0].length;
          break;
        }
        searchPos = endIdx + PEM_END_PREFIX.length;
      }
      if (endAfter === -1) {
        break;
      }
      cursor = endAfter;
    }
    intermediate = chunks.join("");
  }

  if (indexOfAsciiIgnoreCase(intermediate, PEM_END_PREFIX) === -1) {
    return intermediate;
  }

  const lines = intermediate.split("\n");
  const keep: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (PEM_END_LINE_RE.test(line)) {
      while (keep.length > 0 && PEM_BASE64_LINE_RE.test(keep.at(-1)!)) {
        keep.pop();
      }
      keep.push(REDACTED_SECRET);
    } else {
      keep.push(line);
    }
  }
  return keep.join("\n");
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/**
 * Strips negated clauses (from a standalone negation lead-in word up to the
 * next strong clause boundary) in one linear pass before running classification
 * rules, preventing downstream patterns from matching inside negated statements
 * such as `"No HTTP errors (HTTP 500, HTTP 401) encountered"` or `"no timeout
 * occurred"`.
 */
function stripNegatedClauses(normalized: string): string {
  const withoutNonPrefix = normalized.replace(HYPHENATED_NON_PREFIX_RE, " ");
  NEGATION_LEAD_RE.lastIndex = 0;

  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < withoutNonPrefix.length) {
    NEGATION_LEAD_RE.lastIndex = cursor;
    const match = NEGATION_LEAD_RE.exec(withoutNonPrefix);
    if (!match) {
      chunks.push(withoutNonPrefix.slice(cursor));
      break;
    }

    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    const word = match[0].toLowerCase();

    // Preserve idiomatic positive missing/unauthenticated error phrases
    // ("no healthy upstream", "No valid token", "not logged in") and
    // inability lead-ins ("could not connect: dial tcp: i/o timeout").
    if (word === "no") {
      if (
        POSITIVE_NO_FOLLOW_RE.test(
          withoutNonPrefix.slice(matchEnd, matchEnd + 72),
        )
      ) {
        chunks.push(withoutNonPrefix.slice(cursor, matchEnd));
        cursor = matchEnd;
        continue;
      }
    } else if (word === "not") {
      const isPositiveAuth = POSITIVE_NOT_FOLLOW_RE.test(
        withoutNonPrefix.slice(matchEnd, matchEnd + 32),
      );
      const precededByCould =
        matchStart >= 6 &&
        asciiEqualsAt(withoutNonPrefix, matchStart - 6, "could ") &&
        (matchStart === 6 ||
          !/[A-Za-z0-9_]/u.test(withoutNonPrefix[matchStart - 7] ?? ""));
      if (isPositiveAuth || precededByCould) {
        chunks.push(withoutNonPrefix.slice(cursor, matchEnd));
        cursor = matchEnd;
        continue;
      }
    }

    chunks.push(withoutNonPrefix.slice(cursor, matchStart), " ");

    // Scan forward monotonically to the next strong clause boundary.
    // Never terminate inside balanced parentheses or on commas so negated
    // enumerations ("No HTTP errors (HTTP 500, HTTP 401)", "no HTTP 401
    // Unauthorized, 403 Forbidden or timeout occurred") are stripped whole.
    let idx = matchEnd;
    let parenDepth = 0;
    while (idx < withoutNonPrefix.length) {
      const ch = withoutNonPrefix[idx]!;
      if (ch === "(") {
        parenDepth += 1;
        idx += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth -= 1;
        idx += 1;
        continue;
      }
      if (parenDepth === 0) {
        if (
          ch === ";" ||
          ch === "\uff1b" ||
          ch === "\n" ||
          ch === "\r" ||
          ch === "\u3002"
        ) {
          break;
        }
        if (ch === ".") {
          const next = withoutNonPrefix[idx + 1];
          if (next === undefined || isWhitespace(next)) {
            break;
          }
        }
      }
      idx += 1;
    }

    cursor = idx;
  }

  return chunks.join("");
}

/**
 * Parses `source "<label>" failed|unavailable[:|—|-| ]<reason>` directly on
 * the original UTF-16 string in linear time, preserving Unicode labels with
 * case-folding length expansion (such as U+0130) without offset drift and
 * supporting delimiterless endings (`source "timeout" failed`) without
 * classifying the label as reason text.
 */
function extractSourcePrefix(
  input: string,
): { readonly rawSource: string; readonly reasonBody: string } | null {
  if (!asciiEqualsAt(input, 0, "source")) return null;
  let idx = 6;
  if (!isHorizontalSpace(input[idx])) return null;
  while (idx < input.length && isHorizontalSpace(input[idx])) idx += 1;
  if (input[idx] !== '"') return null;
  idx += 1;

  let rawSource = "";
  let closed = false;
  while (idx < input.length) {
    const ch = input[idx]!;
    if (ch === "\\") {
      if (idx + 1 >= input.length) return null;
      const next = input[idx + 1]!;
      rawSource += next === '"' || next === "\\" ? next : `\\${next}`;
      idx += 2;
      continue;
    }
    if (ch === '"') {
      closed = true;
      idx += 1;
      break;
    }
    rawSource += ch;
    idx += 1;
  }
  if (!closed) return null;

  if (!isHorizontalSpace(input[idx])) return null;
  while (idx < input.length && isHorizontalSpace(input[idx])) idx += 1;

  if (asciiEqualsAt(input, idx, "failed")) {
    idx += 6;
  } else if (asciiEqualsAt(input, idx, "unavailable")) {
    idx += 11;
  } else {
    return null;
  }

  if (idx === input.length) {
    return { rawSource, reasonBody: "" };
  }

  const sawWhitespace = isWhitespace(input[idx]);
  while (idx < input.length && isHorizontalSpace(input[idx])) idx += 1;
  const sep = input[idx];
  if (sep === ":" || sep === "-" || sep === "\u2014") {
    idx += 1;
    return { rawSource, reasonBody: input.slice(idx).trim() };
  }
  if (sawWhitespace) {
    return { rawSource, reasonBody: input.slice(idx).trim() };
  }
  return null;
}

function normalizeSourceName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lowered = trimmed.toLowerCase();
  if (lowered in EXTRA_SOURCE_NAMES) {
    return EXTRA_SOURCE_NAMES[lowered] ?? trimmed;
  }
  if (isConnectedAppKey(lowered)) {
    const canonical = connectedAppDisplayName(lowered);
    if (canonical !== lowered) {
      return canonical;
    }
  }
  return trimmed;
}

function deriveStructuredSourceName(
  routine?: Pick<TeamHubRoutine, "cadence" | "listener" | "watch_pr">,
): string | null {
  if (!routine) return null;
  if (routine.listener?.app) {
    return normalizeSourceName(routine.listener.app);
  }
  if (routine.watch_pr) {
    return "GitHub";
  }
  const cadence = routine.cadence;
  if (!cadence) return null;
  if (cadence.kind === "once_wait") {
    const waitSource = cadence.wait_event_source?.trim().toLowerCase();
    if (
      waitSource &&
      waitSource !== "quota_reset" &&
      waitSource !== "channel"
    ) {
      return normalizeSourceName(waitSource);
    }
    return null;
  }
  if (cadence.kind === "event_listener") {
    const distinctSources = new Set<string>();
    for (const rule of routineEventRules(cadence)) {
      const normalized = normalizeSourceName(rule.source);
      if (normalized) distinctSources.add(normalized);
    }
    if (distinctSources.size === 1) {
      return [...distinctSources][0] ?? null;
    }
  }
  return null;
}

/**
 * Redacts or masks quoted credential values (JSON `"key": "val"`, single-quoted
 * `'key': 'val'`, unquoted `key: "val"` / `key="val"`, and JSON-escaped
 * `\"key\":\"val\"`) in guaranteed O(n) linear time. Supports arbitrary
 * whitespace/newlines around `:`/`=`, escaped quotes (`\"` / `\'`), and
 * tail-truncated strings without a closing quote (e.g. 500-char TeamHub caps).
 */
function replaceQuotedSecretFields(input: string, replacement: string): string {
  QUOTED_SECRET_KEY_PREFIX_RE.lastIndex = 0;
  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    QUOTED_SECRET_KEY_PREFIX_RE.lastIndex = cursor;
    const match = QUOTED_SECRET_KEY_PREFIX_RE.exec(input);
    if (!match) {
      chunks.push(input.slice(cursor));
      break;
    }

    const valStart = match.index + match[0].length;
    const escapedOpen = match[3] === "\\";
    const openQuote = match[4]!;

    let idx = valStart;
    let closed = false;
    let closeLen = 0;

    while (idx < input.length) {
      const ch = input[idx]!;
      if (escapedOpen) {
        if (ch === "\\" && input[idx + 1] === openQuote) {
          closed = true;
          closeLen = 2;
          break;
        }
        if (ch === openQuote) {
          closed = true;
          closeLen = 1;
          break;
        }
        if (ch === "\\") {
          idx += idx + 1 < input.length ? 2 : 1;
          continue;
        }
        idx += 1;
        continue;
      }

      if (ch === "\\") {
        idx += idx + 1 < input.length ? 2 : 1;
        continue;
      }
      if (ch === openQuote) {
        closed = true;
        closeLen = 1;
        break;
      }
      idx += 1;
    }

    if (idx === valStart) {
      const nextCursor = closed ? idx + closeLen : input.length;
      chunks.push(input.slice(cursor, nextCursor));
      cursor = nextCursor;
      continue;
    }

    chunks.push(input.slice(cursor, valStart), replacement);
    if (closed) {
      chunks.push(input.slice(idx, idx + closeLen));
      cursor = idx + closeLen;
    } else {
      cursor = input.length;
    }
  }

  return chunks.join("");
}

/**
 * Masks explicit credential and URL query parameter value spans with plain
 * spaces (never bracketed `[REDACTED]`) before classification so secret or
 * query-param payloads such as `?token=qa-unauthorized-demo` cannot pollute
 * failure classification, while genuine diagnostic status words and HTTP
 * statuses remain intact.
 */
function maskCredentialValuesForClassification(input: string): string {
  let masked = input.replace(URL_USERINFO_RE, "$1 @");
  masked = masked.replace(
    URL_QUERY_SENSITIVE_PARAM_RE,
    (match, prefix: string, value: string | undefined) =>
      value ? `${prefix} ` : match,
  );
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    masked = masked.replace(pattern, " ");
  }

  masked = replaceQuotedSecretFields(masked, " ");

  masked = masked.replace(
    AUTH_HEADER_SECRET_RE,
    (
      match,
      header: string,
      sep: string,
      scheme: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (scheme) {
        return `${header}${sep}${scheme}  `;
      }
      if (
        !bareVal ||
        (bareVal === bareVal.toLowerCase() &&
          NON_SECRET_STATUS_WORDS.has(bareVal))
      ) {
        return match;
      }
      return `${header}${sep} `;
    },
  );

  masked = masked.replace(
    OTHER_HEADER_SECRET_RE,
    (
      match,
      header: string,
      sep: string,
      scheme: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (scheme) {
        return `${header}${sep}${scheme}  `;
      }
      if (
        !bareVal ||
        (bareVal === bareVal.toLowerCase() &&
          NON_SECRET_STATUS_WORDS.has(bareVal))
      ) {
        return match;
      }
      return `${header}${sep} `;
    },
  );

  masked = masked.replace(
    QUERY_ASSIGNMENT_SECRET_RE,
    (
      match,
      key: string,
      sep: string,
      scheme: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (scheme) {
        return `${key}${sep}${scheme}  `;
      }
      if (
        !bareVal ||
        (bareVal === bareVal.toLowerCase() &&
          NON_SECRET_STATUS_WORDS.has(bareVal))
      ) {
        return match;
      }
      return `${key}${sep} `;
    },
  );

  masked = masked.replace(
    COLON_SECRET_RE,
    (
      match,
      key: string,
      sep: string,
      scheme: string | undefined,
      bareVal: string | undefined,
      offset: number,
      fullString: string,
    ) => {
      if (scheme) {
        return `${key}${sep}${scheme}  `;
      }
      const candidate = (bareVal ?? "").trim();
      if (!candidate) {
        return match;
      }
      const valueStart = offset + key.length + sep.length;
      if (
        COLON_HTTP_STATUS_FOLLOW_RE.test(
          fullString.slice(valueStart, valueStart + 20),
        )
      ) {
        return match;
      }
      if (
        candidate === candidate.toLowerCase() &&
        NON_SECRET_STATUS_WORDS.has(candidate)
      ) {
        return match;
      }
      if (candidate.length < 3) {
        return match;
      }
      return `${key}${sep} `;
    },
  );

  masked = masked.replace(
    BEARER_BASIC_TOKEN_RE,
    (match, scheme: string, value: string | undefined) =>
      value ? `${scheme}  ` : match,
  );

  masked = masked.replace(
    STANDALONE_TOKEN_VALUE_RE,
    (match, scheme: string, value: string | undefined) => {
      if (!value || !/[A-Za-z0-9]/u.test(value)) {
        return match;
      }
      if (scheme === "token") {
        const base = value.endsWith(".") ? value.slice(0, -1) : value;
        if (/^[a-z]+$/u.test(base) && LOWERCASE_TOKEN_PROSE_WORDS.has(base)) {
          return match;
        }
      }
      return `${scheme}  `;
    },
  );

  return masked;
}

/**
 * Redacts credentials, tokens, PEM private keys, webhook secret paths, and
 * local filesystem paths from raw diagnostic strings before UI presentation.
 */
export function sanitizeSourceDiagnosticDetail(
  raw: string | null | undefined,
): string {
  if (typeof raw !== "string" || !raw) return "";
  let cleaned = redactPemPrivateKeys(stripControlChars(raw));

  for (const pattern of HOST_PATH_PATTERNS) {
    cleaned = cleaned.replace(pattern, REDACTED_PATH);
  }
  cleaned = cleaned.replace(HOME_RELATIVE_PATH_RE, `$1${REDACTED_PATH}`);
  cleaned = cleaned.replace(WINDOWS_UNC_PATH_RE, `$1${REDACTED_PATH}`);
  cleaned = cleaned.replace(URL_USERINFO_RE, `$1${REDACTED_SECRET}@`);
  cleaned = cleaned.replace(
    URL_QUERY_SENSITIVE_PARAM_RE,
    (match, prefix: string, value: string | undefined) =>
      value ? `${prefix}${REDACTED_SECRET}` : match,
  );

  for (const pattern of SECRET_TOKEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, REDACTED_SECRET);
  }

  // Linearly scrub quoted credential values first (handling escaped quotes,
  // newlines after `:`/`=`, and tail-truncated values without a closing quote).
  cleaned = replaceQuotedSecretFields(cleaned, REDACTED_SECRET);

  // Explicit Authorization / Proxy-Authorization headers accept zero exemptions.
  cleaned = cleaned.replace(
    AUTH_HEADER_SECRET_RE,
    (_match, header: string, sep: string, scheme: string | undefined) => {
      if (scheme) {
        return `${header}${sep}${scheme} ${REDACTED_SECRET}`;
      }
      return `${header}${sep}${REDACTED_SECRET}`;
    },
  );

  cleaned = cleaned.replace(
    OTHER_HEADER_SECRET_RE,
    (
      match,
      header: string,
      sep: string,
      scheme: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (scheme) {
        return `${header}${sep}${scheme} ${REDACTED_SECRET}`;
      }
      if (
        !bareVal ||
        (bareVal === bareVal.toLowerCase() &&
          NON_SECRET_STATUS_WORDS.has(bareVal))
      ) {
        return match;
      }
      return `${header}${sep}${REDACTED_SECRET}`;
    },
  );

  cleaned = cleaned.replace(
    QUERY_ASSIGNMENT_SECRET_RE,
    (
      match,
      key: string,
      sep: string,
      scheme: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (scheme) {
        return `${key}${sep}${scheme} ${REDACTED_SECRET}`;
      }
      if (!bareVal) {
        return match;
      }
      return `${key}${sep}${REDACTED_SECRET}`;
    },
  );

  cleaned = cleaned.replace(
    COLON_SECRET_RE,
    (
      match,
      key: string,
      sep: string,
      scheme: string | undefined,
      bareVal: string | undefined,
      offset: number,
      fullString: string,
    ) => {
      if (scheme) {
        return `${key}${sep}${scheme} ${REDACTED_SECRET}`;
      }
      const candidate = (bareVal ?? "").trim();
      if (!candidate) {
        return match;
      }
      const valueStart = offset + key.length + sep.length;
      if (
        COLON_HTTP_STATUS_FOLLOW_RE.test(
          fullString.slice(valueStart, valueStart + 20),
        )
      ) {
        return match;
      }
      if (
        candidate === candidate.toLowerCase() &&
        NON_SECRET_STATUS_WORDS.has(candidate)
      ) {
        return match;
      }
      if (candidate.length < 3) {
        return match;
      }
      return `${key}${sep}${REDACTED_SECRET}`;
    },
  );

  cleaned = cleaned.replace(
    BEARER_BASIC_TOKEN_RE,
    (match, scheme: string, value: string | undefined) =>
      value ? `${scheme} ${REDACTED_SECRET}` : match,
  );

  cleaned = cleaned.replace(
    STANDALONE_TOKEN_VALUE_RE,
    (match, scheme: string, value: string | undefined) => {
      if (!value || !/[A-Za-z0-9]/u.test(value)) {
        return match;
      }
      if (scheme === "token") {
        const base = value.endsWith(".") ? value.slice(0, -1) : value;
        if (/^[a-z]+$/u.test(base) && LOWERCASE_TOKEN_PROSE_WORDS.has(base)) {
          return match;
        }
      }
      return `${scheme} ${REDACTED_SECRET}`;
    },
  );

  return cleaned.trim();
}

/**
 * Classifies the diagnostic reason strictly from explicit structured signals.
 * Explicit credential and URL query-parameter value spans are masked with
 * spaces upfront, negated clauses are stripped linearly, numeric status codes
 * enforce strict decimal/thousands boundaries, and conflicting or insufficient
 * signals fall back honestly to `"unknown"`.
 */
export function classifySourceDiagnosticReason(
  reason: string,
): AutomationSourceDiagnosticKind {
  const masked = maskCredentialValuesForClassification(reason);
  const normalized = masked.trim().replace(/[ \t]+/gu, " ");
  if (!normalized) return "unknown";

  const candidate = stripNegatedClauses(normalized).trim();
  if (!candidate) return "unknown";

  const hasAuthSignal = AUTH_CREDENTIAL_PATTERNS.some((pattern) =>
    pattern.test(candidate),
  );
  const hasTransientSignal = TRANSIENT_SERVICE_PATTERNS.some((pattern) =>
    pattern.test(candidate),
  );

  if (hasAuthSignal && hasTransientSignal) {
    return "unknown";
  }
  if (hasAuthSignal) {
    return "auth_credential";
  }
  if (hasTransientSignal) {
    return "transient_service";
  }
  return "unknown";
}

/**
 * Parses, classifies, and redacts a `failed_missing_source` diagnostic for the
 * global Automations list. Classification runs strictly BEFORE redaction on the
 * raw (control-char-stripped) reason body so `[REDACTED]` placeholders can
 * never alter classification boundaries, while user-visible details and source
 * badges are derived exclusively from the redacted output.
 */
export function parseAutomationSourceDiagnostic(
  rawDetail: string | null | undefined,
  routine?: Pick<TeamHubRoutine, "cadence" | "listener" | "watch_pr">,
): AutomationSourceDiagnostic {
  if (typeof rawDetail !== "string") {
    return {
      kind: "unknown",
      sourceName: deriveStructuredSourceName(routine),
      sanitizedDetail: null,
    };
  }
  const cleanRaw = stripControlChars(rawDetail).trim();
  if (!cleanRaw) {
    return {
      kind: "unknown",
      sourceName: deriveStructuredSourceName(routine),
      sanitizedDetail: null,
    };
  }

  const rawPrefix = extractSourcePrefix(cleanRaw);
  const rawReasonBody = rawPrefix ? rawPrefix.reasonBody : cleanRaw;
  const kind = classifySourceDiagnosticReason(rawReasonBody);

  const sanitizedDetail = sanitizeSourceDiagnosticDetail(cleanRaw);
  const sanitizedPrefix = sanitizedDetail
    ? extractSourcePrefix(sanitizedDetail)
    : null;
  const extractedSource = sanitizedPrefix
    ? normalizeSourceName(sanitizedPrefix.rawSource)
    : null;
  const sourceName = extractedSource ?? deriveStructuredSourceName(routine);

  return {
    kind,
    sourceName,
    sanitizedDetail: sanitizedDetail || null,
  };
}
