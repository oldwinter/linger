import type { Translate } from "@/i18n/language";

import {
  cliActionAuthoritativeHeading,
  getCliActionConfirmationView,
  isCliActionConfirmationCard,
  lookupCliActionCatalog,
} from "../cards/cli-action-confirmation";
import { connectedAppDisplayName } from "../cards/connected-app-names";
import type { DecisionMessageCard } from "../cards/room-message-card-contract";

import {
  formatWithdrawnPreview,
  truncateCodePointsSafe,
} from "./queued-withdraw-recovery";
import { recoveryLingerxMessages as rm } from "./recovery-lingerx.messages";

const REDACTED_MARKER = "[redacted]";
const DEFAULT_MAX_LABEL_CODE_POINTS = 96;

const SECRET_PREFIXES_CASE_SENSITIVE: readonly string[] = [
  "sk-",
  "pk_live_",
  "pk_test_",
  "rk_live_",
  "rk_test_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "xoxr-",
  "xoxs-",
  "glpat-",
  "npm_",
  "whsec_",
  "AIza",
  "AKIA",
];

const SENSITIVE_KEY_PREFIXES_LOWER: readonly string[] = [
  "bearer:",
  "bearer=",
  "authorization=",
  "authorization:",
  "cookie=",
  "cookie:",
  "set-cookie=",
  "set-cookie:",
  "decision_id=",
  "decision_id:",
  "payload_digest=",
  "payload_digest:",
  "action_digest=",
  "action_digest:",
  "sha256:",
  "sha512:",
  "sha1:",
  "access_token=",
  "access_token:",
  "refresh_token=",
  "refresh_token:",
  "api_key=",
  "api_key:",
  "apikey=",
  "apikey:",
  "x-api-key=",
  "x-api-key:",
  "x-auth-token=",
  "x-auth-token:",
  "private_key=",
  "private_key:",
  "client_secret=",
  "client_secret:",
  "secret=",
  "secret:",
  "password=",
  "password:",
  "token=",
  "token:",
];

const STANDALONE_SENSITIVE_KEYS_LOWER = new Set([
  "decision_id",
  "payload_digest",
  "action_digest",
  "api_key",
  "apikey",
  "x-api-key",
  "x-auth-token",
  "private_key",
  "client_secret",
  "access_token",
  "refresh_token",
  "authorization",
  "password",
  "secret",
  "token",
  "cookie",
  "set-cookie",
]);

const AUTH_SCHEME_KEYWORDS_LOWER = new Set([
  "bearer",
  "basic",
  "token",
  "digest",
  "oauth",
  "apikey",
  "aws4-hmac-sha256",
]);

function isWrapperPunctuation(code: number): boolean {
  return (
    code === 0x22 /* " */ ||
    code === 0x27 /* ' */ ||
    code === 0x60 /* ` */ ||
    code === 0x28 /* ( */ ||
    code === 0x29 /* ) */ ||
    code === 0x5b /* [ */ ||
    code === 0x5d /* ] */ ||
    code === 0x7b /* { */ ||
    code === 0x7d /* } */ ||
    code === 0x2c /* , */ ||
    code === 0x3b /* ; */ ||
    code === 0x2e /* . */
  );
}

function stripOuterPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && isWrapperPunctuation(token.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isWrapperPunctuation(token.charCodeAt(end - 1))) {
    end -= 1;
  }
  return token.slice(start, end);
}

function looksLikeJwt(core: string): boolean {
  if (core.length < 20 || !core.startsWith("eyJ")) return false;
  let dots = 0;
  for (let i = 0; i < core.length; i += 1) {
    if (core.charCodeAt(i) === 0x2e /* . */) {
      dots += 1;
    }
  }
  return dots === 2;
}

function looksLikeSecretPrefix(core: string): boolean {
  if (looksLikeJwt(core)) return true;
  for (const prefix of SECRET_PREFIXES_CASE_SENSITIVE) {
    if (core.startsWith(prefix) && core.length > prefix.length + 2) {
      return true;
    }
  }
  return false;
}

function matchSensitiveKeyPrefix(lower: string): string | null {
  for (const prefix of SENSITIVE_KEY_PREFIXES_LOWER) {
    if (lower.startsWith(prefix)) return prefix;
  }
  return null;
}

/**
 * Single-pass O(n) detector for URLs containing embedded `user:pass@host`
 * credentials in the authority segment (never backtracks).
 */
function hasEmbeddedUrlCredentials(token: string): boolean {
  const schemeSep = token.indexOf("://");
  if (schemeSep <= 0) return false;
  const authorityStart = schemeSep + 3;
  let authorityEnd = token.length;
  for (let i = authorityStart; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (
      code === 0x2f /* / */ ||
      code === 0x3f /* ? */ ||
      code === 0x23 /* # */
    ) {
      authorityEnd = i;
      break;
    }
  }
  if (authorityEnd <= authorityStart) return false;
  let atIndex = -1;
  for (let i = authorityStart; i < authorityEnd; i += 1) {
    if (token.charCodeAt(i) === 0x40 /* @ */) {
      atIndex = i;
    }
  }
  if (atIndex <= authorityStart) return false;
  for (let i = authorityStart; i < atIndex; i += 1) {
    if (token.charCodeAt(i) === 0x3a /* : */) {
      return true;
    }
  }
  return false;
}

