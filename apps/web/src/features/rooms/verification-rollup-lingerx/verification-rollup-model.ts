import type { InfiniteData } from "@tanstack/react-query";

import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubRoomBackgroundTask,
  TeamHubSideChatSummary,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { safeExternalHttpUrl } from "@/features/work-items/work-item-external-links";

import { messageLink } from "../message-link";
import { roomChatPath } from "../room-routes";
import { flattenCachedMessagesChronological } from "../side-chat/clarity-lingerx/side-chat-recap-preview-model";
import {
  resolveSideChatDisplayTitle,
  sanitizeSideChatText,
  SIDE_CHAT_FORKED_CARD_TITLE,
  truncateCodePoints,
} from "../side-chat/clarity-lingerx/side-chat-title-model";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";

export type VerificationStatus =
  | "verified"
  | "diverged"
  | "gap"
  | "in_progress";

export type VerificationSourceAvailability =
  | "active"
  | "archived"
  | "read_only"
  | "offline_cached"
  | "empty_cache";

export type VerificationFollowUpDisabledReason =
  | "archived"
  | "read_only"
  | "offline"
  | "empty_cache";

export type VerificationSourceKind = "side_chat" | "delegated_task";

export interface VerificationEvidenceAnchor {
  readonly roomId: string;
  readonly messageId?: string;
  readonly href?: string;
  readonly externalUrl?: string;
  readonly externalLabel?: string;
  readonly excerpt?: string;
  readonly message?: TeamHubMessage;
}

export interface VerificationCheckItem {
  readonly id: string;
  readonly sourceKind: VerificationSourceKind;
  readonly helperName: string;
  readonly checkedScope: string;
  readonly conclusionSummary: string;
  readonly status: VerificationStatus;
  readonly evidenceAnchor: VerificationEvidenceAnchor;
  readonly sourceState: VerificationSourceAvailability;
  readonly canFollowUp: boolean;
  readonly followUpDisabledReason?: VerificationFollowUpDisabledReason;
  readonly updatedAt: string;
}

export interface VerificationRollupCounts {
  readonly total: number;
  readonly consensus: number;
  readonly divergence: number;
  readonly gap: number;
  readonly inProgress: number;
}

export interface VerificationRollupProjection {
  readonly scopeKey: string;
  readonly items: readonly VerificationCheckItem[];
  readonly counts: VerificationRollupCounts;
  readonly shouldRender: boolean;
}

export const MIN_VERIFICATION_ROLLUP_ITEMS = 2;
const MAX_LINEAR_SCAN_CHARS = 65_536;
const MAX_SCOPE_CODE_POINTS = 120;
const MAX_CONCLUSION_CODE_POINTS = 220;
const MAX_HELPER_NAME_CODE_POINTS = 48;
const MAX_EVIDENCE_EXCERPT_CODE_POINTS = 160;
const DEFAULT_REDACTED_PLACEHOLDER = "[redacted]";

const GLUED_SECRET_PREFIXES: readonly {
  readonly prefix: string;
  readonly minTailLength: number;
}[] = [
  { minTailLength: 4, prefix: "github_pat_" },
  { minTailLength: 4, prefix: "pk_live_" },
  { minTailLength: 4, prefix: "pk_test_" },
  { minTailLength: 4, prefix: "rk_live_" },
  { minTailLength: 4, prefix: "rk_test_" },
  { minTailLength: 4, prefix: "glpat-" },
  { minTailLength: 4, prefix: "whsec_" },
  { minTailLength: 4, prefix: "xoxb-" },
  { minTailLength: 4, prefix: "xoxp-" },
  { minTailLength: 4, prefix: "xoxa-" },
  { minTailLength: 4, prefix: "xoxr-" },
  { minTailLength: 4, prefix: "xoxs-" },
  { minTailLength: 4, prefix: "ghp_" },
  { minTailLength: 4, prefix: "gho_" },
  { minTailLength: 4, prefix: "ghu_" },
  { minTailLength: 4, prefix: "ghs_" },
  { minTailLength: 4, prefix: "ghr_" },
  { minTailLength: 4, prefix: "npm_" },
  { minTailLength: 4, prefix: "sk-" },
  { minTailLength: 12, prefix: "AIza" },
  { minTailLength: 12, prefix: "AKIA" },
  { minTailLength: 12, prefix: "ASIA" },
];

const GLUED_SENSITIVE_KEYS: readonly string[] = [
  "x-auth-token",
  "client_secret",
  "refresh_token",
  "authorization",
  "access_token",
  "private_key",
  "oauth_token",
  "x-api-key",
  "set-cookie",
  "credential",
  "password",
  "api_key",
  "apikey",
  "passwd",
  "secret",
  "cookie",
  "token",
];

const UNSAFE_URI_SCHEMES: readonly string[] = [
  "javascript:",
  "vbscript:",
  "data:",
  "file:",
];

