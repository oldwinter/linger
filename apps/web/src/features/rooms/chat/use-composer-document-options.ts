import {
  type InfiniteData,
  useInfiniteQuery,
  useQueries,
  useQuery,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocument,
  TeamHubDocumentPage,
} from "@/features/teamhub/teamhub-types";

import { roomCatalogRetry } from "./room-catalog-retry";

/** Pages stay bounded; scrolling the Docs list to its end loads the next one. */
export const COMPOSER_DOCUMENT_PAGE_SIZE = 50;
/**
 * Binding a Document into a Room needs collaborator management rights, which
 * only its owner holds. Personal Wiki pages and the Memory files projected as
 * Wiki sources are readable by the Wiki owner without owning the Document, so
 * TeamHub's `shareable` view returns them but a Room binding fails with
 * "Document could not be shared in this Room". Such Wiki-only Documents reach
 * the Composer only when the caller can manage them (their own uploads); a
 * Document with another binding, or none yet, is offered as before.
 */
const WIKI_BINDING_KINDS: ReadonlySet<string> = new Set([
  "wiki_page",
  "wiki_source",
]);

function isRoomShareable(document: TeamHubDocument) {
  const from = Array.isArray(document.from) ? document.from : [];
  return (
    Boolean(document.capabilities?.manage) ||
    from.length === 0 ||
    from.some(
      (binding) =>
        Boolean(binding) && !WIKI_BINDING_KINDS.has(binding.binding_kind),
    )
  );
}
const COMPOSER_DOCUMENT_SEARCH_DEBOUNCE_MS = 180;
/** Like the search dialog, a shorter query only filters the loaded page. */
const COMPOSER_DOCUMENT_SEARCH_MIN_LENGTH = 2;
/** The picker shows a short list and never reads `search_match`. */
const COMPOSER_DOCUMENT_SEARCH_LIMIT = 20;

/**
 * Feeds the Composer `@` Docs list without loading the whole Tenant catalog: the
 * most recent shareable page is browsed offline, and typing a query searches the
 * full catalog on TeamHub so matches outside that page stay reachable.
 */
