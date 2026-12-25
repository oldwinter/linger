import { useSyncExternalStore } from "react";

import { matchesMultiTokenQuery } from "@/features/search/command-palette-lingerx/pinyin-matcher";
import { snippetAround } from "@/features/search/search-text";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubMessageSearchHit,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

export const ARCHIVED_INLINE_SEARCH_DEBOUNCE_MS = 250;
export const ARCHIVED_INLINE_SEARCH_MIN_ASCII_LENGTH = 2;
export const ARCHIVED_INLINE_SEARCH_BACKEND_LIMIT = 20;

export interface LocalArchivedMatchResult {
  readonly matchedRoomIds: ReadonlySet<string>;
  readonly snippetByRoomId: ReadonlyMap<string, string>;
}

/** Resolves the visible label of an archived room row consistently with the sidebar. */
export function archivedRoomLabel(room: TeamHubRoomListItem): string {
  return room.kind === "direct" && room.direct_peer
    ? room.direct_peer.display_name
    : room.name;
}

/**
 * Single-pass O(n) local filtering across archived room title, peer handle,
 * description, and cached latest message summary using the shared bilingual +
 * pinyin-initials matcher (zero backtracking regexes).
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
    const plainLatest = rawLatest ? markdownPlainText(rawLatest) : "";
    const description = room.description ?? "";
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
            snippetAround(source, normalized, 44, 12),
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
 * leak into the Archived section.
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
    snippets.set(roomId, plain ? snippetAround(plain, normalized, 44, 12) : "");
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