const CREDENTIAL_URL_SCHEMES: readonly string[] = [
  "https://",
  "http://",
  "ftp://",
  "ssh://",
  "postgres://",
  "postgresql://",
  "mysql://",
  "redis://",
  "mongodb://",
  "amqp://",
];

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiAlphaNum(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code);
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x00a0 ||
    code === 0x3000
  );
}

function isSecretValueChar(code: number): boolean {
  return (
    isAsciiAlphaNum(code) ||
    code === 0x2d || // -
    code === 0x5f || // _
    code === 0x2e || // .
    code === 0x2b || // +
    code === 0x2f || // /
    code === 0x3d || // =
    code === 0x7e // ~
  );
}

function isUriStopChar(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 0x29 || // )
    code === 0x5d || // ]
    code === 0x7d || // }
    code === 0x22 || // "
    code === 0x27 || // '
    code === 0x60 || // `
    code === 0x3c || // <
    code === 0x3e // >
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isControlOrBidi(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200b ||
    code === 0x200c ||
    code === 0x200e ||
    code === 0x200f ||
    code === 0x2060 ||
    code === 0xfeff ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/**
 * Strips lone UTF-16 surrogates and control/bidi characters in a single linear
 * pass while preserving every valid non-BMP surrogate pair intact.
 */
function cleanUtf16Linear(raw: string, maxChars: number): string {
  const limit = Math.min(raw.length, maxChars);
  let out = "";
  for (let i = 0; i < limit; ) {
    const code = raw.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < limit && isLowSurrogate(raw.charCodeAt(i + 1))) {
        out += raw.slice(i, i + 2);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code) || isControlOrBidi(code)) {
      i += 1;
      continue;
    }
    out += raw[i]!;
    i += 1;
  }
  return out;
}

function trimTrailingSentencePunct(
  text: string,
  start: number,
  end: number,
): number {
  let cursor = end;
  while (cursor > start) {
    const c = text.charCodeAt(cursor - 1);
    if (c === 0x2e || c === 0x2c || c === 0x3b || c === 0x3a) {
      cursor -= 1;
    } else {
      break;
    }
  }
  return cursor;
}

function matchesAtCaseInsensitive(
  lower: string,
  index: number,
  needle: string,
): boolean {
  if (index + needle.length > lower.length) return false;
  return lower.startsWith(needle, index);
}

function matchesAtExact(text: string, index: number, needle: string): boolean {
  if (index + needle.length > text.length) return false;
  return text.startsWith(needle, index);
}

/**
 * Single-pass O(n) zero-ReDoS scrubber for glued secrets, tokens, JWTs, PEM
 * blocks, embedded URL credentials, and illegal URI schemes (`javascript:`,
 * `data:`, `vbscript:`, `file:`, empty `mailto:`).
 */
