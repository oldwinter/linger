// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  type InfiniteData,
  type QueryClient,
  QueryObserver,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { registerTeamHubCacheCleaner } from "@/features/rooms/teamhub-cache-cleanup";
import { artifactPreviewCache } from "@/features/rooms/files/artifact-preview-cache";
import { loadArtifactPreview } from "@/features/rooms/files/artifact-preview-loader";
import { teamHubDocumentsQueryKey } from "@/features/teamhub/document-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import {
  subscribeTeamHubSignOut,
  teamHubAuthenticationSignals,
} from "@/features/teamhub/teamhub-authentication";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocumentVersion,
  TeamHubLibraryGalleryClearResult,
  TeamHubLibraryGalleryItem,
  TeamHubLibraryGalleryOriginFilter,
  TeamHubLibraryGalleryPage,
  TeamHubLibraryGalleryRestoreAllResult,
  TeamHubLibraryGalleryRestoreResult,
} from "@/features/teamhub/teamhub-types";

export const GALLERY_PAGE_SIZE = 30;

export interface GalleryFilters {
  readonly hiddenOnly?: boolean;
  readonly origin: TeamHubLibraryGalleryOriginFilter;
  readonly roomId: string;
  readonly query: string;
}

/** Root query key for one Tenant's Library Image Gallery (nested under documents for SSE). */
export function libraryGalleryTenantQueryKey(
  tenantId: string,
  authScopeKey?: string,
) {
  return authScopeKey !== undefined
    ? ([
        ...teamHubDocumentsQueryKey,
        "gallery",
        tenantId,
        authScopeKey,
      ] as const)
    : ([...teamHubDocumentsQueryKey, "gallery", tenantId] as const);
}

export function libraryGalleryQueryKey(
  tenantId: string,
  filters: GalleryFilters,
  authScopeKey?: string,
) {
  return [
    ...libraryGalleryTenantQueryKey(tenantId, authScopeKey),
    filters.hiddenOnly ? "hidden" : "visible",
    filters.origin,
    filters.roomId,
    filters.query,
  ] as const;
}

/** Builds a `TeamHubDocumentVersion` from a gallery item for single-request authenticated `/content` loads. */
export function galleryItemToKnownVersion(
  item: TeamHubLibraryGalleryItem,
): TeamHubDocumentVersion {
  return {
    created_at: item.created_at,
    created_by: item.author,
    document_id: item.document_id,
    filename: item.filename,
    id: item.document_version_id,
    media_type: item.media_type,
    representation_format: "binary",
    sha256: item.sha256,
    size_bytes: item.size_bytes,
    source:
      item.origin === "generated" ? "agent_publication" : "ordinary_upload",
    version_number: 1,
  };
}

type GalleryData = InfiniteData<TeamHubLibraryGalleryPage>;

function validGalleryItems(
  items:
    | readonly (TeamHubLibraryGalleryItem | null | undefined)[]
    | null
    | undefined,
): TeamHubLibraryGalleryItem[] {
  return Array.isArray(items)
    ? items.filter(
        (item): item is TeamHubLibraryGalleryItem =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof item.document_version_id === "string" &&
          item.document_version_id.length > 0,
      )
    : [];
}

function validGalleryRooms(
  rooms:
    | readonly (TeamHubLibraryGalleryPage["rooms"][number] | null | undefined)[]
    | null
    | undefined,
): TeamHubLibraryGalleryPage["rooms"] {
  return Array.isArray(rooms)
    ? rooms.filter(
        (room): room is TeamHubLibraryGalleryPage["rooms"][number] =>
          Boolean(room) &&
          typeof room === "object" &&
          typeof room.id === "string" &&
          room.id.length > 0,
      )
    : [];
}

function clampTotalCountToLoaded(data: GalleryData): GalleryData {
  const rawPages = Array.isArray(data?.pages) ? data.pages : [];
  if (rawPages.length === 0) return data;
  const uniqueIds = new Set<string>();
  for (const page of rawPages) {
    for (const item of validGalleryItems(page?.items)) {
      uniqueIds.add(item.document_version_id);
    }
  }
  const minTotal = uniqueIds.size;
  if (
    minTotal === 0 ||
    !rawPages.some(
      (page) =>
        typeof page?.total_count === "number" && page.total_count < minTotal,
    )
  ) {
    return data;
  }
  return {
    ...data,
    pages: rawPages.map((page) =>
      typeof page?.total_count === "number" && page.total_count < minTotal
        ? { ...page, total_count: minTotal }
        : page,
    ),
  };
}

