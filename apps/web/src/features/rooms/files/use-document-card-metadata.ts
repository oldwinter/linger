import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type {
  TeamHubDocument,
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
  const safeDocuments = Array.isArray(documents)
    ? documents.filter(
        (document): document is (typeof documents)[number] =>
          Boolean(document) && typeof document === "object",
      )
    : [];
  const safeMessages = Array.isArray(messages)
    ? messages.filter(
        (message): message is (typeof messages)[number] =>
          Boolean(message) && typeof message === "object",
      )
    : [];
  const referencedIds = new Set(
    safeMessages.flatMap((message) => {
      const attachments = Array.isArray(message.attachments)
        ? message.attachments.filter(
            (attachment): attachment is NonNullable<typeof attachment> =>
              Boolean(attachment) && typeof attachment === "object",
          )
        : [];
      const segments = Array.isArray(message.segments)
        ? message.segments.filter(
            (segment): segment is NonNullable<typeof segment> =>
              Boolean(segment) && typeof segment === "object",
          )
        : [];
      return [
        ...attachments
          .map((attachment) => attachment.document_id)
          .filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
        ...segments.flatMap((segment) =>
          segment.type === "document" || segment.type === "file"
            ? [segment.document_id]
            : [],
        ),
      ];
    }),
  );
  const knownIds = new Set(safeDocuments.map((document) => document.id));
  const missingIds = [...referencedIds].filter((id) => !knownIds.has(id));
  const missingDocuments = useQueries({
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
  const availableDocuments = [
    ...safeDocuments,
    ...missingDocuments.flatMap((result) => (result.data ? [result.data] : [])),
  ];
  const versionDocuments = availableDocuments.filter(
    (document) =>
      referencedIds.has(document.id) &&
      document.format !== "blocknote" &&
      document.representation_format === "binary" &&
      document.current_version,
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
    combine: (results) => {
      const metadata: Record<string, DocumentCardMetadata> = Object.fromEntries(
        availableDocuments.map((document) => [document.id, document]),
      );
      versionDocuments.forEach((document, index) => {
        metadata[document.id] = { ...document, version: results[index]?.data };
      });
      return metadata;
    },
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
