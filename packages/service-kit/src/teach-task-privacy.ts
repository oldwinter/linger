// Shared fail-closed privacy masking & risk-detection core for Local Teach-a-Task.
// Consumed by both Desktop (@linger/desktop) and Web (@linger/web) to guarantee
// identical masking of passwords, verification codes, and secrets.

export const TEACH_TASK_MASK_PLACEHOLDER = "{{vault_or_user_input}}";

export type TeachTaskStepKindShared =
  | "navigate"
  | "click"
  | "input"
  | "select"
  | "submit"
  | "shortcut"
  | "checkpoint";

export type TeachTaskInputKindShared =
  | "text"
  | "secret_masked"
  | "otp_masked"
  | "search"
  | "select"
  | "checkbox"
  | "date"
  | "file";

export type TeachTaskMaskReasonShared =
  | "password_field"
  | "verification_code"
  | "secret_pattern"
  | "sensitive_app"
  | "secure_ax_role";

export type TeachTaskRiskFlagShared =
  | "outbound_send"
  | "form_submit"
  | "payment"
  | "destructive"
  | "credential_use";

const SECURE_ROLES = new Set([
  "axsecuretextfield",
  "axsecuretextarea",
  "axpasswordfield",
  "securetextfield",
  "password",
  "passwordbox",
  "passwordfield",
  "entry_password",
  "password text",
]);

const SENSITIVE_AUTOCOMPLETE_TOKENS = new Set([
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
]);

const SENSITIVE_APP_RE =
  /(?:^|[\s._-])(?:1password|bitwarden|keepass(?:xc|x)?|keychain(?:\s+access)?|passwords|securityagent|macpass|keeweb|dashlane|lastpass|enpass|nordpass|proton\s*pass|authy|yubico|seahorse|kwalletmanager)(?:$|[\s._-])|\u94a5\u5319\u4e32\u8bbf\u95ee|\u5bc6\u7801\u7ba1\u7406/iu;

const PASSWORD_FIELD_HINT_RE =
  /(?:^|[^a-z0-9])(?:password|passwd|passphrase|passcode|pwd|secret|token|pin|cvv|cvc|cvn|ssn|api[\s_-]?key|api[\s_-]?secret|access[\s_-]?token|access[\s_-]?key|private[\s_-]?key|client[\s_-]?secret|secret[\s_-]?key|card[\s_-]?number|credit[\s_-]?card|debit[\s_-]?card|social[\s_-]?security|recovery[\s_-]?code|backup[\s_-]?code)(?:\d+)?(?:$|[^a-z0-9])|\u5bc6\u7801|\u53e3\u4ee4|\u5bc6\u94a5|\u79c1\u94a5|\u652f\u4ed8\u5bc6\u7801|\u8eab\u4efd\u8bc1|\u94f6\u884c\u5361/iu;

