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
  /^-----begin [a-z0-9 -]{0,40}private key(?: block)?-----/u;
const PEM_PRIVATE_KEY_END_RE =
  /^-----end [a-z0-9 -]{0,40}private key(?: block)?-----/u;
const PEM_END_LINE_RE =
  /^[ \t]*-----end [a-z0-9 -]{0,40}private key(?: block)?-----[ \t]*\r?$/u;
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
const SCHEME_AUTH_TOKEN_RE =
  /\b(Bearer|Token|Basic)[ \t]+([A-Za-z0-9._~+/=-]{8,})/giu;
const HEADER_SECRET_RE =
  /\b(Authorization|Proxy-Authorization|X-Api-Key|X-Auth-Token|Cookie|Set-Cookie)([ \t]*[:=][ \t]*)(?:(Bearer|Token|Basic)[ \t]+)?(?:\[REDACTED\]|([^\s,;'"}\])]+))/giu;
const QUERY_ASSIGNMENT_SECRET_RE =
  /\b(access_token|refresh_token|id_token|api_key|apikey|client_secret|webhook_secret|signing_secret|secret_key|private_key|session_token|auth_token|password|passwd|token|secret)([ \t]*=[ \t]*)(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s&,;)}\]]+)/giu;
const COLON_SECRET_RE =
  /\b(access_token|refresh_token|id_token|api_key|apikey|client_secret|webhook_secret|signing_secret|secret_key|private_key|session_token|auth_token|password|passwd)([ \t]*:[ \t]*)(?:\[REDACTED\]|"([^"]*)"|'([^']*)'|([^\s,;)}\]]+))/giu;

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

const EXTRA_SOURCE_NAMES: Readonly<Record<string, string>> = {
  calendar: "Calendar",
  feishu: "Feishu",
  gcal: "Google Calendar",
  webhook: "Webhook",
  wechat: "WeChat",
};

// Space-normalized negation guard: blocks negated prose such as "no timeout occurred",
// "without timeout", "not unauthorized", and "non-timeout" without touching genuine
// positive fault signals.
const NEGATION_GUARD =
  "(?<!\\b(?:no|not|without|never|neither|nor|zero) )(?<!\\b(?:was|were|did|is|are|has|have)n't )(?<!\\bnon-)";

const NON_STATUS_UNIT_GUARD =
  "(?! *(?:ms|s|sec|secs|seconds|minutes|min|bytes|kb|mb|gb|records?|rows?|items?|results?|entries|lines?|pages?|files?|users?|issues?|prs?|commits?|events?|messages?|errors?|warnings?|failures?|retries|attempts?)\\b)";

const NON_HTTP_RETURNED_SUBJECT_GUARD =
  "(?<!\\b(?:query|search|sql|select|db|count|latency|duration) )";

const RETURNED_CLAUSE_END_GUARD = "(?= *(?:$|[.,;:!?)\\]\\u2014(\\[]))";