// Pure display-layer projection for pending hides/restores without mutating cached pages.
function withoutVersions(
  data: GalleryData,
  versionIds: ReadonlySet<string>,
  hiddenCountDirection: 1 | -1 | 0 = 0,
): GalleryData {
  if (!versionIds.size) return clampTotalCountToLoaded(data);
  const rawPages = Array.isArray(data?.pages) ? data.pages : [];
  const removed = new Set<string>();
  const perRoom = new Map<string, number>();
  const pages = rawPages.map((page) => ({
    ...page,
    items: validGalleryItems(page?.items).filter((item) => {
      const id = item.document_version_id;
      if (!versionIds.has(id)) return true;
      if (!removed.has(id)) {
        removed.add(id);
        const room = item.parent_room_id ?? item.room_id;
        if (room) perRoom.set(room, (perRoom.get(room) ?? 0) + 1);
      }
      return false;
    }),
  }));
  if (!removed.size) return clampTotalCountToLoaded(data);
  return clampTotalCountToLoaded({
    ...data,
    pages: pages.map((page) => {
      const nextRooms: TeamHubLibraryGalleryPage["rooms"][number][] = [];
      for (const room of validGalleryRooms(page?.rooms)) {
        const remaining =
          (typeof room.image_count === "number" ? room.image_count : 0) -
          (perRoom.get(room.id) ?? 0);
        if (remaining > 0) nextRooms.push({ ...room, image_count: remaining });
      }
      const baseHidden =
        typeof page?.hidden_count === "number" ? page.hidden_count : undefined;
      const nextHidden =
        hiddenCountDirection === 1
          ? (baseHidden ?? 0) + removed.size
          : hiddenCountDirection === -1
            ? Math.max(0, (baseHidden ?? removed.size) - removed.size)
            : baseHidden;
      const baseTotal =
        typeof page?.total_count === "number" ? page.total_count : 0;
      return {
        ...page,
        ...(nextHidden !== undefined ? { hidden_count: nextHidden } : {}),
        rooms: nextRooms,
        total_count: Math.max(0, baseTotal - removed.size),
      };
    }),
  });
}

// Monotonic auth boundary generation incremented on sign-out, auth-required, or cache clear.
let globalGalleryAuthGeneration = 0;
const galleryAuthBoundaryListeners = new Set<() => void>();

function notifyGalleryAuthBoundary(): void {
  globalGalleryAuthGeneration += 1;
  for (const listener of [...galleryAuthBoundaryListeners]) listener();
}

registerTeamHubCacheCleaner(notifyGalleryAuthBoundary);
subscribeTeamHubSignOut(notifyGalleryAuthBoundary);
teamHubAuthenticationSignals.subscribe(notifyGalleryAuthBoundary);

interface PinnedQueryBinding {
  readonly query: object | undefined;
  readonly unsubscribe: () => void;
}

interface GalleryAuthTracker {
  authGeneration: number;
  lastGlobalAuthGeneration: number;
  lastKnownAccountId: string;
  lastKnownSessionId: string;
  pinnedIdentityBinding: PinnedQueryBinding | null;
  pinnedRefCount: number;
  pinnedSessionBinding: PinnedQueryBinding | null;
  readonly rebindingSlots: Set<"identity" | "session">;
  unsubscribePinCache: (() => void) | null;
}

const galleryAuthTrackers = new WeakMap<QueryClient, GalleryAuthTracker>();

function syncAuthTracker(queryClient: QueryClient): GalleryAuthTracker {
  let tracker = galleryAuthTrackers.get(queryClient);
  if (!tracker) {
    tracker = {
      authGeneration: 0,
      lastGlobalAuthGeneration: globalGalleryAuthGeneration,
      lastKnownAccountId: "",
      lastKnownSessionId: "",
      pinnedIdentityBinding: null,
      pinnedRefCount: 0,
      pinnedSessionBinding: null,
      rebindingSlots: new Set(),
      unsubscribePinCache: null,
    };
    galleryAuthTrackers.set(queryClient, tracker);
  }
  let changed = false;
  if (tracker.lastGlobalAuthGeneration !== globalGalleryAuthGeneration) {
    tracker.lastGlobalAuthGeneration = globalGalleryAuthGeneration;
    tracker.authGeneration += 1;
    tracker.lastKnownAccountId = "";
    tracker.lastKnownSessionId = "";
    changed = true;
  }

  const session = queryClient.getQueryData<{
    readonly account_id?: string;
    readonly id?: string;
    readonly identity?: { readonly account?: { readonly id?: string } };
  } | null>(teamHubSessionQueryKey);
  const identity = queryClient.getQueryData<{
    readonly account?: { readonly id?: string };
  } | null>(teamHubIdentityQueryKey);
  const explicitNullAuth = session === null || identity === null;
  const accountId =
    (typeof identity?.account?.id === "string" && identity.account.id) ||
    (typeof session?.identity?.account?.id === "string" &&
      session.identity.account.id) ||
    (typeof session?.account_id === "string" && session.account_id) ||
    "";
  const sessionId = typeof session?.id === "string" ? session.id : "";

  if (explicitNullAuth) {
    if (tracker.lastKnownAccountId || tracker.lastKnownSessionId) {
      tracker.lastKnownAccountId = "";
      tracker.lastKnownSessionId = "";
      if (!changed) {
        tracker.authGeneration += 1;
        changed = true;
      }
    }
  } else {
    if (accountId) {
      if (
        tracker.lastKnownAccountId &&
        tracker.lastKnownAccountId !== accountId
      ) {
        tracker.lastKnownAccountId = accountId;
        tracker.lastKnownSessionId = sessionId;
        if (!changed) {
          tracker.authGeneration += 1;
          changed = true;
        }
      } else if (!tracker.lastKnownAccountId) {
        tracker.lastKnownAccountId = accountId;
      }
    }
    if (sessionId) {
      if (
        tracker.lastKnownSessionId &&
        tracker.lastKnownSessionId !== sessionId
      ) {
        tracker.lastKnownSessionId = sessionId;
        if (!changed) {
          tracker.authGeneration += 1;
          changed = true;
        }
      } else if (!tracker.lastKnownSessionId) {
        tracker.lastKnownSessionId = sessionId;
      }
    }
  }

  if (changed) galleryScopeGenerations.delete(queryClient);
  return tracker;
}

