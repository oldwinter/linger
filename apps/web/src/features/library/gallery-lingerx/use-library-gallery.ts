// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  hashKey,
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

/**
 * Root query key for one Tenant's Library Image Gallery.
 * Nested under `teamHubDocumentsQueryKey` so TeamHub `document-access` and
 * `document` SSE invalidations automatically refresh and revoke gallery caches.
 */
export function libraryGalleryTenantQueryKey(tenantId: string) {
  return [...teamHubDocumentsQueryKey, "gallery", tenantId] as const;
}

export function libraryGalleryQueryKey(
  tenantId: string,
  filters: GalleryFilters,
) {
  return [
    ...libraryGalleryTenantQueryKey(tenantId),
    filters.hiddenOnly ? "hidden" : "visible",
    filters.origin,
    filters.roomId,
    filters.query,
  ] as const;
}

/**
 * Builds the `TeamHubDocumentVersion` shape required by `loadArtifactPreview`
 * directly from an authoritative gallery response item so card images load in
 * a single authenticated `/content` request (still verified via session +
 * `resolve_human_document_access_v2`, ETag, and SHA-256).
 */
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
  const uniqueLoadedIds = new Set<string>();
  for (const page of rawPages) {
    for (const item of validGalleryItems(page?.items)) {
      uniqueLoadedIds.add(item.document_version_id);
    }
  }
  const minTotal = uniqueLoadedIds.size;
  if (minTotal === 0) return data;
  let needsClamp = false;
  for (const page of rawPages) {
    if (typeof page?.total_count === "number" && page.total_count < minTotal) {
      needsClamp = true;
      break;
    }
  }
  if (!needsClamp) return data;
  return {
    ...data,
    pages: rawPages.map((page) =>
      typeof page?.total_count === "number" && page.total_count < minTotal
        ? { ...page, total_count: minTotal }
        : page,
    ),
  };
}

// Project pending hides/restores without replacing cached pages. A failed
// request then reveals only its own version, even after another mutation or filter change.
function withoutVersions(
  data: GalleryData,
  versionIds: ReadonlySet<string>,
  hiddenCountDirection: 1 | -1 | 0 = 0,
): GalleryData {
  if (!versionIds.size) return data;
  const rawPages = Array.isArray(data?.pages) ? data.pages : [];
  const removed = new Set<string>();
  const perRoom = new Map<string, number>();
  const pages = rawPages.map((page) => {
    const items = validGalleryItems(page?.items).filter((item) => {
      const id = item.document_version_id;
      if (!versionIds.has(id)) return true;
      if (!removed.has(id)) {
        removed.add(id);
        const room = item.parent_room_id ?? item.room_id;
        if (room) {
          perRoom.set(room, (perRoom.get(room) ?? 0) + 1);
        }
      }
      return false;
    });
    return { ...page, items };
  });
  if (!removed.size) {
    return data;
  }
  return clampTotalCountToLoaded({
    ...data,
    pages: pages.map((page) => {
      const nextRooms: TeamHubLibraryGalleryPage["rooms"][number][] = [];
      for (const room of validGalleryRooms(page?.rooms)) {
        const currentCount =
          typeof room.image_count === "number" ? room.image_count : 0;
        const remaining = currentCount - (perRoom.get(room.id) ?? 0);
        if (remaining > 0) {
          nextRooms.push({ ...room, image_count: remaining });
        }
      }
      const baseHiddenCount =
        typeof page?.hidden_count === "number" ? page.hidden_count : undefined;
      const nextHiddenCount =
        hiddenCountDirection === 1
          ? (baseHiddenCount ?? 0) + removed.size
          : hiddenCountDirection === -1
            ? Math.max(0, (baseHiddenCount ?? removed.size) - removed.size)
            : baseHiddenCount;
      const baseTotalCount =
        typeof page?.total_count === "number" ? page.total_count : 0;
      return {
        ...page,
        ...(nextHiddenCount !== undefined
          ? { hidden_count: nextHiddenCount }
          : {}),
        rooms: nextRooms,
        total_count: Math.max(0, baseTotalCount - removed.size),
      };
    }),
  });
}

// Global monotonic generation incremented on any sign-out, auth-required signal,
// or clearTeamHubQueries() call so stale scopes invalidate even while unmounted.
let globalGalleryAuthGeneration = 0;
const galleryAuthBoundaryListeners = new Set<() => void>();

function notifyGalleryAuthBoundary(): void {
  globalGalleryAuthGeneration += 1;
  for (const listener of [...galleryAuthBoundaryListeners]) {
    listener();
  }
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
  readonly listeners: Set<() => void>;
  pinnedIdentityBinding: PinnedQueryBinding | null;
  pinnedRefCount: number;
  pinnedSessionBinding: PinnedQueryBinding | null;
  readonly rebindingSlots: Set<"identity" | "session">;
  unsubscribePinCache: (() => void) | null;
}

const galleryAuthTrackers = new WeakMap<QueryClient, GalleryAuthTracker>();

function getOrCreateAuthTracker(queryClient: QueryClient): GalleryAuthTracker {
  let tracker = galleryAuthTrackers.get(queryClient);
  if (!tracker) {
    tracker = {
      authGeneration: 0,
      lastGlobalAuthGeneration: globalGalleryAuthGeneration,
      lastKnownAccountId: "",
      lastKnownSessionId: "",
      listeners: new Set(),
      pinnedIdentityBinding: null,
      pinnedRefCount: 0,
      pinnedSessionBinding: null,
      rebindingSlots: new Set(),
      unsubscribePinCache: null,
    };
    galleryAuthTrackers.set(queryClient, tracker);
  }
  return tracker;
}

function readRawAccountAndSession(queryClient: QueryClient): {
  readonly accountId: string;
  readonly explicitNullAuth: boolean;
  readonly sessionId: string;
} {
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
  return { accountId, explicitNullAuth, sessionId };
}

/**
 * Synchronizes sticky authenticated identity for `queryClient`:
 * - Initial `undefined -> s1` / `"" -> acct1` hydration adopts identity on the
 *   SAME `authGeneration` (never resetting pending Clear/Hide ownership).
 * - Cache GC eviction (`s1 -> undefined`) preserves `lastKnownSessionId` and
 *   `lastKnownAccountId` on the SAME `authGeneration`.
 * - Genuine replacement (`s1 -> s2`, `acct1 -> acct2`), explicit `null`, or
 *   `clearTeamHubQueries()` / sign-out advances `authGeneration`.
 */
function syncAuthTracker(queryClient: QueryClient): GalleryAuthTracker {
  const tracker = getOrCreateAuthTracker(queryClient);
  let generationChanged = false;

  if (tracker.lastGlobalAuthGeneration !== globalGalleryAuthGeneration) {
    tracker.lastGlobalAuthGeneration = globalGalleryAuthGeneration;
    tracker.authGeneration += 1;
    tracker.lastKnownAccountId = "";
    tracker.lastKnownSessionId = "";
    generationChanged = true;
  }

  const { accountId, explicitNullAuth, sessionId } =
    readRawAccountAndSession(queryClient);

  if (explicitNullAuth) {
    if (
      tracker.lastKnownAccountId !== "" ||
      tracker.lastKnownSessionId !== ""
    ) {
      tracker.lastKnownAccountId = "";
      tracker.lastKnownSessionId = "";
      if (!generationChanged) {
        tracker.authGeneration += 1;
        generationChanged = true;
      }
    }
    if (generationChanged) {
      galleryScopeEpochs.delete(queryClient);
    }
    return tracker;
  }

  if (accountId !== "") {
    if (
      tracker.lastKnownAccountId !== "" &&
      tracker.lastKnownAccountId !== accountId
    ) {
      tracker.lastKnownAccountId = accountId;
      tracker.lastKnownSessionId = sessionId;
      if (!generationChanged) {
        tracker.authGeneration += 1;
        generationChanged = true;
      }
    } else if (tracker.lastKnownAccountId === "") {
      tracker.lastKnownAccountId = accountId;
    }
  }

  if (sessionId !== "") {
    if (
      tracker.lastKnownSessionId !== "" &&
      tracker.lastKnownSessionId !== sessionId
    ) {
      tracker.lastKnownSessionId = sessionId;
      if (!generationChanged) {
        tracker.authGeneration += 1;
        generationChanged = true;
      }
    } else if (tracker.lastKnownSessionId === "") {
      tracker.lastKnownSessionId = sessionId;
    }
  }

  if (generationChanged) {
    galleryScopeEpochs.delete(queryClient);
  }
  return tracker;
}

function isExactTeamHubQueryKey(
  key: unknown,
  slot: "identity" | "session",
): boolean {
  return (
    Array.isArray(key) &&
    key.length === 2 &&
    key[0] === "teamhub" &&
    key[1] === slot
  );
}

function rebindPinnedObserver(
  queryClient: QueryClient,
  tracker: GalleryAuthTracker,
  slot: "identity" | "session",
): void {
  // Guard against synchronous QueryCache `added` reentrancy triggered when
  // `new QueryObserver(...)` builds a missing Query entry during delayed
  // replacement-session hydration.
  if (tracker.rebindingSlots.has(slot)) {
    return;
  }
  const queryKey =
    slot === "session" ? teamHubSessionQueryKey : teamHubIdentityQueryKey;
  const currentBinding =
    slot === "session"
      ? tracker.pinnedSessionBinding
      : tracker.pinnedIdentityBinding;
  const liveQuery = queryClient.getQueryCache().find({ exact: true, queryKey });
  if (currentBinding && currentBinding.query === liveQuery && liveQuery) {
    return;
  }
  tracker.rebindingSlots.add(slot);
  try {
    if (currentBinding) {
      currentBinding.unsubscribe();
      if (slot === "session") {
        tracker.pinnedSessionBinding = null;
      } else {
        tracker.pinnedIdentityBinding = null;
      }
    }
    const observer = new QueryObserver(queryClient, {
      enabled: false,
      queryKey,
    });
    const unsubscribe = observer.subscribe(() => {});
    const boundQuery = queryClient
      .getQueryCache()
      .find({ exact: true, queryKey });
    const nextBinding: PinnedQueryBinding = { query: boundQuery, unsubscribe };
    if (slot === "session") {
      tracker.pinnedSessionBinding = nextBinding;
    } else {
      tracker.pinnedIdentityBinding = nextBinding;
    }
  } finally {
    tracker.rebindingSlots.delete(slot);
  }
}

function teardownPinnedObservers(tracker: GalleryAuthTracker): void {
  if (tracker.unsubscribePinCache) {
    tracker.unsubscribePinCache();
    tracker.unsubscribePinCache = null;
  }
  if (tracker.pinnedSessionBinding) {
    tracker.pinnedSessionBinding.unsubscribe();
    tracker.pinnedSessionBinding = null;
  }
  if (tracker.pinnedIdentityBinding) {
    tracker.pinnedIdentityBinding.unsubscribe();
    tracker.pinnedIdentityBinding = null;
  }
}