/**
 * Detects raw internal tool identifiers such as `GMAIL_SEND_EMAIL` or
 * `SLACK_POST_MESSAGE` (all uppercase ASCII + digits + at least one `_`).
 */
export function isRawInternalToolName(token: string): boolean {
  if (token.length < 5) return false;
  let hasUnderscore = false;
  let upperCount = 0;
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code === 0x5f /* _ */) {
      hasUnderscore = true;
      continue;
    }
    if (code >= 0x41 && code <= 0x5a /* A-Z */) {
      upperCount += 1;
      continue;
    }
    if (code >= 0x30 && code <= 0x39 /* 0-9 */) {
      continue;
    }
    return false;
  }
  return hasUnderscore && upperCount >= 3;
}

function replaceLiteralLinear(
  source: string,
  literal: string,
  replacement: string,
): string {
  if (!literal || literal.length < 4) return source;
  let index = source.indexOf(literal);
  if (index === -1) return source;
  const parts: string[] = [];
  let cursor = 0;
  while (index !== -1) {
    parts.push(source.slice(cursor, index));
    if (replacement) parts.push(replacement);
    cursor = index + literal.length;
    index = source.indexOf(literal, cursor);
  }
  parts.push(source.slice(cursor));
  return parts.join("");
}

/**
 * Strict O(n) single-pass label sanitizer for expired approval follow-up drafts.
 * Collapses whitespace, strips control/Bidi chars, redacts credentials, cookies,
 * hashes, and card IDs, removes raw internal tool names, and truncates safely
 * without splitting UTF-16 surrogate pairs.
 */
export function sanitizeDraftLabel(
  raw: string,
  maxCodePoints = DEFAULT_MAX_LABEL_CODE_POINTS,
  options?: {
    readonly forbiddenLiterals?: readonly string[];
    readonly forbiddenToolNames?: readonly string[];
  },
): string {
  if (typeof raw !== "string" || raw.length === 0) return "";

  // Collapse whitespace and strip control/Bidi/lone surrogates in one linear pass.
  let cleaned = formatWithdrawnPreview(raw, raw.length);
  if (!cleaned) return "";

  if (options?.forbiddenLiterals) {
    for (const literal of options.forbiddenLiterals) {
      const trimmed = literal.trim();
      if (trimmed.length >= 4) {
        cleaned = replaceLiteralLinear(cleaned, trimmed, REDACTED_MARKER);
      }
    }
  }
  if (options?.forbiddenToolNames) {
    for (const toolName of options.forbiddenToolNames) {
      const trimmed = toolName.trim();
      if (trimmed.length >= 4) {
        cleaned = replaceLiteralLinear(cleaned, trimmed, "");
      }
    }
  }

  const tokens = cleaned.split(" ");
  const out: string[] = [];
  let skipNextSecretToken = false;
  let skipCookiePairs = false;

  const pushRedacted = () => {
    if (out[out.length - 1] !== REDACTED_MARKER) {
      out.push(REDACTED_MARKER);
    }
  };

  for (const rawToken of tokens) {
    if (!rawToken) continue;
    const core = stripOuterPunctuation(rawToken);
    if (!core) continue;
    const lower = core.toLowerCase();

    if (skipCookiePairs) {
      if (
        core.includes("=") ||
        lower === "cookie:" ||
        lower === "set-cookie:"
      ) {
        skipNextSecretToken = false;
        pushRedacted();
        continue;
      }
      skipCookiePairs = false;
    }

    if (skipNextSecretToken) {
      pushRedacted();
      if (
        core === "=" ||
        core === ":" ||
        AUTH_SCHEME_KEYWORDS_LOWER.has(lower)
      ) {
        // Keep active so the credential value following an auth scheme or
        // standalone separator token is also redacted.
        continue;
      }
      skipNextSecretToken = false;
      continue;
    }

    if (lower === "bearer" || lower === "authorization:") {
      skipNextSecretToken = true;
      pushRedacted();
      continue;
    }

    if (lower === "cookie:" || lower === "set-cookie:") {
      skipCookiePairs = true;
      skipNextSecretToken = true;
      pushRedacted();
      continue;
    }

    const matchedKeyPrefix = matchSensitiveKeyPrefix(lower);
    if (matchedKeyPrefix !== null) {
      const valuePart = lower.slice(matchedKeyPrefix.length);
      if (valuePart.length === 0 || AUTH_SCHEME_KEYWORDS_LOWER.has(valuePart)) {
        skipNextSecretToken = true;
      }
      pushRedacted();
      continue;
    }

    if (STANDALONE_SENSITIVE_KEYS_LOWER.has(lower)) {
      if (lower === "cookie" || lower === "set-cookie") {
        skipCookiePairs = true;
      }
      skipNextSecretToken = true;
      pushRedacted();
      continue;
    }

    if (looksLikeSecretPrefix(core) || hasEmbeddedUrlCredentials(core)) {
      pushRedacted();
      continue;
    }

    if (isRawInternalToolName(core)) {
      continue;
    }

    out.push(rawToken);
  }

  const joined = out.join(" ").trim();
  if (!joined || joined === REDACTED_MARKER) return "";
  return truncateCodePointsSafe(joined, maxCodePoints);
}