function rebindPinnedObserver(
  queryClient: QueryClient,
  tracker: GalleryAuthTracker,
  slot: "identity" | "session",
): void {
  if (tracker.rebindingSlots.has(slot)) return;
  const queryKey =
    slot === "session" ? teamHubSessionQueryKey : teamHubIdentityQueryKey;
  const current =
    slot === "session"
      ? tracker.pinnedSessionBinding
      : tracker.pinnedIdentityBinding;
  const liveQuery = queryClient.getQueryCache().find({ exact: true, queryKey });
  if (current && current.query === liveQuery && liveQuery) return;

  tracker.rebindingSlots.add(slot);
  try {
    current?.unsubscribe();
    if (slot === "session") tracker.pinnedSessionBinding = null;
    else tracker.pinnedIdentityBinding = null;
    const observer = new QueryObserver(queryClient, {
      enabled: false,
      queryKey,
    });
    const unsubscribe = observer.subscribe(() => {});
    const binding: PinnedQueryBinding = {
      query: queryClient.getQueryCache().find({ exact: true, queryKey }),
      unsubscribe,
    };
    if (slot === "session") tracker.pinnedSessionBinding = binding;
    else tracker.pinnedIdentityBinding = binding;
  } finally {
    tracker.rebindingSlots.delete(slot);
  }
}

function attachAuthTrackerPin(queryClient: QueryClient): () => void {
  const tracker = syncAuthTracker(queryClient);
  tracker.pinnedRefCount += 1;
  rebindPinnedObserver(queryClient, tracker, "session");
  rebindPinnedObserver(queryClient, tracker, "identity");
  if (!tracker.unsubscribePinCache) {
    tracker.unsubscribePinCache = queryClient
      .getQueryCache()
      .subscribe((event) => {
        if (tracker.pinnedRefCount <= 0) return;
        if (event?.type !== "added" && event?.type !== "removed") return;
        const key = event.query?.queryKey;
        if (!Array.isArray(key) || key.length !== 2 || key[0] !== "teamhub") {
          return;
        }
        const slot =
          key[1] === "session"
            ? "session"
            : key[1] === "identity"
              ? "identity"
              : null;
        if (!slot) return;
        if (event.type === "removed") {
          const binding =
            slot === "session"
              ? tracker.pinnedSessionBinding
              : tracker.pinnedIdentityBinding;
          if (binding?.query === event.query) {
            binding.unsubscribe();
            if (slot === "session") tracker.pinnedSessionBinding = null;
            else tracker.pinnedIdentityBinding = null;
          }
        } else {
          rebindPinnedObserver(queryClient, tracker, slot);
        }
      });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    tracker.pinnedRefCount = Math.max(0, tracker.pinnedRefCount - 1);
    if (tracker.pinnedRefCount === 0) {
      tracker.unsubscribePinCache?.();
      tracker.unsubscribePinCache = null;
      tracker.pinnedSessionBinding?.unsubscribe();
      tracker.pinnedSessionBinding = null;
      tracker.pinnedIdentityBinding?.unsubscribe();
      tracker.pinnedIdentityBinding = null;
    }
  };
}

export function buildGalleryScopeKey(
  tenantId: string,
  accountId: string,
  sessionId: string,
  authGeneration: number = globalGalleryAuthGeneration,
): string {
  return JSON.stringify([tenantId, accountId, sessionId, authGeneration]);
}

export function getCurrentGalleryScopeKey(
  queryClient: QueryClient,
  tenantId: string,
): string {
  return JSON.stringify([
    tenantId,
    syncAuthTracker(queryClient).authGeneration,
  ]);
}

