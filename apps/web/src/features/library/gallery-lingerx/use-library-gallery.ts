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

type GalleryAuthState = "resolved" | "unauthenticated" | "unresolved";

interface GalleryAuthTracker {
  authGeneration: number;
  authState: GalleryAuthState;
  hydratedFromUnresolvedGen: number | null;
  lastGlobalAuthGeneration: number;
  lastKnownAccountId: string;
  lastKnownSessionId: string;
  pinnedIdentityBinding: PinnedQueryBinding | null;
  pinnedRefCount: number;
  pinnedSessionBinding: PinnedQueryBinding | null;
  readonly rebindingSlots: Set<"identity" | "session">;
  unsubscribePinCache: (() => void) | null;
}

const QUERY_CLIENT_RUNTIME_PREFIX =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const queryClientInstanceIds = new WeakMap<QueryClient, string>();
let nextQueryClientInstanceId = 1;

/** Returns a runtime-unique monotonic per-QueryClient instance ID (GC-safe via WeakMap) so persisted scope tokens never collide across fresh QueryClient lifetimes or full page reloads. */
export function getQueryClientInstanceId(queryClient: QueryClient): string {
  let id = queryClientInstanceIds.get(queryClient);
  if (id === undefined) {
    id = `${QUERY_CLIENT_RUNTIME_PREFIX}:${nextQueryClientInstanceId}`;
    nextQueryClientInstanceId += 1;
    queryClientInstanceIds.set(queryClient, id);
  }
  return id;
}

const galleryAuthTrackers = new WeakMap<QueryClient, GalleryAuthTracker>();

function syncAuthTracker(queryClient: QueryClient): GalleryAuthTracker {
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
  const nextAuthState: GalleryAuthState = explicitNullAuth
    ? "unauthenticated"
    : accountId || sessionId
      ? "resolved"
      : "unresolved";

  let tracker = galleryAuthTrackers.get(queryClient);
  if (!tracker) {
    tracker = {
      authGeneration: 0,
      authState: nextAuthState,
      hydratedFromUnresolvedGen: null,
      lastGlobalAuthGeneration: globalGalleryAuthGeneration,
      lastKnownAccountId: nextAuthState === "resolved" ? accountId : "",
      lastKnownSessionId: nextAuthState === "resolved" ? sessionId : "",
      pinnedIdentityBinding: null,
      pinnedRefCount: 0,
      pinnedSessionBinding: null,
      rebindingSlots: new Set(),
      unsubscribePinCache: null,
    };
    galleryAuthTrackers.set(queryClient, tracker);
    return tracker;
  }

  let changed = false;
  if (tracker.lastGlobalAuthGeneration !== globalGalleryAuthGeneration) {
    tracker.lastGlobalAuthGeneration = globalGalleryAuthGeneration;
    tracker.authGeneration += 1;
    tracker.authState = nextAuthState;
    tracker.hydratedFromUnresolvedGen = null;
    tracker.lastKnownAccountId = nextAuthState === "resolved" ? accountId : "";
    tracker.lastKnownSessionId = nextAuthState === "resolved" ? sessionId : "";
    changed = true;
  } else if (nextAuthState === "unauthenticated") {
    if (
      tracker.authState !== "unauthenticated" ||
      tracker.lastKnownAccountId ||
      tracker.lastKnownSessionId
    ) {
      tracker.authGeneration += 1;
      tracker.authState = "unauthenticated";
      tracker.hydratedFromUnresolvedGen = null;
      tracker.lastKnownAccountId = "";
      tracker.lastKnownSessionId = "";
      changed = true;
    }
  } else if (nextAuthState === "unresolved") {
    if (tracker.authState !== "unresolved") {
      tracker.authGeneration += 1;
      tracker.authState = "unresolved";
      tracker.hydratedFromUnresolvedGen = null;
      changed = true;
    }
  } else if (tracker.authState !== "resolved") {
    // Isolate any data fetched while auth was unresolved/unauthenticated from
    // the resolved account scope so cold /v0/me hydration never blends profiles.
    // Record the direct cold unresolved -> first resolved generation so an
    // in-flight cold-start mutation can still invalidate the hydrated cache.
    const isDirectColdFirstResolution =
      tracker.authState === "unresolved" &&
      !tracker.lastKnownAccountId &&
      !tracker.lastKnownSessionId;
    const prevGen = tracker.authGeneration;
    tracker.authGeneration += 1;
    tracker.authState = "resolved";
    tracker.hydratedFromUnresolvedGen = isDirectColdFirstResolution
      ? prevGen
      : null;
    tracker.lastKnownAccountId = accountId;
    tracker.lastKnownSessionId = sessionId;
    changed = true;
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
          tracker.hydratedFromUnresolvedGen = null;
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
          tracker.hydratedFromUnresolvedGen = null;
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
  const tracker = syncAuthTracker(queryClient);
  return JSON.stringify([tenantId, tracker.authGeneration, tracker.authState]);
}

/** Returns the direct cold `unresolved` predecessor scope key if `scopeKey` is its first resolved hydration; otherwise `null`. */
export function getBridgedUnresolvedOriginScopeKey(
  queryClient: QueryClient,
  tenantId: string,
  scopeKey: string,
): string | null {
  const tracker = syncAuthTracker(queryClient);
  if (
    tracker.authState !== "resolved" ||
    tracker.hydratedFromUnresolvedGen === null
  ) {
    return null;
  }
  const currentResolvedKey = JSON.stringify([
    tenantId,
    tracker.authGeneration,
    "resolved",
  ]);
  if (scopeKey !== currentResolvedKey) {
    return null;
  }
  return JSON.stringify([
    tenantId,
    tracker.hydratedFromUnresolvedGen,
    "unresolved",
  ]);
}

function getBridgedPredecessorScopeKey(
  queryClient: QueryClient,
  scopeKey: string,
): string | null {
  try {
    const parsed: unknown = JSON.parse(scopeKey);
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string") {
      return null;
    }
    return getBridgedUnresolvedOriginScopeKey(queryClient, parsed[0], scopeKey);
  } catch {
    return null;
  }
}

