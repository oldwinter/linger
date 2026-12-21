// 4-layer privacy pipeline for Point & Chat screen context:
// 1. Fail-closed secure-field text & screenshot stripping
// 2. Diagnostic secret redaction + URL userinfo/secret query param scrubbing
// 3. Prompt-fence tag neutralization + HTML comment terminator escaping
// 4. Hard character and total UTF-8 byte caps (<= 4096 bytes)
// Zero runtime "electron" imports.
import { neutralizeFenceTags } from "@linger/service-kit/prompt-fence";

import {
  POINT_CHAT_CONTEXT_PREFIX,
  POINT_CHAT_CONTEXT_SUFFIX,
  normalizeAndValidatePointChatExclusionPattern,
  strictestPointChatPrivacyPolicy,
  type PointChatBounds,
  type PointChatCaptureMode,
  type PointChatEnvelopeV1,
  type PointChatPrivacyExclusion,
  type PointChatPrivacyExclusionPolicy,
  type PointChatTargetCapture,
  type PointChatTurnMessage,
} from "../../shared/point-chat.js";
import { redactDiagnostics } from "../diagnostics-redaction.js";

export const POINT_CHAT_MAX_LABEL_CHARS = 160;
export const POINT_CHAT_MAX_TEXT_CHARS = 1200;
export const POINT_CHAT_MAX_SURROUNDING_CHARS = 2000;
export const POINT_CHAT_MAX_WINDOW_TITLE_CHARS = 240;
export const POINT_CHAT_MAX_URL_CHARS = 512;
export const POINT_CHAT_MAX_ENVELOPE_BYTES = 4096;
export const POINT_CHAT_BLOCKED_LABEL = "Protected content";
export const POINT_CHAT_SECURE_LABEL = "Protected field";

const SECURE_ROLES = new Set([
  "axsecuretextfield",
  "axsecuretextarea",
  "axpasswordfield",
  "securetextfield",
  "password",
  "passwordbox",
  "passwordfield",
  "entry_password",
]);

const SENSITIVE_APP_EXACT_BUNDLE_IDS = new Set([
  "com.1password",
  "com.apple.keychainaccess",
  "com.apple.passwords",
  "com.apple.securityagent",
  "com.apple.coreautha",
  "com.apple.localauthentication",
  "com.hicknhacksoftware.macpass",
  "net.antelle.keeweb",
  "com.twilio.authy",
]);

const SENSITIVE_APP_BUNDLE_PREFIXES = [
  "com.1password.",
  "com.agilebits.onepassword",
  "com.bitwarden.",
  "org.keepassxc.",
  "org.keepassx.",
  "com.strongboxsafe.",
  "com.dashlane.",
  "com.lastpass.",
  "com.enpass.",
  "com.nordpass.",
  "com.keepersecurity.",
  "com.roboform.",
  "com.protonpass.",
  "me.proton.pass.",
  "com.authy.",
  "com.yubico.",
] as const;

const SENSITIVE_APP_NAME_PATTERNS = [
  /^1password(?:\b|[\s._-])/iu,
  /^bitwarden(?:\b|[\s._-])/iu,
  /^keepass(?:xc|x)?(?:\b|[\s._-])/iu,
  /^keychain(?:\s+access)?$/iu,
  /^passwords$/iu,
  /^securityagent$/iu,
  /^macpass$/iu,
  /^keeweb$/iu,
  /^strongbox(?:\b|[\s._-])/iu,
  /^dashlane(?:\b|[\s._-])/iu,
  /^lastpass(?:\b|[\s._-])/iu,
  /^enpass(?:\b|[\s._-])/iu,
  /^nordpass(?:\b|[\s._-])/iu,
  /^proton\s*pass$/iu,
  /^roboform(?:\b|[\s._-])/iu,
  /^authy(?:\s+desktop)?$/iu,
  /^yubico\s+authenticator$/iu,
  /^seahorse$/iu,
  /^kwalletmanager$/iu,
  /^\u94a5\u5319\u4e32\u8bbf\u95ee$/u,
  /^\u5bc6\u7801$/u,
] as const;

const PRIVATE_BROWSING_TITLE_RE =
  /(?:^|[\s([\u2014\u2013-])(?:inprivate|incognito|private\s+browsing|\u65e0\u75d5\u6a21\u5f0f|\u65e0\u75d5\u6d4f\u89c8|\u9690\u79c1\u6d4f\u89c8|\u9690\u79c1\u7a97\u53e3|\u79c1\u4eba\u6d4f\u89c8)(?:$|[\s)\].\u2014\u2013-])|(?:[\u2014\u2013-]\s*private(?:\s+window)?|\((?:private|private\s+window)\))\s*$/iu;

