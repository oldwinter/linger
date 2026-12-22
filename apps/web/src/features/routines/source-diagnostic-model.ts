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
const UNQUOTED_KV_KEY_BODY =
  "(?:(?:access|refresh|id|auth|session)[_-]?token|api[_-]?key|apikey|(?:client|webhook|signing)[_-]?secret|(?:secret|private)[_-]?key|password|passwd|token|secret)";
const AUTH_SCHEME_NAMES = "Bearer|Token|Basic|Digest|ApiKey|API-Key|Bot|OAuth";
const AUTH_SCHEME_WORD_RE = new RegExp(`^(?:${AUTH_SCHEME_NAMES})$`, "iu");
const QUOTED_VALUE_FOLLOW_RE = /^[ \t]+\\{0,7}["']/u;
const QUOTED_SECRET_KEY_PREFIX_RE = new RegExp(
  `(?:(\\\\{0,7})(["'])${SECRET_FIELD_KEY_BODY}\\1\\2|\\b${SECRET_FIELD_KEY_BODY}\\b)[ \\t\\r\\n]*[:=][ \\t\\r\\n]*(?:(?:${AUTH_SCHEME_NAMES})[ \\t]+)?(\\\\{0,7})(["'])`,
  "giu",
);
const AUTH_HEADER_SECRET_RE = new RegExp(
  `\\b((?:Proxy-)?Authorization)([ \\t]*[:=][ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s,;'"}\\])]+))`,
  "giu",
);
const OTHER_HEADER_SECRET_RE = new RegExp(
  `\\b(X-Api-Key|X-Auth-Token|Cookie|Set-Cookie)([ \\t]*[:=][ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s,;'"}\\])]+))`,
  "giu",
);
const QUERY_ASSIGNMENT_SECRET_RE = new RegExp(
  `\\b(${UNQUOTED_KV_KEY_BODY})([ \\t]*=[ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s&,;'"}\\])]+))`,
  "giu",
);
const COLON_SECRET_RE = new RegExp(
  `\\b(${UNQUOTED_KV_KEY_BODY})([ \\t]*:[ \\t]*)(?:(${AUTH_SCHEME_NAMES})[ \\t]+)?(?:\\[REDACTED\\]|([^\\s,;'"}\\])]+))`,
  "giu",
);
const COLON_HTTP_STATUS_FOLLOW_RE = /^HTTP(?:\/\d(?:\.\d)?)?[ \t]+\d{3}\b/iu;
const BEARER_BASIC_TOKEN_RE =
  /\b(Bearer|Basic)[ \t]+(?:\[REDACTED\]|([^\s,;'"}\])]+))/giu;
const STANDALONE_TOKEN_VALUE_RE = /\b(token)[ \t]+([A-Za-z0-9._~+/=-]+)/giu;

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

type RedactReplacement = typeof REDACTED_SECRET | typeof REDACTED_PATH;

interface SensitiveSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: RedactReplacement;
  readonly maskForClassification: boolean;
}

/**
 * Collects spans covering full, tail-truncated, and head-truncated PEM private
 * key blocks directly on immutable `input` in guaranteed O(n) linear time
 * without nested regex quantifiers or Unicode case-folding index drift.
 */
function collectPemSpans(input: string, out: SensitiveSpan[]): void {
  const beginSpans: Array<{ readonly start: number; readonly end: number }> =
    [];

  if (indexOfAsciiIgnoreCase(input, PEM_BEGIN_PREFIX) !== -1) {
    let cursor = 0;
    while (cursor < input.length) {
      const beginIdx = indexOfAsciiIgnoreCase(input, PEM_BEGIN_PREFIX, cursor);
      if (beginIdx === -1) break;
      const headerWindow = input.slice(beginIdx, beginIdx + 80);
      const beginMatch = PEM_PRIVATE_KEY_HEADER_RE.exec(headerWindow);
      if (!beginMatch) {
        cursor = beginIdx + PEM_BEGIN_PREFIX.length;
        continue;
      }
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
      const spanEnd = endAfter === -1 ? input.length : endAfter;
      beginSpans.push({ start: beginIdx, end: spanEnd });
      out.push({
        start: beginIdx,
        end: spanEnd,
        replacement: REDACTED_SECRET,
        maskForClassification: true,
      });
      if (endAfter === -1) break;
      cursor = endAfter;
    }
  }

  if (indexOfAsciiIgnoreCase(input, PEM_END_PREFIX) === -1) {
    return;
  }

  // Head-truncated PEM blocks: scan lines with exact UTF-16 offsets, skipping
  // any line already covered by a BEGIN..END span.
  const lines: Array<{
    readonly start: number;
    readonly end: number;
    readonly text: string;
    readonly covered: boolean;
  }> = [];
  let lineStart = 0;
  let beginSpanIdx = 0;
  while (lineStart <= input.length) {
    const nlIdx = input.indexOf("\n", lineStart);
    const lineEnd = nlIdx === -1 ? input.length : nlIdx;
    while (
      beginSpanIdx < beginSpans.length &&
      beginSpans[beginSpanIdx]!.end <= lineStart
    ) {
      beginSpanIdx += 1;
    }
    const covered =
      beginSpanIdx < beginSpans.length &&
      beginSpans[beginSpanIdx]!.start < lineEnd &&
      beginSpans[beginSpanIdx]!.end > lineStart;
    lines.push({
      start: lineStart,
      end: lineEnd,
      text: input.slice(lineStart, lineEnd),
      covered,
    });
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.covered || !PEM_END_LINE_RE.test(line.text)) continue;
    let blockStart = line.start;
    let j = i - 1;
    while (
      j >= 0 &&
      !lines[j]!.covered &&
      PEM_BASE64_LINE_RE.test(lines[j]!.text)
    ) {
      blockStart = lines[j]!.start;
      j -= 1;
    }
    out.push({
      start: blockStart,
      end: line.end,
      replacement: REDACTED_SECRET,
      maskForClassification: true,
    });
  }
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
 * Collects quoted credential value spans (JSON `"key": "val"`, single-quoted
 * `'key': 'val'`, unquoted `key: [Scheme] "val"` / `key=[Scheme] "val"`, and
 * nested `JSON.stringify` escaped quotes `\"key\":\"...\"` / `\\\"key\\\":\\\"...\\\"`)
 * directly on immutable `input` in guaranteed O(n) linear time. Uses exact
 * preceding-backslash depth tracking so escaped inner quotes (`\"`, `\\\"`),
 * trailing literal backslashes (`\\"`), newlines after `:`/`=`, and 500-char
 * tail-truncated strings without a closing quote are all handled cleanly.
 */
function collectQuotedSecretSpans(input: string, out: SensitiveSpan[]): void {
  QUOTED_SECRET_KEY_PREFIX_RE.lastIndex = 0;
  let cursor = 0;

  while (cursor < input.length) {
    QUOTED_SECRET_KEY_PREFIX_RE.lastIndex = cursor;
    const match = QUOTED_SECRET_KEY_PREFIX_RE.exec(input);
    if (!match) break;

    const valStart = match.index + match[0].length;
    const openQuoteIdx = valStart - 1;
    const openQuote = match[4]!;

    // Count exact contiguous backslashes immediately before the opening quote.
    let openBackslashes = 0;
    let bsIdx = openQuoteIdx - 1;
    while (bsIdx >= 0 && input[bsIdx] === "\\") {
      openBackslashes += 1;
      bsIdx -= 1;
    }

    const isPowerOfTwoMinusOne =
      ((openBackslashes + 1) & openBackslashes) === 0;
    const mod = 2 * (openBackslashes + 1);

    let idx = valStart;
    let consecutiveBackslashes = 0;
    let valEnd = input.length;
    let nextCursor = input.length;

    while (idx < input.length) {
      const ch = input[idx]!;
      if (ch === "\\") {
        consecutiveBackslashes += 1;
        idx += 1;
        continue;
      }
      if (ch === openQuote) {
        const bs = consecutiveBackslashes;
        const isClosing = isPowerOfTwoMinusOne
          ? bs >= openBackslashes && bs % mod === openBackslashes
          : bs === openBackslashes;
        if (isClosing) {
          valEnd = idx - openBackslashes;
          nextCursor = idx + 1;
          break;
        }
        if (bs < openBackslashes) {
          // Outer enclosing string terminated early.
          valEnd = idx - bs;
          nextCursor = idx + 1;
          break;
        }
        // Deeper escaped quote (`bs > openBackslashes`): keep scanning.
        consecutiveBackslashes = 0;
        idx += 1;
        continue;
      }
      consecutiveBackslashes = 0;
      idx += 1;
    }

    if (valEnd > valStart) {
      out.push({
        start: valStart,
        end: valEnd,
        replacement: REDACTED_SECRET,
        maskForClassification: true,
      });
    }
    cursor = nextCursor;
  }
}

function isDelegatedToQuotedCollector(
  input: string,
  bareVal: string,
  valEnd: number,
): boolean {
  // Escaped opening quote (`\"...\"`) immediately following `:`/`=` or scheme.
  if (
    /^\\+$/u.test(bareVal) &&
    (input[valEnd] === '"' || input[valEnd] === "'")
  ) {
    return true;
  }
  // Auth scheme prefix immediately followed by whitespace + opening quote
  // (`Authorization: Token "demoOnly..."` / `token: Bearer "abc123"`).
  if (
    AUTH_SCHEME_WORD_RE.test(bareVal) &&
    QUOTED_VALUE_FOLLOW_RE.test(input.slice(valEnd, valEnd + 16))
  ) {
    return true;
  }
  return false;
}

/**
 * Single-pass collector over immutable `input`: gathers all sensitive spans
 * (PEM blocks, local paths, URL credentials/query params, known token prefixes,
 * quoted/JSON/nested-escaped values, headers, key-value pairs, and standalone
 * Bearer/Basic/token values) without mutating `input`, eliminating multi-pass
 * re-matching corruption.
 */
function collectSensitiveSpans(input: string): SensitiveSpan[] {
  const spans: SensitiveSpan[] = [];

  collectPemSpans(input, spans);

  for (const pattern of HOST_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(input); m !== null; m = pattern.exec(input)) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        replacement: REDACTED_PATH,
        maskForClassification: false,
      });
    }
  }
  HOME_RELATIVE_PATH_RE.lastIndex = 0;
  for (
    let m = HOME_RELATIVE_PATH_RE.exec(input);
    m !== null;
    m = HOME_RELATIVE_PATH_RE.exec(input)
  ) {
    spans.push({
      start: m.index + m[1]!.length,
      end: m.index + m[0].length,
      replacement: REDACTED_PATH,
      maskForClassification: false,
    });
  }
  WINDOWS_UNC_PATH_RE.lastIndex = 0;
  for (
    let m = WINDOWS_UNC_PATH_RE.exec(input);
    m !== null;
    m = WINDOWS_UNC_PATH_RE.exec(input)
  ) {
    spans.push({
      start: m.index + m[1]!.length,
      end: m.index + m[0].length,
      replacement: REDACTED_PATH,
      maskForClassification: false,
    });
  }

  URL_USERINFO_RE.lastIndex = 0;
  for (
    let m = URL_USERINFO_RE.exec(input);
    m !== null;
    m = URL_USERINFO_RE.exec(input)
  ) {
    const start = m.index + m[1]!.length;
    spans.push({
      start,
      end: start + m[2]!.length,
      replacement: REDACTED_SECRET,
      maskForClassification: true,
    });
  }

  URL_QUERY_SENSITIVE_PARAM_RE.lastIndex = 0;
  for (
    let m = URL_QUERY_SENSITIVE_PARAM_RE.exec(input);
    m !== null;
    m = URL_QUERY_SENSITIVE_PARAM_RE.exec(input)
  ) {
    const value = m[2];
    if (!value) continue;
    const start = m.index + m[1]!.length;
    spans.push({
      start,
      end: start + value.length,
      replacement: REDACTED_SECRET,
      maskForClassification: true,
    });
  }

  for (const pattern of SECRET_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(input); m !== null; m = pattern.exec(input)) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        replacement: REDACTED_SECRET,
        maskForClassification: true,
      });
    }
  }

  collectQuotedSecretSpans(input, spans);

  // Explicit Authorization / Proxy-Authorization headers accept zero redaction
  // exemptions; lowercase status words like `Authorization: expired` stay
  // unmasked for classification only.
  AUTH_HEADER_SECRET_RE.lastIndex = 0;
  for (
    let m = AUTH_HEADER_SECRET_RE.exec(input);
    m !== null;
    m = AUTH_HEADER_SECRET_RE.exec(input)
  ) {
    const scheme = m[3];
    const bareVal = m[4];
    if (!bareVal) continue;
    const valEnd = m.index + m[0].length;
    const valStart = valEnd - bareVal.length;
    if (isDelegatedToQuotedCollector(input, bareVal, valEnd)) continue;
    const isLowerStatus =
      !scheme &&
      bareVal === bareVal.toLowerCase() &&
      NON_SECRET_STATUS_WORDS.has(bareVal);
    spans.push({
      start: valStart,
      end: valEnd,
      replacement: REDACTED_SECRET,
      maskForClassification: !isLowerStatus,
    });
  }

  OTHER_HEADER_SECRET_RE.lastIndex = 0;
  for (
    let m = OTHER_HEADER_SECRET_RE.exec(input);
    m !== null;
    m = OTHER_HEADER_SECRET_RE.exec(input)
  ) {
    const scheme = m[3];
    const bareVal = m[4];
    if (!bareVal) continue;
    const valEnd = m.index + m[0].length;
    const valStart = valEnd - bareVal.length;
    if (isDelegatedToQuotedCollector(input, bareVal, valEnd)) continue;
    if (
      !scheme &&
      bareVal === bareVal.toLowerCase() &&
      NON_SECRET_STATUS_WORDS.has(bareVal)
    ) {
      continue;
    }
    spans.push({
      start: valStart,
      end: valEnd,
      replacement: REDACTED_SECRET,
      maskForClassification: true,
    });
  }

  QUERY_ASSIGNMENT_SECRET_RE.lastIndex = 0;
  for (
    let m = QUERY_ASSIGNMENT_SECRET_RE.exec(input);
    m !== null;
    m = QUERY_ASSIGNMENT_SECRET_RE.exec(input)
  ) {
    const scheme = m[3];
    const bareVal = m[4];
    if (!bareVal) continue;
    const valEnd = m.index + m[0].length;
    const valStart = valEnd - bareVal.length;
    if (isDelegatedToQuotedCollector(input, bareVal, valEnd)) continue;
    const isLowerStatus =
      !scheme &&
      bareVal === bareVal.toLowerCase() &&
      NON_SECRET_STATUS_WORDS.has(bareVal);
    spans.push({
      start: valStart,
      end: valEnd,
      replacement: REDACTED_SECRET,
      maskForClassification: !isLowerStatus,
    });
  }

  COLON_SECRET_RE.lastIndex = 0;
  for (
    let m = COLON_SECRET_RE.exec(input);
    m !== null;
    m = COLON_SECRET_RE.exec(input)
  ) {
    const scheme = m[3];
    const bareVal = m[4];
    if (!bareVal) continue;
    const valEnd = m.index + m[0].length;
    const valStart = valEnd - bareVal.length;
    if (isDelegatedToQuotedCollector(input, bareVal, valEnd)) continue;
    if (!scheme) {
      if (
        COLON_HTTP_STATUS_FOLLOW_RE.test(input.slice(valStart, valStart + 20))
      ) {
        continue;
      }
      if (
        bareVal === bareVal.toLowerCase() &&
        NON_SECRET_STATUS_WORDS.has(bareVal)
      ) {
        continue;
      }
      if (bareVal.length < 3) continue;
    }
    spans.push({
      start: valStart,
      end: valEnd,
      replacement: REDACTED_SECRET,
      maskForClassification: true,
    });
  }

  BEARER_BASIC_TOKEN_RE.lastIndex = 0;
  for (
    let m = BEARER_BASIC_TOKEN_RE.exec(input);
    m !== null;
    m = BEARER_BASIC_TOKEN_RE.exec(input)
  ) {
    const value = m[2];
    if (!value) continue;
    const valEnd = m.index + m[0].length;
    const valStart = valEnd - value.length;
    if (isDelegatedToQuotedCollector(input, value, valEnd)) continue;
    spans.push({
      start: valStart,
      end: valEnd,
      replacement: REDACTED_SECRET,
      maskForClassification: true,
    });
  }

  STANDALONE_TOKEN_VALUE_RE.lastIndex = 0;
  for (
    let m = STANDALONE_TOKEN_VALUE_RE.exec(input);
    m !== null;
    m = STANDALONE_TOKEN_VALUE_RE.exec(input)
  ) {
    const scheme = m[1]!;
    const value = m[2]!;
    if (!/[A-Za-z0-9]/u.test(value)) continue;
    if (scheme === "token") {
      const base = value.endsWith(".") ? value.slice(0, -1) : value;
      if (/^[a-z]+$/u.test(base) && LOWERCASE_TOKEN_PROSE_WORDS.has(base)) {
        continue;
      }
    }
    const valEnd = m.index + m[0].length;
    const valStart = valEnd - value.length;
    spans.push({
      start: valStart,
      end: valEnd,
      replacement: REDACTED_SECRET,
      maskForClassification: true,
    });
  }

  return spans;
}

