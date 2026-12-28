import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";

import { documentQueryKey } from "@/features/rooms/room-queries";
import { personalWikiDocumentsQueryKey } from "@/features/teamhub/document-queries";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { createRollbackIdempotencyKey } from "./wiki-rollback-model";

export interface WikiRollbackMutationVariables {
  targetVersionId: string;
  expectedCurrentVersionId: string;
  idempotencyKey?: string;
}

export function wikiEvolutionVersionsQueryKey(
  tenantId: string,
  documentId: string,
) {
  return ["teamhub", tenantId, "wiki-versions", documentId] as const;
}

/**
 * Executes a lossless Personal Wiki document version rollback with a stable
 * per-attempt Idempotency-Key and `networkMode: "always"`.
 */
export function useWikiVersionRollback({
  client,
  tenantId,
  documentId,
}: {
  client: TeamHubClient;
  tenantId: string;
  documentId: string;
}) {
  const queryClient = useQueryClient();
  const attemptKeyRef = useRef<string>(createRollbackIdempotencyKey());

  const resetAttemptKey = useCallback(() => {
    attemptKeyRef.current = createRollbackIdempotencyKey();
    return attemptKeyRef.current;
  }, []);

  const getAttemptKey = useCallback(() => attemptKeyRef.current, []);

  const mutation = useMutation({
    networkMode: "always",
    mutationFn: async (variables: WikiRollbackMutationVariables) => {
      const key = variables.idempotencyKey ?? attemptKeyRef.current;
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
          {
            params: {
              path: {
                tenantId,
                documentId,
                documentVersionId: variables.targetVersionId,
              },
              header: idempotencyHeader(key),
            },
            body: {
              expected_current_version_id: variables.expectedCurrentVersionId,
            },
          },
        ),
      );
    },
    onSuccess: async (result) => {
      if (!result || result.status !== "restored") return;
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: documentQueryKey(tenantId, documentId),
        }),
        queryClient.invalidateQueries({
          queryKey: wikiEvolutionVersionsQueryKey(tenantId, documentId),
        }),
        queryClient.invalidateQueries({
          queryKey: personalWikiDocumentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "personal-wiki"],
        }),
      ]);
    },
  });

  return {
    ...mutation,
    getAttemptKey,
    resetAttemptKey,
  };
}