function attachAuthTrackerPin(queryClient: QueryClient): () => void {
  const tracker = syncAuthTracker(queryClient);
  tracker.pinnedRefCount += 1;
  // Passive QueryObservers (`enabled: false`) prevent TanStack Query's 300s
  // GC timer from evicting session/identity entries out from under an active
  // gallery page or in-flight mutation, while rebinding cleanly if
  // `clearTeamHubQueries()` replaces the underlying Query instance.
  rebindPinnedObserver(queryClient, tracker, "session");
  rebindPinnedObserver(queryClient, tracker, "identity");
  if (!tracker.unsubscribePinCache) {
    tracker.unsubscribePinCache = queryClient
      .getQueryCache()
      .subscribe((event) => {
        if (tracker.pinnedRefCount <= 0) return;
        if (event?.type !== "added" && event?.type !== "removed") return;
        const key = event.query?.queryKey;
        if (isExactTeamHubQueryKey(key, "session")) {
          if (event.type === "removed") {
            if (tracker.pinnedSessionBinding?.query === event.query) {
              tracker.pinnedSessionBinding.unsubscribe();
              tracker.pinnedSessionBinding = null;
            }
          } else {
            rebindPinnedObserver(queryClient, tracker, "session");
          }
        } else if (isExactTeamHubQueryKey(key, "identity")) {
          if (event.type === "removed") {
            if (tracker.pinnedIdentityBinding?.query === event.query) {
              tracker.pinnedIdentityBinding.unsubscribe();
              tracker.pinnedIdentityBinding = null;
            }
          } else {
            rebindPinnedObserver(queryClient, tracker, "identity");
          }
        }
      });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    tracker.pinnedRefCount = Math.max(0, tracker.pinnedRefCount - 1);
    if (tracker.pinnedRefCount === 0) {
      teardownPinnedObservers(tracker);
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
  return JSON.stringify([tenantId, tracker.authGeneration]);
}

/**
 * Reactively observes the authenticated `(tenantId, authGeneration)` scope
 * directly from `queryClient`'s query cache (without issuing extra requests),
 * pinning session/identity entries against 300s GC eviction while mounted.
 */
export function useGalleryAuthScope(
  queryClient: QueryClient,
  tenantId: string,
): string {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const releasePin = attachAuthTrackerPin(queryClient);
      const tracker = syncAuthTracker(queryClient);
      let lastNotifiedGen = tracker.authGeneration;
      const notifyIfChanged = () => {
        const next = syncAuthTracker(queryClient);
        if (next.authGeneration !== lastNotifiedGen) {
          lastNotifiedGen = next.authGeneration;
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

interface ActiveGalleryFetch {
  readonly filter: GalleryFilters;
  readonly isAuthoritativeClearRefresh: boolean;
  readonly isFullRefresh: boolean;
  readonly queryHash: string;
  readonly startedEpoch: number;
}

interface ActiveClearCommit {
  readonly epoch: number;
  readonly origin: TeamHubLibraryGalleryOriginFilter;
  readonly roomId?: string;
}

export interface GalleryUndoToken {
  invalidated: boolean;
}

interface PostRefreshReconcileEntry {
  readonly hiddenVersionIds: Set<string>;
  minHiddenCount: number;
  readonly tenantId: string;
}

interface GalleryScopeEpochs {
  latestClearEpoch: number;
  latestRestoreEpoch: number;
  mutationEpoch: number;
}

interface GalleryScopeCoordinator {
  activeAuthoritativeClearRefreshes: number;
  readonly activeClearRefetchSets: Set<Set<string>>;
  readonly clearCommits: ActiveClearCommit[];
  readonly epochs: GalleryScopeEpochs;
  fetchSequence: number;
  readonly hiddenTombstones: Map<string, number>;
  hideOverlappedPendingClear: boolean;
  inFlightClearCount: number;
  readonly inFlightFetches: Set<ActiveGalleryFetch>;
  inFlightHideCount: number;
  inFlightRestoreCount: number;
  readonly pendingClearRefreshQueryHashes: Set<string>;
  readonly pendingCommitQueries: Set<object>;
  readonly postRefreshReconcileByHash: Map<string, PostRefreshReconcileEntry>;
  releaseClearAuthPin: (() => void) | null;
  readonly stateListeners: Set<() => void>;
  readonly undoTokens: Set<GalleryUndoToken>;
  unsubscribeFetchCommitWatcher: (() => void) | null;
  unsubscribeProtectedRefreshWatcher: (() => void) | null;
  version: number;
}

interface PageReconcileOrigin {
  readonly locallyRemovedRoomById: ReadonlyMap<string, string | undefined>;
  readonly rawHiddenCount: number | undefined;
  readonly rawRooms: readonly TeamHubLibraryGalleryPage["rooms"][number][];
  readonly rawTotalCount: number | undefined;
}

// WeakMap-backed session epochs survive gallery unmount/remount coordinator
// eviction within the same QueryClient + authenticated session, while releasing
// automatically on session replacement or QueryClient GC.
const galleryScopeEpochs = new WeakMap<
  QueryClient,
  Map<string, GalleryScopeEpochs>
>();

function getOrCreateScopeEpochs(
  queryClient: QueryClient,
  scopeKey: string,
): GalleryScopeEpochs {
  let byScope = galleryScopeEpochs.get(queryClient);
  if (!byScope) {
    byScope = new Map<string, GalleryScopeEpochs>();
    galleryScopeEpochs.set(queryClient, byScope);
  }
  let epochs = byScope.get(scopeKey);
  if (!epochs) {
    epochs = { latestClearEpoch: 0, latestRestoreEpoch: 0, mutationEpoch: 0 };
    byScope.set(scopeKey, epochs);
  }
  return epochs;
}

// Per-Query / per-Page WeakMaps (zero permanent listeners, auto-GC'd):
// - `galleryQueryCommittedEpoch`: authoritative epoch published ONLY after a
//   full multi-page infinite query commits cleanly (never on partial page 1).
// - `galleryQueryPendingFetchEpoch`: provisional epoch discarded on error/cancel.
// - `galleryQueryNeedsReconcile`: unresolved reconciliation marker cleared ONLY
//   when an authoritative fresh GET commits (never by optimistic setQueryData).
// - `galleryQueryLatestFetchSeq`: guards against canceled/superseded fetches.
// - `galleryPageReconcileOrigin`: preserves raw server counts and locally
//   removed version IDs across page assembly so each Hide reconciles once.
let globalGalleryCommitSeq = 0;

const galleryQueryCommittedEpoch = new WeakMap<
  object,
  {
    readonly commitSeq: number;
    readonly epoch: number;
    readonly scopeKey: string;
  }
>();
const galleryQueryPendingFetchEpoch = new WeakMap<
  object,
  {
    readonly epoch: number;
    readonly isFullRefresh: boolean;
    readonly scopeKey: string;
    readonly tenantId: string;
  }
>();
const galleryQueryNeedsReconcile = new WeakMap<
  object,
  { readonly minAuthoritativeEpoch: number; readonly scopeKey: string }
>();
const galleryQueryLatestFetchSeq = new WeakMap<object, number>();
// Keyed on the stable Query instance (immune to TanStack Query's
// `replaceEqualDeep` structural sharing cloning page objects) -> maps each
// `pageParam` key to raw server counts + locally stripped IDs for that fetch.
const galleryQueryPageOrigins = new WeakMap<
  object,
  Map<string, PageReconcileOrigin>
>();

function pageOriginKey(pageParam: unknown): string {
  return typeof pageParam === "string" && pageParam.length > 0
    ? pageParam
    : "__page0__";
}

function getGalleryQueryDataEpoch(entry: object, scopeKey: string): number {
  const rec = galleryQueryCommittedEpoch.get(entry);
  return rec && rec.scopeKey === scopeKey ? rec.epoch : 0;
}

function getGalleryQueryCommitSeq(entry: object, scopeKey: string): number {
  const rec = galleryQueryCommittedEpoch.get(entry);
  return rec && rec.scopeKey === scopeKey ? rec.commitSeq : 0;
}

function queryNeedsAuthoritativeReconcile(
  entry: object,
  scopeKey: string,
): boolean {
  const rec = galleryQueryNeedsReconcile.get(entry);
  return rec !== undefined && rec.scopeKey === scopeKey;
}

const galleryCoordinators = new WeakMap<
  QueryClient,
  Map<string, GalleryScopeCoordinator>
>();

function peekGalleryCoordinator(
  queryClient: QueryClient,
  scopeKey: string,
): GalleryScopeCoordinator | undefined {
  return galleryCoordinators.get(queryClient)?.get(scopeKey);
}

function getOrCreateGalleryCoordinator(
  queryClient: QueryClient,
  scopeKey: string,
): GalleryScopeCoordinator {
  let byScope = galleryCoordinators.get(queryClient);
  if (!byScope) {
    byScope = new Map<string, GalleryScopeCoordinator>();
    galleryCoordinators.set(queryClient, byScope);
  }
  let entry = byScope.get(scopeKey);
  if (!entry) {
    entry = {
      activeAuthoritativeClearRefreshes: 0,
      activeClearRefetchSets: new Set(),
      clearCommits: [],
      epochs: getOrCreateScopeEpochs(queryClient, scopeKey),
      fetchSequence: 0,
      hiddenTombstones: new Map(),
      hideOverlappedPendingClear: false,
      inFlightClearCount: 0,
      inFlightFetches: new Set(),
      inFlightHideCount: 0,
      inFlightRestoreCount: 0,
      pendingClearRefreshQueryHashes: new Set(),
      pendingCommitQueries: new Set(),
      postRefreshReconcileByHash: new Map(),
      releaseClearAuthPin: null,
      stateListeners: new Set(),
      undoTokens: new Set(),
      unsubscribeFetchCommitWatcher: null,
      unsubscribeProtectedRefreshWatcher: null,
      version: 0,
    };
    byScope.set(scopeKey, entry);
  }
  return entry;
}

function teardownFetchCommitWatcher(
  coordinator: GalleryScopeCoordinator,
): void {
  if (coordinator.unsubscribeFetchCommitWatcher) {
    coordinator.unsubscribeFetchCommitWatcher();
    coordinator.unsubscribeFetchCommitWatcher = null;
  }
}

function ensureFetchCommitWatcher(
  queryClient: QueryClient,
  scopeKey: string,
  coordinator: GalleryScopeCoordinator,
): void {
  if (coordinator.unsubscribeFetchCommitWatcher) return;
  coordinator.unsubscribeFetchCommitWatcher = queryClient
    .getQueryCache()
    .subscribe((event) => {
      if (event?.type !== "updated" && event?.type !== "removed") return;
      const queryObj = event.query;
      if (!coordinator.pendingCommitQueries.has(queryObj)) return;
      if (event.type === "removed") {
        coordinator.pendingCommitQueries.delete(queryObj);
        galleryQueryPendingFetchEpoch.delete(queryObj);
        if (coordinator.pendingCommitQueries.size === 0) {
          teardownFetchCommitWatcher(coordinator);
          maybeEvictGalleryCoordinator(queryClient, scopeKey, coordinator);
        }
        return;
      }
      if (queryObj.state.fetchStatus !== "idle") {
        // Still fetching subsequent pages of an infinite query; never publish
        // a provisional epoch until the entire assembled result commits!
        return;
      }
      const action = event.action as
        | { readonly manual?: boolean; readonly type?: string }
        | undefined;
      if (action?.type === "success" && action.manual === true) {
        return;
      }
      const pending = galleryQueryPendingFetchEpoch.get(queryObj);
      galleryQueryPendingFetchEpoch.delete(queryObj);
      coordinator.pendingCommitQueries.delete(queryObj);

      if (
        action?.type === "success" &&
        pending &&
        pending.scopeKey === scopeKey &&
        getCurrentGalleryScopeKey(queryClient, pending.tenantId) === scopeKey
      ) {
        if (pending.isFullRefresh) {
          // ONLY a completed page-1-rooted (`pageParam == null`) refresh may
          // advance the full-query committed epoch, register Clear refetch
          // coverage, and clear unresolved reconciliation markers!
          globalGalleryCommitSeq += 1;
          galleryQueryCommittedEpoch.set(queryObj, {
            commitSeq: globalGalleryCommitSeq,
            epoch: pending.epoch,
            scopeKey,
          });
          const reconcileMarker = galleryQueryNeedsReconcile.get(queryObj);
          if (
            reconcileMarker &&
            reconcileMarker.scopeKey === scopeKey &&
            pending.epoch >= reconcileMarker.minAuthoritativeEpoch
          ) {
            galleryQueryNeedsReconcile.delete(queryObj);
          }
          for (const activeSet of coordinator.activeClearRefetchSets) {
            activeSet.add(queryObj.queryHash);
          }
        } else if (queryNeedsAuthoritativeReconcile(queryObj, scopeKey)) {
          // A standalone cursor-bearing Load More append succeeded while this
          // query STILL carries an unresolved reconciliation marker from an
          // earlier failed page-1 refresh: NEVER clear `needsReconcile` or
          // advance the prefix epoch; trigger one authoritative page-1-rooted
          // refresh so missing offset-boundary items or Retry remain reachable!
          void queryClient.invalidateQueries({
            predicate: (entry) => entry === queryObj,
            queryKey: libraryGalleryTenantQueryKey(pending.tenantId),
          });
        }
      }

      if (coordinator.pendingCommitQueries.size === 0) {
        teardownFetchCommitWatcher(coordinator);
        maybeEvictGalleryCoordinator(queryClient, scopeKey, coordinator);
      }
    });
}

function teardownProtectedRefreshWatcher(
  coordinator: GalleryScopeCoordinator,
): void {
  if (coordinator.unsubscribeProtectedRefreshWatcher) {
    coordinator.unsubscribeProtectedRefreshWatcher();
    coordinator.unsubscribeProtectedRefreshWatcher = null;
  }
}

function reconcileAssembledMultiPageData(
  assembled: GalleryData,
  reconcile: PostRefreshReconcileEntry,
  pageOrigins?: ReadonlyMap<string, PageReconcileOrigin>,
  hiddenTombstones?: ReadonlyMap<string, number>,
): GalleryData {
  const hiddenIds = reconcile.hiddenVersionIds;
  const rawPages = Array.isArray(assembled?.pages) ? assembled.pages : [];
  if (rawPages.length === 0) {
    return assembled;
  }

  const pageParams = Array.isArray(assembled?.pageParams)
    ? assembled.pageParams
    : [];
  const getOriginForIndex = (idx: number): PageReconcileOrigin | undefined =>
    pageOrigins?.get(pageOriginKey(pageParams[idx]));

  const rawFirst = rawPages[0]!;
  const rawLast = rawPages[rawPages.length - 1]!;
  const firstOrigin = getOriginForIndex(0);
  const lastOrigin = getOriginForIndex(rawPages.length - 1);
  const serverFirstHidden = firstOrigin
    ? firstOrigin.rawHiddenCount
    : typeof rawFirst.hidden_count === "number"
      ? rawFirst.hidden_count
      : undefined;
  const serverLastHidden = lastOrigin
    ? lastOrigin.rawHiddenCount
    : typeof rawLast.hidden_count === "number"
      ? rawLast.hidden_count
      : undefined;
  // Compare RAW server hidden_count (never local reconcilePageAgainstMutations
  // deltas) so a pre-Hide frozen page-2 snapshot delivered after overlapping
  // Hides is not mistaken for server evidence of newer counts.
  const rawLastIsNewer =
    rawPages.length > 1 &&
    serverLastHidden !== undefined &&
    serverFirstHidden !== undefined &&
    serverLastHidden > serverFirstHidden;

  let nextPages: TeamHubLibraryGalleryPage[];
  let changed: boolean;

  if (rawLastIsNewer) {
    // `rawLast`'s server response is strictly newer than `rawFirst`. Strip
    // `hiddenIds` from all pages and reconcile counts from `rawLast`'s raw
    // server counts minus unique hidden IDs present on `rawLast` AND any
    // earlier-page Hides committed AFTER `rawLast` froze (indicated when
    // `minHiddenCount` strictly exceeds `serverLastHidden + lastRemoved`).
    const lastRemovedRoomById = new Map<string, string | undefined>();
    if (lastOrigin) {
      for (const [id, room] of lastOrigin.locallyRemovedRoomById) {
        lastRemovedRoomById.set(id, room);
      }
    }
    const earlierOnlyRemovedRoomById = new Map<string, string | undefined>();
    const filteredPages = rawPages.map((page, idx) => {
      const items = validGalleryItems(page?.items);
      const nextItems = items.filter((item) => {
        const id = item.document_version_id;
        if (!hiddenIds.has(id)) return true;
        const room = item.parent_room_id ?? item.room_id;
        if (idx === rawPages.length - 1) {
          if (!lastRemovedRoomById.has(id)) {
            lastRemovedRoomById.set(id, room);
          }
        } else if (
          !lastRemovedRoomById.has(id) &&
          !earlierOnlyRemovedRoomById.has(id)
        ) {
          earlierOnlyRemovedRoomById.set(id, room);
        }
        return false;
      });
      return nextItems.length === items.length
        ? page
        : { ...page, items: nextItems };
    });
    for (let idx = 0; idx < rawPages.length - 1; idx += 1) {
      const origin = getOriginForIndex(idx);
      if (origin) {
        for (const [id, room] of origin.locallyRemovedRoomById) {
          if (
            hiddenIds.has(id) &&
            !lastRemovedRoomById.has(id) &&
            !earlierOnlyRemovedRoomById.has(id)
          ) {
            earlierOnlyRemovedRoomById.set(id, room);
          }
        }
      }
    }

    // If `rawLast` was frozen mid-Hide (e.g. after Hide ver-33 -> hidden=3,
    // before Hide ver-1 -> minHiddenCount=4), deduct the exact missing count
    // of most-recently-committed earlier-page Hides so Total and Hidden match
    // `30/4` instead of leaving `31/4`.
    const lastAdjustedHidden = serverLastHidden + lastRemovedRoomById.size;
    const unreflectedEarlierCount =
      reconcile.minHiddenCount > lastAdjustedHidden
        ? Math.min(
            earlierOnlyRemovedRoomById.size,
            reconcile.minHiddenCount - lastAdjustedHidden,
          )
        : 0;
    const totalDeductionsRoomById = new Map<string, string | undefined>(
      lastRemovedRoomById,
    );
    if (unreflectedEarlierCount > 0) {
      const sortedEarlier = [...earlierOnlyRemovedRoomById.entries()].sort(
        (a, b) =>
          (hiddenTombstones?.get(b[0]) ?? 0) -
          (hiddenTombstones?.get(a[0]) ?? 0),
      );
      for (let i = 0; i < unreflectedEarlierCount; i += 1) {
        const [id, room] = sortedEarlier[i]!;
        totalDeductionsRoomById.set(id, room);
      }
    }

    const lastPerRoom = new Map<string, number>();
    for (const room of totalDeductionsRoomById.values()) {
      if (room) {
        lastPerRoom.set(room, (lastPerRoom.get(room) ?? 0) + 1);
      }
    }
    const baseRooms = lastOrigin
      ? lastOrigin.rawRooms
      : validGalleryRooms(rawLast.rooms);
    const nextRooms: TeamHubLibraryGalleryPage["rooms"][number][] = [];
    for (const room of baseRooms) {
      const currentCount =
        typeof room.image_count === "number" ? room.image_count : 0;
      const remaining = currentCount - (lastPerRoom.get(room.id) ?? 0);
      if (remaining > 0) {
        nextRooms.push(
          lastPerRoom.has(room.id) ? { ...room, image_count: remaining } : room,
        );
      }
    }
    const baseLastTotal = lastOrigin
      ? lastOrigin.rawTotalCount
      : typeof rawLast.total_count === "number"
        ? rawLast.total_count
        : undefined;
    const authoritativeHidden = serverLastHidden + totalDeductionsRoomById.size;
    const authoritativeTotal =
      baseLastTotal !== undefined
        ? Math.max(0, baseLastTotal - totalDeductionsRoomById.size)
        : rawFirst.total_count;

    changed = true;
    nextPages = filteredPages.map((page) => ({
      ...page,
      hidden_count: authoritativeHidden,
      rooms: nextRooms,
      total_count: authoritativeTotal,
    }));
  } else {
    // All pages share the same server snapshot generation (or single page):
    // deduplicate unique removed IDs across both newly stripped items and items
    // already locally stripped by reconcilePageAgainstMutations so every
    // overlapping Hide adjusts total_count and hidden_count exactly once!
    const allRemovedRoomById = new Map<string, string | undefined>();
    let hasLocalPreStripped = false;
    for (let idx = 0; idx < rawPages.length; idx += 1) {
      const origin = getOriginForIndex(idx);
      if (origin && origin.locallyRemovedRoomById.size > 0) {
        hasLocalPreStripped = true;
        for (const [id, room] of origin.locallyRemovedRoomById) {
          if (!allRemovedRoomById.has(id)) {
            allRemovedRoomById.set(id, room);
          }
        }
      }
    }
    let strippedAnyNow = false;
    const filteredPages = rawPages.map((page) => {
      const items = validGalleryItems(page?.items);
      const nextItems = items.filter((item) => {
        const id = item.document_version_id;
        if (!hiddenIds.has(id)) return true;
        strippedAnyNow = true;
        if (!allRemovedRoomById.has(id)) {
          allRemovedRoomById.set(id, item.parent_room_id ?? item.room_id);
        }
        return false;
      });
      return nextItems.length === items.length
        ? page
        : { ...page, items: nextItems };
    });

    if (!strippedAnyNow && !hasLocalPreStripped) {
      changed = false;
      nextPages = rawPages;
    } else {
      const perRoom = new Map<string, number>();
      for (const room of allRemovedRoomById.values()) {
        if (room) {
          perRoom.set(room, (perRoom.get(room) ?? 0) + 1);
        }
      }
      const baseRooms = firstOrigin
        ? firstOrigin.rawRooms
        : validGalleryRooms(rawFirst.rooms);
      const nextRooms: TeamHubLibraryGalleryPage["rooms"][number][] = [];
      for (const room of baseRooms) {
        const currentCount =
          typeof room.image_count === "number" ? room.image_count : 0;
        const remaining = currentCount - (perRoom.get(room.id) ?? 0);
        if (remaining > 0) {
          nextRooms.push(
            perRoom.has(room.id) ? { ...room, image_count: remaining } : room,
          );
        }
      }
      const baseFirstTotal = firstOrigin
        ? firstOrigin.rawTotalCount
        : typeof rawFirst.total_count === "number"
          ? rawFirst.total_count
          : undefined;
      const authoritativeHidden =
        serverFirstHidden !== undefined
          ? serverFirstHidden + allRemovedRoomById.size
          : undefined;
      const authoritativeTotal =
        baseFirstTotal !== undefined
          ? Math.max(0, baseFirstTotal - allRemovedRoomById.size)
          : rawFirst.total_count;

      changed = true;
      nextPages = filteredPages.map((page) => ({
        ...page,
        ...(authoritativeHidden !== undefined
          ? { hidden_count: authoritativeHidden }
          : {}),
        rooms: nextRooms,
        ...(authoritativeTotal !== undefined
          ? { total_count: authoritativeTotal }
          : {}),
      }));
    }
  }

  // Preserve the known post-Hide tenant `hidden_count` floor on stale single-
  // or multi-page responses (e.g. a pre-Hide Generated refresh returning 2
  // after Hide A on All raised hidden_count to 3) without double-counting
  // responses that already reflect the Hide (`hidden_count >= minHiddenCount`).
  if (reconcile.minHiddenCount > 0) {
    const first = nextPages[0]!;
    const firstHidden =
      typeof first.hidden_count === "number" ? first.hidden_count : undefined;
    if (firstHidden !== undefined && firstHidden < reconcile.minHiddenCount) {
      changed = true;
      nextPages = nextPages.map((page, idx) =>
        idx === 0 ||
        (typeof page.hidden_count === "number" &&
          page.hidden_count < reconcile.minHiddenCount)
          ? { ...page, hidden_count: reconcile.minHiddenCount }
          : page,
      );
    }
  }

  if (!changed) {
    return clampTotalCountToLoaded(assembled);
  }
  return clampTotalCountToLoaded({ ...assembled, pages: nextPages });
}

function retireProtectedRefreshHash(
  queryClient: QueryClient,
  scopeKey: string,
  coordinator: GalleryScopeCoordinator,
  qHash: string,
  runPostReconcile: boolean,
): void {
  coordinator.pendingClearRefreshQueryHashes.delete(qHash);
  const reconcile = coordinator.postRefreshReconcileByHash.get(qHash);
  coordinator.postRefreshReconcileByHash.delete(qHash);
  if (
    coordinator.pendingClearRefreshQueryHashes.size === 0 &&
    coordinator.postRefreshReconcileByHash.size === 0
  ) {
    teardownProtectedRefreshWatcher(coordinator);
  }
  if (
    runPostReconcile &&
    reconcile &&
    getCurrentGalleryScopeKey(queryClient, reconcile.tenantId) === scopeKey
  ) {
    // Reconcile the assembled result against committed Hide tombstones and
    // raw per-page counts synchronously BEFORE React flushes, then mark the
    // Query as requiring an authoritative refresh (never cleared by optimistic
    // setQueryData) and invalidate for authoritative server convergence.
    if (reconcile.hiddenVersionIds.size > 0) {
      const cached = queryClient.getQueryCache().get(qHash);
      if (cached) {
        galleryQueryNeedsReconcile.set(cached, {
          minAuthoritativeEpoch: coordinator.epochs.mutationEpoch,
          scopeKey,
        });
        const pageOrigins = galleryQueryPageOrigins.get(cached);
        galleryQueryPageOrigins.delete(cached);
        const currentData = cached.state.data as GalleryData | undefined;
        if (currentData) {
          const patched = reconcileAssembledMultiPageData(
            currentData,
            reconcile,
            pageOrigins,
            coordinator.hiddenTombstones,
          );
          if (patched !== currentData) {
            queryClient.setQueryData(cached.queryKey, patched);
          }
        }
      }
    }
    // Synchronously mark the query invalidated (triggering an immediate
    // corrective GET if active, or marking stale for immediate refetch on
    // remount within the 30s freshness window).
    void queryClient.invalidateQueries({
      predicate: (entry) => entry.queryHash === qHash,
      queryKey: libraryGalleryTenantQueryKey(reconcile.tenantId),
    });
  }
  maybeEvictGalleryCoordinator(queryClient, scopeKey, coordinator);
}

function ensureProtectedRefreshWatcher(
  queryClient: QueryClient,
  scopeKey: string,
  coordinator: GalleryScopeCoordinator,
): void {
  if (coordinator.unsubscribeProtectedRefreshWatcher) return;
  coordinator.unsubscribeProtectedRefreshWatcher = queryClient
    .getQueryCache()
    .subscribe((event) => {
      if (event?.type !== "updated" && event?.type !== "removed") return;
      const qHash = event.query.queryHash;
      if (
        !coordinator.pendingClearRefreshQueryHashes.has(qHash) &&
        !coordinator.postRefreshReconcileByHash.has(qHash)
      ) {
        return;
      }
      if (event.type === "removed") {
        retireProtectedRefreshHash(
          queryClient,
          scopeKey,
          coordinator,
          qHash,
          false,
        );
        return;
      }
      const action = event.action as
        | { readonly manual?: boolean; readonly type?: string }
        | undefined;
      if (
        ((action?.type === "success" && action.manual !== true) ||
          action?.type === "error") &&
        event.query.state.fetchStatus === "idle"
      ) {
        retireProtectedRefreshHash(
          queryClient,
          scopeKey,
          coordinator,
          qHash,
          true,
        );
      }
    });
}

function maybeRetireIdleProtectedHashes(
  queryClient: QueryClient,
  scopeKey: string,
  coordinator: GalleryScopeCoordinator,
): void {
  if (
    coordinator.inFlightClearCount > 0 ||
    coordinator.inFlightHideCount > 0 ||
    coordinator.inFlightRestoreCount > 0 ||
    coordinator.inFlightFetches.size > 0 ||
    coordinator.activeAuthoritativeClearRefreshes > 0
  ) {
    return;
  }
  if (coordinator.pendingCommitQueries.size > 0) {
    for (const qObj of [...coordinator.pendingCommitQueries]) {
      const fetchStatus = (qObj as { state?: { fetchStatus?: string } }).state
        ?.fetchStatus;
      if (fetchStatus !== "fetching") {
        coordinator.pendingCommitQueries.delete(qObj);
        galleryQueryPendingFetchEpoch.delete(qObj);
      }
    }
    if (coordinator.pendingCommitQueries.size === 0) {
      teardownFetchCommitWatcher(coordinator);
    }
  }
  const trackedHashes = new Set<string>([
    ...coordinator.pendingClearRefreshQueryHashes,
    ...coordinator.postRefreshReconcileByHash.keys(),
  ]);
  for (const qHash of trackedHashes) {
    const cached = queryClient.getQueryCache().get(qHash);
    if (!cached || cached.state.fetchStatus !== "fetching") {
      retireProtectedRefreshHash(
        queryClient,
        scopeKey,
        coordinator,
        qHash,
        true,
      );
    }
  }
}

function notifyCoordinatorListeners(
  coordinator: GalleryScopeCoordinator,
): void {
  coordinator.version += 1;
  for (const listener of [...coordinator.stateListeners]) {
    listener();
  }
}

function maybeEvictGalleryCoordinator(
  queryClient: QueryClient,
  scopeKey: string,
  coordinator: GalleryScopeCoordinator,
): void {
  if (
    coordinator.inFlightClearCount > 0 ||
    coordinator.inFlightHideCount > 0 ||
    coordinator.inFlightRestoreCount > 0 ||
    coordinator.inFlightFetches.size > 0 ||
    coordinator.activeAuthoritativeClearRefreshes > 0 ||
    coordinator.postRefreshReconcileByHash.size > 0 ||
    coordinator.pendingCommitQueries.size > 0 ||
    coordinator.stateListeners.size > 0
  ) {
    return;
  }
  // Safe to clear temporary tombstones and clear commits once zero older
  // fetches, mutations, or pending post-refresh reconciliations remain in
  // flight for this scope. Session-scoped mutation/restore/clear epochs persist
  // in `galleryScopeEpochs` (WeakMap<QueryClient, ...>) across remounts, and
  // already-invalidated Undo tokens retain `token.invalidated = true`.
  teardownProtectedRefreshWatcher(coordinator);
  teardownFetchCommitWatcher(coordinator);
  coordinator.activeClearRefetchSets.clear();
  coordinator.hiddenTombstones.clear();
  coordinator.clearCommits.length = 0;
  coordinator.pendingClearRefreshQueryHashes.clear();
  coordinator.pendingCommitQueries.clear();
  coordinator.postRefreshReconcileByHash.clear();
  coordinator.hideOverlappedPendingClear = false;
  coordinator.undoTokens.clear();
  if (coordinator.releaseClearAuthPin) {
    coordinator.releaseClearAuthPin();
    coordinator.releaseClearAuthPin = null;
  }
  const byScope = galleryCoordinators.get(queryClient);
  if (byScope?.get(scopeKey) === coordinator) {
    byScope.delete(scopeKey);
    if (byScope.size === 0) {
      galleryCoordinators.delete(queryClient);
    }
  }
}

/** Test-only inspection helper verifying drained coordinators are evicted. */
export function getGalleryCoordinatorCountForTest(
  queryClient: QueryClient,
): number {
  return galleryCoordinators.get(queryClient)?.size ?? 0;
}

/** Test-only inspection helper verifying protected refresh hashes retire on idle. */
export function getGalleryProtectedHashCountForTest(
  queryClient: QueryClient,
): number {
  const byScope = galleryCoordinators.get(queryClient);
  if (!byScope) return 0;
  let total = 0;
  for (const coordinator of byScope.values()) {
    total += coordinator.pendingClearRefreshQueryHashes.size;
  }
  return total;
}

/** Test-only inspection helper verifying pending post-refresh reconciliations retire on idle. */
export function getGalleryPendingReconcileCountForTest(
  queryClient: QueryClient,
): number {
  const byScope = galleryCoordinators.get(queryClient);
  if (!byScope) return 0;
  let total = 0;
  for (const coordinator of byScope.values()) {
    total += coordinator.postRefreshReconcileByHash.size;
  }
  return total;
}

/** Test-only inspection helper verifying protected refresh watchers tear down on idle. */
export function hasGalleryProtectedRefreshWatcherForTest(
  queryClient: QueryClient,
): boolean {
  const byScope = galleryCoordinators.get(queryClient);
  if (!byScope) return false;
  for (const coordinator of byScope.values()) {
    if (coordinator.unsubscribeProtectedRefreshWatcher !== null) {
      return true;
    }
  }
  return false;
}

/** Test-only inspection helper verifying Clear fetch tracking retains 0 orphaned hashes. */
export function getGalleryActiveClearRefetchHashCountForTest(
  queryClient: QueryClient,
): number {
  const byScope = galleryCoordinators.get(queryClient);
  if (!byScope) return 0;
  let total = 0;
  for (const coordinator of byScope.values()) {
    for (const set of coordinator.activeClearRefetchSets) {
      total += set.size;
    }
  }
  return total;
}

/**
 * Test-only inspection helper verifying no coordinator set/map retains
 * evicted query hashes/objects while mounted on idle.
 */
export function getGalleryRetainedQueryHashCountForTest(
  queryClient: QueryClient,
): number {
  const byScope = galleryCoordinators.get(queryClient);
  if (!byScope) return 0;
  let total = 0;
  for (const coordinator of byScope.values()) {
    total += coordinator.pendingClearRefreshQueryHashes.size;
    total += coordinator.postRefreshReconcileByHash.size;
    total += coordinator.pendingCommitQueries.size;
    for (const set of coordinator.activeClearRefetchSets) {
      total += set.size;
    }
  }
  return total;
}

export function registerGalleryUndoToken(
  queryClient: QueryClient,
  scopeKey: string,
): { readonly release: () => void; readonly token: GalleryUndoToken } {
  const token: GalleryUndoToken = { invalidated: false };
  const coordinator = getOrCreateGalleryCoordinator(queryClient, scopeKey);
  coordinator.undoTokens.add(token);
  return {
    release: () => {
      // Explicitly revoke dismissed/released tokens so retained callbacks
      // invoked after dismissal (before or after Clear) dispatch 0 restores.
      token.invalidated = true;
      const existing = peekGalleryCoordinator(queryClient, scopeKey);
      if (existing) {
        existing.undoTokens.delete(token);
        maybeEvictGalleryCoordinator(queryClient, scopeKey, existing);
      }
    },
    token,
  };
}

export function invalidateGalleryUndoTokensForScope(
  queryClient: QueryClient,
  scopeKey: string,
): void {
  const existing = peekGalleryCoordinator(queryClient, scopeKey);
  if (!existing) return;
  for (const token of existing.undoTokens) {
    token.invalidated = true;
  }
  existing.undoTokens.clear();
  notifyCoordinatorListeners(existing);
  maybeEvictGalleryCoordinator(queryClient, scopeKey, existing);
}

export function tryAcquireGalleryClearLock(
  queryClient: QueryClient,
  scopeKey: string,
): boolean {
  const coordinator = getOrCreateGalleryCoordinator(queryClient, scopeKey);
  if (coordinator.inFlightClearCount > 0) {
    return false;
  }
  coordinator.inFlightClearCount += 1;
  if (!coordinator.releaseClearAuthPin) {
    coordinator.releaseClearAuthPin = attachAuthTrackerPin(queryClient);
  }
  notifyCoordinatorListeners(coordinator);
  return true;
}

export function releaseGalleryClearLock(
  queryClient: QueryClient,
  scopeKey: string,
): void {
  const coordinator = peekGalleryCoordinator(queryClient, scopeKey);
  if (!coordinator) return;
  coordinator.inFlightClearCount = Math.max(
    0,
    coordinator.inFlightClearCount - 1,
  );
  if (coordinator.inFlightClearCount === 0 && coordinator.releaseClearAuthPin) {
    coordinator.releaseClearAuthPin();
    coordinator.releaseClearAuthPin = null;
  }
  notifyCoordinatorListeners(coordinator);
  maybeRetireIdleProtectedHashes(queryClient, scopeKey, coordinator);
  maybeEvictGalleryCoordinator(queryClient, scopeKey, coordinator);
}

export function isGalleryClearInFlight(
  queryClient: QueryClient,
  scopeKey: string,
): boolean {
  return (
    (peekGalleryCoordinator(queryClient, scopeKey)?.inFlightClearCount ?? 0) > 0
  );
}

/**
 * Reactively observes whether a Clear POST is in flight for `(queryClient, scopeKey)`,
 * surviving component unmount/remount within the identical authenticated session.
 */
export function useGalleryClearPending(
  queryClient: QueryClient,
  scopeKey: string,
): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const coordinator = getOrCreateGalleryCoordinator(queryClient, scopeKey);
      coordinator.stateListeners.add(onStoreChange);
      return () => {
        coordinator.stateListeners.delete(onStoreChange);
        maybeEvictGalleryCoordinator(queryClient, scopeKey, coordinator);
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
  const coordinator = getOrCreateGalleryCoordinator(queryClient, scopeKey);
  let lastSeenClearEpoch = coordinator.epochs.latestClearEpoch;
  const wrapped = () => {
    if (coordinator.epochs.latestClearEpoch > lastSeenClearEpoch) {
      lastSeenClearEpoch = coordinator.epochs.latestClearEpoch;
      listener();
    }
  };
  coordinator.stateListeners.add(wrapped);
  return () => {
    coordinator.stateListeners.delete(wrapped);
    maybeEvictGalleryCoordinator(queryClient, scopeKey, coordinator);
  };
}

function itemMatchesClearCommit(
  item: TeamHubLibraryGalleryItem,
  commit: ActiveClearCommit,
): boolean {
  const originMatches =
    commit.origin === "all" || item.origin === commit.origin;
  const roomMatches =
    !commit.roomId ||
    item.room_id === commit.roomId ||
    item.parent_room_id === commit.roomId;
  return originMatches && roomMatches;
}

function reconcilePageAgainstMutations(
  page: TeamHubLibraryGalleryPage,
  coordinator: GalleryScopeCoordinator,
  startedEpoch: number,
  originQuery?: object,
  pageParam?: unknown,
): TeamHubLibraryGalleryPage {
  const newerClears = coordinator.clearCommits.filter(
    (commit) => commit.epoch > startedEpoch,
  );
  const removedRoomById = new Map<string, string | undefined>();
  const perRoom = new Map<string, number>();

  const currentItems = validGalleryItems(page?.items);
  const filteredItems = currentItems.filter((item) => {
    const id = item.document_version_id;
    const tombstoneEpoch = coordinator.hiddenTombstones.get(id);
    const hiddenAfterStart =
      tombstoneEpoch !== undefined && tombstoneEpoch > startedEpoch;
    const clearedAfterStart = newerClears.some((commit) =>
      itemMatchesClearCommit(item, commit),
    );
    if (!hiddenAfterStart && !clearedAfterStart) {
      return true;
    }
    if (!removedRoomById.has(id)) {
      const room = item.parent_room_id ?? item.room_id;
      removedRoomById.set(id, room);
      if (room) {
        perRoom.set(room, (perRoom.get(room) ?? 0) + 1);
      }
    }
    return false;
  });

  const baseHiddenCount =
    typeof page?.hidden_count === "number" ? page.hidden_count : undefined;

  if (removedRoomById.size === 0) {
    return page;
  }

  const rawRooms = validGalleryRooms(page?.rooms);
  const nextRooms: TeamHubLibraryGalleryPage["rooms"][number][] = [];
  for (const room of rawRooms) {
    const currentCount =
      typeof room.image_count === "number" ? room.image_count : 0;
    const remaining = currentCount - (perRoom.get(room.id) ?? 0);
    if (remaining > 0) {
      nextRooms.push({ ...room, image_count: remaining });
    }
  }

  const clearedAllVisible = newerClears.some(
    (commit) => commit.origin === "all" && !commit.roomId,
  );
  const baseTotalCount =
    typeof page?.total_count === "number" ? page.total_count : 0;

  const reconciled: TeamHubLibraryGalleryPage = {
    ...page,
    ...(baseHiddenCount !== undefined
      ? { hidden_count: baseHiddenCount + removedRoomById.size }
      : {}),
    items: filteredItems,
    ...(clearedAllVisible
      ? { page: { ...page.page, has_more: false, next_cursor: undefined } }
      : {}),
    rooms: nextRooms,
    total_count: clearedAllVisible
      ? 0
      : Math.max(0, baseTotalCount - removedRoomById.size),
  };
  if (originQuery) {
    let byParam = galleryQueryPageOrigins.get(originQuery);
    if (!byParam) {
      byParam = new Map<string, PageReconcileOrigin>();
      galleryQueryPageOrigins.set(originQuery, byParam);
    }
    byParam.set(pageOriginKey(pageParam), {
      locallyRemovedRoomById: removedRoomById,
      rawHiddenCount: baseHiddenCount,
      rawRooms,
      rawTotalCount:
        typeof page?.total_count === "number" ? page.total_count : undefined,
    });
  }
  return reconciled;
}

function withoutClearedScope(
  data: GalleryData,
  origin: TeamHubLibraryGalleryOriginFilter,
  roomId?: string,
  confirmedClearedCount = 0,
  filterCoversClearScope = false,
  queryScopeSubsetOfClearScope = false,
  wasNetworkRefetchedDuringClear = false,
  preClearHiddenBaseline = 0,
  hasAuthoritativePreClearBaseline = false,
  isStalePreRestore = false,
  sourcePreClearHiddenBaseline = 0,
): GalleryData {
  const rawPages = Array.isArray(data?.pages) ? data.pages : [];
  const matchingIds = new Set<string>();
  const commit: ActiveClearCommit = { epoch: 0, origin, roomId };
  for (const page of rawPages) {
    for (const item of validGalleryItems(page?.items)) {
      if (itemMatchesClearCommit(item, commit)) {
        matchingIds.add(item.document_version_id);
      }
    }
  }
  const updated = withoutVersions(data, matchingIds, 1);

  if (isStalePreRestore) {
    // This cached tab predates Restore All and never observed restored items:
    // reconcile its hidden_count to the post-Restore generation without
    // double-subtracting unloaded counts or collapsing pagination unless the
    // Clear scope strictly covers this query's entire filter scope.
    const reconciledHiddenCount =
      sourcePreClearHiddenBaseline + confirmedClearedCount;
    if (queryScopeSubsetOfClearScope) {
      return clampTotalCountToLoaded({
        ...updated,
        pages: updated.pages.map((page) => {
          const currentRooms = validGalleryRooms(page?.rooms);
          const nextRooms = roomId
            ? currentRooms.filter((room) => room.id !== roomId)
            : [];
          return {
            ...page,
            ...(typeof page?.hidden_count === "number"
              ? { hidden_count: reconciledHiddenCount }
              : {}),
            page: { ...page.page, has_more: false, next_cursor: undefined },
            rooms: nextRooms,
            total_count: 0,
          };
        }),
      });
    }
    return clampTotalCountToLoaded({
      ...updated,
      pages: updated.pages.map((page) => ({
        ...page,
        ...(typeof page?.hidden_count === "number"
          ? { hidden_count: reconciledHiddenCount }
          : {}),
      })),
    });
  }

  // Only treat a cached snapshot as already reflecting this Clear commit if it
  // has ZERO remaining matching items AND was fetched from the network during
  // this Clear AND its hidden_count meets the post-Clear threshold. For a
  // first-time query with no pre-Clear baseline of its own, never borrow a
  // potentially stale source-tab baseline to stack +confirmedClearedCount onto
  // a post-Clear server response.
  const firstPageHiddenCount =
    typeof rawPages[0]?.hidden_count === "number"
      ? rawPages[0].hidden_count
      : 0;
  const requiredPostClearHiddenCount = hasAuthoritativePreClearBaseline
    ? preClearHiddenBaseline + confirmedClearedCount
    : confirmedClearedCount;
  const alreadyReflectsClear =
    matchingIds.size === 0 &&
    wasNetworkRefetchedDuringClear &&
    firstPageHiddenCount >= requiredPostClearHiddenCount;
  const effectiveClearedCount = alreadyReflectsClear
    ? 0
    : confirmedClearedCount;
  const unloadedClearedCount = Math.max(
    0,
    effectiveClearedCount - matchingIds.size,
  );
  // Count surviving live cards so uncertain unloaded subtraction on wider
  // filters (like All during Clear Generated) can NEVER drive `total_count`
  // below rendered cards (e.g. to 0, hiding the Clear button).
  const survivingLoadedIds = new Set<string>();
  for (const page of updated.pages) {
    for (const item of validGalleryItems(page?.items)) {
      survivingLoadedIds.add(item.document_version_id);
    }
  }
  const survivingLoadedCount = survivingLoadedIds.size;

  // Decouple confirmed tenant `hidden_count` updates (ALWAYS apply when
  // `!alreadyReflectsClear && unloadedClearedCount > 0` so Hidden/Restore
  // stays visible and reachable) from uncertain wider-filter `total_count`
  // subtraction, while NEVER wiping `next_cursor`/`has_more` on wider filters.
  const canApplyUnloadedTotalDelta =
    unloadedClearedCount > 0 &&
    (queryScopeSubsetOfClearScope ||
      hasAuthoritativePreClearBaseline ||
      !wasNetworkRefetchedDuringClear ||
      firstPageHiddenCount < confirmedClearedCount);

  const withUnloadedReconciled =
    unloadedClearedCount > 0
      ? {
          ...updated,
          pages: updated.pages.map((page) => {
            const baseHiddenCount =
              typeof page?.hidden_count === "number"
                ? page.hidden_count
                : undefined;
            const baseTotalCount =
              typeof page?.total_count === "number" ? page.total_count : 0;
            const nextTotalCount = queryScopeSubsetOfClearScope
              ? 0
              : filterCoversClearScope && canApplyUnloadedTotalDelta
                ? Math.max(
                    survivingLoadedCount,
                    baseTotalCount - unloadedClearedCount,
                  )
                : baseTotalCount;
            const currentRooms = validGalleryRooms(page?.rooms);
            let nextRooms = currentRooms;
            if (filterCoversClearScope && canApplyUnloadedTotalDelta) {
              // Reconcile targeted room FIRST before any zero-total shortcut
              // so room-scoped Clear preserves unrelated room summaries (e.g.
              // `Other Room (7)`) even when the cleared room reaches 0 items!
              if (roomId) {
                nextRooms = [];
                for (const room of currentRooms) {
                  const baseCount =
                    typeof room.image_count === "number" ? room.image_count : 0;
                  const remaining =
                    room.id === roomId
                      ? baseCount - unloadedClearedCount
                      : baseCount;
                  if (remaining > 0) {
                    nextRooms.push(
                      room.id === roomId
                        ? { ...room, image_count: remaining }
                        : room,
                    );
                  }
                }
              } else if (nextTotalCount === 0) {
                nextRooms = [];
              } else if (currentRooms.length === 1) {
                const onlyRoom = currentRooms[0]!;
                const remaining =
                  (typeof onlyRoom.image_count === "number"
                    ? onlyRoom.image_count
                    : 0) - unloadedClearedCount;
                nextRooms =
                  remaining > 0
                    ? [{ ...onlyRoom, image_count: remaining }]
                    : [];
              }
            }
            // NEVER force `has_more = false` / wipe a valid `next_cursor` on a
            // wider filter (like All after Clear Generated) based on local
            // subtraction — even if computed `nextTotalCount` hits 0! Only
            // exhaust pagination when the cleared scope strictly covers this
            // query's entire filter scope.
            return {
              ...page,
              ...(baseHiddenCount !== undefined
                ? { hidden_count: baseHiddenCount + unloadedClearedCount }
                : {}),
              ...(filterCoversClearScope
                ? {
                    ...(queryScopeSubsetOfClearScope
                      ? {
                          page: {
                            ...page.page,
                            has_more: false,
                            next_cursor: undefined,
                          },
                        }
                      : {}),
                    rooms: nextRooms,
                    total_count: nextTotalCount,
                  }
                : {}),
            };
          }),
        }
      : updated;

  if (queryScopeSubsetOfClearScope) {
    return clampTotalCountToLoaded({
      ...withUnloadedReconciled,
      pages: withUnloadedReconciled.pages.map((page) => ({
        ...page,
        page: { ...page.page, has_more: false, next_cursor: undefined },
        ...(roomId
          ? {
              rooms: validGalleryRooms(page?.rooms).filter(
                (room) => room.id !== roomId,
              ),
            }
          : { rooms: [] }),
        total_count: 0,
      })),
    });
  }
  return clampTotalCountToLoaded(withUnloadedReconciled);
}

export function useLibraryGallery(tenantId: string, filters: GalleryFilters) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () => libraryGalleryQueryKey(tenantId, filters),
    [filters, tenantId],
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
      const startedScopeKey = getCurrentGalleryScopeKey(queryClient, tenantId);
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        startedScopeKey,
      );
      const qHash = hashKey(queryKey);
      const originQuery = queryClient
        .getQueryCache()
        .find({ exact: true, queryKey });
      coordinator.fetchSequence += 1;
      const fetchSeq = coordinator.fetchSequence;
      if (originQuery) {
        galleryQueryLatestFetchSeq.set(originQuery, fetchSeq);
        if (pageParam === undefined) {
          galleryQueryPageOrigins.delete(originQuery);
        }
      }
      const isOriginalFetchLive = (): boolean =>
        originQuery !== undefined &&
        queryClient.getQueryCache().find({ exact: true, queryKey }) ===
          originQuery &&
        originQuery.state.fetchStatus === "fetching" &&
        galleryQueryLatestFetchSeq.get(originQuery) === fetchSeq;
      if (coordinator.activeAuthoritativeClearRefreshes > 0) {
        coordinator.pendingClearRefreshQueryHashes.add(qHash);
        ensureProtectedRefreshWatcher(
          queryClient,
          startedScopeKey,
          coordinator,
        );
      }
      const prevPendingFetch = originQuery
        ? galleryQueryPendingFetchEpoch.get(originQuery)
        : undefined;
      const isFullRefreshFetch =
        pageParam === undefined ||
        (prevPendingFetch !== undefined &&
          prevPendingFetch.isFullRefresh &&
          prevPendingFetch.scopeKey === startedScopeKey);
      const fetchRecord: ActiveGalleryFetch = {
        filter: filters,
        isAuthoritativeClearRefresh:
          coordinator.activeAuthoritativeClearRefreshes > 0 ||
          coordinator.pendingClearRefreshQueryHashes.has(qHash),
        isFullRefresh: isFullRefreshFetch,
        queryHash: qHash,
        startedEpoch: coordinator.epochs.mutationEpoch,
      };
      const recordProvisionalCommitEpoch = (epoch: number) => {
        if (!originQuery) return;
        const prev = galleryQueryPendingFetchEpoch.get(originQuery);
        if (pageParam === undefined) {
          galleryQueryPendingFetchEpoch.set(originQuery, {
            epoch,
            isFullRefresh: true,
            scopeKey: startedScopeKey,
            tenantId,
          });
          coordinator.pendingCommitQueries.add(originQuery);
          ensureFetchCommitWatcher(queryClient, startedScopeKey, coordinator);
        } else if (
          prev &&
          prev.isFullRefresh &&
          prev.scopeKey === startedScopeKey
        ) {
          // Page 2+ of an active page-1-rooted refresh: keep `isFullRefresh: true`
          // with the minimum epoch across all fetched pages.
          galleryQueryPendingFetchEpoch.set(originQuery, {
            epoch: Math.min(prev.epoch, epoch),
            isFullRefresh: true,
            scopeKey: startedScopeKey,
            tenantId,
          });
          coordinator.pendingCommitQueries.add(originQuery);
          ensureFetchCommitWatcher(queryClient, startedScopeKey, coordinator);
        } else if (
          queryNeedsAuthoritativeReconcile(originQuery, startedScopeKey)
        ) {
          // Standalone cursor-bearing Load More append while `needsReconcile`
          // is still set: NEVER advance prefix epoch or clear `needsReconcile`,
          // and watch commit solely to schedule an authoritative page-1 refresh.
          galleryQueryPendingFetchEpoch.set(originQuery, {
            epoch: 0,
            isFullRefresh: false,
            scopeKey: startedScopeKey,
            tenantId,
          });
          coordinator.pendingCommitQueries.add(originQuery);
          ensureFetchCommitWatcher(queryClient, startedScopeKey, coordinator);
        }
      };
      coordinator.inFlightFetches.add(fetchRecord);
      try {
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
        // Stale-session & canceled/GC'd fetch fence: never commit or register
        // a fetch whose session changed or whose original Query was canceled,
        // superseded, or evicted from the QueryCache.
        if (
          getCurrentGalleryScopeKey(queryClient, tenantId) !== startedScopeKey
        ) {
          throw new DOMException("Gallery session changed", "AbortError");
        }
        if (!isOriginalFetchLive()) {
          throw new DOMException("Gallery query cancelled", "AbortError");
        }
        // Pre-Restore/Undo fence: if a Restore or Restore All committed while
        // this visible GET was in flight (e.g. a held initial All GET), never
        // overwrite the restored items with the stale pre-Restore snapshot.
        if (
          !filters.hiddenOnly &&
          coordinator.epochs.latestRestoreEpoch > fetchRecord.startedEpoch
        ) {
          const freshStartedEpoch = coordinator.epochs.mutationEpoch;
          const freshPage = await teamHubData(
            client.api.GET("/v0/tenants/{tenantId}/library/gallery", {
              params: {
                path: { tenantId },
                query: {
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
            getCurrentGalleryScopeKey(queryClient, tenantId) !== startedScopeKey
          ) {
            throw new DOMException("Gallery session changed", "AbortError");
          }
          if (!isOriginalFetchLive()) {
            throw new DOMException("Gallery query cancelled", "AbortError");
          }
          recordProvisionalCommitEpoch(freshStartedEpoch);
          return reconcilePageAgainstMutations(
            freshPage,
            coordinator,
            freshStartedEpoch,
            originQuery,
            pageParam,
          );
        }
        recordProvisionalCommitEpoch(fetchRecord.startedEpoch);
        if (filters.hiddenOnly) {
          return page;
        }
        return reconcilePageAgainstMutations(
          page,
          coordinator,
          fetchRecord.startedEpoch,
          originQuery,
          pageParam,
        );
      } finally {
        coordinator.inFlightFetches.delete(fetchRecord);
        if (
          coordinator.pendingClearRefreshQueryHashes.has(qHash) ||
          coordinator.postRefreshReconcileByHash.has(qHash)
        ) {
          queueMicrotask(() => {
            const cachedQuery = queryClient.getQueryCache().get(qHash);
            if (!cachedQuery || cachedQuery.state.fetchStatus !== "fetching") {
              retireProtectedRefreshHash(
                queryClient,
                startedScopeKey,
                coordinator,
                qHash,
                true,
              );
            }
          });
        }
        maybeRetireIdleProtectedHashes(
          queryClient,
          startedScopeKey,
          coordinator,
        );
        maybeEvictGalleryCoordinator(queryClient, startedScopeKey, coordinator);
      }
    },
    queryKey,
    staleTime: 30_000,
  });

  const authScopeKey = useGalleryAuthScope(queryClient, tenantId);
  const tenantKey = libraryGalleryTenantQueryKey(tenantId);
  const hideKey = [...tenantKey, "hide", authScopeKey];
  const restoreKey = [...tenantKey, "restore", authScopeKey];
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
  // While a filter switch is fetching within the same tenant, keep the last
  // known tenant-scoped hidden_count so the Hidden (N) toggle never flickers.
  const cachedTenantHiddenCount =
    firstPage !== undefined
      ? undefined
      : queryClient
          .getQueriesData<InfiniteData<TeamHubLibraryGalleryPage>>({
            queryKey: libraryGalleryTenantQueryKey(tenantId),
          })
          .map(([, data]) => data?.pages[0]?.hidden_count)
          .find((count): count is number => typeof count === "number");
  const hiddenCount =
    (typeof firstPage?.hidden_count === "number"
      ? firstPage.hidden_count
      : undefined) ??
    cachedTenantHiddenCount ??
    0;
  const rooms = useMemo(
    () => validGalleryRooms(firstPage?.rooms),
    [firstPage?.rooms],
  );

  const hideMutation = useMutation<
    void,
    Error,
    { readonly documentVersionId: string; readonly targetTenantId?: string },
    {
      readonly hideStartedCommitSeq: number;
      readonly hideStartedEpoch: number;
      readonly originScopeKey: string;
      readonly overlappedFetchingQueries: ReadonlySet<object>;
      readonly releaseAuthPin: () => void;
      readonly sourceKey: readonly unknown[];
      readonly targetTenantId: string;
    }
  >({
    mutationKey: hideKey,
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
    onMutate: ({ targetTenantId }) => {
      const effectiveTenantId = targetTenantId ?? tenantId;
      const releaseAuthPin = attachAuthTrackerPin(queryClient);
      const originScopeKey = getCurrentGalleryScopeKey(
        queryClient,
        effectiveTenantId,
      );
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        originScopeKey,
      );
      const effectiveTenantKey =
        libraryGalleryTenantQueryKey(effectiveTenantId);
      const overlappedFetchingQueries = new Set<object>();
      for (const entry of queryClient
        .getQueryCache()
        .findAll({ queryKey: effectiveTenantKey })) {
        if (entry.queryKey[effectiveTenantKey.length] === "hidden") continue;
        if (entry.state.fetchStatus === "fetching") {
          overlappedFetchingQueries.add(entry);
        }
      }
      for (const fetchRecord of coordinator.inFlightFetches) {
        if (
          fetchRecord.isFullRefresh ||
          fetchRecord.isAuthoritativeClearRefresh
        ) {
          const cached = queryClient.getQueryCache().get(fetchRecord.queryHash);
          if (cached) {
            overlappedFetchingQueries.add(cached);
          }
        }
      }
      coordinator.inFlightHideCount += 1;
      return {
        hideStartedCommitSeq: globalGalleryCommitSeq,
        hideStartedEpoch: coordinator.epochs.mutationEpoch,
        originScopeKey,
        overlappedFetchingQueries,
        releaseAuthPin,
        sourceKey: queryKey,
        targetTenantId: effectiveTenantId,
      };
    },
    onSuccess: async (_, { documentVersionId }, context) => {
      const effectiveTenantId = context.targetTenantId;
      // Strict authenticated-session fence: drop stale-account/session settlements.
      if (
        getCurrentGalleryScopeKey(queryClient, effectiveTenantId) !==
        context.originScopeKey
      ) {
        return;
      }
      const coordinator = peekGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      if (!coordinator) {
        return;
      }

      const effectiveTenantKey =
        libraryGalleryTenantQueryKey(effectiveTenantId);
      coordinator.epochs.mutationEpoch += 1;
      const hideEpoch = coordinator.epochs.mutationEpoch;
      coordinator.hiddenTombstones.set(documentVersionId, hideEpoch);

      if (coordinator.inFlightClearCount > 0) {
        coordinator.hideOverlappedPendingClear = true;
      }

      // Protect ALL pages of active or pending multi-page post-Clear
      // authoritative refreshes (including remounted queries and page 2+),
      // plus any fetch started after a Clear that committed after this Hide began.
      const clearCommittedAfterHideStarted =
        coordinator.epochs.latestClearEpoch > context.hideStartedEpoch;
      const getAuthoritativeRefreshHashes = () => {
        const hashes = new Set<string>(
          coordinator.pendingClearRefreshQueryHashes,
        );
        for (const fetchRecord of coordinator.inFlightFetches) {
          if (
            fetchRecord.isAuthoritativeClearRefresh ||
            (clearCommittedAfterHideStarted &&
              fetchRecord.startedEpoch >= coordinator.epochs.latestClearEpoch)
          ) {
            hashes.add(fetchRecord.queryHash);
          }
        }
        return hashes;
      };

      const authoritativeBeforeCancel = getAuthoritativeRefreshHashes();
      const cancelledFetchingHashes = new Set<string>();
      for (const entry of queryClient.getQueryCache().findAll({
        queryKey: effectiveTenantKey,
      })) {
        if (
          entry.queryKey[effectiveTenantKey.length] !== "hidden" &&
          !authoritativeBeforeCancel.has(entry.queryHash) &&
          entry.state.fetchStatus === "fetching"
        ) {
          cancelledFetchingHashes.add(entry.queryHash);
        }
      }

      await queryClient.cancelQueries({
        predicate: (entry) =>
          entry.queryKey[effectiveTenantKey.length] !== "hidden" &&
          !authoritativeBeforeCancel.has(entry.queryHash),
        queryKey: effectiveTenantKey,
      });

      // Re-verify session fence after awaiting cancelQueries.
      if (
        getCurrentGalleryScopeKey(queryClient, effectiveTenantId) !==
        context.originScopeKey
      ) {
        return;
      }

      // Always remove the hidden version from cached visible filter queries
      // where it is present, deriving the known post-Hide tenant hidden_count
      // floor STRICTLY from the active source query (never borrowing max counts
      // from unrelated stale inactive search/filter caches!).
      const sourceHash = hashKey(context.sourceKey);
      let knownPostHideHiddenCount = 0;
      for (const entry of queryClient.getQueryCache().findAll({
        queryKey: effectiveTenantKey,
      })) {
        if (entry.queryKey[effectiveTenantKey.length] === "hidden") continue;
        const currentData = entry.state.data as GalleryData | undefined;
        if (!currentData) continue;
        const updated = withoutVersions(
          currentData,
          new Set([documentVersionId]),
          1,
        );
        if (updated !== currentData) {
          queryClient.setQueryData(entry.queryKey, updated);
          if (entry.queryHash === sourceHash) {
            const nextHidden = updated.pages[0]?.hidden_count;
            if (typeof nextHidden === "number") {
              knownPostHideHiddenCount = nextHidden;
            }
          }
        }
      }

      // For any protected Clear refresh that ALREADY settled while this DELETE
      // was in flight (e.g. server applied DELETE, delivered shifted offset
      // page 2, then returned DELETE ack), mark `needsReconcile` so the
      // invalidation below triggers one authoritative source refresh!
      const authoritativeAfterCancel = getAuthoritativeRefreshHashes();
      for (const entry of queryClient.getQueryCache().findAll({
        queryKey: effectiveTenantKey,
      })) {
        if (entry.queryKey[effectiveTenantKey.length] === "hidden") continue;
        if (
          authoritativeAfterCancel.has(entry.queryHash) &&
          entry.state.fetchStatus === "fetching"
        ) {
          let reconcileEntry = coordinator.postRefreshReconcileByHash.get(
            entry.queryHash,
          );
          if (!reconcileEntry) {
            reconcileEntry = {
              hiddenVersionIds: new Set<string>(),
              minHiddenCount: 0,
              tenantId: effectiveTenantId,
            };
            coordinator.postRefreshReconcileByHash.set(
              entry.queryHash,
              reconcileEntry,
            );
          }
          reconcileEntry.hiddenVersionIds.add(documentVersionId);
          if (knownPostHideHiddenCount > reconcileEntry.minHiddenCount) {
            reconcileEntry.minHiddenCount = knownPostHideHiddenCount;
          }
          ensureProtectedRefreshWatcher(
            queryClient,
            context.originScopeKey,
            coordinator,
          );
        } else if (
          !authoritativeAfterCancel.has(entry.queryHash) &&
          (context.overlappedFetchingQueries.has(entry) ||
            getGalleryQueryCommitSeq(entry, context.originScopeKey) >
              context.hideStartedCommitSeq)
        ) {
          galleryQueryNeedsReconcile.set(entry, {
            minAuthoritativeEpoch: hideEpoch,
            scopeKey: context.originScopeKey,
          });
        }
      }

      // Guarantee a replacement fetch whenever reconciliation cancelled any
      // active query OR the source query still carries an unresolved
      // reconciliation marker from an earlier failed corrective GET so missing
      // offset-shifted items and Retry stay reachable.
      void queryClient.invalidateQueries({
        predicate: (entry) =>
          (entry.queryHash !== sourceHash ||
            entry.state.data === undefined ||
            cancelledFetchingHashes.has(entry.queryHash) ||
            queryNeedsAuthoritativeReconcile(entry, context.originScopeKey)) &&
          !authoritativeAfterCancel.has(entry.queryHash),
        queryKey: effectiveTenantKey,
      });
    },
    onSettled: (_data, _error, _variables, context) => {
      if (!context) return;
      context.releaseAuthPin();
      const coordinator = peekGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      if (!coordinator) return;
      coordinator.inFlightHideCount = Math.max(
        0,
        coordinator.inFlightHideCount - 1,
      );
      maybeRetireIdleProtectedHashes(
        queryClient,
        context.originScopeKey,
        coordinator,
      );
      maybeEvictGalleryCoordinator(
        queryClient,
        context.originScopeKey,
        coordinator,
      );
    },
  });

  const restoreMutation = useMutation<
    TeamHubLibraryGalleryRestoreResult,
    Error,
    {
      readonly documentVersionId: string;
      readonly item?: TeamHubLibraryGalleryItem;
      readonly targetTenantId?: string;
    },
    {
      readonly originScopeKey: string;
      readonly releaseAuthPin: () => void;
      readonly targetTenantId: string;
    }
  >({
    mutationKey: restoreKey,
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
    onMutate: ({ targetTenantId }) => {
      const effectiveTenantId = targetTenantId ?? tenantId;
      const releaseAuthPin = attachAuthTrackerPin(queryClient);
      const originScopeKey = getCurrentGalleryScopeKey(
        queryClient,
        effectiveTenantId,
      );
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        originScopeKey,
      );
      coordinator.inFlightRestoreCount += 1;
      return {
        originScopeKey,
        releaseAuthPin,
        targetTenantId: effectiveTenantId,
      };
    },
    onSuccess: async (_result, { documentVersionId }, context) => {
      if (
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
        context.originScopeKey
      ) {
        return;
      }
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      // Even when a same-session Clear committed while this Restore/Undo POST
      // was in flight, the restore succeeded on the server—so keep stale toast
      // feedback suppressed in gallery-page.tsx while STILL revalidating
      // same-session caches to converge to the true server state.
      coordinator.epochs.mutationEpoch += 1;
      const restoreEpoch = coordinator.epochs.mutationEpoch;
      coordinator.epochs.latestRestoreEpoch = restoreEpoch;
      coordinator.hiddenTombstones.delete(documentVersionId);
      for (const reconcile of coordinator.postRefreshReconcileByHash.values()) {
        if (reconcile.hiddenVersionIds.delete(documentVersionId)) {
          reconcile.minHiddenCount =
            reconcile.hiddenVersionIds.size === 0
              ? 0
              : Math.max(0, reconcile.minHiddenCount - 1);
        }
      }
      const effectiveTenantKey = libraryGalleryTenantQueryKey(
        context.targetTenantId,
      );
      // Cancel any pre-Restore initial/background GETs so a held stale GET
      // cannot overwrite the restored image after Restore commits.
      await queryClient.cancelQueries({
        queryKey: effectiveTenantKey,
      });
      if (
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
        context.originScopeKey
      ) {
        return;
      }
      for (const entry of queryClient
        .getQueryCache()
        .findAll({ queryKey: effectiveTenantKey })) {
        if (
          entry.queryKey[effectiveTenantKey.length] !== "hidden" &&
          entry.state.data !== undefined
        ) {
          galleryQueryNeedsReconcile.set(entry, {
            minAuthoritativeEpoch: restoreEpoch,
            scopeKey: context.originScopeKey,
          });
        }
      }
      queryClient.setQueriesData<GalleryData>(
        {
          predicate: (entry) =>
            entry.queryKey[effectiveTenantKey.length] === "hidden",
          queryKey: effectiveTenantKey,
        },
        (data) =>
          data && withoutVersions(data, new Set([documentVersionId]), -1),
      );
      void queryClient.invalidateQueries({
        queryKey: effectiveTenantKey,
      });
    },
    onSettled: (_data, _error, _variables, context) => {
      if (!context) return;
      context.releaseAuthPin();
      const coordinator = peekGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      if (coordinator) {
        coordinator.inFlightRestoreCount = Math.max(
          0,
          coordinator.inFlightRestoreCount - 1,
        );
        maybeRetireIdleProtectedHashes(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
        maybeEvictGalleryCoordinator(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
      }
    },
  });

  const restoreAllMutation = useMutation<
    TeamHubLibraryGalleryRestoreAllResult,
    Error,
    { readonly targetTenantId?: string } | undefined,
    {
      readonly originScopeKey: string;
      readonly releaseAuthPin: () => void;
      readonly targetTenantId: string;
    }
  >({
    mutationFn: (variables) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/library/gallery/restore-all", {
          params: { path: { tenantId: variables?.targetTenantId ?? tenantId } },
        }),
      ),
    onMutate: (variables) => {
      const effectiveTenantId = variables?.targetTenantId ?? tenantId;
      const releaseAuthPin = attachAuthTrackerPin(queryClient);
      const originScopeKey = getCurrentGalleryScopeKey(
        queryClient,
        effectiveTenantId,
      );
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        originScopeKey,
      );
      coordinator.inFlightRestoreCount += 1;
      return {
        originScopeKey,
        releaseAuthPin,
        targetTenantId: effectiveTenantId,
      };
    },
    onSuccess: async (_result, _variables, context) => {
      if (
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
        context.originScopeKey
      ) {
        return;
      }
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      coordinator.epochs.mutationEpoch += 1;
      const restoreAllEpoch = coordinator.epochs.mutationEpoch;
      coordinator.epochs.latestRestoreEpoch = restoreAllEpoch;
      coordinator.hiddenTombstones.clear();
      coordinator.clearCommits.length = 0;
      for (const reconcile of coordinator.postRefreshReconcileByHash.values()) {
        reconcile.hiddenVersionIds.clear();
        reconcile.minHiddenCount = 0;
      }
      const effectiveTenantKey = libraryGalleryTenantQueryKey(
        context.targetTenantId,
      );
      await queryClient.cancelQueries({
        queryKey: effectiveTenantKey,
      });
      if (
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
        context.originScopeKey
      ) {
        return;
      }
      for (const entry of queryClient
        .getQueryCache()
        .findAll({ queryKey: effectiveTenantKey })) {
        if (
          entry.queryKey[effectiveTenantKey.length] !== "hidden" &&
          entry.state.data !== undefined
        ) {
          galleryQueryNeedsReconcile.set(entry, {
            minAuthoritativeEpoch: restoreAllEpoch,
            scopeKey: context.originScopeKey,
          });
        }
      }
      void queryClient.invalidateQueries({
        queryKey: effectiveTenantKey,
      });
    },
    onSettled: (_data, _error, _variables, context) => {
      if (!context) return;
      context.releaseAuthPin();
      const coordinator = peekGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      if (coordinator) {
        coordinator.inFlightRestoreCount = Math.max(
          0,
          coordinator.inFlightRestoreCount - 1,
        );
        maybeRetireIdleProtectedHashes(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
        maybeEvictGalleryCoordinator(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
      }
    },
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
    {
      readonly originScopeKey: string;
      readonly releaseAuthPin: () => void;
      readonly targetTenantId: string;
    }
  >({
    onMutate: ({ originScopeKey, targetTenantId }) => {
      const effectiveTenantId = targetTenantId ?? tenantId;
      const releaseAuthPin = attachAuthTrackerPin(queryClient);
      return {
        originScopeKey:
          originScopeKey ??
          getCurrentGalleryScopeKey(queryClient, effectiveTenantId),
        releaseAuthPin,
        targetTenantId: effectiveTenantId,
      };
    },
    mutationFn: async ({ origin, originScopeKey, roomId, targetTenantId }) => {
      const effectiveTenantId = targetTenantId ?? tenantId;
      const effectiveScopeKey =
        originScopeKey ??
        getCurrentGalleryScopeKey(queryClient, effectiveTenantId);
      const effectiveTenantKey =
        libraryGalleryTenantQueryKey(effectiveTenantId);
      const preClearCoordinator = getOrCreateGalleryCoordinator(
        queryClient,
        effectiveScopeKey,
      );
      const sourceQueryHash = hashKey(queryKey);
      const refetchedDuringClear = new Set<string>();
      const preClearHiddenByHash = new Map<string, number>();
      const staleContradictoryHashes = new Set<string>();
      let sourcePreClearHiddenBaseline = 0;
      let sourceCommitSeq = 0;
      let sourceDataUpdatedAt = 0;
      const sourceEntry = queryClient.getQueryCache().get(sourceQueryHash);
      if (
        sourceEntry &&
        sourceEntry.queryKey[effectiveTenantKey.length] !== "hidden" &&
        getGalleryQueryDataEpoch(sourceEntry, effectiveScopeKey) >=
          preClearCoordinator.epochs.latestRestoreEpoch
      ) {
        const sourceData = sourceEntry.state.data as GalleryData | undefined;
        const sourceHidden = sourceData?.pages?.[0]?.hidden_count;
        if (typeof sourceHidden === "number") {
          sourcePreClearHiddenBaseline = sourceHidden;
          sourceCommitSeq = getGalleryQueryCommitSeq(
            sourceEntry,
            effectiveScopeKey,
          );
          sourceDataUpdatedAt = sourceEntry.state.dataUpdatedAt;
        }
      }
      for (const entry of queryClient
        .getQueryCache()
        .findAll({ queryKey: effectiveTenantKey })) {
        if (entry.queryKey[effectiveTenantKey.length] !== "hidden") {
          const entryEpoch = getGalleryQueryDataEpoch(entry, effectiveScopeKey);
          if (entryEpoch < preClearCoordinator.epochs.latestRestoreEpoch) {
            // Obsolete pre-Restore cache snapshot: never capture stale
            // inactive-tab counts as a pre-Clear baseline.
            continue;
          }
          const existingData = entry.state.data as GalleryData | undefined;
          const existingHidden = existingData?.pages?.[0]?.hidden_count;
          if (typeof existingHidden === "number") {
            const entryCommitSeq = getGalleryQueryCommitSeq(
              entry,
              effectiveScopeKey,
            );
            const isOlderThanSource =
              entry.queryHash !== sourceQueryHash &&
              ((sourceCommitSeq > 0 && entryCommitSeq < sourceCommitSeq) ||
                (sourceDataUpdatedAt > 0 &&
                  entry.state.dataUpdatedAt < sourceDataUpdatedAt));
            if (
              isOlderThanSource &&
              existingHidden !== sourcePreClearHiddenBaseline
            ) {
              // Stale cached baseline contradicts the fresher active Clear
              // source query (e.g. another client restored items before Clear
              // started): reject this stale baseline so an auto-refetched fresh
              // response is not double-deducted!
              staleContradictoryHashes.add(entry.queryHash);
              continue;
            }
            preClearHiddenByHash.set(entry.queryHash, existingHidden);
          }
        }
      }
      preClearCoordinator.activeClearRefetchSets.add(refetchedDuringClear);
      // Immediately evict expired/removed search query hashes from this active
      // Clear's tracking structures even while the Clear POST is still pending!
      const unsubscribeClearTrackingCleanup = queryClient
        .getQueryCache()
        .subscribe((event) => {
          if (event?.type === "removed") {
            refetchedDuringClear.delete(event.query.queryHash);
            preClearHiddenByHash.delete(event.query.queryHash);
            staleContradictoryHashes.delete(event.query.queryHash);
          }
        });
      let result: TeamHubLibraryGalleryClearResult;
      try {
        result = await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/library/gallery/clear", {
            body: {
              origin,
              ...(roomId ? { room_id: roomId } : {}),
            },
            params: { path: { tenantId: effectiveTenantId } },
          }),
        );
      } finally {
        unsubscribeClearTrackingCleanup();
        preClearCoordinator.activeClearRefetchSets.delete(refetchedDuringClear);
      }
      // Strict authenticated-session fence: if account or session changed while
      // Clear POST was in flight, never mutate current session caches or Undo!
      if (
        getCurrentGalleryScopeKey(queryClient, effectiveTenantId) !==
        effectiveScopeKey
      ) {
        return result;
      }
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        effectiveScopeKey,
      );
      coordinator.epochs.mutationEpoch += 1;
      const clearEpoch = coordinator.epochs.mutationEpoch;
      coordinator.epochs.latestClearEpoch = clearEpoch;
      coordinator.clearCommits.push({ epoch: clearEpoch, origin, roomId });
      coordinator.hideOverlappedPendingClear = false;
      for (const token of coordinator.undoTokens) {
        token.invalidated = true;
      }
      coordinator.undoTokens.clear();
      notifyCoordinatorListeners(coordinator);

      // Cancel every pre-Clear visible fetch across ALL filters (including
      // inactive and initial queries) so stale snapshots cannot resurrect rows.
      await queryClient.cancelQueries({
        predicate: (entry) =>
          entry.queryKey[effectiveTenantKey.length] !== "hidden",
        queryKey: effectiveTenantKey,
      });

      if (
        getCurrentGalleryScopeKey(queryClient, effectiveTenantId) !==
        effectiveScopeKey
      ) {
        return result;
      }

      // Mark cached visible filter queries as awaiting their authoritative
      // post-Clear refresh so late Hides never cancel page 2+, and attach
      // completion watcher so every hash retires immediately on settlement.
      const visibleEntries = queryClient
        .getQueryCache()
        .findAll({ queryKey: effectiveTenantKey })
        .filter(
          (entry) => entry.queryKey[effectiveTenantKey.length] !== "hidden",
        );
      for (const entry of visibleEntries) {
        coordinator.pendingClearRefreshQueryHashes.add(entry.queryHash);
      }
      if (coordinator.pendingClearRefreshQueryHashes.size > 0) {
        ensureProtectedRefreshWatcher(
          queryClient,
          effectiveScopeKey,
          coordinator,
        );
      }

      const confirmedClearedCount =
        typeof result?.hidden_count === "number" &&
        Number.isInteger(result.hidden_count) &&
        result.hidden_count > 0
          ? result.hidden_count
          : 0;
      for (const entry of visibleEntries) {
        const currentData = entry.state.data as GalleryData | undefined;
        if (!currentData) continue;
        const wasNetworkRefetchedDuringClear = refetchedDuringClear.has(
          entry.queryHash,
        );
        const entryEpoch = getGalleryQueryDataEpoch(entry, effectiveScopeKey);
        const isStalePreRestore =
          entryEpoch < coordinator.epochs.latestRestoreEpoch ||
          (!wasNetworkRefetchedDuringClear &&
            staleContradictoryHashes.has(entry.queryHash));
        const hasAuthoritativePreClearBaseline =
          !isStalePreRestore && preClearHiddenByHash.has(entry.queryHash);
        const entryPreClearBaseline = hasAuthoritativePreClearBaseline
          ? preClearHiddenByHash.get(entry.queryHash)!
          : sourcePreClearHiddenBaseline;
        const entryOrigin = entry.queryKey[effectiveTenantKey.length + 1];
        const entryRoomId = entry.queryKey[effectiveTenantKey.length + 2];
        const entrySearchQuery = entry.queryKey[effectiveTenantKey.length + 3];
        const filterCoversClearScope =
          (entryOrigin === "all" || entryOrigin === origin) &&
          (!entryRoomId || entryRoomId === roomId) &&
          !entrySearchQuery;
        // True ONLY when the cleared scope strictly encompasses every item
        // this query can match (e.g. Clear All on any tab, Clear Generated on
        // Generated, or room-scoped Clear on that same room).
        const queryScopeSubsetOfClearScope =
          (origin === "all" || entryOrigin === origin) &&
          (!roomId || entryRoomId === roomId);
        const updated = withoutClearedScope(
          currentData,
          origin,
          roomId,
          confirmedClearedCount,
          filterCoversClearScope,
          queryScopeSubsetOfClearScope,
          wasNetworkRefetchedDuringClear,
          entryPreClearBaseline,
          hasAuthoritativePreClearBaseline,
          isStalePreRestore,
          sourcePreClearHiddenBaseline,
        );
        if (updated !== currentData) {
          queryClient.setQueryData(entry.queryKey, updated);
        }
        if (!queryScopeSubsetOfClearScope && confirmedClearedCount > 0) {
          galleryQueryNeedsReconcile.set(entry, {
            minAuthoritativeEpoch: clearEpoch,
            scopeKey: effectiveScopeKey,
          });
        }
      }
      return result;
    },
    onError: (_error, _variables, context) => {
      if (!context) return;
      if (
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
        context.originScopeKey
      ) {
        return;
      }
      const coordinator = peekGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      if (coordinator?.hideOverlappedPendingClear) {
        coordinator.hideOverlappedPendingClear = false;
        void queryClient.invalidateQueries({
          queryKey: libraryGalleryTenantQueryKey(context.targetTenantId),
        });
      }
    },
    onSuccess: async (_result, _variables, context) => {
      if (
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
        context.originScopeKey
      ) {
        return;
      }
      const coordinator = getOrCreateGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      const effectiveTenantKey = libraryGalleryTenantQueryKey(
        context.targetTenantId,
      );
      coordinator.activeAuthoritativeClearRefreshes += 1;
      try {
        await queryClient.invalidateQueries({
          queryKey: effectiveTenantKey,
        });
      } finally {
        coordinator.activeAuthoritativeClearRefreshes = Math.max(
          0,
          coordinator.activeAuthoritativeClearRefreshes - 1,
        );
        maybeRetireIdleProtectedHashes(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
        maybeEvictGalleryCoordinator(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
      }
    },
    onSettled: (_data, _error, _variables, context) => {
      if (!context) return;
      context.releaseAuthPin();
      const coordinator = peekGalleryCoordinator(
        queryClient,
        context.originScopeKey,
      );
      if (coordinator) {
        maybeRetireIdleProtectedHashes(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
        maybeEvictGalleryCoordinator(
          queryClient,
          context.originScopeKey,
          coordinator,
        );
      }
    },
  });

  return {
    clearMutation,
    hiddenCount,
    hideMutation,
    items,
    query,
    restoreAllMutation,
    restoreMutation,
    rooms,
    totalCount,
  };
}

// Bounded concurrency limiter so scrolling through 60+ gallery tiles never
// triggers a thundering herd of simultaneous authenticated image downloads.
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
  const next = pendingImageLoadQueue.shift();
  if (next) next();
}

export interface GalleryLoadedImage {
  readonly blob?: Blob;
  readonly failed: boolean;
  readonly loading: boolean;
  readonly src?: string;
}

/**
 * Loads one authenticated gallery image via `loadArtifactPreview`, obeying the
 * shared `artifactPreviewCache` revocation revision and bounded concurrency.
 */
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