/** Reactively observes the `(tenantId, authGeneration)` scope while pinning session/identity entries. */
export function useGalleryAuthScope(
  queryClient: QueryClient,
  tenantId: string,
): string {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const releasePin = attachAuthTrackerPin(queryClient);
      let lastGen = syncAuthTracker(queryClient).authGeneration;
      const notifyIfChanged = () => {
        const nextGen = syncAuthTracker(queryClient).authGeneration;
        if (nextGen !== lastGen) {
          lastGen = nextGen;
          onStoreChange();
        }
      };
      const unsubscribeCache = queryClient
        .getQueryCache()
        .subscribe((event) => {
          if (
            event?.type !== "added" &&
            event?.type !== "updated" &&
            event?.type !== "removed"
          ) {
            return;
          }
          const key = event.query?.queryKey;
          if (
            Array.isArray(key) &&
            key[0] === "teamhub" &&
            (key[1] === "session" || key[1] === "identity")
          ) {
            notifyIfChanged();
          }
        });
      galleryAuthBoundaryListeners.add(notifyIfChanged);
      return () => {
        unsubscribeCache();
        galleryAuthBoundaryListeners.delete(notifyIfChanged);
        releasePin();
      };
    },
    [queryClient],
  );
  const getSnapshot = useCallback(
    () => getCurrentGalleryScopeKey(queryClient, tenantId),
    [queryClient, tenantId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export interface GalleryUndoToken {
  invalidated: boolean;
}

interface GalleryScopeGenerations {
  clearEpoch: number;
  mutationGeneration: number;
}

interface GalleryScopeState {
  activeInvalidationPromise: Promise<void> | null;
  inFlightClearCount: number;
  releaseClearAuthPin: (() => void) | null;
  readonly stateListeners: Set<() => void>;
  readonly undoTokens: Set<GalleryUndoToken>;
}

interface FullRefreshProgress {
  readonly expectedPages: number;
  fetchedPages: number;
  readonly seenCursors: Set<string>;
  readonly startGen: number;
}

// WeakMap-backed numeric generations and per-Query metadata (zero strong Query references).
const galleryScopeGenerations = new WeakMap<
  QueryClient,
  Map<string, GalleryScopeGenerations>
>();
const galleryScopeStates = new WeakMap<
  QueryClient,
  Map<string, GalleryScopeState>
>();

let globalGalleryFetchSeq = 0;
const queryLatestFetchSeq = new WeakMap<object, number>();
const queryFullRefreshProgress = new WeakMap<object, FullRefreshProgress>();
const queryFreshPrefixGen = new WeakMap<object, number>();

function getOrCreateScopeGenerations(
  queryClient: QueryClient,
  scopeKey: string,
): GalleryScopeGenerations {
  let byScope = galleryScopeGenerations.get(queryClient);
  if (!byScope) {
    byScope = new Map<string, GalleryScopeGenerations>();
    galleryScopeGenerations.set(queryClient, byScope);
  }
  let gens = byScope.get(scopeKey);
  if (!gens) {
    gens = { clearEpoch: 0, mutationGeneration: 0 };
    byScope.set(scopeKey, gens);
  }
  return gens;
}

function getOrCreateGalleryScopeState(
  queryClient: QueryClient,
  scopeKey: string,
): GalleryScopeState {
  let byScope = galleryScopeStates.get(queryClient);
  if (!byScope) {
    byScope = new Map<string, GalleryScopeState>();
    galleryScopeStates.set(queryClient, byScope);
  }
  let state = byScope.get(scopeKey);
  if (!state) {
    state = {
      activeInvalidationPromise: null,
      inFlightClearCount: 0,
      releaseClearAuthPin: null,
      stateListeners: new Set(),
      undoTokens: new Set(),
    };
    byScope.set(scopeKey, state);
  }
  return state;
}

function maybeEvictGalleryScopeState(
  queryClient: QueryClient,
  scopeKey: string,
  state: GalleryScopeState,
): void {
  if (
    state.activeInvalidationPromise !== null ||
    state.inFlightClearCount > 0 ||
    state.stateListeners.size > 0 ||
    state.undoTokens.size > 0
  ) {
    return;
  }
  state.releaseClearAuthPin?.();
  state.releaseClearAuthPin = null;
  const byScope = galleryScopeStates.get(queryClient);
  if (byScope?.get(scopeKey) === state) {
    byScope.delete(scopeKey);
    if (byScope.size === 0) galleryScopeStates.delete(queryClient);
  }
}

/** Test-only inspection helper verifying drained scope states are evicted on unmount. */
export function getGalleryScopeStateCountForTest(
  queryClient: QueryClient,
): number {
  return galleryScopeStates.get(queryClient)?.size ?? 0;
}

export function registerGalleryUndoToken(
  queryClient: QueryClient,
  scopeKey: string,
): { readonly release: () => void; readonly token: GalleryUndoToken } {
  const token: GalleryUndoToken = { invalidated: false };
  getOrCreateGalleryScopeState(queryClient, scopeKey).undoTokens.add(token);
  return {
    release: () => {
      token.invalidated = true;
      const existing = galleryScopeStates.get(queryClient)?.get(scopeKey);
      if (existing) {
        existing.undoTokens.delete(token);
        maybeEvictGalleryScopeState(queryClient, scopeKey, existing);
      }
    },
    token,
  };
}

export function invalidateGalleryUndoTokensForScope(
  queryClient: QueryClient,
  scopeKey: string,
): void {
  const existing = galleryScopeStates.get(queryClient)?.get(scopeKey);
  if (!existing) return;
  for (const token of existing.undoTokens) token.invalidated = true;
  existing.undoTokens.clear();
  for (const listener of [...existing.stateListeners]) listener();
  maybeEvictGalleryScopeState(queryClient, scopeKey, existing);
}

export function tryAcquireGalleryClearLock(
  queryClient: QueryClient,
  scopeKey: string,
): boolean {
  const state = getOrCreateGalleryScopeState(queryClient, scopeKey);
  if (state.inFlightClearCount > 0) return false;
  state.inFlightClearCount += 1;
  state.releaseClearAuthPin ??= attachAuthTrackerPin(queryClient);
  for (const listener of [...state.stateListeners]) listener();
  return true;
}

export function releaseGalleryClearLock(
  queryClient: QueryClient,
  scopeKey: string,
): void {
  const state = galleryScopeStates.get(queryClient)?.get(scopeKey);
  if (!state) return;
  state.inFlightClearCount = Math.max(0, state.inFlightClearCount - 1);
  if (state.inFlightClearCount === 0) {
    state.releaseClearAuthPin?.();
    state.releaseClearAuthPin = null;
  }
  for (const listener of [...state.stateListeners]) listener();
  maybeEvictGalleryScopeState(queryClient, scopeKey, state);
}

export function isGalleryClearInFlight(
  queryClient: QueryClient,
  scopeKey: string,
): boolean {
  return (
    (galleryScopeStates.get(queryClient)?.get(scopeKey)?.inFlightClearCount ??
      0) > 0
  );
}

export function useGalleryClearPending(
  queryClient: QueryClient,
  scopeKey: string,
): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const state = getOrCreateGalleryScopeState(queryClient, scopeKey);
      state.stateListeners.add(onStoreChange);
      return () => {
        state.stateListeners.delete(onStoreChange);
        maybeEvictGalleryScopeState(queryClient, scopeKey, state);
      };
    },
    [queryClient, scopeKey],
  );
  const getSnapshot = useCallback(
    () => isGalleryClearInFlight(queryClient, scopeKey),
    [queryClient, scopeKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function subscribeGalleryClearNotification(
  queryClient: QueryClient,
  scopeKey: string,
  listener: () => void,
): () => void {
  const state = getOrCreateGalleryScopeState(queryClient, scopeKey);
  let lastSeen = getOrCreateScopeGenerations(queryClient, scopeKey).clearEpoch;
  const wrapped = () => {
    const latest =
      galleryScopeGenerations.get(queryClient)?.get(scopeKey)?.clearEpoch ?? 0;
    if (latest > lastSeen) {
      lastSeen = latest;
      listener();
    }
  };
  state.stateListeners.add(wrapped);
  return () => {
    state.stateListeners.delete(wrapped);
    maybeEvictGalleryScopeState(queryClient, scopeKey, state);
  };
}

interface ScopedMutationContext {
  readonly originScopeKey: string;
  readonly releaseAuthPin: () => void;
  readonly targetTenantId: string;
}

export function useLibraryGallery(tenantId: string, filters: GalleryFilters) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const authScopeKey = useGalleryAuthScope(queryClient, tenantId);
  const queryKey = useMemo(
    () => libraryGalleryQueryKey(tenantId, filters, authScopeKey),
    [authScopeKey, filters, tenantId],
  );

  const query = useInfiniteQuery<
    TeamHubLibraryGalleryPage,
    Error,
    InfiniteData<TeamHubLibraryGalleryPage>,
    ReturnType<typeof libraryGalleryQueryKey>,
    string | undefined
  >({
    getNextPageParam: (lastPage, _allPages, _lastPageParam, allPageParams) => {
      const next = lastPage?.page?.has_more
        ? lastPage.page.next_cursor
        : undefined;
      return next && !allPageParams.includes(next) ? next : undefined;
    },
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) => {
      const startedScopeKey = authScopeKey;
      if (
        getCurrentGalleryScopeKey(queryClient, tenantId) !== startedScopeKey
      ) {
        throw new DOMException("Gallery session changed", "AbortError");
      }
      const originQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey });
      globalGalleryFetchSeq += 1;
      const fetchSeq = globalGalleryFetchSeq;
      if (originQuery) queryLatestFetchSeq.set(originQuery, fetchSeq);

      const isFetchStillLive = () =>
        originQuery !== undefined &&
        queryClient.getQueryCache().find({ exact: true, queryKey }) ===
          originQuery &&
        originQuery.state.fetchStatus === "fetching" &&
        queryLatestFetchSeq.get(originQuery) === fetchSeq;

      const schedulePage1Refresh = () => {
        queueMicrotask(() => {
          if (
            getCurrentGalleryScopeKey(queryClient, tenantId) === startedScopeKey
          ) {
            void queryClient.invalidateQueries({ exact: true, queryKey });
          }
        });
      };

      const isFetchMore =
        (
          originQuery?.state.fetchMeta as {
            readonly fetchMore?: { readonly direction?: string };
          } | null
        )?.fetchMore?.direction !== undefined;

      const currentMutationGen = () =>
        galleryScopeGenerations.get(queryClient)?.get(startedScopeKey)
          ?.mutationGeneration ?? 0;

      // Never append a cursor page onto a pre-mutation prefix whose real
      // network page-1 refresh has not yet succeeded. When the query is already
      // in an error state, surface the error without re-triggering background
      // invalidations so persistent 503s never loop.
      if (isFetchMore && originQuery) {
        const committedPrefixGen = queryFreshPrefixGen.get(originQuery) ?? 0;
        if (committedPrefixGen !== currentMutationGen()) {
          if (originQuery.state.status !== "error") {
            schedulePage1Refresh();
          }
          throw new DOMException("Gallery prefix invalidated", "AbortError");
        }
      }

      const maxAttempts = pageParam === undefined ? 5 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const startedGen = currentMutationGen();
        if (!isFetchMore && originQuery) {
          if (pageParam === undefined) {
            const existingPages = (
              originQuery.state.data as GalleryData | undefined
            )?.pages?.length;
            queryFullRefreshProgress.set(originQuery, {
              expectedPages: Math.max(1, existingPages ?? 0),
              fetchedPages: 0,
              seenCursors: new Set<string>(),
              startGen: startedGen,
            });
          } else {
            const progress = queryFullRefreshProgress.get(originQuery);
            if (progress && progress.startGen !== startedGen) {
              schedulePage1Refresh();
              throw new DOMException(
                "Gallery generation shifted",
                "AbortError",
              );
            }
          }
        }

        const page = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/library/gallery", {
            params: {
              path: { tenantId },
              query: {
                ...(filters.hiddenOnly ? { hidden_only: true } : {}),
                limit: GALLERY_PAGE_SIZE,
                origin: filters.origin,
                ...(filters.roomId ? { room_id: filters.roomId } : {}),
                ...(filters.query ? { q: filters.query } : {}),
                ...(pageParam ? { cursor: pageParam } : {}),
              },
            },
          }),
        );

        if (
          getCurrentGalleryScopeKey(queryClient, tenantId) !==
            startedScopeKey ||
          !isFetchStillLive()
        ) {
          throw new DOMException("Gallery query cancelled", "AbortError");
        }

        if (currentMutationGen() !== startedGen) {
          if (pageParam === undefined && attempt + 1 < maxAttempts) continue;
          schedulePage1Refresh();
          throw new DOMException(
            "Gallery response stale after mutation",
            "AbortError",
          );
        }

        // Advance prefix freshness ONLY when the final page of a real network
        // full refresh succeeds (never on manual setQueryData or Load More).
        if (!isFetchMore && originQuery) {
          const progress = queryFullRefreshProgress.get(originQuery);
          if (progress && progress.startGen === startedGen) {
            progress.fetchedPages += 1;
            const nextCursor = page?.page?.has_more
              ? page.page.next_cursor
              : undefined;
            const hasMoreUnique =
              Boolean(nextCursor) && !progress.seenCursors.has(nextCursor!);
            if (nextCursor) progress.seenCursors.add(nextCursor);
            if (
              !hasMoreUnique ||
              progress.fetchedPages >= progress.expectedPages
            ) {
              queryFreshPrefixGen.set(originQuery, startedGen);
              queryFullRefreshProgress.delete(originQuery);
            }
          }
        }

        return page;
      }

      throw new DOMException("Gallery response superseded", "AbortError");
    },
    queryKey,
    staleTime: 30_000,
  });

  const tenantScopeKey = libraryGalleryTenantQueryKey(tenantId, authScopeKey);
  const hideKey = [...tenantScopeKey, "hide"];
  const restoreKey = [...tenantScopeKey, "restore"];
  const restoreAllKey = [...tenantScopeKey, "restore-all"];
  const pendingHides = useMutationState({
    filters: { mutationKey: hideKey, status: "pending" },
    select: (mutation) => {
      const vars = mutation.state.variables as
        | string
        | { readonly documentVersionId: string };
      return typeof vars === "string" ? vars : vars.documentVersionId;
    },
  });
  const pendingRestores = useMutationState({
    filters: { mutationKey: restoreKey, status: "pending" },
    select: (mutation) =>
      (mutation.state.variables as { readonly documentVersionId: string })
        .documentVersionId,
  });
  const isRestoringAll =
    useMutationState({
      filters: { mutationKey: restoreAllKey, status: "pending" },
      select: () => true,
    }).length > 0;
  const visible = useMemo(() => {
    if (!query.data) return query.data;
    return filters.hiddenOnly
      ? withoutVersions(query.data, new Set(pendingRestores), -1)
      : withoutVersions(query.data, new Set(pendingHides), 1);
  }, [filters.hiddenOnly, pendingHides, pendingRestores, query.data]);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const deduped: TeamHubLibraryGalleryItem[] = [];
    for (const page of visible?.pages ?? []) {
      for (const item of validGalleryItems(page?.items)) {
        if (seen.has(item.document_version_id)) continue;
        seen.add(item.document_version_id);
        deduped.push(item);
      }
    }
    return deduped;
  }, [visible?.pages]);

  const firstPage = visible?.pages[0];
  const totalCount = Math.max(
    items.length,
    typeof firstPage?.total_count === "number" ? firstPage.total_count : 0,
  );
  const cachedTenantHiddenCount =
    firstPage !== undefined
      ? undefined
      : queryClient
          .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
            queryKey: tenantScopeKey,
          })
          .map(([, data]) => data?.pages[0]?.hidden_count)
          .find((count): count is number => typeof count === "number");
  const hiddenCount =
    (typeof firstPage?.hidden_count === "number"
      ? firstPage.hidden_count
      : undefined) ??
    cachedTenantHiddenCount ??
    0;
  const currentScopeMutationGen =
    galleryScopeGenerations.get(queryClient)?.get(authScopeKey)
      ?.mutationGeneration ?? 0;
  const activeCachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey });
  const activeFreshPrefixGen = activeCachedQuery
    ? (queryFreshPrefixGen.get(activeCachedQuery) ?? 0)
    : 0;
  const isHiddenCountStale =
    query.isError &&
    !query.isFetchNextPageError &&
    currentScopeMutationGen > activeFreshPrefixGen;
  const rooms = useMemo(
    () => validGalleryRooms(firstPage?.rooms),
    [firstPage?.rooms],
  );

  // Unconditional post-mutation fence: bump scope generation, cancel all
  // in-flight queries (visible + Hidden) in this auth scope, and await
  // invalidation settlement so per-item locks and pending display overlays
  // stay active until the replacement refresh settles (succeed or fail).
  const commitScopedInvalidation = async (
    context: ScopedMutationContext,
    options?: {
      readonly isClear?: boolean;
    },
  ) => {
    if (
      getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
      context.originScopeKey
    ) {
      return;
    }
    const gens = getOrCreateScopeGenerations(
      queryClient,
      context.originScopeKey,
    );
    gens.mutationGeneration += 1;
    if (options?.isClear) {
      gens.clearEpoch += 1;
      invalidateGalleryUndoTokensForScope(queryClient, context.originScopeKey);
    }
    const effectiveTenantKey = libraryGalleryTenantQueryKey(
      context.targetTenantId,
      context.originScopeKey,
    );
    await queryClient.cancelQueries({ queryKey: effectiveTenantKey });
    if (
      getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
      context.originScopeKey
    ) {
      return;
    }
    const scopeState = getOrCreateGalleryScopeState(
      queryClient,
      context.originScopeKey,
    );
    const invalidatePromise = queryClient.invalidateQueries({
      queryKey: effectiveTenantKey,
    });
    scopeState.activeInvalidationPromise = invalidatePromise;
    const waitForSupersedingInvalidation = async (
      previous: Promise<void>,
    ): Promise<void> => {
      const current = scopeState.activeInvalidationPromise;
      if (
        current === null ||
        current === previous ||
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
          context.originScopeKey
      ) {
        return;
      }
      await current;
      await waitForSupersedingInvalidation(current);
    };
    try {
      await invalidatePromise;
      await waitForSupersedingInvalidation(invalidatePromise);
    } finally {
      if (scopeState.activeInvalidationPromise === invalidatePromise) {
        scopeState.activeInvalidationPromise = null;
      }
      maybeEvictGalleryScopeState(
        queryClient,
        context.originScopeKey,
        scopeState,
      );
    }
  };

  const beginScopedMutation = (
    targetTenantId?: string,
    explicitOriginScopeKey?: string,
  ): ScopedMutationContext => {
    const effectiveTenantId = targetTenantId ?? tenantId;
    return {
      originScopeKey:
        explicitOriginScopeKey ??
        getCurrentGalleryScopeKey(queryClient, effectiveTenantId),
      releaseAuthPin: attachAuthTrackerPin(queryClient),
      targetTenantId: effectiveTenantId,
    };
  };

  const hideMutation = useMutation<
    void,
    Error,
    {
      readonly documentVersionId: string;
      readonly originScopeKey?: string;
      readonly targetTenantId?: string;
    },
    ScopedMutationContext
  >({
    mutationFn: ({ documentVersionId, targetTenantId }) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          {
            params: {
              path: {
                documentVersionId,
                tenantId: targetTenantId ?? tenantId,
              },
            },
          },
        ),
      ),
    mutationKey: hideKey,
    onMutate: ({ originScopeKey, targetTenantId }) =>
      beginScopedMutation(targetTenantId, originScopeKey),
    onSettled: (_d, _e, _v, context) => context?.releaseAuthPin(),
    onSuccess: (_d, _v, context) => commitScopedInvalidation(context),
  });

  const restoreMutation = useMutation<
    TeamHubLibraryGalleryRestoreResult,
    Error,
    {
      readonly documentVersionId: string;
      readonly item?: TeamHubLibraryGalleryItem;
      readonly originScopeKey?: string;
      readonly targetTenantId?: string;
    },
    ScopedMutationContext
  >({
    mutationFn: ({ documentVersionId, targetTenantId }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
          {
            params: {
              path: {
                documentVersionId,
                tenantId: targetTenantId ?? tenantId,
              },
            },
          },
        ),
      ),
    mutationKey: restoreKey,
    onMutate: ({ originScopeKey, targetTenantId }) =>
      beginScopedMutation(targetTenantId, originScopeKey),
    onSettled: (_d, _e, _v, context) => context?.releaseAuthPin(),
    onSuccess: (_r, _v, context) => commitScopedInvalidation(context),
  });

  const restoreAllMutation = useMutation<
    TeamHubLibraryGalleryRestoreAllResult,
    Error,
    | {
        readonly originScopeKey?: string;
        readonly targetTenantId?: string;
      }
    | undefined,
    ScopedMutationContext
  >({
    mutationFn: (variables) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/library/gallery/restore-all", {
          params: { path: { tenantId: variables?.targetTenantId ?? tenantId } },
        }),
      ),
    mutationKey: restoreAllKey,
    onMutate: (variables) =>
      beginScopedMutation(variables?.targetTenantId, variables?.originScopeKey),
    onSettled: (_d, _e, _v, context) => context?.releaseAuthPin(),
    onSuccess: (_r, _v, context) => commitScopedInvalidation(context),
  });

  const clearMutation = useMutation<
    TeamHubLibraryGalleryClearResult,
    Error,
    {
      origin: TeamHubLibraryGalleryOriginFilter;
      originScopeKey?: string;
      roomId?: string;
      targetTenantId?: string;
    },
    ScopedMutationContext
  >({
    mutationFn: ({ origin, roomId, targetTenantId }) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/library/gallery/clear", {
          body: { origin, ...(roomId ? { room_id: roomId } : {}) },
          params: { path: { tenantId: targetTenantId ?? tenantId } },
        }),
      ),
    onMutate: ({ originScopeKey, targetTenantId }) =>
      beginScopedMutation(targetTenantId, originScopeKey),
    onSettled: (_d, _e, _v, context) => context?.releaseAuthPin(),
    onSuccess: (_r, _v, context) =>
      commitScopedInvalidation(context, {
        isClear: true,
      }),
  });

  return {
    clearMutation,
    hiddenCount,
    hideMutation,
    isHiddenCountStale,
    isRestoringAll,
    items,
    query,
    restoreAllMutation,
    restoreMutation,
    rooms,
    totalCount,
  };
}

