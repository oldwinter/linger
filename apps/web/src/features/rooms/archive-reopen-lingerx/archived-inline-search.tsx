import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { meetsBackendQueryLength } from "@/features/search/command-palette-lingerx/pinyin-matcher";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { archiveReopenMessages as m } from "./archive-reopen-lingerx.messages";
import {
  ARCHIVED_INLINE_SEARCH_BACKEND_LIMIT,
  ARCHIVED_INLINE_SEARCH_DEBOUNCE_MS,
  ARCHIVED_INLINE_SEARCH_MIN_ASCII_LENGTH,
  filterArchivedRoomsLocally,
  intersectArchivedMessageHits,
  useBrowserOffline,
} from "./archived-inline-search-model";

let archivedSearchDebounceMsForTest: number | null = null;

export function setArchivedSearchDebounceMsForTest(ms: number | null) {
  archivedSearchDebounceMsForTest = ms;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    archivedSearchDebounceMsForTest = null;
  });
}

export interface ArchivedInlineSearchState {
  readonly backendError: boolean;
  readonly filteredRooms: readonly TeamHubRoomListItem[];
  readonly isOffline: boolean;
  readonly query: string;
  readonly searching: boolean;
  readonly snippetByRoomId: ReadonlyMap<string, string>;
}

const EMPTY_SNIPPETS: ReadonlyMap<string, string> = new Map();

interface BackendSearchResultState {
  readonly query: string;
  readonly snippets: ReadonlyMap<string, string>;
  readonly status: "done" | "error" | "idle" | "searching";
  readonly tenantId: string;
}

const EMPTY_BACKEND_STATE: BackendSearchResultState = {
  query: "",
  snippets: EMPTY_SNIPPETS,
  status: "idle",
  tenantId: "",
};

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

export function useArchivedInlineSearch({
  enabled,
  query,
  rooms,
  tenantId,
}: {
  readonly enabled: boolean;
  readonly query: string;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}): ArchivedInlineSearchState {
  const runtime = useOptionalTeamHubRuntime();
  const client = runtime?.client;
  const isOffline = useBrowserOffline();
  const trimmedQuery = query.trim();

  const archivedRoomIds = useMemo(
    () => new Set(rooms.map((room) => room.id)),
    [rooms],
  );
  const archivedRoomIdsRef = useRef(archivedRoomIds);
  useEffect(() => {
    archivedRoomIdsRef.current = archivedRoomIds;
  }, [archivedRoomIds]);

  const localResult = useMemo(
    () => filterArchivedRoomsLocally(rooms, trimmedQuery),
    [rooms, trimmedQuery],
  );

  const canQueryBackend =
    enabled &&
    !isOffline &&
    Boolean(tenantId) &&
    typeof client?.api?.GET === "function" &&
    meetsBackendQueryLength(
      trimmedQuery,
      ARCHIVED_INLINE_SEARCH_MIN_ASCII_LENGTH,
    );

  const [backendState, setBackendState] =
    useState<BackendSearchResultState>(EMPTY_BACKEND_STATE);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;

    if (!canQueryBackend || !client) {
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setBackendState({
          query: trimmedQuery,
          snippets: EMPTY_SNIPPETS,
          status: "searching",
          tenantId,
        });
        void teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/messages/search", {
            params: {
              path: { tenantId },
              query: {
                limit: ARCHIVED_INLINE_SEARCH_BACKEND_LIMIT,
                q: trimmedQuery,
              },
            },
            signal: controller.signal,
          }),
        )
          .then((response) => {
            if (controller.signal.aborted || seq !== requestSeqRef.current) {
              return;
            }
            const intersected = intersectArchivedMessageHits(
              response?.items,
              archivedRoomIdsRef.current,
              trimmedQuery,
            );
            setBackendState({
              query: trimmedQuery,
              snippets: intersected,
              status: "done",
              tenantId,
            });
          })
          .catch((error: unknown) => {
            if (
              controller.signal.aborted ||
              seq !== requestSeqRef.current ||
              isAbortError(error)
            ) {
              return;
            }
            setBackendState({
              query: trimmedQuery,
              snippets: EMPTY_SNIPPETS,
              status: "error",
              tenantId,
            });
          });
      },
      import.meta.env.MODE === "test" &&
        archivedSearchDebounceMsForTest !== null
        ? archivedSearchDebounceMsForTest
        : ARCHIVED_INLINE_SEARCH_DEBOUNCE_MS,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canQueryBackend, client, tenantId, trimmedQuery]);

  const activeBackendState =
    canQueryBackend &&
    backendState.tenantId === tenantId &&
    backendState.query === trimmedQuery
      ? backendState
      : EMPTY_BACKEND_STATE;
  const activeBackendSnippets = activeBackendState.snippets;
  const backendError = activeBackendState.status === "error";
  const searching = activeBackendState.status === "searching";

  const { filteredRooms, snippetByRoomId } = useMemo(() => {
    if (!trimmedQuery) {
      return { filteredRooms: rooms, snippetByRoomId: EMPTY_SNIPPETS };
    }
    const mergedSnippets = new Map<string, string>();
    const nextRooms: TeamHubRoomListItem[] = [];
    for (const room of rooms) {
      const localHit = localResult.matchedRoomIds.has(room.id);
      const backendHit = activeBackendSnippets.has(room.id);
      if (!localHit && !backendHit) continue;
      nextRooms.push(room);
      const backendSnippet = activeBackendSnippets.get(room.id);
      const localSnippet = localResult.snippetByRoomId.get(room.id);
      if (backendSnippet) {
        mergedSnippets.set(room.id, backendSnippet);
      } else if (localSnippet) {
        mergedSnippets.set(room.id, localSnippet);
      }
    }
    return { filteredRooms: nextRooms, snippetByRoomId: mergedSnippets };
  }, [activeBackendSnippets, localResult, rooms, trimmedQuery]);

  return {
    backendError,
    filteredRooms,
    isOffline,
    query: trimmedQuery,
    searching,
    snippetByRoomId,
  };
}