const AUTH_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `${NEGATION_GUARD}\\bhttp(?:/\\d(?:\\.\\d)?)? *(?:status(?:[ _-]?code)? *)?[:=]? *(?:401|403)\\b${NON_STATUS_UNIT_GUARD}`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:(?:http|response)[ _-]?)?(?:status(?:[ _-]?code)?|statusCode|httpStatus(?:Code)?|error_code) *[:=] *(?:401|403)\\b${NON_STATUS_UNIT_GUARD}`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:http )?status(?: code)? (?:401|403)\\b${NON_STATUS_UNIT_GUARD}`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}${NON_HTTP_RETURNED_SUBJECT_GUARD}\\breturned (?:401|403)${RETURNED_CLAUSE_END_GUARD}`,
    "iu",
  ),
  new RegExp(`${NEGATION_GUARD}\\b(?:401 unauthorized|403 forbidden)\\b`, "iu"),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:auth_expired|auth_failed|authentication_required|authentication_failed|reauth_required|reauthorization_required|needs_reauth|unauthorized|unauthenticated|invalid_token|token_expired|expired_token|revoked_token|token_revoked|invalid_grant|invalid_credentials|bad_credentials|invalid_api_key|missing_api_key|expired_api_key|access_denied|permission_denied|insufficient_scope|insufficient_permissions|oauth_expired|oauth_revoked|credential_revoked|credential_expired|credentials_expired|connection_expired|connection_revoked)\\b`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:oauth|access|refresh|api|auth(?:entication)?|bearer)? ?(?:token|credential|credentials|api[ _-]+key|authorization|auth)(?: *[:=] *| )(?:has )?(?:expired|revoked|invalid|missing|rejected|denied)\\b`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:expired|revoked|invalid|missing) (?:oauth|access|refresh|api|auth(?:entication)?|bearer)? ?(?:token|credential|credentials|api[ _-]+key|authorization|auth)\\b`,
    "iu",
  ),
  new RegExp(`${NEGATION_GUARD}\\bbad credentials\\b`, "iu"),
  /(?<!\bnot )\bnot (?:authorized|authenticated)\b/iu,
  new RegExp(
    `${NEGATION_GUARD}\\brequires? (?:re-?auth(?:orization|entication)?|authentication)\\b`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:connection|channel) status is (?:expired|revoked|unauthorized|needs_reauth)\\b`,
    "iu",
  ),
];

const TRANSIENT_SERVICE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `${NEGATION_GUARD}\\bhttp(?:/\\d(?:\\.\\d)?)? *(?:status(?:[ _-]?code)? *)?[:=]? *(?:408|429|500|502|503|504|520|521|522|523|524)\\b${NON_STATUS_UNIT_GUARD}`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:(?:http|response)[ _-]?)?(?:status(?:[ _-]?code)?|statusCode|httpStatus(?:Code)?|error_code) *[:=] *(?:408|429|500|502|503|504|520|521|522|523|524)\\b${NON_STATUS_UNIT_GUARD}`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:http )?status(?: code)? (?:408|429|500|502|503|504|520|521|522|523|524)\\b${NON_STATUS_UNIT_GUARD}`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}${NON_HTTP_RETURNED_SUBJECT_GUARD}\\breturned (?:408|429|500|502|503|504)${RETURNED_CLAUSE_END_GUARD}`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:408 request time-?out|429 too many requests|500 internal server error|502 bad gateway|503 service unavailable|504 gateway time-?out)\\b`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:http 5xx|5xx (?:error|errors|response|responses|status))\\b`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:outbound_circuit_open|circuit_open|circuit_breaker_open|service_unavailable|temporarily_unavailable|upstream_unavailable|provider_unavailable|bad_gateway|gateway_timeout|internal_server_error|upstream_error|upstream_5xx|rate_limit|rate_limited|rate_limit_exceeded|too_many_requests|request_timeout|deadline_exceeded|network_error|connection_reset|connection_refused|connection_closed|dns_error|timed_out)\\b`,
    "iu",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ERR_NETWORK|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT)\\b`,
    "u",
  ),
  new RegExp(
    `${NEGATION_GUARD}\\b(?:circuit (?:breaker )?(?:is )?open|temporarily unavailable|service unavailable|bad gateway|gateway time-?out|internal server error|too many requests|rate limit(?: exceeded)?|timed out|(?:request|connect|connection|read|write|upstream|socket|operation|tls handshake) time-?out|time-?out (?:exceeded|reached|waiting|after|error)|(?:error|failed): ?time-?out|context deadline exceeded|network error|connection (?:reset|refused|closed|aborted)|dns lookup failed|temporary failure in name resolution|unexpected eof|socket hang up)\\b`,
    "iu",
  ),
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
 * Redacts full, tail-truncated, and head-truncated PEM private key blocks in
 * guaranteed O(n) linear time without nested regex quantifiers.
 */
