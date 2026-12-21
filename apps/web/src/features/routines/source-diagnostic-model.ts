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

const HOST_PATH_PATTERNS: readonly RegExp[] = [
  /\bfile:\/\/\/?(?:[^\s"'`<>|;,)\]}\\/]+(?: [^\s"'`<>|;,)\]}\\/~:]+){0,12}\/)*[^\s"'`<>|;,)\]}\\/]+\/?/giu,
  /[A-Za-z]:[/\\]+Users[/\\]+(?:[^\s"'`<>|;,)\]}\\/]+(?: [^\s"'`<>|;,)\]}\\/~:]+){0,12}[/\\]+)*[^\s"'`<>|;,)\]}\\/]+[/\\]*/giu,
  /(?:\/Users|\/home|\/private|\/var\/folders)\/(?:[^\s"'`<>|;,)\]}\\/]+(?: [^\s"'`<>|;,)\]}\\/~:]+){0,12}\/)*[^\s"'`<>|;,)\]}\\/]+\/?/giu,
  /(?:%2f(?:Users|home|private|var%2ffolders)%2f|[A-Za-z](?:%3a|:)(?:%5c|%2f)+Users(?:%5c|%2f)+)(?:[A-Za-z0-9._~+-]|%[0-9a-f]{2})+/giu,
];

const HOME_RELATIVE_PATH_RE =
  /(^|[\s"'`<>|;,([{=:])(?:~\/|~[A-Za-z_][A-Za-z0-9._-]*\/)(?:[^\s"'`<>|;,)\]}\\/]+(?: [^\s"'`<>|;,)\]}\\/~:]+){0,12}\/)*[^\s"'`<>|;,)\]}\\/]+\/?/giu;

const WINDOWS_UNC_PATH_RE =
  /(^|[\s"'`<>|;,([{=:])\\{2,4}[A-Za-z0-9._-]+\\+(?:[^\s"'`<>|;,)\]}\\/]+(?: [^\s"'`<>|;,)\]}\\/~:]+){0,12}[/\\]+)*[^\s"'`<>|;,)\]}\\/]+[/\\]*/gu;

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

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----|$)/giu,
  /(?:[A-Za-z0-9+/=_-]{16,}[ \t]*\r?\n)*(?:^[ \t]*[A-Za-z0-9+/=_-]{4,}[ \t]*\r?\n)*[ \t]*-----END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----/gimu,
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

const URL_USERINFO_RE = /(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/giu;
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

const SOURCE_PREFIX_RE =
  /^source\s+"((?:\\.|[^"\\])+)"\s+(?:failed|unavailable)(?:\s*[:—-]\s*|\s+)([\s\S]*)$/iu;

const EXTRA_SOURCE_NAMES: Readonly<Record<string, string>> = {
  calendar: "Calendar",
  feishu: "Feishu",
  gcal: "Google Calendar",
  webhook: "Webhook",
  wechat: "WeChat",
};

const AUTH_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bhttp(?:\/\d(?:\.\d)?)?\s*(?:status(?:\s*code)?\s*)?[:=]?\s*(?:401|403)\b/iu,
  /\b(?:status(?:\s*code)?|http_status|error_code|returned)\s*[:=]?\s*(?:401|403)\b/iu,
  /\b(?:401\s+unauthorized|403\s+forbidden)\b/iu,
  /\b(?:auth_expired|auth_failed|authentication_required|authentication_failed|reauth_required|reauthorization_required|needs_reauth|unauthorized|unauthenticated|invalid_token|token_expired|expired_token|revoked_token|token_revoked|invalid_grant|invalid_credentials|bad_credentials|invalid_api_key|missing_api_key|expired_api_key|access_denied|permission_denied|insufficient_scope|insufficient_permissions|oauth_expired|oauth_revoked|credential_revoked|credential_expired|credentials_expired|connection_expired|connection_revoked)\b/iu,
  /\b(?:oauth|access|refresh|api|auth(?:entication)?|bearer)?\s*(?:token|credential|credentials|api[\s_-]+key|authorization|auth)(?:\s*[:=]\s*|\s+)(?:has\s+)?(?:expired|revoked|invalid|missing|rejected|denied)\b/iu,
  /\b(?:expired|revoked|invalid|missing)\s+(?:oauth|access|refresh|api|auth(?:entication)?|bearer)?\s*(?:token|credential|credentials|api\s+key|authorization|auth)\b/iu,
  /\bbad\s+credentials\b/iu,
  /\bnot\s+(?:authorized|authenticated)\b/iu,
  /\brequires?\s+(?:re-?auth(?:orization|entication)?|authentication)\b/iu,
  /\b(?:connection|channel)\s+status\s+is\s+(?:expired|revoked|unauthorized|needs_reauth)\b/iu,
];

const TRANSIENT_SERVICE_PATTERNS: readonly RegExp[] = [
  /\bhttp(?:\/\d(?:\.\d)?)?\s*(?:status(?:\s*code)?\s*)?[:=]?\s*(?:408|429|500|502|503|504|520|521|522|523|524)\b/iu,
  /\b(?:status(?:\s*code)?|http_status|error_code|returned)\s*[:=]?\s*(?:408|429|500|502|503|504)\b/iu,
  /\b(?:408\s+request\s+time-?out|429\s+too\s+many\s+requests|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+time-?out)\b/iu,
  /\b(?:http\s+5xx|5xx\s+(?:error|errors|response|responses|status))\b/iu,
  /\b(?:outbound_circuit_open|circuit_open|circuit_breaker_open|service_unavailable|temporarily_unavailable|upstream_unavailable|provider_unavailable|bad_gateway|gateway_timeout|internal_server_error|upstream_error|upstream_5xx|rate_limit|rate_limited|rate_limit_exceeded|too_many_requests|request_timeout|deadline_exceeded|network_error|connection_reset|connection_refused|connection_closed|dns_error|timed_out)\b/iu,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|ERR_NETWORK|ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT)\b/u,
  /\b(?:circuit\s+(?:breaker\s+)?(?:is\s+)?open|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+time-?out|internal\s+server\s+error|too\s+many\s+requests|rate\s+limit(?:\s+exceeded)?|timed\s+out|time-?out|context\s+deadline\s+exceeded|network\s+error|connection\s+(?:reset|refused|closed|aborted)|dns\s+lookup\s+failed|temporary\s+failure\s+in\s+name\s+resolution|tls\s+handshake\s+timeout|unexpected\s+eof|socket\s+hang\s+up)\b/iu,
];

function unescapeGoQuotedString(raw: string): string {
  return raw.replace(/\\(["\\])/gu, "$1");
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
  let cleaned = stripControlChars(raw);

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
 * Falls back to `"unknown"` when evidence is absent or conflicting so the UI
 * never guesses root cause or misleads users into unnecessary reauthorization.
 */
export function classifySourceDiagnosticReason(
  reason: string,
): AutomationSourceDiagnosticKind {
  const trimmed = reason.trim();
  if (!trimmed) return "unknown";

  const hasAuthSignal = AUTH_CREDENTIAL_PATTERNS.some((pattern) =>
    pattern.test(trimmed),
  );
  const hasTransientSignal = TRANSIENT_SERVICE_PATTERNS.some((pattern) =>
    pattern.test(trimmed),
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

  const prefixMatch = SOURCE_PREFIX_RE.exec(sanitizedDetail);
  const extractedSource = prefixMatch?.[1]
    ? normalizeSourceName(unescapeGoQuotedString(prefixMatch[1]))
    : null;
  const reasonBody = prefixMatch?.[2]?.trim() ?? sanitizedDetail;
  const sourceName = extractedSource ?? deriveStructuredSourceName(routine);

  return {
    kind: classifySourceDiagnosticReason(reasonBody),
    sourceName,
    sanitizedDetail,
  };
}