export function useComposerDocumentOptions({
  accountId,
  client,
  draftDocumentIds,
  roomId,
  roomDocuments,
  tenantId,
}: {
  accountId: string;
  client: TeamHubClient;
  roomId: string;
  /** Document IDs a restored draft already references, kept selectable. */
  draftDocumentIds: string[];
  roomDocuments: TeamHubDocument[];
  tenantId: string;
}) {
  const [documentQuery, setDocumentQuery] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");

  useEffect(() => {
    const next = documentQuery?.trim() ?? "";
    if (next === searchTerm) return;
    const timer = window.setTimeout(
      () => setSearchTerm(next),
      COMPOSER_DOCUMENT_SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [documentQuery, searchTerm]);

  const shareableDocuments = useInfiniteQuery<
    TeamHubDocumentPage,
    Error,
    InfiniteData<TeamHubDocumentPage>,
    readonly ["teamhub", string, "shareable-documents", string],
    string | undefined
  >({
    enabled: documentQuery !== null,
    getNextPageParam: (lastPage) =>
      lastPage?.page?.has_more
        ? (lastPage.page.next_cursor ?? undefined)
        : undefined,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      teamHubData(
        client.api.GET("/v0/library/documents", {
          params: {
            query: {
              cursor: pageParam,
              limit: COMPOSER_DOCUMENT_PAGE_SIZE,
              view: "shareable",
            },
          },
        }),
      ),
    queryKey: ["teamhub", tenantId, "shareable-documents", accountId] as const,
    ...roomCatalogRetry,
    staleTime: 10_000,
  });
  const searchedDocuments = useQuery({
    enabled: searchTerm.length >= COMPOSER_DOCUMENT_SEARCH_MIN_LENGTH,
    placeholderData: (previous, query) =>
      query?.queryKey[1] === tenantId && query.queryKey[3] === accountId
        ? previous
        : undefined,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/library/documents/search", {
          params: {
            query: {
              limit: COMPOSER_DOCUMENT_SEARCH_LIMIT,
              q: searchTerm,
              tenant_id: tenantId,
            },
          },
        }),
      ),
    queryKey: [
      "teamhub",
      tenantId,
      "shareable-document-search",
      accountId,
      searchTerm,
    ],
    ...roomCatalogRetry,
    staleTime: 10_000,
  });

  // Resolve each saved ID independently. A retry must not re-request a denied
  // Document or discard a successful sibling.
  const ids = [...new Set(draftDocumentIds)];
  const draftDocuments = useQueries({
    queries: ids.map((documentId) => ({
      queryKey: [
        "teamhub",
        tenantId,
        "composer-draft-documents",
        accountId,
        roomId,
        documentId,
      ],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const document = await teamHubData(
          client.api.GET("/v0/documents/{documentId}", {
            params: { path: { documentId } },
            signal,
          }),
        );
        if (document?.id !== documentId || document.tenant_id !== tenantId)
          throw new Error("Document does not match the restored draft.");
        return document;
      },
      retry: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      staleTime: 10_000,
    })),
    combine: (results) =>
      results.map(({ data, error, isPending, isFetching, refetch }, index) => ({
        documentId: ids[index]!,
        document: data,
        pending: isPending || isFetching,
        error,
        refetch,
      })),
  });

  const documents = useMemo(() => {
    const catalog = new Map<string, TeamHubDocument>();
    const shareableItems =
      shareableDocuments.data?.pages.flatMap((page) =>
        Array.isArray(page?.items) ? page.items : [],
      ) ?? [];
    const searchedItems = Array.isArray(searchedDocuments.data?.items)
      ? searchedDocuments.data.items
      : [];
    for (const document of [...shareableItems, ...searchedItems]) {
      if (
        document &&
        typeof document === "object" &&
        document.tenant_id === tenantId &&
        isRoomShareable(document)
      ) {
        catalog.set(document.id, document);
      }
    }
    // A restored draft keeps whatever it already referenced, so reopening a Room
    // never silently drops a Document the message still names.
    for (const { document, error } of draftDocuments) {
      if (document && !error) catalog.set(document.id, document);
    }
    // Room Documents win: they already carry the Room Binding the Composer needs.
    for (const document of Array.isArray(roomDocuments) ? roomDocuments : []) {
      if (document && typeof document === "object") {
        catalog.set(document.id, document);
      }
    }
    return [...catalog.values()];
  }, [
    draftDocuments,
    roomDocuments,
    searchedDocuments.data?.items,
    shareableDocuments.data?.pages,
    tenantId,
  ]);

  const draftDocumentIssues = new Map<string, DraftDocumentIssue>();
  for (const { documentId, pending, error, refetch } of draftDocuments) {
    if (pending) {
      draftDocumentIssues.set(documentId, { kind: "loading" });
    } else if (error) {
      draftDocumentIssues.set(
        documentId,
        error instanceof TeamHubError &&
          (error.status === 403 || error.status === 404)
          ? { kind: "unavailable" }
          : {
              kind: "failed",
              retry: () => void refetch({ cancelRefetch: false }),
            },
      );
    }
  }

  return {
    documents,
    draftDocumentIssues,
    onDocumentQueryChange: useCallback(
      (query: string | null) => setDocumentQuery(query),
      [],
    ),
    /** Loads the next shareable page once the browsed list reaches its end. */
    onLoadMoreDocuments: useCallback(() => {
      if (
        shareableDocuments.hasNextPage &&
        !shareableDocuments.isFetchingNextPage
      )
        void shareableDocuments.fetchNextPage();
    }, [shareableDocuments]),
    shareableDocuments,
  };
}

export type DraftDocumentIssue =
  | { kind: "loading" | "unavailable" }
  | { kind: "failed"; retry: () => void };