const SENSITIVE_URL_PARAM_RE =
  /(?:^|[_.-])(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|passphrase|auth|authorization|session|session[_-]?id|sessionid|sig|signature|code|jwt|cookie|credential|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)$/i;

const SCHEMELESS_HOST_URL_RE =
  /^(?:[^\s/?#@]+@)?[A-Za-z0-9.-]+(?::\d{1,5})?(?:[/?#].*)?$/u;

const NON_HOST_URI_SCHEME_RE =
  /^(?:mailto|data|javascript|blob|about|file|tel|urn):/i;

const FALLBACK_URL_PARAM_SECRET_RE =
  /([?&#](?:[\w.-]{0,32}[_.-])?(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|passphrase|auth|authorization|session|session[_-]?id|sessionid|sig|signature|code|jwt|cookie|credential|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)=)[^&#\s"'<>]+/gi;

const REDACTED_MARKER_RE = /\[REDACTED(?:_PRIVATE_KEY)?\]/g;

export interface RawPointChatCaptureInput {
  readonly mode: PointChatCaptureMode;
  readonly appName: string;
  readonly appPath?: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly label?: string;
  readonly text?: string;
  readonly selectedText?: string;
  readonly surrounding?: string;
  readonly isSecure?: boolean;
}

export interface SanitizedPointChatCaptureFields {
  readonly appName: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly label: string;
  readonly text?: string;
  readonly selectedText?: string;
  readonly surrounding?: string;
  readonly isSecure: boolean;
  readonly privacyExclusionPolicy?: PointChatPrivacyExclusionPolicy;
  readonly redactedFieldCount: number;
  readonly secretPatternsRedacted: number;
}

function normalizeMatchToken(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function stripAppExtension(value: string): string {
  return value.replace(/\.(?:app|exe)$/u, "");
}

function extractProcessName(appPath: string | undefined): string {
  const normalized = normalizeMatchToken(appPath).replaceAll("\\", "/");
  if (!normalized) return "";
  const segments = normalized.split("/").filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  return stripAppExtension(last);
}

/**
 * Layer 1 custom sensitive-app exclusion matching (deterministic, no dynamic
 * regex). Compares normalized pattern against appName (with/without extension),
 * bundleId, and process basename. When multiple rules match, `block_all`
 * takes fail-closed priority over `no_screenshot`.
 */
export function matchCustomPrivacyExclusion(
  target: {
    readonly appName?: string;
    readonly bundleId?: string;
    readonly appPath?: string;
  },
  exclusions: readonly PointChatPrivacyExclusion[] | undefined,
): PointChatPrivacyExclusionPolicy | null {
  if (!exclusions || exclusions.length === 0) return null;
  const rawAppName = normalizeMatchToken(target.appName);
  const baseAppName = stripAppExtension(rawAppName);
  const bundleId = normalizeMatchToken(target.bundleId);
  const processName = extractProcessName(target.appPath);

  const candidates = [rawAppName, baseAppName, bundleId, processName].filter(
    Boolean,
  );
  if (candidates.length === 0) return null;

  let matched: PointChatPrivacyExclusionPolicy | null = null;
  for (const rule of exclusions) {
    const validated = normalizeAndValidatePointChatExclusionPattern(
      rule.pattern,
    );
    if (!validated.ok) continue;
    const { rawNormalized: rawPattern, normalized: pattern } = validated;
    const useExactOnly = Array.from(pattern).length <= 3;
    const isHit = candidates.some(
      (candidate) =>
        candidate === rawPattern ||
        candidate === pattern ||
        (!useExactOnly && candidate.includes(pattern)) ||
        (!useExactOnly &&
          bundleId !== "" &&
          bundleId.startsWith(`${pattern}.`)),
    );
    if (!isHit) continue;
    if (rule.policy === "block_all") return "block_all";
    matched = "no_screenshot";
  }
  return matched;
}

export function isSensitivePrivacyTarget(input: {
  readonly appName?: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
}): boolean {
  const bundleId = input.bundleId?.trim().toLowerCase() ?? "";
  if (bundleId) {
    if (
      SENSITIVE_APP_EXACT_BUNDLE_IDS.has(bundleId) ||
      SENSITIVE_APP_BUNDLE_PREFIXES.some((prefix) =>
        bundleId.startsWith(prefix),
      ) ||
      bundleId.includes(".1password") ||
      bundleId.includes(".onepassword")
    ) {
      return true;
    }
  }
  const appName = (input.appName?.trim().toLowerCase() ?? "").replace(
    /\.(?:app|exe)$/u,
    "",
  );
  if (
    appName &&
    SENSITIVE_APP_NAME_PATTERNS.some((pattern) => pattern.test(appName))
  ) {
    return true;
  }
  const windowTitle = input.windowTitle?.trim() ?? "";
  if (windowTitle && PRIVATE_BROWSING_TITLE_RE.test(windowTitle)) {
    return true;
  }
  return false;
}

export function isSecureFieldIndicator(input: {
  readonly isSecure?: boolean;
  readonly role?: string;
  readonly subrole?: string;
  readonly appName?: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
}): boolean {
  if (input.isSecure === true) return true;
  const role = input.role?.trim().toLowerCase() ?? "";
  const subrole = input.subrole?.trim().toLowerCase() ?? "";
  if (SECURE_ROLES.has(role) || SECURE_ROLES.has(subrole)) return true;
  return isSensitivePrivacyTarget(input);
}

export function truncateCodePoints(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const codePoints = Array.from(value);
  if (codePoints.length <= maxChars) return value;
  if (maxChars <= 1) return codePoints.slice(0, maxChars).join("");
  return `${codePoints.slice(0, maxChars - 1).join("")}\u2026`;
}

function truncateChars(value: string, maxChars: number): string {
  return truncateCodePoints(value, maxChars);
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const ellipsis = "\u2026";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const budget = Math.max(0, maxBytes - ellipsisBytes);
  let out = "";
  let used = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return budget > 0 ? `${out}${ellipsis}` : "";
}

function countRedactions(before: string, after: string): number {
  if (before === after) return 0;
  const beforeCount = before.match(REDACTED_MARKER_RE)?.length ?? 0;
  const afterCount = after.match(REDACTED_MARKER_RE)?.length ?? 0;
  return Math.max(1, afterCount - beforeCount);
}

export function sanitizeBrowserUrl(raw: string): {
  readonly value: string;
  readonly redactions: number;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { value: "", redactions: 0 };
  let redactions = 0;
  let working = trimmed;
  let parsed: URL | null = null;
  let syntheticScheme = false;
  const looksSchemelessHost =
    !trimmed.includes("://") &&
    !NON_HOST_URI_SCHEME_RE.test(trimmed) &&
    SCHEMELESS_HOST_URL_RE.test(trimmed) &&
    (trimmed.includes(".") ||
      trimmed.includes("@") ||
      trimmed.toLowerCase().startsWith("localhost"));
  if (looksSchemelessHost) {
    try {
      parsed = new URL(`https://${trimmed}`);
      syntheticScheme = true;
    } catch {
      parsed = null;
    }
  }
  if (!parsed) {
    try {
      parsed = new URL(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (parsed) {
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      redactions += 1;
    }
    const keysToScrub: string[] = [];
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_URL_PARAM_RE.test(key)) {
        keysToScrub.push(key);
      }
    }
    for (const key of new Set(keysToScrub)) {
      parsed.searchParams.delete(key);
      redactions += 1;
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1);
      const qIdx = hashBody.indexOf("?");
      const hashPrefix = qIdx >= 0 ? hashBody.slice(0, qIdx) : "";
      const hashQuery = qIdx >= 0 ? hashBody.slice(qIdx + 1) : hashBody;
      if (hashQuery.includes("=")) {
        const hashParams = new URLSearchParams(hashQuery);
        let hashChanged = false;
        for (const key of [...hashParams.keys()]) {
          if (SENSITIVE_URL_PARAM_RE.test(key)) {
            hashParams.delete(key);
            hashChanged = true;
            redactions += 1;
          }
        }
        if (hashChanged) {
          const remaining = hashParams.toString();
          if (qIdx >= 0) {
            parsed.hash = remaining
              ? `#${hashPrefix}?${remaining}`
              : hashPrefix
                ? `#${hashPrefix}`
                : "";
          } else {
            parsed.hash = remaining ? `#${remaining}` : "";
          }
        }
      }
    }
    working = syntheticScheme
      ? parsed.toString().replace(/^https:\/\//u, "")
      : parsed.toString();
  } else {
    const scrubbedParams = working.replace(
      FALLBACK_URL_PARAM_SECRET_RE,
      "$1[REDACTED]",
    );
    if (scrubbedParams !== working) {
      redactions += countRedactions(working, scrubbedParams);
      working = scrubbedParams;
    }
  }
  const redacted = redactDiagnostics(working);
  redactions += countRedactions(working, redacted);
  const fenced = neutralizeFenceTags(redacted);
  return {
    value: truncateChars(fenced, POINT_CHAT_MAX_URL_CHARS),
    redactions,
  };
}

function sanitizeTextField(
  raw: string | undefined,
  maxChars: number,
): { readonly value: string | undefined; readonly redactions: number } {
  if (typeof raw !== "string") return { value: undefined, redactions: 0 };
  const cleaned = raw.replaceAll("\0", "").trim();
  if (!cleaned) return { value: undefined, redactions: 0 };
  const redacted = redactDiagnostics(cleaned);
  const redactions = countRedactions(cleaned, redacted);
  const fenced = neutralizeFenceTags(redacted);
  return {
    value: truncateChars(fenced, maxChars),
    redactions,
  };
}

/**
 * Applies Layers 1-4 (secure-field fail-closed stripping, secret & URL
 * redaction, fence-tag neutralization, and per-field length caps) to raw
 * accessibility/capture fields.
 */
export function sanitizePointChatCapture(
  input: RawPointChatCaptureInput,
  options?: {
    readonly privacyExclusions?: readonly PointChatPrivacyExclusion[];
    readonly inheritedExclusionPolicy?: PointChatPrivacyExclusionPolicy | null;
  },
): SanitizedPointChatCaptureFields {
  const matchedPolicy = matchCustomPrivacyExclusion(
    input,
    options?.privacyExclusions,
  );
  const exclusionPolicy = strictestPointChatPrivacyPolicy(
    matchedPolicy,
    options?.inheritedExclusionPolicy,
  );
  const isBlockedAll = exclusionPolicy === "block_all";
  const isSecure = isSecureFieldIndicator(input) || isBlockedAll;
  let redactedFieldCount = 0;
  let secretPatternsRedacted = 0;

  const appNameResult = sanitizeTextField(
    input.appName || "Screen",
    POINT_CHAT_MAX_LABEL_CHARS,
  );
  secretPatternsRedacted += appNameResult.redactions;

  const bundleIdResult = sanitizeTextField(input.bundleId, 160);
  secretPatternsRedacted += bundleIdResult.redactions;

  const roleResult = sanitizeTextField(input.role, 80);
  const subroleResult = sanitizeTextField(input.subrole, 80);

  let windowTitle: string | undefined;
  let browserUrl: string | undefined;
  let label: string;
  let text: string | undefined;
  let selectedText: string | undefined;
  let surrounding: string | undefined;

  if (isSecure) {
    // Layer 1: fail-closed strip of secure input contents AND echoing metadata
    // (windowTitle, browserUrl, AX label/description) so protected text never
    // leaks into hover pills, envelopes, or Side Chat titles.
    if (input.text?.trim()) redactedFieldCount += 1;
    if (input.selectedText?.trim()) redactedFieldCount += 1;
    if (input.surrounding?.trim()) redactedFieldCount += 1;
    if (input.windowTitle?.trim()) redactedFieldCount += 1;
    if (input.browserUrl?.trim()) redactedFieldCount += 1;
    if (redactedFieldCount === 0) redactedFieldCount = 1;
    label = isBlockedAll ? POINT_CHAT_BLOCKED_LABEL : POINT_CHAT_SECURE_LABEL;
    text = "";
    selectedText = "";
    surrounding = undefined;
    windowTitle = undefined;
    browserUrl = undefined;
  } else {
    const windowTitleResult = sanitizeTextField(
      input.windowTitle,
      POINT_CHAT_MAX_WINDOW_TITLE_CHARS,
    );
    secretPatternsRedacted += windowTitleResult.redactions;
    windowTitle = windowTitleResult.value;

    const urlResult = input.browserUrl
      ? sanitizeBrowserUrl(input.browserUrl)
      : { value: "", redactions: 0 };
    secretPatternsRedacted += urlResult.redactions;
    browserUrl = urlResult.value || undefined;

    const labelResult = sanitizeTextField(
      input.label || appNameResult.value || "Selected item",
      POINT_CHAT_MAX_LABEL_CHARS,
    );
    secretPatternsRedacted += labelResult.redactions;
    label = labelResult.value || appNameResult.value || "Selected item";

    const textResult = sanitizeTextField(input.text, POINT_CHAT_MAX_TEXT_CHARS);
    secretPatternsRedacted += textResult.redactions;
    text = textResult.value;

    const selectedResult = sanitizeTextField(
      input.selectedText,
      POINT_CHAT_MAX_TEXT_CHARS,
    );
    secretPatternsRedacted += selectedResult.redactions;
    selectedText = selectedResult.value;

    const surroundingResult = sanitizeTextField(
      input.surrounding,
      POINT_CHAT_MAX_SURROUNDING_CHARS,
    );
    secretPatternsRedacted += surroundingResult.redactions;
    surrounding = surroundingResult.value;
  }

  return {
    appName: appNameResult.value || "Screen",
    ...(bundleIdResult.value ? { bundleId: bundleIdResult.value } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(browserUrl ? { browserUrl } : {}),
    ...(!isBlockedAll && roleResult.value ? { role: roleResult.value } : {}),
    ...(!isBlockedAll && subroleResult.value
      ? { subrole: subroleResult.value }
      : {}),
    label,
    ...(text !== undefined ? { text } : {}),
    ...(selectedText !== undefined ? { selectedText } : {}),
    ...(surrounding !== undefined ? { surrounding } : {}),
    isSecure,
    ...(exclusionPolicy ? { privacyExclusionPolicy: exclusionPolicy } : {}),
    redactedFieldCount,
    secretPatternsRedacted,
  };
}

function compactBounds(bounds: PointChatBounds): {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
} {
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    w: Math.max(0, Math.round(bounds.width)),
    h: Math.max(0, Math.round(bounds.height)),
  };
}

export function buildPointChatEnvelope(
  capture: PointChatTargetCapture,
  options: {
    readonly includeSurrounding?: boolean;
    readonly screenshotAttached?: boolean;
  } = {},
): PointChatEnvelopeV1 {
  const sanitized = sanitizePointChatCapture({
    mode: capture.mode,
    appName: capture.appName,
    ...(capture.bundleId ? { bundleId: capture.bundleId } : {}),
    ...(capture.windowTitle ? { windowTitle: capture.windowTitle } : {}),
    ...(capture.browserUrl ? { browserUrl: capture.browserUrl } : {}),
    ...(capture.role ? { role: capture.role } : {}),
    ...(capture.subrole ? { subrole: capture.subrole } : {}),
    label: capture.label,
    ...(capture.text ? { text: capture.text } : {}),
    ...(capture.selectedText ? { selectedText: capture.selectedText } : {}),
    ...(capture.surrounding ? { surrounding: capture.surrounding } : {}),
    isSecure: capture.isSecure,
  });

  const effectiveText = sanitized.isSecure
    ? undefined
    : sanitized.selectedText || sanitized.text || undefined;
  const effectiveSurrounding =
    !sanitized.isSecure && options.includeSurrounding !== false
      ? sanitized.surrounding
      : undefined;

  return {
    v: 1,
    untrustedScreenContext: true,
    mode: capture.mode,
    app: sanitized.appName,
    ...(sanitized.bundleId ? { bundleId: sanitized.bundleId } : {}),
    ...(sanitized.windowTitle ? { windowTitle: sanitized.windowTitle } : {}),
    ...(sanitized.browserUrl ? { browserUrl: sanitized.browserUrl } : {}),
    ...(sanitized.role ? { role: sanitized.role } : {}),
    ...(sanitized.label ? { label: sanitized.label } : {}),
    ...(effectiveText ? { text: effectiveText } : {}),
    ...(effectiveSurrounding ? { surrounding: effectiveSurrounding } : {}),
    bounds: compactBounds(capture.bounds),
    ...(sanitized.isSecure ? { isSecure: true } : {}),
    ...(options.screenshotAttached ? { screenshotAttached: true } : {}),
  };
}

function escapeCommentSequences(json: string): string {
  // Neutralize HTML/HTML5 comment close (`-->`, `--!>`) and open (`<!--`)
  // sequences using valid JSON Unicode escapes so JSON.parse restores exact
  // characters while outer HTML comment boundaries can never be broken.
  return json
    .replaceAll("-->", "--\\u003E")
    .replaceAll("--!>", "--!\\u003E")
    .replaceAll("<!--", "\\u003C!--");
}

function formatEnvelopeString(envelope: PointChatEnvelopeV1): string {
  const safeJson = escapeCommentSequences(JSON.stringify(envelope));
  return `${POINT_CHAT_CONTEXT_PREFIX}${safeJson}${POINT_CHAT_CONTEXT_SUFFIX}`;
}

function enforceEnvelopeFields(
  envelope: PointChatEnvelopeV1,
): PointChatEnvelopeV1 {
  const sanitized = sanitizePointChatCapture({
    mode: envelope.mode,
    appName: envelope.app,
    ...(envelope.bundleId ? { bundleId: envelope.bundleId } : {}),
    ...(envelope.windowTitle ? { windowTitle: envelope.windowTitle } : {}),
    ...(envelope.browserUrl ? { browserUrl: envelope.browserUrl } : {}),
    ...(envelope.role ? { role: envelope.role } : {}),
    ...(envelope.label ? { label: envelope.label } : {}),
    ...(envelope.text ? { text: envelope.text } : {}),
    ...(envelope.surrounding ? { surrounding: envelope.surrounding } : {}),
    isSecure: envelope.isSecure,
  });

  return {
    v: 1,
    untrustedScreenContext: true,
    mode: envelope.mode,
    app: sanitized.appName,
    ...(sanitized.bundleId ? { bundleId: sanitized.bundleId } : {}),
    ...(sanitized.windowTitle ? { windowTitle: sanitized.windowTitle } : {}),
    ...(sanitized.browserUrl ? { browserUrl: sanitized.browserUrl } : {}),
    ...(sanitized.role ? { role: sanitized.role } : {}),
    ...(sanitized.label ? { label: sanitized.label } : {}),
    ...(!sanitized.isSecure && sanitized.text ? { text: sanitized.text } : {}),
    ...(!sanitized.isSecure && sanitized.surrounding
      ? { surrounding: sanitized.surrounding }
      : {}),
    ...(envelope.bounds ? { bounds: envelope.bounds } : {}),
    ...(sanitized.isSecure ? { isSecure: true } : {}),
    ...(envelope.screenshotAttached ? { screenshotAttached: true } : {}),
  };
}

/**
 * Serializes a `PointChatEnvelopeV1` into an HTML comment marker guaranteed to
 * be <= 4096 UTF-8 bytes with all secrets scrubbed, fence tags neutralized,
 * and `-->` sequences escaped as `--\u003E`.
 */
export function serializePointChatEnvelope(input: PointChatEnvelopeV1): string {
  let current = enforceEnvelopeFields(input);
  let serialized = formatEnvelopeString(current);
  if (Buffer.byteLength(serialized, "utf8") <= POINT_CHAT_MAX_ENVELOPE_BYTES) {
    return serialized;
  }

  const trimField = (
    key:
      | "surrounding"
      | "text"
      | "browserUrl"
      | "windowTitle"
      | "label"
      | "app",
  ): void => {
    const value = current[key];
    if (!value) return;
    const withoutField: Record<string, unknown> = { ...current };
    delete withoutField[key];
    const baseBytes = Buffer.byteLength(
      formatEnvelopeString(withoutField as unknown as PointChatEnvelopeV1),
      "utf8",
    );
    const available =
      POINT_CHAT_MAX_ENVELOPE_BYTES - baseBytes - key.length - 8;
    if (available <= 4) {
      if (key === "app") {
        current = { ...current, app: truncateUtf8Bytes(value, 32) || "App" };
      } else {
        current = withoutField as unknown as PointChatEnvelopeV1;
      }
      serialized = formatEnvelopeString(current);
      return;
    }
    // Iteratively shrink to account for JSON escaping expansion (`\"`, `\u003E`).
    let budget = Math.min(Buffer.byteLength(value, "utf8"), available);
    while (budget > 0) {
      const candidate: PointChatEnvelopeV1 = {
        ...current,
        [key]: truncateUtf8Bytes(value, budget),
      };
      const nextSerialized = formatEnvelopeString(candidate);
      if (
        Buffer.byteLength(nextSerialized, "utf8") <=
        POINT_CHAT_MAX_ENVELOPE_BYTES
      ) {
        current = candidate;
        serialized = nextSerialized;
        return;
      }
      budget = Math.floor(budget * 0.75) - 8;
    }
    if (key !== "app") {
      current = withoutField as unknown as PointChatEnvelopeV1;
    } else {
      current = { ...current, app: "App" };
    }
    serialized = formatEnvelopeString(current);
  };

  for (const field of [
    "surrounding",
    "text",
    "browserUrl",
    "windowTitle",
    "label",
    "app",
  ] as const) {
    if (
      Buffer.byteLength(serialized, "utf8") <= POINT_CHAT_MAX_ENVELOPE_BYTES
    ) {
      break;
    }
    trimField(field);
  }
  return serialized;
}

function isValidMode(value: unknown): value is PointChatCaptureMode {
  return value === "element" || value === "window" || value === "region";
}

function isValidCompactBounds(value: unknown): value is {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
} {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.x === "number" &&
    Number.isFinite(candidate.x) &&
    typeof candidate.y === "number" &&
    Number.isFinite(candidate.y) &&
    typeof candidate.w === "number" &&
    Number.isFinite(candidate.w) &&
    typeof candidate.h === "number" &&
    Number.isFinite(candidate.h)
  );
}

/**
 * Extracts a leading `PointChatEnvelopeV1` marker from a Room message body and
 * returns both the parsed envelope (or `null` when absent/invalid) and the
 * remaining human prompt text.
 */
export function parsePointChatEnvelope(rawMessage: string): {
  readonly envelope: PointChatEnvelopeV1 | null;
  readonly prompt: string;
} {
  if (!rawMessage.startsWith(POINT_CHAT_CONTEXT_PREFIX)) {
    return { envelope: null, prompt: rawMessage };
  }
  const endIdx = rawMessage.indexOf(
    POINT_CHAT_CONTEXT_SUFFIX,
    POINT_CHAT_CONTEXT_PREFIX.length,
  );
  if (endIdx < 0) {
    return { envelope: null, prompt: rawMessage };
  }
  const jsonText = rawMessage.slice(POINT_CHAT_CONTEXT_PREFIX.length, endIdx);
  const remainder = rawMessage
    .slice(endIdx + POINT_CHAT_CONTEXT_SUFFIX.length)
    .replace(/^\r?\n\r?\n?/u, "");
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { envelope: null, prompt: rawMessage };
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj.v !== 1 ||
      obj.untrustedScreenContext !== true ||
      !isValidMode(obj.mode) ||
      typeof obj.app !== "string" ||
      !obj.app.trim()
    ) {
      return { envelope: null, prompt: rawMessage };
    }
    const envelope: PointChatEnvelopeV1 = {
      v: 1,
      untrustedScreenContext: true,
      mode: obj.mode,
      app: obj.app,
      ...(typeof obj.bundleId === "string" ? { bundleId: obj.bundleId } : {}),
      ...(typeof obj.windowTitle === "string"
        ? { windowTitle: obj.windowTitle }
        : {}),
      ...(typeof obj.browserUrl === "string"
        ? { browserUrl: obj.browserUrl }
        : {}),
      ...(typeof obj.role === "string" ? { role: obj.role } : {}),
      ...(typeof obj.label === "string" ? { label: obj.label } : {}),
      ...(typeof obj.text === "string" ? { text: obj.text } : {}),
      ...(typeof obj.surrounding === "string"
        ? { surrounding: obj.surrounding }
        : {}),
      ...(isValidCompactBounds(obj.bounds) ? { bounds: obj.bounds } : {}),
      ...(obj.isSecure === true ? { isSecure: true } : {}),
      ...(obj.screenshotAttached === true ? { screenshotAttached: true } : {}),
    };
    return { envelope, prompt: remainder };
  } catch {
    return { envelope: null, prompt: rawMessage };
  }
}

export function formatPointChatTurnBody(
  envelope: PointChatEnvelopeV1,
  userPrompt: string,
): string {
  const header = serializePointChatEnvelope(envelope);
  const trimmed = userPrompt.trim();
  return trimmed ? `${header}\n\n${trimmed}` : header;
}

export function buildTargetCaptureRecord(params: {
  readonly captureId: string;
  readonly capturedAt: string;
  readonly mode: PointChatCaptureMode;
  readonly bounds: PointChatBounds;
  readonly displayId: string;
  readonly displayBounds: PointChatBounds;
  readonly sanitized: SanitizedPointChatCaptureFields;
  readonly appIconDataUrl?: string;
  readonly scopeDepth: number;
  readonly maxScopeDepth: number;
  readonly screenshotDataUrl?: string;
  readonly screenshotByteLength?: number;
  readonly screenshotUnavailableReason?: PointChatTargetCapture["screenshotUnavailableReason"];
}): PointChatTargetCapture {
  const s = params.sanitized;
  return {
    captureId: params.captureId,
    capturedAt: params.capturedAt,
    mode: params.mode,
    bounds: { ...params.bounds },
    displayId: params.displayId,
    displayBounds: { ...params.displayBounds },
    appName: s.appName,
    ...(s.bundleId ? { bundleId: s.bundleId } : {}),
    ...(params.appIconDataUrl ? { appIconDataUrl: params.appIconDataUrl } : {}),
    ...(s.windowTitle ? { windowTitle: s.windowTitle } : {}),
    ...(s.browserUrl ? { browserUrl: s.browserUrl } : {}),
    ...(s.role ? { role: s.role } : {}),
    ...(s.subrole ? { subrole: s.subrole } : {}),
    label: s.label,
    ...(s.text !== undefined ? { text: s.text } : {}),
    ...(s.selectedText !== undefined ? { selectedText: s.selectedText } : {}),
    ...(s.surrounding !== undefined ? { surrounding: s.surrounding } : {}),
    scopeDepth: params.scopeDepth,
    maxScopeDepth: params.maxScopeDepth,
    isSecure: s.isSecure,
    ...(s.privacyExclusionPolicy
      ? { privacyExclusionPolicy: s.privacyExclusionPolicy }
      : {}),
    redactedFieldCount: s.redactedFieldCount,
    secretPatternsRedacted: s.secretPatternsRedacted,
    ...(params.screenshotDataUrl
      ? {
          screenshotDataUrl: params.screenshotDataUrl,
          ...(params.screenshotByteLength !== undefined
            ? { screenshotByteLength: params.screenshotByteLength }
            : {}),
        }
      : {}),
    ...(params.screenshotUnavailableReason
      ? { screenshotUnavailableReason: params.screenshotUnavailableReason }
      : {}),
  };
}

export function projectCaptureForCardState(params: {
  readonly capture: PointChatTargetCapture | null;
  readonly isTextOnly: boolean;
  readonly includeScreenshot: boolean;
  readonly screenshot?: {
    readonly dataUrl: string;
    readonly byteLength: number;
  } | null;
}): PointChatTargetCapture | null {
  const capture = params.capture;
  if (!capture) return null;
  if (params.isTextOnly) {
    return {
      ...capture,
      screenshotDataUrl: undefined,
      screenshotByteLength: undefined,
      screenshotUnavailableReason: "text_only_model",
    };
  }
  if (capture.isSecure) {
    return {
      ...capture,
      screenshotDataUrl: undefined,
      screenshotByteLength: undefined,
      screenshotUnavailableReason: "secure_field",
    };
  }
  if (capture.privacyExclusionPolicy === "no_screenshot") {
    return {
      ...capture,
      screenshotDataUrl: undefined,
      screenshotByteLength: undefined,
      screenshotUnavailableReason: "privacy_exclusion",
    };
  }
  if (!params.includeScreenshot) {
    return {
      ...capture,
      screenshotUnavailableReason: "disabled_by_user",
    };
  }
  if (params.screenshot) {
    return {
      ...capture,
      screenshotDataUrl: params.screenshot.dataUrl,
      screenshotByteLength: params.screenshot.byteLength,
      screenshotUnavailableReason: undefined,
    };
  }
  return capture;
}

export function buildOptimisticTurnMessage(params: {
  readonly id: string;
  readonly createdAt: string;
  readonly prompt: string;
  readonly capture: PointChatTargetCapture | null;
  readonly includeCaptureSummary: boolean;
  readonly screenshotDataUrl?: string;
}): PointChatTurnMessage {
  const cap = params.includeCaptureSummary ? params.capture : null;
  return {
    id: params.id,
    role: "human",
    body: params.prompt,
    createdAt: params.createdAt,
    ...(cap
      ? {
          captureSummary: {
            mode: cap.mode,
            appName: cap.appName,
            ...(cap.appIconDataUrl
              ? { appIconDataUrl: cap.appIconDataUrl }
              : {}),
            label: cap.label,
            ...(cap.windowTitle ? { windowTitle: cap.windowTitle } : {}),
            ...(cap.browserUrl ? { browserUrl: cap.browserUrl } : {}),
            ...(cap.role ? { role: cap.role } : {}),
            ...(!cap.isSecure && (cap.selectedText || cap.text)
              ? { text: cap.selectedText || cap.text }
              : {}),
            ...(!cap.isSecure && cap.surrounding
              ? { surrounding: cap.surrounding }
              : {}),
            ...(cap.isSecure ? { isSecure: true } : {}),
            ...(cap.privacyExclusionPolicy
              ? { privacyExclusionPolicy: cap.privacyExclusionPolicy }
              : {}),
            ...(params.screenshotDataUrl
              ? {
                  screenshotAttached: true,
                  screenshotDataUrl: params.screenshotDataUrl,
                }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * Formats a sanitized capture for zero-token local Pocket Note saving.
 * Fails closed (`null`) for secure or blocked captures and re-runs sanitization
 * before formatting so raw credentials can never be saved.
 */
export function formatPointChatCaptureForPocketNote(
  capture: PointChatTargetCapture | null,
): string | null {
  if (
    !capture ||
    capture.isSecure ||
    capture.privacyExclusionPolicy === "block_all"
  ) {
    return null;
  }
  const sanitized = sanitizePointChatCapture({
    mode: capture.mode,
    appName: capture.appName,
    ...(capture.bundleId ? { bundleId: capture.bundleId } : {}),
    ...(capture.windowTitle ? { windowTitle: capture.windowTitle } : {}),
    ...(capture.browserUrl ? { browserUrl: capture.browserUrl } : {}),
    ...(capture.role ? { role: capture.role } : {}),
    ...(capture.subrole ? { subrole: capture.subrole } : {}),
    label: capture.label,
    ...(capture.text ? { text: capture.text } : {}),
    ...(capture.selectedText ? { selectedText: capture.selectedText } : {}),
    isSecure: capture.isSecure,
  });
  if (sanitized.isSecure) return null;
  const headerParts = [sanitized.appName];
  if (sanitized.label && sanitized.label !== sanitized.appName) {
    headerParts.push(sanitized.label);
  }
  const lines = [`[${headerParts.join(" · ")}]`];
  if (sanitized.browserUrl) {
    lines.push(sanitized.browserUrl);
  }
  const body = (sanitized.selectedText || sanitized.text || "").trim();
  if (body) {
    lines.push(truncateCodePoints(body, 2000));
  } else if (
    sanitized.windowTitle &&
    sanitized.windowTitle !== sanitized.label
  ) {
    lines.push(sanitized.windowTitle);
  }
  const formatted = lines.join("\n").trim();
  return formatted.length > 0 ? formatted : null;
}
