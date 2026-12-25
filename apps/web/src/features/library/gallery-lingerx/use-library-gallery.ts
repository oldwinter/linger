// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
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
} from "@/features/teamhub/teamhub-types";

export const GALLERY_PAGE_SIZE = 30;

export interface GalleryFilters {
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
      const next = lastPage.page.has_more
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

  const items = useMemo(() => {
    const seen = new Set<string>();
    const deduped: TeamHubLibraryGalleryItem[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.document_version_id)) continue;
        seen.add(item.document_version_id);
        deduped.push(item);
      }
    }
    return deduped;
  }, [query.data?.pages]);

  const firstPage = query.data?.pages[0];
  const totalCount = firstPage?.total_count ?? 0;
  const rooms = firstPage?.rooms ?? [];

  const hideMutation = useMutation<
    void,
    Error,
    TeamHubLibraryGalleryItem,
    { previous?: InfiniteData<TeamHubLibraryGalleryPage> }
  >({
    mutationFn: (item) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
          {
            params: {
              path: {
                documentVersionId: item.document_version_id,
                tenantId,
              },
            },
          },
        ),
      ),
    onMutate: async (item) => {
      await queryClient.cancelQueries({ exact: true, queryKey });
      const previous =
        queryClient.getQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(
          queryKey,
        );
      if (previous) {
        const topRoomId = item.parent_room_id ?? item.room_id;
        queryClient.setQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(
          queryKey,
          {
            ...previous,
            pages: previous.pages.map((page, pageIndex) => ({
              ...page,
              items: page.items.filter(
                (candidate) =>
                  candidate.document_version_id !== item.document_version_id,
              ),
              rooms:
                pageIndex === 0
                  ? page.rooms
                      .map((room) =>
                        room.id === topRoomId
                          ? {
                              ...room,
                              image_count: Math.max(0, room.image_count - 1),
                            }
                          : room,
                      )
                      .filter((room) => room.image_count > 0)
                  : page.rooms,
              total_count: Math.max(0, page.total_count - 1),
            })),
          },
        );
      }
      return { previous };
    },
    onError: (_error, _item, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: libraryGalleryTenantQueryKey(tenantId),
        refetchType: "inactive",
      });
    },
  });

  const clearMutation = useMutation<
    TeamHubLibraryGalleryClearResult,
    Error,
    { origin: TeamHubLibraryGalleryOriginFilter; roomId?: string },
    { previous?: InfiniteData<TeamHubLibraryGalleryPage> }
  >({
    mutationFn: ({ origin, roomId }) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/library/gallery/clear", {
          body: {
            origin,
            ...(roomId ? { room_id: roomId } : {}),
          },
          params: { path: { tenantId } },
        }),
      ),
    onMutate: async () => {
      await queryClient.cancelQueries({ exact: true, queryKey });
      const previous =
        queryClient.getQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(
          queryKey,
        );
      if (previous) {
        queryClient.setQueryData<InfiniteData<TeamHubLibraryGalleryPage>>(
          queryKey,
          {
            pageParams: previous.pageParams.slice(0, 1),
            pages: [
              {
                items: [],
                page: { has_more: false },
                rooms: [],
                total_count: 0,
              },
            ],
          },
        );
      }
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: libraryGalleryTenantQueryKey(tenantId),
      });
    },
  });

  return {
    clearMutation,
    hideMutation,
    items,
    query,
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
