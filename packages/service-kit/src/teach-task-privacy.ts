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
  /(?:^|[\s_./:-])(?:password|passwd|passphrase|pwd|secret|pin|cvv|cvc|api[-_\s]?key|access[-_\s]?token|private[-_\s]?key|client[-_\s]?secret)(?:$|[\s_./:-])|\u5bc6\u7801|\u53e3\u4ee4|\u5bc6\u94a5|\u79c1\u94a5|\u652f\u4ed8\u5bc6\u7801/iu;

const VERIFICATION_CODE_HINT_RE =
  /(?:^|[\s_./:-])(?:otp|totp|2fa|mfa|captcha|sms[-_\s]?code|verify[-_\s]?code|verification[-_\s]?code|security[-_\s]?code|auth[-_\s]?code|one[-_\s]?time[-_\s]?code)(?:$|[\s_./:-])|\u9a8c\u8bc1\u7801|\u52a8\u6001\u7801|\u6821\u9a8c\u7801|\u6388\u6743\u7801|\u5b89\u5168\u7801|\u77ed\u4fe1\u7801/iu;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/gu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bASIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
  /\bAIza[0-9A-Za-z_-]{30,}\b/gu,
  /\b(?:pk|sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/giu,
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END\s+[A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|token)\s*[:=]\s*\S{6,}/giu,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:[^@\s/]+@/giu,
];

const SENSITIVE_URL_PARAM_RE =
  /(?:^|[_.-])(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|passphrase|auth|authorization|session|session[_-]?id|sessionid|sig|signature|code|jwt|cookie|credential|otp|captcha|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)$/iu;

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

function clampText(value: string | undefined, maxChars: number): string {
  if (!value) return "";
  const cleaned = value.replace(/\s+/gu, " ").trim();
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
  const matched = SECRET_VALUE_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
  if (matched) return true;
  return Boolean(extraRedact && extraRedact(text) !== text);
}

export function redactTeachTaskInlineSecrets(
  text: string,
  extraRedact?: (value: string) => string,
): string {
  if (!text) return text;
  let next = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    next = next.replace(pattern, TEACH_TASK_MASK_PLACEHOLDER);
  }
  if (extraRedact) {
    next = extraRedact(next);
  }
  return next;
}

export function scrubTeachTaskUrlShared(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    parsed.username = "";
    parsed.password = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_URL_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, "REDACTED");
      }
    }
    if (parsed.hash) {
      const hashBody = parsed.hash.slice(1);
      const hashParams = new URLSearchParams(hashBody);
      let hashSensitive = false;
      for (const key of hashParams.keys()) {
        if (SENSITIVE_URL_PARAM_RE.test(key)) {
          hashSensitive = true;
          break;
        }
      }
      if (hashSensitive || containsTeachTaskSecretPattern(hashBody)) {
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

  const fieldMeta = [
    input.targetLabel,
    input.fieldName,
    input.fieldId,
    input.placeholder,
    input.targetSelectorHint,
  ]
    .filter(Boolean)
    .join(" ");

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

  const safeLabel = sensitiveApp
    ? "Protected application"
    : clampText(
        redactTeachTaskInlineSecrets(raw.targetLabel, hooks.extraRedact),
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
    const trimmed = raw.rawValue.trim();
    if (trimmed) {
      const redacted = redactTeachTaskInlineSecrets(trimmed, hooks.extraRedact);
      valueSummary =
        redacted !== trimmed
          ? TEACH_TASK_MASK_PLACEHOLDER
          : clampText(trimmed, MAX_VALUE_CHARS);
    }
  }

  const finalMasked = masked || valueSummary === TEACH_TASK_MASK_PLACEHOLDER;
  const finalMaskReason: TeachTaskMaskReasonShared | undefined =
    maskReason ?? (finalMasked ? "secret_pattern" : undefined);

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
    allowScreenshotAnchor: !finalMasked && !sensitiveApp,
    riskFlags,
  };
}