function redactPemPrivateKeys(input: string): string {
  const lower = input.toLowerCase();
  let intermediate = input;

  if (lower.includes(PEM_BEGIN_PREFIX)) {
    const chunks: string[] = [];
    let cursor = 0;
    while (cursor < input.length) {
      const beginIdx = lower.indexOf(PEM_BEGIN_PREFIX, cursor);
      if (beginIdx === -1) {
        chunks.push(input.slice(cursor));
        break;
      }
      const headerWindow = lower.slice(beginIdx, beginIdx + 80);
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
        const endIdx = lower.indexOf(PEM_END_PREFIX, searchPos);
        if (endIdx === -1) break;
        const endWindow = lower.slice(endIdx, endIdx + 80);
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

  const intermediateLower = intermediate.toLowerCase();
  if (!intermediateLower.includes(PEM_END_PREFIX)) {
    return intermediate;
  }

  const lines = intermediate.split("\n");
  const keep: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (PEM_END_LINE_RE.test(line.toLowerCase())) {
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
 * Parses `source "<label>" failed|unavailable[:|—|-| ]<reason>` in linear time,
 * supporting both delimiterless endings (`source "timeout" failed`) and
 * Go-escaped quoted source labels without misclassifying the label as reason text.
 */
function extractSourcePrefix(
  input: string,
): { readonly rawSource: string; readonly reasonBody: string } | null {
  const lower = input.toLowerCase();
  if (!lower.startsWith("source")) return null;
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

  if (lower.startsWith("failed", idx)) {
    idx += 6;
  } else if (lower.startsWith("unavailable", idx)) {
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

  for (const pattern of SECRET_TOKEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, REDACTED_SECRET);
  }

  cleaned = cleaned.replace(
    SCHEME_AUTH_TOKEN_RE,
    (_match, scheme: string) => `${scheme} ${REDACTED_SECRET}`,
  );

  cleaned = cleaned.replace(
    HEADER_SECRET_RE,
    (
      match,
      header: string,
      sep: string,
      scheme: string | undefined,
      value: string | undefined,
    ) => {
      if (scheme) {
        return `${header}${sep}${scheme} ${REDACTED_SECRET}`;
      }
      if (!value || NON_SECRET_STATUS_WORDS.has(value.trim().toLowerCase())) {
        return match;
      }
      return `${header}${sep}${REDACTED_SECRET}`;
    },
  );

  cleaned = cleaned.replace(
    QUERY_ASSIGNMENT_SECRET_RE,
    (_match, key: string, sep: string) => `${key}${sep}${REDACTED_SECRET}`,
  );

  cleaned = cleaned.replace(
    COLON_SECRET_RE,
    (
      match,
      key: string,
      sep: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
      bareVal: string | undefined,
    ) => {
      const candidate = (dqVal ?? sqVal ?? bareVal ?? "").trim();
      if (
        !candidate ||
        candidate.length < 6 ||
        NON_SECRET_STATUS_WORDS.has(candidate.toLowerCase())
      ) {
        return match;
      }
      return `${key}${sep}${REDACTED_SECRET}`;
    },
  );

  return cleaned.trim();
}

/**
 * Classifies the diagnostic reason strictly from explicit structured signals.
 * Falls back to `"unknown"` when evidence is absent, negated, or conflicting so
 * the UI never guesses root cause or misleads users into unnecessary reauth.
 */
export function classifySourceDiagnosticReason(
  reason: string,
): AutomationSourceDiagnosticKind {
  const normalized = reason.trim().replace(/[ \t]+/gu, " ");
  if (!normalized) return "unknown";

  const hasAuthSignal = AUTH_CREDENTIAL_PATTERNS.some((pattern) =>
    pattern.test(normalized),
  );
  const hasTransientSignal = TRANSIENT_SERVICE_PATTERNS.some((pattern) =>
    pattern.test(normalized),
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
 * Parses, redacts, and classifies a `failed_missing_source` diagnostic for the
 * global Automations list.
 */
export function parseAutomationSourceDiagnostic(
  rawDetail: string | null | undefined,
  routine?: Pick<TeamHubRoutine, "cadence" | "listener" | "watch_pr">,
): AutomationSourceDiagnostic {
  const sanitizedDetail = sanitizeSourceDiagnosticDetail(rawDetail);
  if (!sanitizedDetail) {
    return {
      kind: "unknown",
      sourceName: deriveStructuredSourceName(routine),
      sanitizedDetail: null,
    };
  }

  const parsedPrefix = extractSourcePrefix(sanitizedDetail);
  const extractedSource = parsedPrefix
    ? normalizeSourceName(parsedPrefix.rawSource)
    : null;
  const reasonBody = parsedPrefix ? parsedPrefix.reasonBody : sanitizedDetail;
  const sourceName = extractedSource ?? deriveStructuredSourceName(routine);

  return {
    kind: classifySourceDiagnosticReason(reasonBody),
    sourceName,
    sanitizedDetail,
  };
}