/** True ONLY when the active scope is the direct cold `unresolved -> first resolved` hydration for `originScopeKey` with no intervening clear/logout/account switch. */
export function isDirectUnresolvedToFirstResolvedScope(
  queryClient: QueryClient,
  tenantId: string,
  originScopeKey: string,
): boolean {
  const tracker = syncAuthTracker(queryClient);
  if (
    tracker.authState !== "resolved" ||
    tracker.hydratedFromUnresolvedGen === null
  ) {
    return false;
  }
  return (
    originScopeKey ===
    JSON.stringify([tenantId, tracker.hydratedFromUnresolvedGen, "unresolved"])
  );
}

/** Reactively observes the `(tenantId, authGeneration, authState)` scope while pinning session/identity entries. */
export function useGalleryAuthScope(
  queryClient: QueryClient,
  tenantId: string,
): string {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const releasePin = attachAuthTrackerPin(queryClient);
      const readSignature = () => {
        const tracker = syncAuthTracker(queryClient);
        return `${tracker.authGeneration}:${tracker.authState}`;
      };
      let lastSignature = readSignature();
      const notifyIfChanged = () => {
        const nextSignature = readSignature();
        if (nextSignature !== lastSignature) {
          lastSignature = nextSignature;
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

interface PendingFullRefreshCommit {
  readonly fetchSeq: number;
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
const attachedFreshPrefixCacheSubscribers = new WeakMap<QueryClient, true>();

let globalGalleryFetchSeq = 0;
const queryLatestFetchSeq = new WeakMap<object, number>();
const queryFullRefreshProgress = new WeakMap<object, FullRefreshProgress>();
const queryPendingFullRefreshCommit = new WeakMap<
  object,
  PendingFullRefreshCommit
>();
const queryFreshPrefixGen = new WeakMap<object, number>();

function ensureFreshPrefixCommitObserver(queryClient: QueryClient): void {
  if (attachedFreshPrefixCacheSubscribers.has(queryClient)) return;
  attachedFreshPrefixCacheSubscribers.set(queryClient, true);
  queryClient.getQueryCache().subscribe((event) => {
    if (event?.type !== "updated") return;
    const action = event.action as
      | { readonly manual?: boolean; readonly type?: string }
      | undefined;
    if (!action) return;
    const query = event.query;
    if (action.type === "success") {
      // Never certify a prefix from manual setQueryData calls.
      if (action.manual) return;
      const pending = queryPendingFullRefreshCommit.get(query);
      if (!pending) return;
      if (queryLatestFetchSeq.get(query) === pending.fetchSeq) {
        queryFreshPrefixGen.set(query, pending.startGen);
      }
      queryPendingFullRefreshCommit.delete(query);
      return;
    }
    if (action.type === "error" || action.type === "setState") {
      queryPendingFullRefreshCommit.delete(query);
    }
  });
}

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
  if (isGalleryClearInFlight(queryClient, scopeKey)) return false;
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
  if (
    (galleryScopeStates.get(queryClient)?.get(scopeKey)?.inFlightClearCount ??
      0) > 0
  ) {
    return true;
  }
  const bridgedPredecessor = getBridgedPredecessorScopeKey(
    queryClient,
    scopeKey,
  );
  if (bridgedPredecessor === null) return false;
  return (
    (galleryScopeStates.get(queryClient)?.get(bridgedPredecessor)
      ?.inFlightClearCount ?? 0) > 0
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
      const bridgedPredecessor = getBridgedPredecessorScopeKey(
        queryClient,
        scopeKey,
      );
      const bridgedState =
        bridgedPredecessor !== null
          ? galleryScopeStates.get(queryClient)?.get(bridgedPredecessor)
          : undefined;
      if (bridgedState) {
        bridgedState.stateListeners.add(onStoreChange);
      }
      return () => {
        state.stateListeners.delete(onStoreChange);
        maybeEvictGalleryScopeState(queryClient, scopeKey, state);
        if (bridgedPredecessor !== null && bridgedState) {
          bridgedState.stateListeners.delete(onStoreChange);
          maybeEvictGalleryScopeState(
            queryClient,
            bridgedPredecessor,
            bridgedState,
          );
        }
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
  ensureFreshPrefixCommitObserver(queryClient);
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
      if (originQuery && (isFetchMore || pageParam === undefined)) {
        queryPendingFullRefreshCommit.delete(originQuery);
      }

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

        // Arm prefix freshness commit ONLY on the final page of a real network
        // full refresh; actual promotion happens inside the QueryCache
        // non-manual `success` commit observer so cancellations between
        // queryFn return and cache commit never certify a stale prefix.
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
              queryPendingFullRefreshCommit.set(originQuery, {
                fetchSeq,
                startGen: startedGen,
              });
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
  const bridgedOriginScopeKey = getBridgedUnresolvedOriginScopeKey(
    queryClient,
    tenantId,
    authScopeKey,
  );
  const matchesScopedMutationKey = (
    mutationKey: readonly unknown[] | undefined,
    action: "hide" | "restore" | "restore-all",
  ): boolean => {
    if (!Array.isArray(mutationKey)) return false;
    const expectedLen = tenantScopeKey.length + 1;
    if (mutationKey.length !== expectedLen) return false;
    if (mutationKey[expectedLen - 1] !== action) return false;
    const scopeIdx = tenantScopeKey.length - 1;
    for (let i = 0; i < scopeIdx; i += 1) {
      if (mutationKey[i] !== tenantScopeKey[i]) return false;
    }
    const keyScope = mutationKey[scopeIdx];
    return (
      keyScope === authScopeKey ||
      (bridgedOriginScopeKey !== null && keyScope === bridgedOriginScopeKey)
    );
  };
  const pendingHides = useMutationState({
    filters: {
      predicate: (mutation) =>
        matchesScopedMutationKey(mutation.options.mutationKey, "hide"),
      status: "pending",
    },
    select: (mutation) => {
      const vars = mutation.state.variables as
        | string
        | { readonly documentVersionId: string };
      return typeof vars === "string" ? vars : vars.documentVersionId;
    },
  });
  const pendingRestores = useMutationState({
    filters: {
      predicate: (mutation) =>
        matchesScopedMutationKey(mutation.options.mutationKey, "restore"),
      status: "pending",
    },
    select: (mutation) =>
      (mutation.state.variables as { readonly documentVersionId: string })
        .documentVersionId,
  });
  const isRestoringAll =
    useMutationState({
      filters: {
        predicate: (mutation) =>
          matchesScopedMutationKey(mutation.options.mutationKey, "restore-all"),
        status: "pending",
      },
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
  const currentScopeMutationGen =
    galleryScopeGenerations.get(queryClient)?.get(authScopeKey)
      ?.mutationGeneration ?? 0;
  const activeCachedQuery = queryClient
    .getQueryCache()
    .find({ exact: true, queryKey });
  const activeFreshPrefixGen = activeCachedQuery
    ? (queryFreshPrefixGen.get(activeCachedQuery) ?? 0)
    : 0;
  let cachedTenantHiddenCount: number | undefined;
  if (firstPage === undefined) {
    for (const entry of queryClient
      .getQueryCache()
      .findAll({ queryKey: tenantScopeKey })) {
      if ((queryFreshPrefixGen.get(entry) ?? 0) < currentScopeMutationGen) {
        continue;
      }
      const count = (entry.state.data as GalleryData | undefined)?.pages[0]
        ?.hidden_count;
      if (typeof count === "number") {
        cachedTenantHiddenCount = count;
        break;
      }
    }
  }
  const isHiddenCountStale =
    firstPage !== undefined
      ? currentScopeMutationGen > activeFreshPrefixGen
      : cachedTenantHiddenCount === undefined && currentScopeMutationGen > 0;
  const hiddenCount = isHiddenCountStale
    ? 0
    : ((typeof firstPage?.hidden_count === "number"
        ? firstPage.hidden_count
        : undefined) ??
      cachedTenantHiddenCount ??
      0);
  const rooms = useMemo(
    () => validGalleryRooms(firstPage?.rooms),
    [firstPage?.rooms],
  );

  const resolveTargetScopeKey = (
    targetTenantId: string,
    originScopeKey: string,
  ): string | null => {
    const currentScopeKey = getCurrentGalleryScopeKey(
      queryClient,
      targetTenantId,
    );
    if (currentScopeKey === originScopeKey) {
      return originScopeKey;
    }
    if (
      isDirectUnresolvedToFirstResolvedScope(
        queryClient,
        targetTenantId,
        originScopeKey,
      )
    ) {
      return currentScopeKey;
    }
    return null;
  };

  // Unconditional post-mutation fence: bump scope generation, cancel all
  // in-flight queries (visible + Hidden) in this auth scope, and await
  // invalidation settlement so per-item locks and pending display overlays
  // stay active until the replacement refresh settles (succeed or fail).
  const commitScopedInvalidation = async (
    context: ScopedMutationContext,
    options?: {
      readonly isClear?: boolean;
    },
  ): Promise<void> => {
    const targetScopeKey = resolveTargetScopeKey(
      context.targetTenantId,
      context.originScopeKey,
    );
    if (targetScopeKey === null) {
      return;
    }
    const gens = getOrCreateScopeGenerations(queryClient, targetScopeKey);
    gens.mutationGeneration += 1;
    if (options?.isClear) {
      // Advance same-scope clearEpoch BEFORE notifying scope listeners so
      // visible Undo toasts dismiss immediately; NEVER bump clearEpoch or
      // invalidate Undo tokens on a different hydrated target scope.
      if (targetScopeKey === context.originScopeKey) {
        gens.clearEpoch += 1;
      }
      invalidateGalleryUndoTokensForScope(queryClient, context.originScopeKey);
    }
    const effectiveTenantKey = libraryGalleryTenantQueryKey(
      context.targetTenantId,
      targetScopeKey,
    );
    const scopeState = getOrCreateGalleryScopeState(
      queryClient,
      targetScopeKey,
    );
    // Register the superseding settlement handle SYNCHRONOUSLY before
    // cancelQueries() can settle a prior invalidation so per-item locks and
    // pending display overlays never release prematurely across overlapping mutations.
    let resolveSettlement!: () => void;
    const settlementPromise = new Promise<void>((resolve) => {
      resolveSettlement = resolve;
    });
    scopeState.activeInvalidationPromise = settlementPromise;
    const waitForSupersedingInvalidation = async (
      previous: Promise<void>,
    ): Promise<void> => {
      const current = scopeState.activeInvalidationPromise;
      if (
        current === null ||
        current === previous ||
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
          targetScopeKey
      ) {
        return;
      }
      await current;
      await waitForSupersedingInvalidation(current);
    };
    let hydratedTargetScopeKey: string | null = null;
    try {
      try {
        await queryClient.cancelQueries({ queryKey: effectiveTenantKey });
        const postCancelScopeKey = resolveTargetScopeKey(
          context.targetTenantId,
          context.originScopeKey,
        );
        if (postCancelScopeKey === null) {
          return;
        }
        if (postCancelScopeKey !== targetScopeKey) {
          // Do NOT return early here — allow finally to settle the obsolete
          // unresolved handle and then flow into the single-hop bridge below.
          hydratedTargetScopeKey = postCancelScopeKey;
        } else {
          await queryClient.invalidateQueries({ queryKey: effectiveTenantKey });
          const postInvalidateScopeKey = resolveTargetScopeKey(
            context.targetTenantId,
            context.originScopeKey,
          );
          if (
            postInvalidateScopeKey !== null &&
            postInvalidateScopeKey !== targetScopeKey
          ) {
            hydratedTargetScopeKey = postInvalidateScopeKey;
          }
        }
      } finally {
        if (scopeState.activeInvalidationPromise === settlementPromise) {
          scopeState.activeInvalidationPromise = null;
        }
        resolveSettlement();
      }
      await waitForSupersedingInvalidation(settlementPromise);
    } finally {
      maybeEvictGalleryScopeState(queryClient, targetScopeKey, scopeState);
    }
    // Single-hop bridge: if cold unresolved -> first resolved hydration landed
    // while canceling/invalidating the unresolved scope, refresh the resolved
    // scope once (without carrying isClear so the resolved scope's Undo stays intact).
    if (hydratedTargetScopeKey !== null) {
      await commitScopedInvalidation({
        ...context,
        originScopeKey: hydratedTargetScopeKey,
      });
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
