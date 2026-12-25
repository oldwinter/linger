import {
  type InfiniteData,
  type UseQueryResult,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { useEffect } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocumentPage,
  TeamHubMyDocumentTree,
} from "@/features/teamhub/teamhub-types";

import type { LibraryRowDocument } from "./library-document-results";
import {
  filterDocumentTreeItems,
  libraryDocumentsQueryKey,
} from "./library-queries";
import {
  folderChildren,
  folderDescendantDocuments,
  folderDescendantFolders,
  folderTrail,
} from "./library-folder-browser";
import type { WorkspaceTab } from "./library-workspace-tabs";

export type LibraryView = "owned" | "recent" | "shared";

interface LibraryFolderLevelInput {
  client: TeamHubClient;
  includeOwnedSources?: boolean;
  requestedFolder: string | null;
  searchQuery?: string;
  tab: WorkspaceTab;
  tenantId: string;
  tree: UseQueryResult<TeamHubMyDocumentTree, Error>;
}

/**
 * The open folder level of the active tab; Shared with me rows join their
 * "Visible in" sources from the smart view (and My pages optionally joins them
 * when filtering by Unlinked).
 */
export function useLibraryFolderLevel({
  client,
  includeOwnedSources = false,
  requestedFolder,
  searchQuery,
  tab,
  tenantId,
  tree,
}: LibraryFolderLevelInput) {
  const sharedTree = useQuery({
    enabled: tab === "shared",
    queryFn: async () => {
      const data = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/me/shared-document-tree", {
          params: { path: { tenantId } },
        }),
      );
      return { ...data, items: filterDocumentTreeItems(data?.items) };
    },
    queryKey: ["teamhub", tenantId, "shared-document-tree"],
  });
  // My pages and Shared with me list exactly what their sidebar trees show:
  // one folder level at a time, never Documents that sit inside a folder.
  const browsedTree = tab === "shared" ? sharedTree : tree;
  const browsedItems = filterDocumentTreeItems(browsedTree.data?.items);
  const requestedFolderId =
    tab === "meetings" || tab === "gallery"
      ? undefined
      : (requestedFolder ?? undefined);
  const trail = folderTrail(browsedItems, requestedFolderId);
  // A deleted or unknown folder falls back to the tab root.
  const folderId = trail.length > 0 ? requestedFolderId : undefined;
  const hasSearch = Boolean(searchQuery?.trim());
  // A search query searches the whole open folder subtree.
  const openedFolder = hasSearch
    ? {
        documents: folderDescendantDocuments(browsedItems, folderId),
        folders: folderDescendantFolders(browsedItems, folderId),
      }
    : folderChildren(browsedItems, folderId);
  const sourcesView: LibraryView = tab === "shared" ? "shared" : "owned";
  const sourcesEnabled =
    tab === "shared" || (tab === "owned" && includeOwnedSources);
  const library = useLibraryDocuments(tenantId, sourcesView, sourcesEnabled);
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = library;
  useEffect(() => {
    if (sourcesEnabled && hasNextPage && !isFetchingNextPage)
      void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage, sourcesEnabled]);
  const sourcesById = new Map(
    (library.data?.pages ?? []).flatMap((page) =>
      (Array.isArray(page?.items) ? page.items : [])
        .filter((document) => Boolean(document?.id))
        .map(
          (document) =>
            [
              document.id,
              Array.isArray(document.from) ? document.from : [],
            ] as const,
        ),
    ),
  );
  const levelDocuments: LibraryRowDocument[] = openedFolder.documents
    .filter((document) => Boolean(document?.id))
    .map((document) => ({ ...document, from: sourcesById.get(document.id) }));
  return {
    browsedItems,
    browsedTree,
    folderId,
    levelDocuments,
    openedFolder,
    trail,
  };
}

export function useLibraryDocuments(
  tenantId: string,
  view: LibraryView,
  enabled: boolean,
) {
  const { client } = useTeamHubRuntime();
  return useInfiniteQuery<
    TeamHubDocumentPage,
    Error,
    InfiniteData<TeamHubDocumentPage>,
    readonly ["teamhub", "library-documents", string, LibraryView],
    string | undefined
  >({
    enabled,
    getNextPageParam: (lastPage) =>
      lastPage?.page?.has_more ? lastPage.page.next_cursor : undefined,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      teamHubData(
        client.api.GET("/v0/library/documents", {
          params: {
            query: {
              view,
              ...(pageParam ? { cursor: pageParam } : {}),
              limit: view === "recent" ? 12 : 50,
            },
          },
        }),
      ),
    queryKey: libraryDocumentsQueryKey(tenantId, view),
  });
}