const VERIFICATION_CODE_HINT_RE =
  /(?:^|[^a-z0-9])(?:otp|totp|2fa|mfa|captcha|sms[\s_-]?code|verify[\s_-]?code|verification[\s_-]?code|security[\s_-]?code|auth[\s_-]?code|one[\s_-]?time[\s_-]?code)(?:\d+)?(?:$|[^a-z0-9])|\u9a8c\u8bc1\u7801|\u52a8\u6001\u7801|\u6821\u9a8c\u7801|\u6388\u6743\u7801|\u5b89\u5168\u7801|\u77ed\u4fe1\u7801/iu;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/gu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bglpat-[A-Za-z0-9_-]{10,}\b/gu,
  /\bnpm_[A-Za-z0-9]{20,}\b/gu,
  /\bhf_[A-Za-z0-9]{20,}\b/gu,
  /\bwhsec_[A-Za-z0-9_-]{10,}\b/gu,
  /\bxapp-[0-9]-[A-Za-z0-9-]{10,}\b/gu,
  /\bGOCSPX-[A-Za-z0-9_-]{10,}\b/gu,
  /\bpypi-[A-Za-z0-9_-]{16,}\b/gu,
  /\bfal_[A-Za-z0-9_-]{16,}\b/gu,
  /\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  /\bya29\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*\b/gu,
  /\b(?:th_(?:agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bASIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
  /\bAIza[0-9A-Za-z_-]{20,}\b/gu,
  /\b(?:pk|sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/gu,
  // Full 3-segment JWT and truncated 2-segment JWT (header.payload[.[sig]][...]).
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*\u2026?/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?\u2026?/gu,
  /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{16,}\b/giu,
  /\b[Bb][Aa][Ss][Ii][Cc][ \t]+(?=[A-Za-z0-9._~+/=-]{6,})(?=[A-Za-z0-9._~+/=-]*(?:[a-z][A-Z]|[A-Z]{2,}[a-z]|[0-9+/=]))[A-Za-z0-9._~+/=-]{6,}(?![A-Za-z0-9._~+/=-])/gu,
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END\s+[A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
  /\b(?:password|passwd|passphrase|passcode|secret|api[_-]?key|access[_-]?token|token)\s*[:=]\s*\S{6,}/giu,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:[^@\s/]+@/giu,
  /https?:\/\/(?:hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]+|(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+)/giu,
  // US Social Security Number (NNN-NN-NNNN).
  /(?<![0-9A-Za-z-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![0-9A-Za-z-])/gu,
  // Mainland China 18-digit Resident Identity Card number.
  /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/gu,
  // Mainland China mobile number (with optional +86 prefix and spaces/hyphens).
  /(?<![0-9A-Za-z])(?:\+?86[\s-]?)?1[3-9]\d(?:[\s-]?\d{4}){2}(?![0-9A-Za-z])/gu,
  // Formatted North American and international phone numbers.
  /(?<![0-9A-Za-z])(?:\+1[\s.-]?)?\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}(?![0-9A-Za-z])/gu,
  /(?<![0-9A-Za-z])\+1[\s.-]\d{3}[\s.-]\d{3}[\s.-]\d{4}(?![0-9A-Za-z])/gu,
  /(?<![0-9A-Za-z-])\d{3}-\d{3}-\d{4}(?![0-9A-Za-z-])/gu,
  /(?<![0-9A-Za-z])\+[1-9]\d{0,2}[\s-]\d{2,4}[\s-]\d{3,4}[\s-]\d{3,4}(?![0-9A-Za-z])/gu,
];

const CREDIT_CARD_CANDIDATE_RE =
  /(?<![0-9A-Za-z-])(?:3[47]\d{2}[ -]?\d{6}[ -]?\d{5}|(?:4\d{3}|5[1-5]\d{2}|6(?:011|2\d{2}|5\d{2})|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720))[ -]?\d{4}[ -]?\d{4}[ -]?\d{1,4}(?:[ -]?\d{1,3})?)(?![0-9A-Za-z-])/gu;

const SENSITIVE_URL_PARAM_RE =
  /(?:^|[^a-z0-9])(?:token|access[\s_-]?token|refresh[\s_-]?token|id[\s_-]?token|api[\s_-]?key|apikey|key|secret|client[\s_-]?secret|password|passwd|passphrase|passcode|pwd|auth|authorization|session|session[\s_-]?id|sessionid|sig|signature|code|jwt|cookie|credential|otp|totp|mfa|2fa|csrf|captcha|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)(?:\d+)?(?:$|[^a-z0-9])/iu;

const SLACK_WEBHOOK_HOST_RE = /^hooks\.slack(?:-gov)?\.com$/iu;
const SLACK_WEBHOOK_PATH_RE = /^(\/(?:services|workflows|triggers)\/).+$/iu;
const DISCORD_WEBHOOK_HOST_RE = /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/iu;
const DISCORD_WEBHOOK_PATH_RE = /^(\/api(?:\/v\d+)?\/webhooks\/).+$/iu;
const CAPABILITY_PATH_PREFIX_RE = /(\/p\/)[0-9a-f]{16,}(?![A-Za-z0-9_-])/giu;

const SENSITIVE_AUTH_HOST_PREFIX_RE =
  /^(?:login|signin|auth|oauth|sso|accounts|id|identity)\./iu;

const SENSITIVE_AUTH_PATH_RE =
  /(?:^|[^a-z0-9])(?:login|log[\s_-]?in|signin|sign[\s_-]?in|signup|sign[\s_-]?up|auth|authenticate|authentication|oauth|oauth2|sso|saml|oidc|2fa|mfa|totp|otp|two[\s_-]?factor|verify|verification|challenge|passkey|webauthn|forgot[\s_-]?password|reset[\s_-]?password|change[\s_-]?password|password|passwd|credential|credentials|unlock)(?:\d+)?(?:$|[^a-z0-9])/iu;

const SENSITIVE_AUTH_TITLE_RE =
  /(?:^|[^a-z0-9])(?:sign[\s_-]?in|log[\s_-]?in|login|sign[\s_-]?up|2fa|mfa|totp|otp|two[\s_-]?factor|multi[\s_-]?factor|authentication|authenticate|passkey|reset[\s_-]?password|forgot[\s_-]?password|change[\s_-]?password|enter[\s_-]?password|verify[\s_-]?identity|verification[\s_-]?code|security[\s_-]?code)(?:$|[^a-z0-9])|\u767b\u5f55|\u767b\u9646|\u8eab\u4efd\u9a8c\u8bc1|\u4e8c\u6b21\u9a8c\u8bc1|\u5b89\u5168\u9a8c\u8bc1|\u9a8c\u8bc1\u7801|\u91cd\u7f6e\u5bc6\u7801|\u4fee\u6539\u5bc6\u7801/iu;

const OUTBOUND_HINT_RE =
  /(?:^|[\s_./:-])(?:send|reply|publish|broadcast|post|email|mail|tweet|share|notify|invite|message)(?:$|[\s_./:-])|\u53d1\u9001|\u5916\u53d1|\u7fa4\u53d1|\u53d1\u5e03|\u56de\u590d|\u90ae\u4ef6|\u901a\u77e5/iu;

const SUBMIT_HINT_RE =
  /(?:^|[\s_./:-])(?:submit|confirm|approve|apply|save\s+and\s+publish|place\s+order|create\s+ticket|commit)(?:$|[\s_./:-])|\u63d0\u4ea4|\u786e\u8ba4\u53d1\u5e03|\u5ba1\u6279\u901a\u8fc7|\u786e\u8ba4\u63d0\u4ea4/iu;

const PAYMENT_HINT_RE =
  /(?:^|[\s_./:-])(?:pay|payment|checkout|purchase|billing|charge|transfer|refund|wire|invoice|subscribe|order|buy\s+now)(?:$|[\s_./:-])|\u4ed8\u6b3e|\u652f\u4ed8|\u7ed3\u7b97|\u8f6c\u8d26|\u4e0b\u5355|\u5145\u503c|\u9000\u6b3e|\u8d2d\u4e70/iu;

const DESTRUCTIVE_HINT_RE =
  /(?:^|[\s_./:-])(?:delete|remove|destroy|drop|purge|revoke|terminate|archive\s+all|clear\s+all)(?:$|[\s_./:-])|\u5220\u9664|\u79fb\u9664|\u6e05\u7a7a|\u6ce8\u9500|\u64a4\u9500/iu;

const MAX_LABEL_CHARS = 160;
const MAX_VALUE_CHARS = 240;
const MAX_URL_CHARS = 512;
const MAX_TITLE_CHARS = 200;

export interface RawTeachStepPrivacyInputShared {
  readonly kind: TeachTaskStepKindShared;
  readonly appName: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly url?: string;
  readonly targetLabel: string;
  readonly targetRole?: string;
  readonly targetSelectorHint?: string;
  readonly fieldName?: string;
  readonly fieldId?: string;
  readonly placeholder?: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly inputKind?: TeachTaskInputKindShared;
  readonly rawValue?: string;
  readonly isSecure?: boolean;
  readonly preMasked?: boolean;
}

export interface SanitizedTeachStepPrivacyResultShared {
  readonly appName: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly url?: string;
  readonly targetLabel: string;
  readonly targetRole?: string;
  readonly targetSelectorHint?: string;
  readonly inputKind?: TeachTaskInputKindShared;
  readonly valueSummary?: string;
  readonly masked: boolean;
  readonly maskReason?: TeachTaskMaskReasonShared;
  readonly allowScreenshotAnchor: boolean;
  readonly riskFlags: readonly TeachTaskRiskFlagShared[];
}

export interface TeachStepPrivacyHooks {
  readonly isSensitiveTarget?: (input: {
    readonly appName?: string;
    readonly bundleId?: string;
    readonly windowTitle?: string;
  }) => boolean;
  readonly extraRedact?: (value: string) => string;
}

function stripNulBytes(value: string): string {
  return value.includes("\0") ? value.replace(/\0/gu, "") : value;
}

function normalizeIdentifierWords(value: string): string {
  return stripNulBytes(value)
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/(\d)([A-Z][a-z])/gu, "$1 $2")
    .replace(/([a-z])(2fa)(?=$|[^a-z])/giu, "$1 $2");
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (doubleNext) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function isLikelyCreditCardMatch(match: string): boolean {
  const digits = match.replace(/[^0-9]/gu, "");
  if (digits.length < 13 || digits.length > 19) return false;
  if (passesLuhn(digits)) return true;
  // Explicitly grouped 15/16-digit card numbers (e.g. 4111-2222-3333-4444)
  // with standard IIN prefixes are masked fail-closed even for synthetic digits.
  return /[ -]/u.test(match) && (digits.length === 15 || digits.length === 16);
}

function containsCreditCardNumber(text: string): boolean {
  CREDIT_CARD_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREDIT_CARD_CANDIDATE_RE.exec(text)) !== null) {
    if (isLikelyCreditCardMatch(match[0])) {
      return true;
    }
  }
  return false;
}

