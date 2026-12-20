import type { InfiniteData } from "@tanstack/react-query";

import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";

import {
  SIDE_CHAT_FORKED_CARD_TITLE,
  sanitizeSideChatText,
  truncateCodePoints,
} from "./side-chat-title-model";

export type SideChatRecapPreviewMode = "auto" | "custom" | "empty";

export type SideChatRecapPreviewSourceKind =
  | "agent_reply"
  | "recent_turns"
  | "latest_message"
  | "none";

export interface SideChatRecapPreview {
  readonly mode: SideChatRecapPreviewMode;
  readonly prefillDraft: string;
  readonly previewText: string;
  readonly sourceKind: SideChatRecapPreviewSourceKind;
}

const MAX_RECAP_SCAN_CHARS = 4096;
const MAX_PREVIEW_CODE_POINTS = 260;
const MAX_PREFILL_CODE_POINTS = 600;
const MAX_TURN_SNIPPET_CODE_POINTS = 180;
const MAX_RECENT_TURNS = 3;
const MAX_SENTENCES = 3;

function isSentenceBoundary(ch: string, nextCh: string | undefined): boolean {
  if (ch === "\u3002" || ch === "\uff01" || ch === "\uff1f") return true;
  if (ch === "." || ch === "!" || ch === "?") {
    return (
      nextCh === undefined ||
      nextCh === " " ||
      nextCh === "\n" ||
      nextCh === "\t"
    );
  }
  return false;
}

/**
 * Single-pass O(n) sentence boundary extractor (1-3 sentences) so auto recap
 * previews remain crisp without splitting UTF-16 surrogate pairs.
 */
function extractConciseSentences(text: string, maxSentences: number): string {
  if (!text) return "";
  let sentences = 0;
  let endIndex = text.length;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\n") {
      sentences += 1;
      if (sentences >= maxSentences) {
        endIndex = i;
        break;
      }
      continue;
    }
    if (isSentenceBoundary(ch, text[i + 1])) {
      sentences += 1;
      if (sentences >= maxSentences) {
        endIndex = i + 1;
        break;
      }
    }
  }
  return text.slice(0, endIndex).trim();
}

function isSubstantiveConversationMessage(message: TeamHubMessage): boolean {
  if (message.message_kind && message.message_kind !== "conversation") {
    return false;
  }
  if (message.card_title === SIDE_CHAT_FORKED_CARD_TITLE) {
    return false;
  }
  const raw =
    typeof message.raw_message === "string" ? message.raw_message : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed !== SIDE_CHAT_FORKED_CARD_TITLE;
}

function cleanRecapBody(raw: unknown, redactedPlaceholder: string): string {
  return sanitizeSideChatText(raw, {
    collapseUrls: false,
    firstLineOnly: false,
    maxScanChars: MAX_RECAP_SCAN_CHARS,
    redactedPlaceholder,
    stripLeadingMentions: false,
  });
}

function resolveAuthorLabel(message: TeamHubMessage): string {
  const displayName =
    typeof message.author?.display_name === "string"
      ? message.author.display_name.trim()
      : "";
  if (displayName) return truncateCodePoints(displayName, 32);
  return message.author?.kind === "agent" ? "Agent" : "User";
}

