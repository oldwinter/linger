import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { documentQueryKey } from "../room-queries";
import type { DocumentCardMetadata } from "./document-card-metadata";

export function documentCardVersionQueryKey(
  tenantId: string,
  documentId: string,
  versionId: string,
) {
  return [
    "teamhub",
    tenantId,
    "document-card-version",
    documentId,
    versionId,
  ] as const;
}

function combineMissingDocuments(results: UseQueryResult<TeamHubDocument>[]) {
  return results.map(({ data, isPending }) => ({ data, isPending }));
}

export function useDocumentCardMetadata(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  documents: Array<
    Pick<
      TeamHubDocument,
      "id" | "title" | "format" | "representation_format" | "current_version"
    >
  >,
  messages: Array<
    Pick<TeamHubMessage, "segments"> &
      Partial<Pick<TeamHubMessage, "attachments">>
  >,
  options: { documentsPending?: boolean } = {},
): {
  metadata: Record<string, DocumentCardMetadata>;
  /** Referenced Documents whose metadata is still loading, not unavailable. */
  loadingIds: ReadonlySet<string>;
} {
  const safeDocuments = useMemo(
    () =>
      Array.isArray(documents)
        ? documents.filter(
            (document) => document && typeof document === "object",
          )
        : [],
    [documents],
  );
  const referencedIds = useMemo(() => {
    const ids = new Set<string>();
    if (!Array.isArray(messages)) return ids;
    for (const message of messages) {
      const attachments = message?.attachments;
      if (Array.isArray(attachments)) {
        for (const attachment of attachments) {
          const id = attachment?.document_id;
          if (typeof id === "string" && id) ids.add(id);
        }
      }
      const segments = message?.segments;
      if (Array.isArray(segments)) {
        for (const segment of segments) {
          if (segment?.type === "document" || segment?.type === "file") {
            ids.add(segment.document_id);
          }
        }
      }
    }
    return ids;
  }, [messages]);
  const missingIds = useMemo(() => {
    const knownIds = new Set(safeDocuments.map((document) => document.id));
    return [...referencedIds].filter((id) => !knownIds.has(id));
  }, [referencedIds, safeDocuments]);
  const missingDocuments = useQueries({
    combine: combineMissingDocuments,
    queries: missingIds.map((id) => ({
      enabled: !options.documentsPending,
      queryKey: documentQueryKey(tenantId, id),
      queryFn: async () => {
        const document = await teamHubData(
          client.api.GET("/v0/documents/{documentId}", {
            params: { path: { documentId: id } },
          }),
        );
        if (document.id !== id || document.tenant_id !== tenantId)
          throw new Error("Document metadata does not match the current Space");
        return document;
      },
      staleTime: 10_000,
      retry: false,
    })),
  });
  const availableDocuments = useMemo(
    () => [
      ...safeDocuments,
      ...missingDocuments.flatMap((result) =>
        result.data ? [result.data] : [],
      ),
    ],
    [safeDocuments, missingDocuments],
  );
  const versionDocuments = useMemo(
    () =>
      availableDocuments.filter(
        (document) =>
          referencedIds.has(document.id) &&
          document.format !== "blocknote" &&
          document.representation_format === "binary" &&
          document.current_version,
      ),
    [availableDocuments, referencedIds],
  );
  const metadata = useQueries({
    queries: versionDocuments.map((document) => ({
      queryKey: documentCardVersionQueryKey(
        tenantId,
        document.id,
        document.current_version!.id,
      ),
      queryFn: async () => {
        const version = await teamHubData(
          client.api.GET("/v0/document-versions/{documentVersionId}", {
            params: {
              path: { documentVersionId: document.current_version!.id },
            },
          }),
        );
        if (
          version.document_id !== document.id ||
          version.id !== document.current_version!.id
        ) {
          throw new Error(
            "Document version does not match the current Document",
          );
        }
        return version;
      },
      staleTime: 60_000,
      retry: false,
    })),
    combine: useCallback(
      (results: UseQueryResult<TeamHubDocumentVersion>[]) => {
        const metadata: Record<string, DocumentCardMetadata> =
          Object.fromEntries(
            availableDocuments.map((document) => [document.id, document]),
          );
        versionDocuments.forEach((document, index) => {
          metadata[document.id] = {
            ...document,
            version: results[index]?.data,
          };
        });
        return metadata;
      },
      [availableDocuments, versionDocuments],
    ),
  });
  // A query waiting on the Room's Document list is pending too.
  const loadingKey = missingIds
    .filter((_, index) => missingDocuments[index]?.isPending)
    .join("\n");
  const loadingIds = useMemo(
    () => new Set(loadingKey ? loadingKey.split("\n") : []),
    [loadingKey],
  );
  return { metadata, loadingIds };
}