function redactCreditCardNumbers(text: string, replacement: string): string {
  CREDIT_CARD_CANDIDATE_RE.lastIndex = 0;
  return text.replace(CREDIT_CARD_CANDIDATE_RE, (match) =>
    isLikelyCreditCardMatch(match) ? replacement : match,
  );
}

function isSensitiveUrlParamName(key: string): boolean {
  const decoded = safeDecodeURIComponent(stripNulBytes(key));
  const normalized = normalizeIdentifierWords(decoded);
  return (
    SENSITIVE_URL_PARAM_RE.test(decoded) ||
    SENSITIVE_URL_PARAM_RE.test(normalized)
  );
}

function clampText(value: string | undefined, maxChars: number): string {
  if (!value) return "";
  const cleaned = stripNulBytes(value).replace(/\s+/gu, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > maxChars
    ? `${cleaned.slice(0, maxChars - 1)}\u2026`
    : cleaned;
}

export function isSecureAccessibilityRole(role?: string): boolean {
  if (!role) return false;
  return SECURE_ROLES.has(role.trim().toLowerCase());
}

export function containsTeachTaskSecretPattern(
  text: string,
  extraRedact?: (value: string) => string,
): boolean {
  if (!text) return false;
  const normalized = stripNulBytes(text);
  const matched = SECRET_VALUE_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(normalized);
  });
  if (matched || containsCreditCardNumber(normalized)) return true;
  return Boolean(extraRedact && extraRedact(normalized) !== normalized);
}

