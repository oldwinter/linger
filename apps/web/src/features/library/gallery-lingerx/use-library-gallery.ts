// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  hashKey,
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { artifactPreviewCache } from "@/features/rooms/files/artifact-preview-cache";
import { loadArtifactPreview } from "@/features/rooms/files/artifact-preview-loader";
import { teamHubDocumentsQueryKey } from "@/features/teamhub/document-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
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
  if (!removed.size) return data;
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
  };
}

interface GalleryTenantCoordinator {
  activeClearPosts: number;
  clearSuccessEpoch: number;
  readonly clearEpochListeners: Set<() => void>;
  hideOverlappedPendingClear: boolean;
  inFlightAuthoritativeClearRefreshes: number;
}

const galleryCoordinators = new WeakMap<
  QueryClient,
  Map<string, GalleryTenantCoordinator>
>();

function getGalleryTenantCoordinator(
  queryClient: QueryClient,
  tenantId: string,
): GalleryTenantCoordinator {
  let byTenant = galleryCoordinators.get(queryClient);
  if (!byTenant) {
    byTenant = new Map<string, GalleryTenantCoordinator>();
    galleryCoordinators.set(queryClient, byTenant);
  }
  let entry = byTenant.get(tenantId);
  if (!entry) {
    entry = {
      activeClearPosts: 0,
      clearEpochListeners: new Set(),
      clearSuccessEpoch: 0,
      hideOverlappedPendingClear: false,
      inFlightAuthoritativeClearRefreshes: 0,
    };
    byTenant.set(tenantId, entry);
  }
  return entry;
}

function maybeEvictGalleryCoordinator(
  queryClient: QueryClient,
  tenantId: string,
  entry: GalleryTenantCoordinator,
): void {
  if (
    entry.activeClearPosts === 0 &&
    entry.inFlightAuthoritativeClearRefreshes === 0 &&
    !entry.hideOverlappedPendingClear &&
    entry.clearEpochListeners.size === 0 &&
    entry.clearSuccessEpoch === 0
  ) {
    galleryCoordinators.get(queryClient)?.delete(tenantId);
  }
}

export function getGalleryClearEpoch(
  queryClient: QueryClient,
  tenantId: string,
): number {
  return (
    galleryCoordinators.get(queryClient)?.get(tenantId)?.clearSuccessEpoch ?? 0
  );
}

export function subscribeGalleryClearEpoch(
  queryClient: QueryClient,
  tenantId: string,
  listener: () => void,
): () => void {
  const entry = getGalleryTenantCoordinator(queryClient, tenantId);
  entry.clearEpochListeners.add(listener);
  return () => {
    entry.clearEpochListeners.delete(listener);
    maybeEvictGalleryCoordinator(queryClient, tenantId, entry);
  };
}