export function redactGluedSecretsLinear(
  raw: string,
  placeholder = DEFAULT_REDACTED_PLACEHOLDER,
): string {
  if (!raw) return "";
  const text = cleanUtf16Linear(raw, MAX_LINEAR_SCAN_CHARS);
  if (!text) return "";
  const lower = text.toLowerCase();
  const len = text.length;
  const parts: string[] = [];
  let lastEmit = 0;

  const emitRedaction = (from: number, to: number) => {
    if (from > lastEmit) {
      parts.push(text.slice(lastEmit, from));
    }
    if (parts[parts.length - 1] !== placeholder) {
      parts.push(placeholder);
    }
    lastEmit = to;
  };

  let i = 0;
  while (i < len) {
    const prevCode = i > 0 ? text.charCodeAt(i - 1) : 0;
    const atAlphaNumBoundary = i === 0 || !isAsciiAlphaNum(prevCode);

    // 1. PEM private/public key blocks (even when single-line or glued).
    if (
      text.charCodeAt(i) === 0x2d &&
      matchesAtCaseInsensitive(lower, i, "-----begin")
    ) {
      const endMarker = lower.indexOf("-----end", i + 10);
      let stop: number;
      if (endMarker !== -1) {
        const closingDashes = text.indexOf("-----", endMarker + 8);
        stop = closingDashes !== -1 ? closingDashes + 5 : len;
      } else {
        const nl = text.indexOf("\n", i);
        stop = nl !== -1 ? nl : len;
      }
      emitRedaction(i, stop);
      i = stop;
      continue;
    }

    // 2. Illegal URI schemes (`javascript:`, `data:`, `vbscript:`, `file:`) and empty `mailto:`.
    if (atAlphaNumBoundary) {
      let matchedUnsafe = false;
      for (const scheme of UNSAFE_URI_SCHEMES) {
        if (matchesAtCaseInsensitive(lower, i, scheme)) {
          let end = i + scheme.length;
          while (end < len && !isUriStopChar(text.charCodeAt(end))) {
            end += 1;
          }
          emitRedaction(i, end);
          i = end;
          matchedUnsafe = true;
          break;
        }
      }
      if (matchedUnsafe) continue;

      if (matchesAtCaseInsensitive(lower, i, "mailto:")) {
        let end = i + 7;
        while (end < len && !isUriStopChar(text.charCodeAt(end))) {
          end += 1;
        }
        const address = text.slice(i + 7, end);
        const queryIdx = address.indexOf("?");
        const target = (
          queryIdx >= 0 ? address.slice(0, queryIdx) : address
        ).trim();
        const atIdx = target.indexOf("@");
        const validMailto =
          atIdx > 0 &&
          atIdx < target.length - 2 &&
          target.indexOf(".", atIdx + 1) > atIdx + 1;
        if (!validMailto) {
          emitRedaction(i, end);
          i = end;
          continue;
        }
      }
    }

    // 3. Embedded credentials in URL authority (`scheme://user:pass@host`).
    if (atAlphaNumBoundary) {
      let matchedCredUrl = false;
      for (const scheme of CREDENTIAL_URL_SCHEMES) {
        if (!matchesAtCaseInsensitive(lower, i, scheme)) continue;
        const authStart = i + scheme.length;
        let urlEnd = authStart;
        let authEnd = -1;
        while (urlEnd < len && !isUriStopChar(text.charCodeAt(urlEnd))) {
          const c = text.charCodeAt(urlEnd);
          if (authEnd === -1 && (c === 0x2f || c === 0x3f || c === 0x23)) {
            authEnd = urlEnd;
          }
          urlEnd += 1;
        }
        if (authEnd === -1) authEnd = urlEnd;
        const atIdx = text.lastIndexOf("@", authEnd - 1);
        if (atIdx > authStart) {
          const colonIdx = text.indexOf(":", authStart);
          if (colonIdx > authStart && colonIdx < atIdx) {
            emitRedaction(i, urlEnd);
            i = urlEnd;
            matchedCredUrl = true;
          }
        }
        break;
      }
      if (matchedCredUrl) continue;
    }

    // 4. Glued JWT (`eyJ... . ... . ...`).
    if (atAlphaNumBoundary && matchesAtExact(text, i, "eyJ")) {
      let end = i + 3;
      let dots = 0;
      while (end < len && isSecretValueChar(text.charCodeAt(end))) {
        if (text.charCodeAt(end) === 0x2e) dots += 1;
        end += 1;
      }
      const trimmedEnd = trimTrailingSentencePunct(text, i, end);
      if (dots >= 2 && trimmedEnd - i >= 16) {
        emitRedaction(i, trimmedEnd);
        i = trimmedEnd;
        continue;
      }
    }

    // 5. Glued secret prefixes (`sk-...`, `ghp_...`, `xoxb-...`, `AIza...`, `AKIA...`, etc.).
    if (atAlphaNumBoundary) {
      let matchedPrefix = false;
      for (const spec of GLUED_SECRET_PREFIXES) {
        if (!matchesAtExact(text, i, spec.prefix)) continue;
        let end = i + spec.prefix.length;
        while (end < len && isSecretValueChar(text.charCodeAt(end))) {
          end += 1;
        }
        const trimmedEnd = trimTrailingSentencePunct(text, i, end);
        if (trimmedEnd - (i + spec.prefix.length) >= spec.minTailLength) {
          emitRedaction(i, trimmedEnd);
          i = trimmedEnd;
          matchedPrefix = true;
          break;
        }
      }
      if (matchedPrefix) continue;
    }

    // 6. Glued `Bearer <token>` or sensitive `key=value` / `key:value` assignments.
    if (atAlphaNumBoundary) {
      if (matchesAtCaseInsensitive(lower, i, "bearer")) {
        let sep = i + 6;
        while (sep < len && text.charCodeAt(sep) === 0x20) sep += 1;
        if (
          sep < len &&
          (text.charCodeAt(sep) === 0x3a || text.charCodeAt(sep) === 0x3d)
        ) {
          sep += 1;
          while (sep < len && text.charCodeAt(sep) === 0x20) sep += 1;
        }
        if (
          sep > i + 6 &&
          sep < len &&
          isSecretValueChar(text.charCodeAt(sep))
        ) {
          let end = sep;
          while (end < len && isSecretValueChar(text.charCodeAt(end))) {
            end += 1;
          }
          const trimmedEnd = trimTrailingSentencePunct(text, sep, end);
          if (trimmedEnd > sep) {
            emitRedaction(i, trimmedEnd);
            i = trimmedEnd;
            continue;
          }
        }
      }

      let matchedKey = false;
      for (const key of GLUED_SENSITIVE_KEYS) {
        if (!matchesAtCaseInsensitive(lower, i, key)) continue;
        let cursor = i + key.length;
        while (cursor < len && text.charCodeAt(cursor) === 0x20) cursor += 1;
        if (cursor >= len) continue;
        const sepCode = text.charCodeAt(cursor);
        if (sepCode !== 0x3d && sepCode !== 0x3a && sepCode !== 0xff1a) {
          continue;
        }
        cursor += 1;
        while (cursor < len && text.charCodeAt(cursor) === 0x20) cursor += 1;
        // Skip optional quote wrapper.
        const quote =
          cursor < len &&
          (text.charCodeAt(cursor) === 0x22 || text.charCodeAt(cursor) === 0x27)
            ? text.charCodeAt(cursor)
            : 0;
        if (quote) cursor += 1;
        // Skip optional nested auth scheme (e.g. `Authorization: Bearer xyz`).
        if (matchesAtCaseInsensitive(lower, cursor, "bearer ")) {
          cursor += 7;
          while (cursor < len && text.charCodeAt(cursor) === 0x20) cursor += 1;
        } else if (matchesAtCaseInsensitive(lower, cursor, "basic ")) {
          cursor += 6;
          while (cursor < len && text.charCodeAt(cursor) === 0x20) cursor += 1;
        }
        const valueStart = cursor;
        while (cursor < len) {
          const c = text.charCodeAt(cursor);
          if (quote) {
            if (c === quote) {
              cursor += 1;
              break;
            }
            if (c === 0x0a || c === 0x0d) break;
            cursor += 1;
          } else {
            if (isUriStopChar(c) || c === 0x2c || c === 0x3b) break;
            cursor += 1;
          }
        }
        if (cursor > valueStart) {
          emitRedaction(i, cursor);
          i = cursor;
          matchedKey = true;
          break;
        }
      }
      if (matchedKey) continue;
    }

    i += 1;
  }

  if (lastEmit === 0) return text;
  if (lastEmit < len) parts.push(text.slice(lastEmit));
  return parts.join("");
}