function mergeSensitiveSpans(spans: readonly SensitiveSpan[]): SensitiveSpan[] {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SensitiveSpan[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    const prev = merged.at(-1)!;
    if (
      next.start < prev.end ||
      (next.start === prev.end && next.replacement === prev.replacement)
    ) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, next.end),
        replacement:
          prev.replacement === REDACTED_SECRET ||
          next.replacement === REDACTED_SECRET
            ? REDACTED_SECRET
            : prev.replacement,
        maskForClassification:
          prev.maskForClassification || next.maskForClassification,
      };
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function materializeSpans(
  input: string,
  spans: readonly SensitiveSpan[],
  getReplacement: (span: SensitiveSpan) => string,
): string {
  if (spans.length === 0) return input;
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      chunks.push(input.slice(cursor, span.start));
    }
    chunks.push(getReplacement(span));
    cursor = span.end;
  }
  if (cursor < input.length) {
    chunks.push(input.slice(cursor));
  }
  return chunks.join("");
}

/**
 * Redacts credentials, tokens, PEM private keys, webhook secret paths, and
 * local filesystem paths from raw diagnostic strings before UI presentation
 * using single-pass immutable span collection.
 */
export function sanitizeSourceDiagnosticDetail(
  raw: string | null | undefined,
): string {
  if (typeof raw !== "string" || !raw) return "";
  const clean = stripControlChars(raw);
  const spans = mergeSensitiveSpans(collectSensitiveSpans(clean));
  return materializeSpans(clean, spans, (span) => span.replacement).trim();
}

/**
 * Classifies the diagnostic reason strictly from explicit structured signals.
 * Explicit credential and URL query-parameter value spans are collected once on
 * the immutable input and materialized as spaces (never `[REDACTED]` and never
 * re-matched), negated clauses are stripped linearly, numeric status codes
 * enforce strict decimal/thousands boundaries, and conflicting or insufficient
 * signals fall back honestly to `"unknown"`.
 */
export function classifySourceDiagnosticReason(
  reason: string,
): AutomationSourceDiagnosticKind {
  const maskSpans = mergeSensitiveSpans(
    collectSensitiveSpans(reason).filter((span) => span.maskForClassification),
  );
  const masked = materializeSpans(reason, maskSpans, () => " ");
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