export function ArchivedInlineSearchBar({
  backendError,
  inputRef,
  isOffline,
  onChange,
  onClear,
  query,
  searching,
}: {
  readonly backendError: boolean;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly isOffline: boolean;
  readonly onChange: (value: string) => void;
  readonly onClear: () => void;
  readonly query: string;
  readonly searching: boolean;
}) {
  const t = useT();
  const trimmed = query.trim();
  const meetsRemoteThreshold = meetsBackendQueryLength(
    trimmed,
    ARCHIVED_INLINE_SEARCH_MIN_ASCII_LENGTH,
  );
  const showOfflineNotice = isOffline && meetsRemoteThreshold;
  const showErrorNotice = !isOffline && backendError && meetsRemoteThreshold;

  return (
    <div
      className="px-1.5 pt-1 pb-0.5"
      data-testid="archived-inline-search-container"
    >
      <div className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-lg border border-border/70 bg-(--app-field-surface) px-2 text-xs text-foreground transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/40">
        <span
          aria-hidden="true"
          className="inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
        >
          {searching ? (
            <Spinner size={12} />
          ) : (
            <Icon icon={Search01Icon} size={12} />
          )}
        </span>
        <input
          aria-label={t(m.archivedSearchAria)}
          className="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
          data-testid="archived-inline-search-input"
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query.length > 0) {
              event.preventDefault();
              event.stopPropagation();
              onClear();
            }
          }}
          placeholder={t(m.archivedSearchPlaceholder)}
          ref={inputRef}
          type="text"
          value={query}
        />
        {query.length > 0 ? (
          <button
            aria-label={t(m.archivedSearchClear)}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="archived-inline-search-clear"
            onClick={() => {
              onClear();
              inputRef?.current?.focus();
            }}
            title={t(m.archivedSearchClear)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={11} />
          </button>
        ) : null}
      </div>
      {showOfflineNotice ? (
        <p
          className="mt-1 px-1 text-[11px] leading-4 text-muted-foreground"
          data-testid="archived-inline-search-notice"
          role="status"
        >
          {t(m.archivedSearchOfflineNotice)}
        </p>
      ) : showErrorNotice ? (
        <p
          className="mt-1 px-1 text-[11px] leading-4 text-muted-foreground"
          data-testid="archived-inline-search-notice"
          role="status"
        >
          {t(m.archivedSearchErrorNotice)}
        </p>
      ) : null}
    </div>
  );
}