function withoutClearedScope(
  data: GalleryData,
  origin: TeamHubLibraryGalleryOriginFilter,
  roomId?: string,
): GalleryData {
  const rawPages = Array.isArray(data?.pages) ? data.pages : [];
  const matchingIds = new Set<string>();
  for (const page of rawPages) {
    for (const item of validGalleryItems(page?.items)) {
      const originMatches = origin === "all" || item.origin === origin;
      const roomMatches =
        !roomId || item.room_id === roomId || item.parent_room_id === roomId;
      if (originMatches && roomMatches) {
        matchingIds.add(item.document_version_id);
      }
    }
  }
  const updated = withoutVersions(data, matchingIds, 1);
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
    queryFn: ({ pageParam }) =>
      teamHubData(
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
      ),
    queryKey,
    staleTime: 30_000,
  });

  const tenantKey = libraryGalleryTenantQueryKey(tenantId);
  const hideKey = [...tenantKey, "hide"];
  const restoreKey = [...tenantKey, "restore"];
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
    { readonly clearVersion: number; readonly sourceKey: readonly unknown[] }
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
      return {
        clearVersion: getGalleryClearEpoch(queryClient, effectiveTenantId),
        sourceKey: queryKey,
      };
    },
    onSuccess: async (_, { documentVersionId, targetTenantId }, context) => {
      const effectiveTenantId = targetTenantId ?? tenantId;
      const effectiveTenantKey =
        libraryGalleryTenantQueryKey(effectiveTenantId);
      const coordinator = getGalleryTenantCoordinator(
        queryClient,
        effectiveTenantId,
      );

      // A Clear succeeded after this Hide started (even across remounts), or an
      // authoritative post-Clear refresh is currently in flight: never cancel
      // Clear's refresh and never patch stale pre-Clear pages back into view.
      if (
        coordinator.clearSuccessEpoch !== context.clearVersion ||
        coordinator.inFlightAuthoritativeClearRefreshes > 0
      ) {
        if (coordinator.inFlightAuthoritativeClearRefreshes === 0) {
          void queryClient.invalidateQueries({
            queryKey: effectiveTenantKey,
          });
        }
        return;
      }

      if (coordinator.activeClearPosts > 0) {
        coordinator.hideOverlappedPendingClear = true;
      }

      // Cancel any stale pre-Clear background fetch so it cannot overwrite the
      // Hide removal if a pending Clear POST later fails.
      await queryClient.cancelQueries({
        exact: true,
        queryKey: context.sourceKey,
      });

      // Re-check after awaiting cancelQueries in case Clear succeeded concurrently.
      if (
        coordinator.clearSuccessEpoch !== context.clearVersion ||
        coordinator.inFlightAuthoritativeClearRefreshes > 0
      ) {
        if (coordinator.inFlightAuthoritativeClearRefreshes === 0) {
          void queryClient.invalidateQueries({
            queryKey: effectiveTenantKey,
          });
        }
        return;
      }

      queryClient.setQueriesData<GalleryData>(
        {
          predicate: (entry) =>
            entry.queryKey[effectiveTenantKey.length] !== "hidden",
          queryKey: effectiveTenantKey,
        },
        (data) =>
          data && withoutVersions(data, new Set([documentVersionId]), 1),
      );
      void queryClient.invalidateQueries({
        queryKey: effectiveTenantKey,
        predicate: (entry) => entry.queryHash !== hashKey(context.sourceKey),
      });
    },
  });

  const restoreMutation = useMutation<
    TeamHubLibraryGalleryRestoreResult,
    Error,
    {
      readonly documentVersionId: string;
      readonly item?: TeamHubLibraryGalleryItem;
      readonly targetTenantId?: string;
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
    onSuccess: (_result, { documentVersionId, targetTenantId }) => {
      const effectiveTenantKey = libraryGalleryTenantQueryKey(
        targetTenantId ?? tenantId,
      );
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
  });

  const restoreAllMutation = useMutation<
    TeamHubLibraryGalleryRestoreAllResult,
    Error,
    { readonly targetTenantId?: string } | undefined
  >({
    mutationFn: (variables) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/library/gallery/restore-all", {
          params: { path: { tenantId: variables?.targetTenantId ?? tenantId } },
        }),
      ),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({
        queryKey: libraryGalleryTenantQueryKey(
          variables?.targetTenantId ?? tenantId,
        ),
      });
    },
  });

  const clearMutation = useMutation<
    TeamHubLibraryGalleryClearResult,
    Error,
    {
      origin: TeamHubLibraryGalleryOriginFilter;
      roomId?: string;
      targetTenantId?: string;
    }
  >({
    mutationFn: async ({ origin, roomId, targetTenantId }) => {
      const effectiveTenantId = targetTenantId ?? tenantId;
      const effectiveTenantKey =
        libraryGalleryTenantQueryKey(effectiveTenantId);
      const coordinator = getGalleryTenantCoordinator(
        queryClient,
        effectiveTenantId,
      );
      coordinator.activeClearPosts += 1;
      try {
        const result = await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/library/gallery/clear", {
            body: {
              origin,
              ...(roomId ? { room_id: roomId } : {}),
            },
            params: { path: { tenantId: effectiveTenantId } },
          }),
        );
        // Immediately upon Clear POST succeeding (BEFORE awaiting the follow-up
        // refresh GET), advance the shared Clear epoch, notify listeners so
        // retained Undo callbacks reject immediately, and purge cleared items
        // from visible caches so stale rows never linger if refresh fails.
        coordinator.clearSuccessEpoch += 1;
        coordinator.hideOverlappedPendingClear = false;
        queryClient.setQueriesData<GalleryData>(
          {
            predicate: (entry) =>
              entry.queryKey[effectiveTenantKey.length] !== "hidden",
            queryKey: effectiveTenantKey,
          },
          (data) => data && withoutClearedScope(data, origin, roomId),
        );
        for (const listener of [...coordinator.clearEpochListeners]) {
          listener();
        }
        return result;
      } catch (error) {
        if (coordinator.hideOverlappedPendingClear) {
          coordinator.hideOverlappedPendingClear = false;
          void queryClient.invalidateQueries({
            queryKey: effectiveTenantKey,
          });
        }
        throw error;
      } finally {
        coordinator.activeClearPosts = Math.max(
          0,
          coordinator.activeClearPosts - 1,
        );
        maybeEvictGalleryCoordinator(
          queryClient,
          effectiveTenantId,
          coordinator,
        );
      }
    },
    onSuccess: async (_result, variables) => {
      const effectiveTenantId = variables.targetTenantId ?? tenantId;
      const effectiveTenantKey =
        libraryGalleryTenantQueryKey(effectiveTenantId);
      const coordinator = getGalleryTenantCoordinator(
        queryClient,
        effectiveTenantId,
      );
      coordinator.inFlightAuthoritativeClearRefreshes += 1;
      try {
        await queryClient.invalidateQueries({
          queryKey: effectiveTenantKey,
        });
      } finally {
        coordinator.inFlightAuthoritativeClearRefreshes = Math.max(
          0,
          coordinator.inFlightAuthoritativeClearRefreshes - 1,
        );
        maybeEvictGalleryCoordinator(
          queryClient,
          effectiveTenantId,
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