function buildAutoPreview({
  cachedMessages,
  latestMessage,
  redactedPlaceholder,
}: {
  readonly cachedMessages?: readonly TeamHubMessage[];
  readonly latestMessage?: TeamHubSideChatSummary["latest_message"] | null;
  readonly redactedPlaceholder: string;
}): {
  readonly prefillDraft: string;
  readonly previewText: string;
  readonly sourceKind: SideChatRecapPreviewSourceKind;
} {
  const substantive = (cachedMessages ?? []).filter(
    isSubstantiveConversationMessage,
  );

  // Mirror apps/teamhub/internal/collaboration/side_chats.go:331-381:
  // 1. Prefer the latest substantive Agent reply.
  for (let i = substantive.length - 1; i >= 0; i -= 1) {
    const candidate = substantive[i]!;
    if (candidate.author?.kind !== "agent") continue;
    const cleaned = cleanRecapBody(candidate.raw_message, redactedPlaceholder);
    if (!cleaned) continue;
    const concise = extractConciseSentences(cleaned, MAX_SENTENCES);
    return {
      prefillDraft: truncateCodePoints(cleaned, MAX_PREFILL_CODE_POINTS),
      previewText: truncateCodePoints(concise, MAX_PREVIEW_CODE_POINTS),
      sourceKind: "agent_reply",
    };
  }

  // 2. Otherwise synthesize the most recent 3 substantive turns in chronological order.
  if (substantive.length > 0) {
    const recent = substantive.slice(-MAX_RECENT_TURNS);
    const lines: string[] = [];
    for (const turn of recent) {
      const cleaned = cleanRecapBody(turn.raw_message, redactedPlaceholder);
      if (!cleaned) continue;
      const singleLine = cleaned.replaceAll("\n", " ");
      lines.push(
        `- ${resolveAuthorLabel(turn)}: ${truncateCodePoints(singleLine, MAX_TURN_SNIPPET_CODE_POINTS)}`,
      );
    }
    if (lines.length > 0) {
      const joined = lines.join("\n");
      return {
        prefillDraft: truncateCodePoints(joined, MAX_PREFILL_CODE_POINTS),
        previewText: truncateCodePoints(joined, MAX_PREVIEW_CODE_POINTS),
        sourceKind: "recent_turns",
      };
    }
  }

  // 3. Fallback to SideChatSummary.latest_message when message history is not cached.
  const latestRaw =
    typeof latestMessage?.raw_message === "string"
      ? latestMessage.raw_message
      : "";
  if (latestRaw.trim() && latestRaw.trim() !== SIDE_CHAT_FORKED_CARD_TITLE) {
    const cleaned = cleanRecapBody(latestRaw, redactedPlaceholder);
    if (cleaned) {
      const concise = extractConciseSentences(cleaned, MAX_SENTENCES);
      return {
        prefillDraft: truncateCodePoints(cleaned, MAX_PREFILL_CODE_POINTS),
        previewText: truncateCodePoints(concise, MAX_PREVIEW_CODE_POINTS),
        sourceKind: "latest_message",
      };
    }
  }

  return {
    prefillDraft: "",
    previewText: "",
    sourceKind: "none",
  };
}

export function flattenCachedMessagesChronological(
  cachedMessages: InfiniteData<TeamHubMessagePage> | undefined,
): TeamHubMessage[] {
  const pages = cachedMessages?.pages;
  if (!Array.isArray(pages) || pages.length === 0) return [];
  const out: TeamHubMessage[] = [];
  for (let p = pages.length - 1; p >= 0; p -= 1) {
    const items = pages[p]?.items;
    if (!Array.isArray(items)) continue;
    for (const msg of items) {
      if (msg && typeof msg === "object") out.push(msg);
    }
  }
  return out;
}

/**
 * Pure O(n) WYSIWYG preview model for the Recap-to-main dialog.
 * Mirrors backend `buildSideChatRecapBody` without triggering any network calls.
 */
export function buildSideChatRecapPreview({
  cachedMessages,
  draftSummary,
  latestMessage,
  redactedPlaceholder = "[hidden]",
}: {
  readonly cachedMessages?: readonly TeamHubMessage[];
  readonly latestMessage?: TeamHubSideChatSummary["latest_message"] | null;
  readonly draftSummary: string;
  readonly redactedPlaceholder?: string;
}): SideChatRecapPreview {
  const auto = buildAutoPreview({
    cachedMessages,
    latestMessage,
    redactedPlaceholder,
  });

  if (typeof draftSummary === "string" && draftSummary.trim().length > 0) {
    const cleanedCustom = cleanRecapBody(draftSummary, redactedPlaceholder);
    return {
      mode: "custom",
      prefillDraft: auto.prefillDraft,
      previewText: cleanedCustom
        ? truncateCodePoints(cleanedCustom, MAX_PREVIEW_CODE_POINTS)
        : redactedPlaceholder,
      sourceKind: auto.sourceKind,
    };
  }

  if (!auto.previewText) {
    return {
      mode: "empty",
      prefillDraft: "",
      previewText: "",
      sourceKind: "none",
    };
  }

  return {
    mode: "auto",
    prefillDraft: auto.prefillDraft,
    previewText: auto.previewText,
    sourceKind: auto.sourceKind,
  };
}
