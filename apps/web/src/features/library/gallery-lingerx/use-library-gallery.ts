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

// Project pending hides/restores without replacing cached pages. A failed
// request then reveals only its own version, even after another mutation or filter change.
function withoutVersions(
  data: GalleryData,
  versionIds: ReadonlySet<string>,
  hiddenCountDirection: 1 | -1 | 0 = 0,
  minimumHiddenDelta = 0,
): GalleryData {
  if (!versionIds.size && minimumHiddenDelta <= 0) return data;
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
  const hiddenDelta = Math.max(removed.size, minimumHiddenDelta);
  if (!removed.size && (hiddenCountDirection === 0 || hiddenDelta === 0)) {
    return data;
  }
  return {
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
          ? (baseHiddenCount ?? 0) + hiddenDelta
          : hiddenCountDirection === -1
            ? Math.max(0, (baseHiddenCount ?? hiddenDelta) - hiddenDelta)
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
  };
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

interface GalleryAuthTracker {
  authGeneration: number;
  lastGlobalAuthGeneration: number;
  lastKnownAccountId: string;
  lastKnownSessionId: string;
  readonly listeners: Set<() => void>;
  pinnedRefCount: number;
  pinnedUnsubscribers: Array<() => void>;
  unsubscribeCache: (() => void) | null;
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
      pinnedRefCount: 0,
      pinnedUnsubscribers: [],
      unsubscribeCache: null,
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
      }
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
      }
    } else if (tracker.lastKnownSessionId === "") {
      tracker.lastKnownSessionId = sessionId;
    }
  }

  return tracker;
}

