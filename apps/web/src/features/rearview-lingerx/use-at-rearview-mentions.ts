import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NavigateFunction } from "react-router";

import { createSourceJumpState } from "@/features/rooms/source-jump";
import { roomChatPath } from "@/features/rooms/room-routes";
import type { RoomDraftScope } from "@/features/rooms/room-drafts";
import { replaceComposerToken } from "@/features/rooms/chat/message-composer-references";
import type { MessageMentionQuery } from "@/features/rooms/chat/message-mentions";

import {
  formatPublicRearviewPromptBlock,
  getRearviewClient,
  parseRearviewMentionQuery,
  toPublicRearviewEntry,
  type RearviewClient,
  type RearviewEntry,
} from "./rearview-client";
import {
  consumeStagedRearviewEntry,
  subscribeStagedRearviewEntry,
} from "./rearview-handoff";

const EMPTY_ENTRIES: readonly RearviewEntry[] = [];
const MAX_ATTACHED_ENTRIES = 5;
const MENTION_PICKER_LIMIT = 10;
const MENTION_SEARCH_DEBOUNCE_MS = 120;

export interface RearviewMentionDraftBridge {
  readonly bodyRef: { readonly current: string };
  readonly pendingCaretRef: { current: number | null };
  readonly updateBody: (nextBody: string) => void;
}

export interface AtRearviewMenuState {
  readonly activeIndex: number;
  readonly desktopAvailable: boolean;
  readonly entries: readonly RearviewEntry[];
  readonly hasContent: boolean;
  readonly isLoading: boolean;
  readonly listId: string;
  readonly offset: number;
  readonly onSelectionChange: (index: number) => void;
  readonly query: string;
  readonly registerNavigate: (navigate: NavigateFunction | null) => void;
  readonly selectEntry: (entry: RearviewEntry) => void;
}

export interface UseAtRearviewMentionsInput {
  readonly client?: RearviewClient | null;
  readonly closePicker: () => void;
  readonly draft: RearviewMentionDraftBridge;
  readonly historyScope?: RoomDraftScope;
  readonly mentionQuery: MessageMentionQuery | null;
  readonly open: boolean;
  readonly tab: string;
}

/**
 * Local-only `@\u8db3\u8ff9` / `@\u5012\u540e\u955c` / `@rearview` / `@rv_*` composer mention
 * hook. Reads strictly from Desktop IPC (100% offline / Airgap safe, zero cloud
 * calls). Attached chips carry ONLY the 4 public columns into sent messages,
 * while local jump-back uses `entry.x.roomId` + `createSourceJumpState()`.
 */