/**
 * Sanitizes text for the Verification Rollup card in single-pass O(n) time:
 * - Redacts glued secrets, API keys, JWTs, PEM blocks, and illegal URI schemes
 * - Reuses `sanitizeSideChatText` read-only for Markdown & mention cleanup
 * - Truncates safely on Unicode scalar boundaries (never splits surrogate pairs)
 */
export function sanitizeVerificationText(
  raw: unknown,
  options: {
    readonly maxCodePoints?: number;
    readonly firstLineOnly?: boolean;
    readonly redactedPlaceholder?: string;
  } = {},
): string {
  if (typeof raw !== "string" || !raw) return "";
  const placeholder =
    options.redactedPlaceholder ?? DEFAULT_REDACTED_PLACEHOLDER;
  const preScrubbed = redactGluedSecretsLinear(raw, placeholder);
  const cleaned = sanitizeSideChatText(preScrubbed, {
    collapseUrls: false,
    firstLineOnly: options.firstLineOnly ?? false,
    maxScanChars: MAX_LINEAR_SCAN_CHARS,
    redactedPlaceholder: placeholder,
    stripLeadingMentions: true,
  });
  const collapsed = cleaned.replaceAll("\n", " ").trim();
  if (!collapsed) return "";
  return truncateCodePoints(
    collapsed,
    options.maxCodePoints ?? MAX_CONCLUSION_CODE_POINTS,
  );
}

/**
 * Validates external evidence URLs using `safeExternalHttpUrl` (read-only) and
 * rejects any embedded credentials (`user:pass@host`) or illegal schemes.
 */
export function sanitizeVerificationExternalUrl(
  raw: string | undefined,
): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const trimmed = raw.trim();
  const safe = safeExternalHttpUrl(trimmed);
  if (!safe) return undefined;
  try {
    const parsed = new URL(safe);
    if (parsed.username || parsed.password) return undefined;
    return safe;
  } catch {
    return undefined;
  }
}

export function verificationRollupScopeKey(input: {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
}): string {
  return JSON.stringify([
    input.accountId.trim(),
    input.tenantId.trim(),
    input.roomId.trim(),
  ]);
}

function isSubstantiveMessage(message: TeamHubMessage | undefined): boolean {
  if (!message || typeof message !== "object") return false;
  if (message.message_kind && message.message_kind !== "conversation") {
    return false;
  }
  if (message.card_title === SIDE_CHAT_FORKED_CARD_TITLE) return false;
  const raw =
    typeof message.raw_message === "string" ? message.raw_message : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed !== SIDE_CHAT_FORKED_CARD_TITLE;
}

function resolveStructuredMessageDivergence(message: TeamHubMessage): boolean {
  const card = message.card as
    | { readonly status?: unknown; readonly kind?: unknown }
    | undefined;
  if (
    card &&
    (card.status === "failed" ||
      card.status === "rejected" ||
      card.status === "error")
  ) {
    return true;
  }
  return false;
}