function collectForbiddenCardLiterals(card: DecisionMessageCard): {
  readonly forbiddenLiterals: string[];
  readonly forbiddenToolNames: string[];
} {
  const forbiddenLiterals: string[] = [];
  const forbiddenToolNames: string[] = [];
  if (card.decision_id) forbiddenLiterals.push(card.decision_id);
  if (card.payload_digest) forbiddenLiterals.push(card.payload_digest);
  const cliView = getCliActionConfirmationView(card);
  if (cliView?.action_digest) forbiddenLiterals.push(cliView.action_digest);
  if (cliView?.action_code) forbiddenToolNames.push(cliView.action_code);
  if (card.connector_write?.tool) {
    forbiddenToolNames.push(card.connector_write.tool);
  }
  if (card.runtime_permission?.tool) {
    forbiddenToolNames.push(card.runtime_permission.tool);
  }
  return { forbiddenLiterals, forbiddenToolNames };
}

/**
 * Extracts a safe, plain-language subject label for an expired approval card,
 * avoiding raw tool names, command lines, digests, and credentials.
 */
export function resolveExpiredApprovalTitle({
  card,
  isCliAction,
  summaryTitle,
  t,
}: {
  readonly card: DecisionMessageCard;
  readonly isCliAction?: boolean;
  readonly summaryTitle?: string;
  readonly t: Translate;
}): string {
  const cli = isCliAction ?? isCliActionConfirmationCard(card);
  const forbidden = collectForbiddenCardLiterals(card);

  const candidates: (string | undefined)[] = [];
  if (cli) {
    const cliView = getCliActionConfirmationView(card);
    if (cliView) {
      if (lookupCliActionCatalog(cliView.action_code)) {
        candidates.push(cliActionAuthoritativeHeading(cliView, t));
      } else {
        candidates.push(
          cliView.target_summary,
          card.title,
          cliActionAuthoritativeHeading(cliView, t),
        );
      }
    } else {
      candidates.push(card.title);
    }
  } else if (card.connector_write) {
    const write = card.connector_write;
    const subject = write.message?.subject?.trim();
    const appName = connectedAppDisplayName(write.app);
    candidates.push(subject, write.title, summaryTitle, card.title, appName);
  } else if (card.runtime_permission) {
    const permission = card.runtime_permission;
    candidates.push(
      permission.computer_app?.app_name,
      permission.title,
      summaryTitle,
      card.title,
    );
  } else if (card.agent_change) {
    candidates.push(summaryTitle, card.agent_change.agent_name, card.title);
  } else if (card.room_creation) {
    candidates.push(summaryTitle, card.room_creation.name, card.title);
  } else if (card.external_access_request) {
    candidates.push(
      summaryTitle,
      card.external_access_request.external_display_name,
      card.title,
    );
  } else {
    candidates.push(summaryTitle, card.title);
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    const sanitized = sanitizeDraftLabel(
      candidate,
      DEFAULT_MAX_LABEL_CODE_POINTS,
      forbidden,
    );
    if (sanitized) return sanitized;
  }
  return t(rm.fallbackCardTitle);
}

/**
 * Builds a bilingual, sanitized follow-up composer draft for an expired
 * approval card. Never includes payload digests, decision IDs, credentials, or
 * fake @mention tokens.
 */
export function buildExpiredApprovalDraft({
  card,
  isCliAction,
  summaryTitle,
  t,
}: {
  readonly card: DecisionMessageCard;
  readonly isCliAction?: boolean;
  readonly summaryTitle?: string;
  readonly t: Translate;
}): string {
  const cli = isCliAction ?? isCliActionConfirmationCard(card);
  const title = resolveExpiredApprovalTitle({
    card,
    isCliAction: cli,
    summaryTitle,
    t,
  });

  if (cli) {
    return t(rm.draftCliAction, { title });
  }
  if (card.connector_write) {
    return t(rm.draftConnectorWrite, { title });
  }
  if (card.runtime_permission) {
    return t(rm.draftRuntimePermission, { title });
  }
  if (card.agent_change) {
    return t(rm.draftAgentChange, { title });
  }
  if (card.room_creation) {
    return t(rm.draftRoomCreation, { title });
  }
  if (card.external_access_request) {
    return t(rm.draftExternalAccess, { title });
  }
  return t(rm.draftGeneric, { title });
}