export function useAtRearviewMentions({
  client: clientOverride,
  closePicker,
  draft,
  historyScope,
  mentionQuery,
  open,
  tab,
}: UseAtRearviewMentionsInput) {
  const client =
    clientOverride !== undefined ? clientOverride : getRearviewClient();
  const desktopAvailable = client !== null;
  const navigateRef = useRef<NavigateFunction | null>(null);
  const [fetchState, setFetchState] = useState<{
    readonly key: string;
    readonly entries: readonly RearviewEntry[];
  }>({ key: "", entries: EMPTY_ENTRIES });
  const [attachedEntries, setAttachedEntries] = useState<
    readonly RearviewEntry[]
  >(() => {
    const initial = consumeStagedRearviewEntry();
    return initial ? [initial] : EMPTY_ENTRIES;
  });

  // Subscribe to "Inspect in chat" handoffs initiated from Settings.
  useEffect(() => {
    return subscribeStagedRearviewEntry(() => {
      const staged = consumeStagedRearviewEntry();
      if (!staged) return;
      setAttachedEntries((current) => {
        if (current.some((item) => item.i === staged.i)) return current;
        return [...current.slice(-(MAX_ATTACHED_ENTRIES - 1)), staged];
      });
    });
  }, []);

  const parsedQuery = useMemo(
    () =>
      open && tab === "all" && mentionQuery
        ? parseRearviewMentionQuery(mentionQuery.query)
        : { matched: false, searchText: "" },
    [mentionQuery, open, tab],
  );

  const [debouncedSearchText, setDebouncedSearchText] = useState("");
  useEffect(() => {
    if (!parsedQuery.matched || !parsedQuery.searchText) return;
    const nextSearch = parsedQuery.searchText;
    const timer = window.setTimeout(() => {
      setDebouncedSearchText(nextSearch);
    }, MENTION_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [parsedQuery.matched, parsedQuery.searchText]);

  const awaitingDebounce = Boolean(
    parsedQuery.matched &&
    parsedQuery.searchText &&
    debouncedSearchText !== parsedQuery.searchText,
  );
  const effectiveSearch = parsedQuery.searchText ? debouncedSearchText : "";
  const effectiveFilter = parsedQuery.filterMark ?? "all";
  const fetchKey =
    parsedQuery.matched && client && !awaitingDebounce
      ? `${effectiveFilter}:${effectiveSearch}`
      : "";

  // Fetch local entries strictly via Desktop IPC using real filter/query/limit
  // so older IDs (`@rv_*`) and older issues (`@rearview !`) remain reachable.
  useEffect(() => {
    if (!fetchKey || !client) {
      return;
    }
    let cancelled = false;
    const isUnfilteredOverview =
      effectiveFilter === "all" && effectiveSearch === "";
    const loadPromise = isUnfilteredOverview
      ? Promise.all([
          client.entries({ filter: "issues", limit: 5, offset: 0 }),
          client.entries({
            filter: "all",
            limit: MENTION_PICKER_LIMIT,
            offset: 0,
          }),
        ]).then(([issueRows, recentRows]) => {
          const merged: RearviewEntry[] = [];
          const seen = new Set<string>();
          for (const row of [
            ...(Array.isArray(issueRows) ? issueRows : EMPTY_ENTRIES),
            ...(Array.isArray(recentRows) ? recentRows : EMPTY_ENTRIES),
          ]) {
            if (seen.has(row.i)) continue;
            seen.add(row.i);
            merged.push(row);
            if (merged.length >= MENTION_PICKER_LIMIT) break;
          }
          return merged;
        })
      : client
          .entries({
            filter: effectiveFilter,
            ...(effectiveSearch ? { query: effectiveSearch } : {}),
            offset: 0,
            limit: MENTION_PICKER_LIMIT,
          })
          .then((rows) => (Array.isArray(rows) ? rows : EMPTY_ENTRIES));

    void loadPromise
      .then((rows) => {
        if (!cancelled) {
          setFetchState({ key: fetchKey, entries: rows });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchState({ key: fetchKey, entries: EMPTY_ENTRIES });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, effectiveFilter, effectiveSearch, fetchKey]);

  const isLoading =
    awaitingDebounce || Boolean(fetchKey && fetchState.key !== fetchKey);
  const visibleEntries =
    parsedQuery.matched && desktopAvailable && fetchKey
      ? fetchState.entries
      : EMPTY_ENTRIES;

  const hasContent = parsedQuery.matched;
  const selectableCount = desktopAvailable ? visibleEntries.length : 0;

  const registerNavigate = useCallback((navigate: NavigateFunction | null) => {
    navigateRef.current = navigate;
  }, []);

  const selectEntry = useCallback(
    (entry: RearviewEntry) => {
      if (mentionQuery) {
        const next = replaceComposerToken(
          draft.bodyRef.current,
          mentionQuery,
          "",
        );
        const cleanedBody = next.body.replace(/\s{2,}/g, " ").trimStart();
        draft.pendingCaretRef.current = Math.min(
          next.cursor,
          cleanedBody.length,
        );
        draft.updateBody(cleanedBody);
      }
      setAttachedEntries((current) => {
        if (current.some((item) => item.i === entry.i)) return current;
        return [...current.slice(-(MAX_ATTACHED_ENTRIES - 1)), entry];
      });
      closePicker();
    },
    [closePicker, draft, mentionQuery],
  );

  const removeAttachedEntry = useCallback((id: string) => {
    setAttachedEntries((current) => current.filter((item) => item.i !== id));
  }, []);

  const clearAttachedEntries = useCallback(() => {
    setAttachedEntries(EMPTY_ENTRIES);
  }, []);

  const jumpToSourceRoomHandler = useCallback(
    (entry: RearviewEntry) => {
      const roomId = entry.x?.roomId;
      const tenantId = historyScope?.tenantId;
      const navigate = navigateRef.current;
      if (!roomId || !tenantId || !navigate) return;
      void navigate(roomChatPath(tenantId, roomId), {
        state: createSourceJumpState(),
      });
    },
    [historyScope?.tenantId],
  );
  const jumpToSourceRoom = historyScope?.tenantId
    ? jumpToSourceRoomHandler
    : undefined;

  /**
   * Composes the outgoing message body with strictly the 4 public columns of
   * any attached Rearview entries. Private `x` metadata is stripped first.
   */
  const appendPublicTrailToBody = useCallback(
    (body: string): string => {
      if (attachedEntries.length === 0) return body;
      const publicBlock = formatPublicRearviewPromptBlock(
        attachedEntries.map(toPublicRearviewEntry),
      );
      if (!publicBlock) return body;
      const trimmed = body.trim();
      return trimmed ? `${trimmed}\n\n${publicBlock}` : publicBlock;
    },
    [attachedEntries],
  );

  return {
    appendPublicTrailToBody,
    attachedEntries,
    clearAttachedEntries,
    desktopAvailable,
    hasContent,
    isLoading,
    jumpToSourceRoom,
    registerNavigate,
    removeAttachedEntry,
    selectEntry,
    selectableCount,
    visibleEntries,
  };
}
