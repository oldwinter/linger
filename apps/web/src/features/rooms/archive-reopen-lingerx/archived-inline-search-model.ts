import { useSyncExternalStore } from "react";

import { matchesMultiTokenQuery } from "@/features/search/command-palette-lingerx/pinyin-matcher";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubMessageSearchHit,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { redactGluedSecretsLinear } from "../verification-rollup-lingerx/verification-rollup-sanitizer";

export const ARCHIVED_INLINE_SEARCH_DEBOUNCE_MS = 250;
export const ARCHIVED_INLINE_SEARCH_MIN_ASCII_LENGTH = 2;
export const ARCHIVED_INLINE_SEARCH_BACKEND_LIMIT = 20;

export interface LocalArchivedMatchResult {
  readonly matchedRoomIds: ReadonlySet<string>;
  readonly snippetByRoomId: ReadonlyMap<string, string>;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slices a UTF-16 string without ever splitting a non-BMP surrogate pair at
 * either `start` or `end`, preventing lone surrogates (`\uD800`-`\uDFFF`) or
 * replacement characters (`\uFFFD`).
 */
export function sliceSurrogateSafe(
  text: string,
  rawStart: number,
  rawEnd: number,
): string {
  const len = text.length;
  let start = Math.max(0, Math.min(rawStart, len));
  let end = Math.max(start, Math.min(rawEnd, len));

  if (start > 0 && start < len && isLowSurrogate(text.charCodeAt(start))) {
    start = isHighSurrogate(text.charCodeAt(start - 1)) ? start - 1 : start + 1;
  }
  if (end < start) {
    end = start;
  }
  if (end > start && end < len && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
}

/**
 * Produces a credential-redacted, UTF-16 surrogate-safe single-line snippet
 * around the first match of `query`.
 */
export function safeSnippetAround(
  rawText: string,
  query: string,
  radius = 44,
  before = 12,
): string {
  const redacted = redactGluedSecretsLinear(rawText);
  const flat = redacted.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  if (!query) {
    return sliceSurrogateSafe(flat, 0, radius * 2);
  }
  const index = flat.toLocaleLowerCase().indexOf(query);
  if (index < 0) {
    return sliceSurrogateSafe(flat, 0, radius * 2);
  }
  let start = Math.max(0, index - before);
  let end = Math.min(flat.length, index + query.length + radius);

  if (
    start > 0 &&
    start < flat.length &&
    isLowSurrogate(flat.charCodeAt(start))
  ) {
    start = isHighSurrogate(flat.charCodeAt(start - 1)) ? start - 1 : start + 1;
  }
  if (end < start) {
    end = start;
  }
  if (
    end > start &&
    end < flat.length &&
    isHighSurrogate(flat.charCodeAt(end - 1))
  ) {
    end -= 1;
  }
  const body = flat.slice(start, end);
  return `${start > 0 ? "…" : ""}${body}${end < flat.length ? "…" : ""}`;
}

/** Resolves the visible label of an archived room row consistently with the sidebar. */
export function archivedRoomLabel(room: TeamHubRoomListItem): string {
  return room.kind === "direct" && room.direct_peer
    ? room.direct_peer.display_name
    : room.name;
}

/**
 * Single-pass O(n) local filtering across archived room title, description,
 * and cached latest message summary using the shared bilingual + pinyin-initials
 * matcher (zero backtracking regexes) with O(n) credential redaction.
 */
export function filterArchivedRoomsLocally(
  rooms: readonly TeamHubRoomListItem[],
  rawQuery: string,
): LocalArchivedMatchResult {
  const trimmed = rawQuery.trim();
  const matchedRoomIds = new Set<string>();
  const snippetByRoomId = new Map<string, string>();
  if (!trimmed) {
    for (const room of rooms) {
      matchedRoomIds.add(room.id);
    }
    return { matchedRoomIds, snippetByRoomId };
  }

  const normalized = trimmed.toLocaleLowerCase();
  for (const room of rooms) {
    const label = archivedRoomLabel(room);
    const titleMatched = matchesMultiTokenQuery(trimmed, [
      label,
      room.name,
      room.direct_peer?.display_name,
    ]);
    const rawLatest = room.latest_message?.raw_message ?? "";
    const plainLatest = rawLatest
      ? redactGluedSecretsLinear(markdownPlainText(rawLatest))
      : "";
    const description = room.description
      ? redactGluedSecretsLinear(room.description)
      : "";
    const summaryMatched =
      !titleMatched &&
      matchesMultiTokenQuery(trimmed, [description, plainLatest]);

    if (titleMatched || summaryMatched) {
      matchedRoomIds.add(room.id);
      if (summaryMatched) {
        const source =
          plainLatest && matchesMultiTokenQuery(trimmed, [plainLatest])
            ? plainLatest
            : description;
        if (source) {
          snippetByRoomId.set(
            room.id,
            safeSnippetAround(source, normalized, 44, 12),
          );
        }
      }
    }
  }

  return { matchedRoomIds, snippetByRoomId };
}

/**
 * HARD FILTER RULE: strictly intersects backend message search hits against
 * the current archived room ID set so active unarchived conversations can NEVER
 * leak into the Archived section, and redacts credentials in single-pass O(n).
 */
export function intersectArchivedMessageHits(
  hits: readonly TeamHubMessageSearchHit[] | null | undefined,
  archivedRoomIds: ReadonlySet<string>,
  rawQuery: string,
): ReadonlyMap<string, string> {
  const snippets = new Map<string, string>();
  if (!Array.isArray(hits) || archivedRoomIds.size === 0) {
    return snippets;
  }
  const normalized = rawQuery.trim().toLocaleLowerCase();
  for (const hit of hits) {
    const roomId = hit?.room?.id;
    if (!roomId || !archivedRoomIds.has(roomId) || snippets.has(roomId)) {
      continue;
    }
    const rawText = hit.message?.raw_message ?? "";
    const plain = rawText ? markdownPlainText(rawText) : "";
    snippets.set(
      roomId,
      plain ? safeSnippetAround(plain, normalized, 44, 12) : "",
    );
  }
  return snippets;
}

function subscribeBrowserOnline(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

function getBrowserOfflineSnapshot(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/** Reactive browser offline status backed by `online`/`offline` window events. */
export function useBrowserOffline(): boolean {
  return useSyncExternalStore(
    subscribeBrowserOnline,
    getBrowserOfflineSnapshot,
    () => false,
  );
}