function attachAuthTrackerPin(queryClient: QueryClient): () => void {
  const tracker = syncAuthTracker(queryClient);
  tracker.pinnedRefCount += 1;
  if (tracker.pinnedRefCount === 1) {
    // Passive QueryObservers (`enabled: false`) prevent TanStack Query's 300s
    // GC timer from evicting session/identity entries out from under an active
    // gallery page or in-flight mutation, while issuing zero network requests.
    const sessionObserver = new QueryObserver(queryClient, {
      enabled: false,
      queryKey: teamHubSessionQueryKey,
    });
    const identityObserver = new QueryObserver(queryClient, {
      enabled: false,
      queryKey: teamHubIdentityQueryKey,
    });
    const unsubSession = sessionObserver.subscribe(() => {});
    const unsubIdentity = identityObserver.subscribe(() => {});
    tracker.pinnedUnsubscribers = [unsubSession, unsubIdentity];
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    tracker.pinnedRefCount = Math.max(0, tracker.pinnedRefCount - 1);
    if (tracker.pinnedRefCount === 0) {
      for (const unsub of tracker.pinnedUnsubscribers) {
        unsub();
      }
      tracker.pinnedUnsubscribers = [];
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

interface GalleryScopeCoordinator {
  activeAuthoritativeClearRefreshes: number;
  readonly clearCommits: ActiveClearCommit[];
  readonly hiddenTombstones: Map<string, number>;
  hideOverlappedPendingClear: boolean;
  inFlightClearCount: number;
  readonly inFlightFetches: Set<ActiveGalleryFetch>;
  inFlightHideCount: number;
  latestClearEpoch: number;
  latestRestoreEpoch: number;
  mutationEpoch: number;
  readonly pendingClearRefreshQueryHashes: Set<string>;
  releaseClearAuthPin: (() => void) | null;
  readonly stateListeners: Set<() => void>;
  readonly undoTokens: Set<GalleryUndoToken>;
  version: number;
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
      clearCommits: [],
      hiddenTombstones: new Map(),
      hideOverlappedPendingClear: false,
      inFlightClearCount: 0,
      inFlightFetches: new Set(),
      inFlightHideCount: 0,
      latestClearEpoch: 0,
      latestRestoreEpoch: 0,
      mutationEpoch: 0,
      pendingClearRefreshQueryHashes: new Set(),
      releaseClearAuthPin: null,
      stateListeners: new Set(),
      undoTokens: new Set(),
      version: 0,
    };
    byScope.set(scopeKey, entry);
  }
  return entry;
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
    coordinator.inFlightFetches.size > 0 ||
    coordinator.activeAuthoritativeClearRefreshes > 0 ||
    coordinator.stateListeners.size > 0
  ) {
    return;
  }
  // Safe to clear temporary tombstones and clear commits once zero older
  // fetches or mutations remain in flight for this scope. Already-invalidated
  // Undo tokens retain `token.invalidated = true` directly on their objects.
  coordinator.hiddenTombstones.clear();
  coordinator.clearCommits.length = 0;
  coordinator.pendingClearRefreshQueryHashes.clear();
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
  let lastSeenClearCommitCount = coordinator.clearCommits.length;
  const wrapped = () => {
    if (coordinator.clearCommits.length > lastSeenClearCommitCount) {
      lastSeenClearCommitCount = coordinator.clearCommits.length;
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
): TeamHubLibraryGalleryPage {
  const newerClears = coordinator.clearCommits.filter(
    (commit) => commit.epoch > startedEpoch,
  );
  const removed = new Set<string>();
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
    if (!removed.has(id)) {
      removed.add(id);
      const room = item.parent_room_id ?? item.room_id;
      if (room) {
        perRoom.set(room, (perRoom.get(room) ?? 0) + 1);
      }
    }
    return false;
  });

  // Reconcile global hidden_count independently of filter membership:
  // if a Hide committed after this GET started for an item outside this
  // filter's items list (e.g. uploaded Hide overlapping Generated refresh),
  // include those extra tombstones in hidden_count.
  let extraHiddenTombstones = 0;
  for (const [id, tombstoneEpoch] of coordinator.hiddenTombstones) {
    if (tombstoneEpoch > startedEpoch && !removed.has(id)) {
      extraHiddenTombstones += 1;
    }
  }

  const baseHiddenCount =
    typeof page?.hidden_count === "number" ? page.hidden_count : undefined;

  if (removed.size === 0) {
    if (extraHiddenTombstones > 0 && baseHiddenCount !== undefined) {
      return {
        ...page,
        hidden_count: baseHiddenCount + extraHiddenTombstones,
      };
    }
    return page;
  }

  const nextRooms: TeamHubLibraryGalleryPage["rooms"][number][] = [];
  for (const room of validGalleryRooms(page?.rooms)) {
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

  return {
    ...page,
    ...(baseHiddenCount !== undefined
      ? { hidden_count: baseHiddenCount + removed.size + extraHiddenTombstones }
      : {}),
    items: filteredItems,
    ...(clearedAllVisible
      ? { page: { ...page.page, has_more: false, next_cursor: undefined } }
      : {}),
    rooms: nextRooms,
    total_count: clearedAllVisible
      ? 0
      : Math.max(0, baseTotalCount - removed.size),
  };
}

function withoutClearedScope(
  data: GalleryData,
  origin: TeamHubLibraryGalleryOriginFilter,
  roomId?: string,
  minimumHiddenDelta = 0,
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
  const updated = withoutVersions(data, matchingIds, 1, minimumHiddenDelta);
  if (origin === "all" && !roomId) {
    return {
      ...updated,
      pages: updated.pages.map((page) => ({
        ...page,
        page: { ...page.page, has_more: false, next_cursor: undefined },
        total_count: 0,
      })),
    };
  }
  return updated;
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
      if (coordinator.activeAuthoritativeClearRefreshes > 0) {
        coordinator.pendingClearRefreshQueryHashes.add(qHash);
      }
      const fetchRecord: ActiveGalleryFetch = {
        filter: filters,
        isAuthoritativeClearRefresh:
          coordinator.activeAuthoritativeClearRefreshes > 0 ||
          coordinator.pendingClearRefreshQueryHashes.has(qHash),
        queryHash: qHash,
        startedEpoch: coordinator.mutationEpoch,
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
        // Stale-session fence: never commit an earlier session's GET into a
        // replacement account/session's gallery cache.
        if (
          getCurrentGalleryScopeKey(queryClient, tenantId) !== startedScopeKey
        ) {
          throw new DOMException("Gallery session changed", "AbortError");
        }
        // Pre-Restore/Undo fence: if a Restore or Restore All committed while
        // this visible GET was in flight (e.g. a held initial All GET), never
        // overwrite the restored items with the stale pre-Restore snapshot.
        if (
          !filters.hiddenOnly &&
          coordinator.latestRestoreEpoch > fetchRecord.startedEpoch
        ) {
          const freshStartedEpoch = coordinator.mutationEpoch;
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
          return reconcilePageAgainstMutations(
            freshPage,
            coordinator,
            freshStartedEpoch,
          );
        }
        if (filters.hiddenOnly) {
          return page;
        }
        return reconcilePageAgainstMutations(
          page,
          coordinator,
          fetchRecord.startedEpoch,
        );
      } finally {
        coordinator.inFlightFetches.delete(fetchRecord);
        if (coordinator.pendingClearRefreshQueryHashes.has(qHash)) {
          queueMicrotask(() => {
            const cachedQuery = queryClient.getQueryCache().get(qHash);
            if (!cachedQuery || cachedQuery.state.fetchStatus !== "fetching") {
              coordinator.pendingClearRefreshQueryHashes.delete(qHash);
              maybeEvictGalleryCoordinator(
                queryClient,
                startedScopeKey,
                coordinator,
              );
            }
          });
        }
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
  const totalCount =
    typeof firstPage?.total_count === "number" ? firstPage.total_count : 0;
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
      readonly hideStartedEpoch: number;
      readonly originScopeKey: string;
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
      coordinator.inFlightHideCount += 1;
      return {
        hideStartedEpoch: coordinator.mutationEpoch,
        originScopeKey,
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
      coordinator.mutationEpoch += 1;
      const hideEpoch = coordinator.mutationEpoch;
      coordinator.hiddenTombstones.set(documentVersionId, hideEpoch);

      if (coordinator.inFlightClearCount > 0) {
        coordinator.hideOverlappedPendingClear = true;
      }

      // Protect ALL pages of active or pending multi-page post-Clear
      // authoritative refreshes (including remounted queries and page 2+),
      // plus any fetch started after a Clear that committed after this Hide began.
      const clearCommittedAfterHideStarted =
        coordinator.latestClearEpoch > context.hideStartedEpoch;
      const getAuthoritativeRefreshHashes = () => {
        const hashes = new Set<string>(
          coordinator.pendingClearRefreshQueryHashes,
        );
        for (const fetchRecord of coordinator.inFlightFetches) {
          if (
            fetchRecord.isAuthoritativeClearRefresh ||
            (clearCommittedAfterHideStarted &&
              fetchRecord.startedEpoch >= coordinator.latestClearEpoch)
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

      // Always remove the hidden version from all cached visible filter queries
      // AND reconcile global hidden_count independently of filter membership
      // (so Generated reflects Hidden (N) even for an uploaded-image Hide).
      queryClient.setQueriesData<GalleryData>(
        {
          predicate: (entry) =>
            entry.queryKey[effectiveTenantKey.length] !== "hidden",
          queryKey: effectiveTenantKey,
        },
        (data) =>
          data && withoutVersions(data, new Set([documentVersionId]), 1, 1),
      );

      // Guarantee a replacement fetch whenever reconciliation cancelled any
      // active query (including context.sourceKey) so multi-page items and
      // Load More are never stranded.
      const authoritativeAfterCancel = getAuthoritativeRefreshHashes();
      void queryClient.invalidateQueries({
        predicate: (entry) =>
          (entry.queryHash !== hashKey(context.sourceKey) ||
            entry.state.data === undefined ||
            cancelledFetchingHashes.has(entry.queryHash)) &&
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
      readonly originClearEpoch: number;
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
      const coordinator = peekGalleryCoordinator(queryClient, originScopeKey);
      return {
        originClearEpoch: coordinator?.latestClearEpoch ?? 0,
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
      // If Clear succeeded while this Undo/Restore POST was in flight, do not
      // mutate current gallery caches with stale restoration state.
      if (coordinator.latestClearEpoch !== context.originClearEpoch) {
        return;
      }
      coordinator.mutationEpoch += 1;
      coordinator.latestRestoreEpoch = coordinator.mutationEpoch;
      coordinator.hiddenTombstones.delete(documentVersionId);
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
          context.originScopeKey ||
        coordinator.latestClearEpoch !== context.originClearEpoch
      ) {
        return;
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
      readonly originClearEpoch: number;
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
      const coordinator = peekGalleryCoordinator(queryClient, originScopeKey);
      return {
        originClearEpoch: coordinator?.latestClearEpoch ?? 0,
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
      if (coordinator.latestClearEpoch !== context.originClearEpoch) {
        return;
      }
      coordinator.mutationEpoch += 1;
      coordinator.latestRestoreEpoch = coordinator.mutationEpoch;
      coordinator.hiddenTombstones.clear();
      const effectiveTenantKey = libraryGalleryTenantQueryKey(
        context.targetTenantId,
      );
      await queryClient.cancelQueries({
        queryKey: effectiveTenantKey,
      });
      if (
        getCurrentGalleryScopeKey(queryClient, context.targetTenantId) !==
          context.originScopeKey ||
        coordinator.latestClearEpoch !== context.originClearEpoch
      ) {
        return;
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
      const result = await teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/library/gallery/clear", {
          body: {
            origin,
            ...(roomId ? { room_id: roomId } : {}),
          },
          params: { path: { tenantId: effectiveTenantId } },
        }),
      );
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
      coordinator.mutationEpoch += 1;
      const clearEpoch = coordinator.mutationEpoch;
      coordinator.latestClearEpoch = clearEpoch;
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

      // Mark all cached visible filter queries (including inactive multi-page
      // queries that may remount after Clear finishes) as awaiting their
      // authoritative post-Clear refresh so late Hides never cancel page 2+.
      for (const entry of queryClient.getQueryCache().findAll({
        queryKey: effectiveTenantKey,
      })) {
        if (entry.queryKey[effectiveTenantKey.length] !== "hidden") {
          coordinator.pendingClearRefreshQueryHashes.add(entry.queryHash);
        }
      }

      queryClient.setQueriesData<GalleryData>(
        {
          predicate: (entry) =>
            entry.queryKey[effectiveTenantKey.length] !== "hidden",
          queryKey: effectiveTenantKey,
        },
        (data) =>
          data &&
          withoutClearedScope(data, origin, roomId, result.hidden_count),
      );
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