function synthesizeFollowUpMessage(input: {
  readonly id: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly helperName: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly authorId?: string;
}): TeamHubMessage {
  const safeText = sanitizeVerificationText(input.summary, {
    maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
  });
  return {
    attachments: [],
    author: {
      display_name: input.helperName,
      id: input.authorId || `helper:${input.id}`,
      kind: "agent",
      tenant_id: input.tenantId,
    },
    created_at: input.createdAt,
    id: input.id,
    message_kind: "conversation",
    raw_message: safeText,
    room_id: input.roomId,
    segments: [{ content: safeText, type: "text" }],
    tenant_id: input.tenantId,
  };
}

function resolveAvailability(input: {
  readonly isOffline: boolean;
  readonly isArchived: boolean;
  readonly canCompose: boolean;
  readonly hasTargetRoom: boolean;
  readonly hasEvidenceMessage: boolean;
}): {
  readonly sourceState: VerificationSourceAvailability;
  readonly canFollowUp: boolean;
  readonly followUpDisabledReason?: VerificationFollowUpDisabledReason;
} {
  if (input.isOffline) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "offline",
      sourceState: "offline_cached",
    };
  }
  if (input.isArchived) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "archived",
      sourceState: "archived",
    };
  }
  if (!input.canCompose) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "read_only",
      sourceState: "read_only",
    };
  }
  if (!input.hasTargetRoom || !input.hasEvidenceMessage) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "empty_cache",
      sourceState: "empty_cache",
    };
  }
  return {
    canFollowUp: true,
    sourceState: "active",
  };
}

function classifyWorkItemStatus(
  item: TeamHubWorkItem,
  runningTask: TenantRunningTask | undefined,
  hasPendingDecision: boolean,
): VerificationStatus {
  if (
    item.resolution === "failed" ||
    item.task_execution?.status === "failed" ||
    hasPendingDecision ||
    item.task_execution?.status === "waiting_for_approval" ||
    runningTask?.status === "waiting_for_approval"
  ) {
    return "diverged";
  }
  if (
    item.task_execution?.status === "running" ||
    item.state === "in_progress" ||
    runningTask?.status === "running"
  ) {
    return "in_progress";
  }
  if (item.state === "resolved" && item.resolution === "completed") {
    return "verified";
  }
  return "gap";
}

function firstSafeExternalLink(
  item: TeamHubWorkItem,
): { readonly label: string; readonly url: string } | undefined {
  const links = Array.isArray(item.external_links) ? item.external_links : [];
  for (const link of links) {
    const safeUrl = sanitizeVerificationExternalUrl(link?.url);
    if (!safeUrl) continue;
    const label =
      sanitizeVerificationText(link.label || link.ref || safeUrl, {
        firstLineOnly: true,
        maxCodePoints: 48,
      }) || "Evidence";
    return { label, url: safeUrl };
  }
  const deliverables = Array.isArray(item.deliverables)
    ? item.deliverables
    : [];
  for (const deliverable of deliverables) {
    const safeUrl = sanitizeVerificationExternalUrl(deliverable?.ref);
    if (!safeUrl) continue;
    const label =
      sanitizeVerificationText(deliverable.label || safeUrl, {
        firstLineOnly: true,
        maxCodePoints: 48,
      }) || "Evidence";
    return { label, url: safeUrl };
  }
  return undefined;
}