export function redactTeachTaskInlineSecrets(
  text: string,
  extraRedact?: (value: string) => string,
): string {
  if (!text) return text;
  let next = stripNulBytes(text);
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    next = next.replace(pattern, TEACH_TASK_MASK_PLACEHOLDER);
  }
  next = redactCreditCardNumbers(next, TEACH_TASK_MASK_PLACEHOLDER);
  if (extraRedact) {
    next = extraRedact(next);
  }
  return next;
}

export function isSensitiveAuthUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  const trimmed = stripNulBytes(rawUrl).trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (SENSITIVE_AUTH_HOST_PREFIX_RE.test(parsed.hostname)) {
      return true;
    }
    const rawDecodedPath = safeDecodeURIComponent(parsed.pathname);
    const decodedPath = normalizeIdentifierWords(rawDecodedPath);
    if (
      SENSITIVE_AUTH_PATH_RE.test(rawDecodedPath) ||
      SENSITIVE_AUTH_PATH_RE.test(decodedPath)
    ) {
      return true;
    }
    if (parsed.hash) {
      const hashBody = stripNulBytes(parsed.hash.slice(1));
      const qIdx = hashBody.indexOf("?");
      const hashPath = qIdx >= 0 ? hashBody.slice(0, qIdx) : hashBody;
      const rawDecodedHashPath = safeDecodeURIComponent(hashPath);
      const decodedHashPath = normalizeIdentifierWords(rawDecodedHashPath);
      if (
        SENSITIVE_AUTH_PATH_RE.test(rawDecodedHashPath) ||
        SENSITIVE_AUTH_PATH_RE.test(decodedHashPath)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function isSensitiveAuthPage(input: {
  readonly url?: string;
  readonly windowTitle?: string;
}): boolean {
  if (isSensitiveAuthUrl(input.url)) return true;
  if (input.windowTitle) {
    const normalizedTitle = normalizeIdentifierWords(input.windowTitle);
    if (SENSITIVE_AUTH_TITLE_RE.test(normalizedTitle)) {
      return true;
    }
  }
  return false;
}

export function scrubTeachTaskUrlShared(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = stripNulBytes(rawUrl).trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    parsed.username = "";
    parsed.password = "";

    // Scrub webhook secrets and inline tokens embedded in URL path segments.
    if (
      SLACK_WEBHOOK_HOST_RE.test(parsed.hostname) &&
      SLACK_WEBHOOK_PATH_RE.test(parsed.pathname)
    ) {
      parsed.pathname = parsed.pathname.replace(
        SLACK_WEBHOOK_PATH_RE,
        "$1REDACTED",
      );
    } else if (
      DISCORD_WEBHOOK_HOST_RE.test(parsed.hostname) &&
      DISCORD_WEBHOOK_PATH_RE.test(parsed.pathname)
    ) {
      parsed.pathname = parsed.pathname.replace(
        DISCORD_WEBHOOK_PATH_RE,
        "$1REDACTED",
      );
    } else {
      CAPABILITY_PATH_PREFIX_RE.lastIndex = 0;
      const capabilityScrubbed = parsed.pathname.replace(
        CAPABILITY_PATH_PREFIX_RE,
        "$1REDACTED",
      );
      parsed.pathname = capabilityScrubbed
        .split("/")
        .map((segment) => {
          if (!segment) return segment;
          const decoded = safeDecodeURIComponent(segment);
          if (
            containsTeachTaskSecretPattern(segment) ||
            containsTeachTaskSecretPattern(decoded)
          ) {
            return "REDACTED";
          }
          return segment;
        })
        .join("/");
    }

    for (const [key, value] of [...parsed.searchParams.entries()]) {
      const decodedValue = safeDecodeURIComponent(value);
      if (
        isSensitiveUrlParamName(key) ||
        containsTeachTaskSecretPattern(value) ||
        containsTeachTaskSecretPattern(decodedValue)
      ) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }

    if (parsed.hash) {
      const hashBody = stripNulBytes(parsed.hash.slice(1));
      const decodedHashBody = safeDecodeURIComponent(hashBody);
      const qIdx = hashBody.indexOf("?");
      const hashQuery = qIdx >= 0 ? hashBody.slice(qIdx + 1) : hashBody;
      let hashSensitive = false;
      if (qIdx >= 0 || hashQuery.includes("=")) {
        const hashParams = new URLSearchParams(hashQuery);
        for (const [key, value] of hashParams.entries()) {
          const decodedValue = safeDecodeURIComponent(value);
          if (
            isSensitiveUrlParamName(key) ||
            containsTeachTaskSecretPattern(value) ||
            containsTeachTaskSecretPattern(decodedValue)
          ) {
            hashSensitive = true;
            break;
          }
        }
      }
      if (
        hashSensitive ||
        containsTeachTaskSecretPattern(hashBody) ||
        containsTeachTaskSecretPattern(decodedHashBody)
      ) {
        parsed.hash = "";
      }
    }
    return clampText(parsed.toString(), MAX_URL_CHARS) || undefined;
  } catch {
    return undefined;
  }
}

export function classifyTeachTaskMaskReason(
  input: {
    readonly appName?: string;
    readonly bundleId?: string;
    readonly windowTitle?: string;
    readonly targetLabel?: string;
    readonly targetRole?: string;
    readonly targetSelectorHint?: string;
    readonly fieldName?: string;
    readonly fieldId?: string;
    readonly placeholder?: string;
    readonly inputType?: string;
    readonly autocomplete?: string;
    readonly rawValue?: string;
    readonly isSecure?: boolean;
    readonly preMasked?: boolean;
  },
  hooks: TeachStepPrivacyHooks = {},
): TeachTaskMaskReasonShared | undefined {
  const appMeta = `${input.appName ?? ""} ${input.bundleId ?? ""} ${input.windowTitle ?? ""}`;
  if (
    SENSITIVE_APP_RE.test(appMeta) ||
    hooks.isSensitiveTarget?.({
      appName: input.appName,
      bundleId: input.bundleId,
      windowTitle: input.windowTitle,
    })
  ) {
    return "sensitive_app";
  }

  if (input.inputType?.trim().toLowerCase() === "password") {
    return "password_field";
  }

  if (input.isSecure || isSecureAccessibilityRole(input.targetRole)) {
    return "secure_ax_role";
  }

  const acTokens = (input.autocomplete ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean);
  for (const token of acTokens) {
    if (token === "one-time-code") return "verification_code";
    if (SENSITIVE_AUTOCOMPLETE_TOKENS.has(token)) return "password_field";
  }

  const fieldMeta = normalizeIdentifierWords(
    [
      input.targetLabel,
      input.fieldName,
      input.fieldId,
      input.placeholder,
      input.targetSelectorHint,
    ]
      .filter(Boolean)
      .join(" "),
  );

  if (VERIFICATION_CODE_HINT_RE.test(fieldMeta)) {
    return "verification_code";
  }

  if (PASSWORD_FIELD_HINT_RE.test(fieldMeta)) {
    return "password_field";
  }

  if (
    input.rawValue &&
    input.rawValue !== TEACH_TASK_MASK_PLACEHOLDER &&
    containsTeachTaskSecretPattern(input.rawValue, hooks.extraRedact)
  ) {
    return "secret_pattern";
  }

  if (input.preMasked) {
    return "password_field";
  }

  return undefined;
}

export function detectTeachTaskRiskFlags(input: {
  readonly kind: TeachTaskStepKindShared;
  readonly targetLabel: string;
  readonly targetRole?: string;
  readonly url?: string;
  readonly masked: boolean;
}): readonly TeachTaskRiskFlagShared[] {
  const flags = new Set<TeachTaskRiskFlagShared>();
  const combined = `${input.targetLabel} ${input.targetRole ?? ""} ${input.url ?? ""}`;
  if (input.masked) flags.add("credential_use");
  if (input.kind === "submit" || SUBMIT_HINT_RE.test(combined)) {
    flags.add("form_submit");
  }
  if (OUTBOUND_HINT_RE.test(combined)) flags.add("outbound_send");
  if (PAYMENT_HINT_RE.test(combined)) flags.add("payment");
  if (DESTRUCTIVE_HINT_RE.test(combined)) flags.add("destructive");
  return [...flags];
}

function resolveInputKind(
  input: RawTeachStepPrivacyInputShared,
  maskReason: TeachTaskMaskReasonShared | undefined,
): TeachTaskInputKindShared | undefined {
  if (maskReason === "verification_code") return "otp_masked";
  if (maskReason) return "secret_masked";
  if (input.inputKind) return input.inputKind;
  if (input.kind !== "input" && input.kind !== "select") return undefined;
  const type = input.inputType?.trim().toLowerCase() ?? "";
  if (type === "search") return "search";
  if (type === "checkbox" || type === "radio") return "checkbox";
  if (type === "date" || type === "datetime-local" || type === "time") {
    return "date";
  }
  if (type === "file") return "file";
  if (input.kind === "select") return "select";
  return "text";
}

export function sanitizeTeachTaskStepShared(
  raw: RawTeachStepPrivacyInputShared,
  hooks: TeachStepPrivacyHooks = {},
): SanitizedTeachStepPrivacyResultShared {
  const maskReason = classifyTeachTaskMaskReason(raw, hooks);
  const sensitiveApp = maskReason === "sensitive_app";
  const masked = Boolean(maskReason);

  const safeAppName = clampText(raw.appName || "Desktop", 80) || "Desktop";
  const safeWindowTitle = sensitiveApp
    ? undefined
    : clampText(
        redactTeachTaskInlineSecrets(raw.windowTitle ?? "", hooks.extraRedact),
        MAX_TITLE_CHARS,
      ) || undefined;
  const safeUrl = sensitiveApp ? undefined : scrubTeachTaskUrlShared(raw.url);

  const rawLabel =
    raw.kind === "navigate" && raw.url && raw.targetLabel === raw.url
      ? (safeUrl ?? "")
      : raw.targetLabel;
  const safeLabel = sensitiveApp
    ? "Protected application"
    : clampText(
        redactTeachTaskInlineSecrets(rawLabel, hooks.extraRedact),
        MAX_LABEL_CHARS,
      ) || (raw.kind === "navigate" ? safeUrl || "Page" : "Element");

  const safeSelector = sensitiveApp
    ? undefined
    : clampText(
        redactTeachTaskInlineSecrets(
          raw.targetSelectorHint ?? "",
          hooks.extraRedact,
        ),
        160,
      ) || undefined;

  const inputKind = resolveInputKind(raw, maskReason);

  let valueSummary: string | undefined;
  if (masked) {
    valueSummary = TEACH_TASK_MASK_PLACEHOLDER;
  } else if (raw.rawValue !== undefined) {
    const normalizedTrimmed = stripNulBytes(raw.rawValue).trim();
    if (normalizedTrimmed) {
      const redacted = redactTeachTaskInlineSecrets(
        normalizedTrimmed,
        hooks.extraRedact,
      );
      valueSummary =
        redacted !== normalizedTrimmed
          ? TEACH_TASK_MASK_PLACEHOLDER
          : clampText(normalizedTrimmed, MAX_VALUE_CHARS);
    }
  }

  const finalMasked = masked || valueSummary === TEACH_TASK_MASK_PLACEHOLDER;
  const finalMaskReason: TeachTaskMaskReasonShared | undefined =
    maskReason ?? (finalMasked ? "secret_pattern" : undefined);
  const sensitiveAuthPage = isSensitiveAuthPage({
    url: raw.url,
    windowTitle: raw.windowTitle,
  });

  const riskFlags = detectTeachTaskRiskFlags({
    kind: raw.kind,
    targetLabel: safeLabel,
    targetRole: raw.targetRole,
    url: safeUrl,
    masked: finalMasked,
  });

  return {
    appName: safeAppName,
    ...(raw.bundleId?.trim() ? { bundleId: raw.bundleId.trim() } : {}),
    ...(safeWindowTitle ? { windowTitle: safeWindowTitle } : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
    targetLabel: safeLabel,
    ...(raw.targetRole?.trim()
      ? { targetRole: clampText(raw.targetRole, 64) }
      : {}),
    ...(safeSelector ? { targetSelectorHint: safeSelector } : {}),
    ...(inputKind ? { inputKind } : {}),
    ...(valueSummary !== undefined ? { valueSummary } : {}),
    masked: finalMasked,
    ...(finalMaskReason ? { maskReason: finalMaskReason } : {}),
    allowScreenshotAnchor: !finalMasked && !sensitiveApp && !sensitiveAuthPage,
    riskFlags,
  };
}