// Bounded concurrency limiter for authenticated gallery image downloads.
const MAX_CONCURRENT_IMAGE_LOADS = 6;
let activeImageLoads = 0;
const pendingImageLoadQueue: Array<() => void> = [];

function acquireImageLoadSlot(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  if (activeImageLoads < MAX_CONCURRENT_IMAGE_LOADS) {
    activeImageLoads += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      activeImageLoads += 1;
      resolve();
    };
    const onAbort = () => {
      const idx = pendingImageLoadQueue.indexOf(start);
      if (idx >= 0) pendingImageLoadQueue.splice(idx, 1);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pendingImageLoadQueue.push(start);
  });
}

function releaseImageLoadSlot() {
  activeImageLoads = Math.max(0, activeImageLoads - 1);
  pendingImageLoadQueue.shift()?.();
}

export interface GalleryLoadedImage {
  readonly blob?: Blob;
  readonly failed: boolean;
  readonly loading: boolean;
  readonly src?: string;
}

/** Loads one authenticated gallery image via `loadArtifactPreview` with bounded concurrency. */
export function useGalleryImageBlob({
  client,
  enabled,
  item,
  revocationEpoch,
}: {
  readonly client: TeamHubClient;
  readonly enabled: boolean;
  readonly item: TeamHubLibraryGalleryItem | null;
  readonly revocationEpoch: number;
}): GalleryLoadedImage {
  const [state, setState] = useState<GalleryLoadedImage>({
    failed: false,
    loading: false,
  });

  useEffect(() => {
    if (!enabled || !item) {
      setState({ failed: false, loading: false });
      return;
    }
    let active = true;
    let dispose = () => {};
    const controller = new AbortController();
    const startRevision = artifactPreviewCache.revision;
    setState({ failed: false, loading: true });

    async function load(target: TeamHubLibraryGalleryItem) {
      let slotAcquired = false;
      try {
        await acquireImageLoadSlot(controller.signal);
        slotAcquired = true;
        const preview = await loadArtifactPreview({
          client,
          documentId: target.document_id,
          knownVersion: galleryItemToKnownVersion(target),
          signal: controller.signal,
          versionId: target.document_version_id,
        });
        if (!active || artifactPreviewCache.revision !== startRevision) {
          preview.dispose();
          return;
        }
        if (preview.decision.kind !== "image" || !preview.objectUrl) {
          preview.dispose();
          setState({ failed: true, loading: false });
          return;
        }
        dispose = preview.dispose;
        setState({
          blob: preview.blob,
          failed: false,
          loading: false,
          src: preview.objectUrl,
        });
      } catch {
        if (active && !controller.signal.aborted) {
          setState({ failed: true, loading: false });
        }
      } finally {
        if (slotAcquired) releaseImageLoadSlot();
      }
    }

    void load(item);
    return () => {
      active = false;
      controller.abort();
      dispose();
    };
  }, [client, enabled, item, revocationEpoch]);

  return state;
}