function timestampMs(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface BuildVerificationRollupInput {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly sideChats?: readonly TeamHubSideChatSummary[];
  readonly cachedMessagesByRoomId?: ReadonlyMap<
    string,
    InfiniteData<TeamHubMessagePage> | readonly TeamHubMessage[] | undefined
  >;
  readonly workItems?: readonly TeamHubWorkItem[];
  readonly runningTasks?: readonly TenantRunningTask[];
  readonly backgroundTasks?: readonly TeamHubRoomBackgroundTask[];
  readonly failedRooms?: readonly TenantFailedRoomRun[];
  readonly pendingDecisionWorkItemIds?: ReadonlySet<string>;
  readonly runningRoomIds?: readonly string[];
  readonly canCompose?: boolean;
  readonly roomArchived?: boolean;
  readonly isOffline?: boolean;
  /**
   * When true (used in Handoff Brief), include tenant-authorized delegated
   * work items across rooms instead of restricting to a single `roomId`.
   */
  readonly scopeMode?: "room" | "tenant_handoff";
  readonly defaultSideChatTitle?: string;
}

function resolveCachedMessageList(
  raw: InfiniteData<TeamHubMessagePage> | readonly TeamHubMessage[] | undefined,
): readonly TeamHubMessage[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  return flattenCachedMessagesChronological(
    raw as InfiniteData<TeamHubMessagePage>,
  );
}

/**
 * Pure, zero-network projection of authorized side-chats and delegated helper
 * tasks for `(accountId, tenantId, roomId)` into a structured verification
 * rollup. Never performs fetches or LLM calls.
 */
export function buildVerificationRollupProjection(
  input: BuildVerificationRollupInput,
): VerificationRollupProjection {
  const tenantId = input.tenantId.trim();
  const roomId = input.roomId.trim();
  const scopeKey = verificationRollupScopeKey({
    accountId: input.accountId,
    roomId,
    tenantId,
  });

  if (!tenantId || !roomId) {
    return {
      counts: { consensus: 0, divergence: 0, gap: 0, inProgress: 0, total: 0 },
      items: [],
      scopeKey,
      shouldRender: false,
    };
  }

  const scopeMode = input.scopeMode ?? "room";
  const isOffline = Boolean(input.isOffline);
  const canCompose = input.canCompose !== false;
  const roomArchived = Boolean(input.roomArchived);
  const runningRoomSet = new Set(input.runningRoomIds ?? []);
  const failedRoomMap = new Map<string, TenantFailedRoomRun>();
  for (const failed of input.failedRooms ?? []) {
    if (!failed?.room_id) continue;
    failedRoomMap.set(failed.room_id, failed);
    if (failed.status_room_id) failedRoomMap.set(failed.status_room_id, failed);
  }
  const runningTaskByWorkItemId = new Map<string, TenantRunningTask>();
  for (const task of input.runningTasks ?? []) {
    if (task?.work_item_id)
      runningTaskByWorkItemId.set(task.work_item_id, task);
  }
  const workItemById = new Map<string, TeamHubWorkItem>();
  for (const wi of input.workItems ?? []) {
    if (!wi?.id) continue;
    if (wi.tenant_id && wi.tenant_id !== tenantId) continue;
    workItemById.set(wi.id, wi);
  }

  const items: VerificationCheckItem[] = [];
  const representedWorkItemIds = new Set<string>();
  const defaultTitle = input.defaultSideChatTitle ?? "Side chat";

  // 1. Project authorized Side Chats belonging to this (tenantId, roomId).
  for (const sideChat of input.sideChats ?? []) {
    if (!sideChat?.id) continue;
    if (sideChat.tenant_id !== tenantId) continue;
    if (scopeMode === "room" && sideChat.side_chat_of_room_id !== roomId) {
      continue;
    }
    if (sideChat.side_chat_kind === "btw" || sideChat.ephemeral) continue;

    const cachedRaw = input.cachedMessagesByRoomId?.get(sideChat.id);
    const cachedMessages = resolveCachedMessageList(cachedRaw);
    const substantive = cachedMessages.filter(isSubstantiveMessage);
    const firstHuman = substantive.find((msg) => msg.author?.kind === "human");
    const latestAgent = [...substantive]
      .reverse()
      .find((msg) => msg.author?.kind === "agent");
    const latestCached = substantive.at(-1);
    const evidenceMsg = latestAgent ?? latestCached;

    const resolvedTitle = resolveSideChatDisplayTitle({
      cachedMessages:
        cachedRaw && !Array.isArray(cachedRaw)
          ? (cachedRaw as InfiniteData<TeamHubMessagePage>)
          : undefined,
      defaultTitle,
      latestMessageText: sideChat.latest_message?.raw_message,
      rawTitle: sideChat.title,
    }).title;

    const helperName =
      sanitizeVerificationText(resolvedTitle || defaultTitle, {
        firstLineOnly: true,
        maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
      }) || defaultTitle;

    const checkedScope =
      sanitizeVerificationText(
        firstHuman?.raw_message || sideChat.title || resolvedTitle,
        {
          firstLineOnly: true,
          maxCodePoints: MAX_SCOPE_CODE_POINTS,
        },
      ) || helperName;

    const boundWorkItem = sideChat.bound_work_item_id
      ? workItemById.get(sideChat.bound_work_item_id)
      : undefined;
    if (boundWorkItem) representedWorkItemIds.add(boundWorkItem.id);

    const rawConclusion =
      evidenceMsg?.raw_message ??
      sideChat.latest_message?.raw_message ??
      boundWorkItem?.wait_reason ??
      boundWorkItem?.description ??
      "";
    const conclusionSummary = sanitizeVerificationText(rawConclusion, {
      maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
    });

    const isRunning =
      sideChat.run_state === "running" || runningRoomSet.has(sideChat.id);
    const failedRun = failedRoomMap.get(sideChat.id);
    const hasPendingDecision = Boolean(
      boundWorkItem && input.pendingDecisionWorkItemIds?.has(boundWorkItem.id),
    );

    let status: VerificationStatus;
    if (isRunning) {
      status = "in_progress";
    } else if (
      failedRun ||
      (evidenceMsg && resolveStructuredMessageDivergence(evidenceMsg)) ||
      (boundWorkItem &&
        (boundWorkItem.resolution === "failed" ||
          boundWorkItem.task_execution?.status === "failed" ||
          boundWorkItem.task_execution?.status === "waiting_for_approval" ||
          hasPendingDecision))
    ) {
      status = "diverged";
    } else if (
      !conclusionSummary ||
      (boundWorkItem &&
        (boundWorkItem.state === "open" || boundWorkItem.state === "waiting"))
    ) {
      status = "gap";
    } else {
      status = "verified";
    }

    const evidenceMessageId =
      evidenceMsg?.id ??
      sideChat.latest_message?.id ??
      sideChat.forked_from_message_id;
    const followUpMessage =
      evidenceMsg ??
      (evidenceMessageId && conclusionSummary
        ? synthesizeFollowUpMessage({
            createdAt:
              sideChat.latest_message?.created_at ?? sideChat.updated_at,
            helperName,
            id: evidenceMessageId,
            roomId: sideChat.id,
            summary: conclusionSummary,
            tenantId,
          })
        : undefined);

    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(evidenceMessageId && followUpMessage),
      hasTargetRoom: Boolean(sideChat.id),
      isArchived: roomArchived || Boolean(sideChat.archived_at),
      isOffline,
    });

    const externalLink = boundWorkItem
      ? firstSafeExternalLink(boundWorkItem)
      : undefined;

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        ...(externalLink
          ? {
              externalLabel: externalLink.label,
              externalUrl: externalLink.url,
            }
          : {}),
        href: evidenceMessageId
          ? messageLink(roomChatPath(tenantId, sideChat.id), evidenceMessageId)
          : roomChatPath(tenantId, sideChat.id),
        message: followUpMessage,
        messageId: evidenceMessageId,
        roomId: sideChat.id,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `side-chat:${sideChat.id}`,
      sourceKind: "side_chat",
      sourceState: availability.sourceState,
      status,
      updatedAt:
        sideChat.latest_message?.created_at ??
        sideChat.updated_at ??
        sideChat.created_at,
    });
  }

  // 2. Project authorized delegated Work Items.
  for (const wi of input.workItems ?? []) {
    if (!wi?.id || representedWorkItemIds.has(wi.id)) continue;
    if (wi.tenant_id && wi.tenant_id !== tenantId) continue;
    if (
      scopeMode === "room" &&
      wi.origin_room_id !== roomId &&
      wi.work_room_id !== roomId
    ) {
      continue;
    }
    representedWorkItemIds.add(wi.id);

    const targetRoomId = wi.work_room_id || wi.origin_room_id || "";
    const runningTask = runningTaskByWorkItemId.get(wi.id);
    const hasPendingDecision = Boolean(
      input.pendingDecisionWorkItemIds?.has(wi.id),
    );
    const status = classifyWorkItemStatus(wi, runningTask, hasPendingDecision);

    const primaryAssignee = Array.isArray(wi.assignees)
      ? wi.assignees.find((a) => a?.actor?.display_name)?.actor
      : undefined;
    const helperName =
      sanitizeVerificationText(
        primaryAssignee?.display_name || wi.title || "Helper",
        {
          firstLineOnly: true,
          maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
        },
      ) || "Helper";
    const checkedScope =
      sanitizeVerificationText(wi.title || wi.goal_title || helperName, {
        firstLineOnly: true,
        maxCodePoints: MAX_SCOPE_CODE_POINTS,
      }) || helperName;

    const cachedTargetMessages = targetRoomId
      ? resolveCachedMessageList(
          input.cachedMessagesByRoomId?.get(targetRoomId),
        )
      : [];
    const latestTargetAgentMsg = [...cachedTargetMessages]
      .reverse()
      .find((msg) => isSubstantiveMessage(msg) && msg.author?.kind === "agent");

    const rawConclusion =
      latestTargetAgentMsg?.raw_message ||
      runningTask?.latest_summary ||
      wi.wait_reason ||
      wi.description ||
      "";
    const conclusionSummary = sanitizeVerificationText(rawConclusion, {
      maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
    });

    const evidenceMessageId =
      latestTargetAgentMsg?.id ?? wi.origin_message_id ?? undefined;
    const followUpMessage =
      latestTargetAgentMsg ??
      (targetRoomId && evidenceMessageId
        ? synthesizeFollowUpMessage({
            authorId: primaryAssignee?.id,
            createdAt: wi.updated_at || wi.created_at,
            helperName,
            id: evidenceMessageId,
            roomId: targetRoomId,
            summary: conclusionSummary || checkedScope,
            tenantId,
          })
        : undefined);

    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(evidenceMessageId && followUpMessage),
      hasTargetRoom: Boolean(targetRoomId),
      isArchived: roomArchived || Boolean(wi.archived_at),
      isOffline,
    });

    const externalLink = firstSafeExternalLink(wi);

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        ...(externalLink
          ? {
              externalLabel: externalLink.label,
              externalUrl: externalLink.url,
            }
          : {}),
        href: targetRoomId
          ? evidenceMessageId
            ? messageLink(
                roomChatPath(tenantId, targetRoomId),
                evidenceMessageId,
              )
            : roomChatPath(tenantId, targetRoomId)
          : undefined,
        message: followUpMessage,
        messageId: evidenceMessageId,
        roomId: targetRoomId,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `work-item:${wi.id}`,
      sourceKind: "delegated_task",
      sourceState: availability.sourceState,
      status,
      updatedAt: wi.updated_at || wi.created_at,
    });
  }

  // 3. Project standalone delegated running tasks not already represented by a work item.
  for (const task of input.runningTasks ?? []) {
    if (!task?.task_id) continue;
    if (task.work_item_id && representedWorkItemIds.has(task.work_item_id)) {
      continue;
    }
    if (scopeMode === "room" && task.origin_room_id !== roomId) continue;

    const targetRoomId = task.origin_room_id || "";
    const helperName =
      sanitizeVerificationText(task.title || "Helper task", {
        firstLineOnly: true,
        maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
      }) || "Helper task";
    const checkedScope =
      sanitizeVerificationText(task.title || helperName, {
        firstLineOnly: true,
        maxCodePoints: MAX_SCOPE_CODE_POINTS,
      }) || helperName;
    const conclusionSummary = sanitizeVerificationText(
      task.latest_summary || "",
      { maxCodePoints: MAX_CONCLUSION_CODE_POINTS },
    );
    const status: VerificationStatus =
      task.status === "waiting_for_approval" ? "diverged" : "in_progress";

    const cachedTargetMessages = targetRoomId
      ? resolveCachedMessageList(
          input.cachedMessagesByRoomId?.get(targetRoomId),
        )
      : [];
    const latestMsg = [...cachedTargetMessages]
      .reverse()
      .find(isSubstantiveMessage);

    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(latestMsg),
      hasTargetRoom: Boolean(targetRoomId),
      isArchived: roomArchived,
      isOffline,
    });

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        href: targetRoomId
          ? latestMsg
            ? messageLink(roomChatPath(tenantId, targetRoomId), latestMsg.id)
            : roomChatPath(tenantId, targetRoomId)
          : undefined,
        message: latestMsg,
        messageId: latestMsg?.id,
        roomId: targetRoomId,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `task:${task.task_id}`,
      sourceKind: "delegated_task",
      sourceState: availability.sourceState,
      status,
      updatedAt: task.started_at,
    });
  }

  // 4. Project room-level background tasks not already represented by work items.
  for (const bg of input.backgroundTasks ?? []) {
    if (!bg?.id || representedWorkItemIds.has(bg.id)) continue;
    const helperName =
      sanitizeVerificationText(bg.title || "Background task", {
        firstLineOnly: true,
        maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
      }) || "Background task";
    const checkedScope =
      sanitizeVerificationText(bg.title || helperName, {
        firstLineOnly: true,
        maxCodePoints: MAX_SCOPE_CODE_POINTS,
      }) || helperName;
    const conclusionSummary = sanitizeVerificationText(bg.requirement || "", {
      maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
    });
    const cachedMsgs = resolveCachedMessageList(
      input.cachedMessagesByRoomId?.get(roomId),
    );
    const latestMsg = [...cachedMsgs].reverse().find(isSubstantiveMessage);
    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(latestMsg),
      hasTargetRoom: Boolean(roomId),
      isArchived: roomArchived,
      isOffline,
    });

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        href: latestMsg
          ? messageLink(roomChatPath(tenantId, roomId), latestMsg.id)
          : roomChatPath(tenantId, roomId),
        message: latestMsg,
        messageId: latestMsg?.id,
        roomId,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `bg:${bg.id}`,
      sourceKind: "delegated_task",
      sourceState: availability.sourceState,
      status: "in_progress",
      updatedAt: bg.created_at,
    });
  }

  // Sort deterministically: diverged -> gap -> in_progress -> verified, then newest first.
  const statusRank: Record<VerificationStatus, number> = {
    diverged: 0,
    gap: 1,
    in_progress: 2,
    verified: 3,
  };
  items.sort((left, right) => {
    const rankDiff = statusRank[left.status] - statusRank[right.status];
    if (rankDiff !== 0) return rankDiff;
    return timestampMs(right.updatedAt) - timestampMs(left.updatedAt);
  });

  const counts: VerificationRollupCounts = {
    consensus: items.filter((item) => item.status === "verified").length,
    divergence: items.filter((item) => item.status === "diverged").length,
    gap: items.filter((item) => item.status === "gap").length,
    inProgress: items.filter((item) => item.status === "in_progress").length,
    total: items.length,
  };

  return {
    counts,
    items,
    scopeKey,
    shouldRender: items.length >= MIN_VERIFICATION_ROLLUP_ITEMS,
  };
}
