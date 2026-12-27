import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubWikiPageAnnotation,
  TeamHubWikiPageAnnotationKind,
} from "@/features/teamhub/teamhub-types";

import { wikiPageKey } from "./wiki-display-state";

export function wikiAnnotationsQueryKey(tenantId: string, pageKey?: string) {
  return pageKey
    ? ([
        "teamhub",
        tenantId,
        "personal-wiki",
        "annotations",
        wikiPageKey(pageKey),
      ] as const)
    : (["teamhub", tenantId, "personal-wiki", "annotations"] as const);
}

export function wikiAnnotationsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  pageKey?: string,
) {
  const normalizedKey = pageKey ? wikiPageKey(pageKey) : undefined;
  return queryOptions({
    enabled: Boolean(tenantId) && (!pageKey || Boolean(normalizedKey)),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/personal-wiki/annotations", {
          params: {
            path: { tenantId },
            ...(normalizedKey ? { query: { page_key: normalizedKey } } : {}),
          },
        }),
      ),
    queryKey: wikiAnnotationsQueryKey(tenantId, normalizedKey),
    staleTime: 30_000,
  });
}

export function useWikiPageAnnotations(tenantId: string, pageKey: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const normalizedKey = wikiPageKey(pageKey);
  const query = useQuery(
    wikiAnnotationsQueryOptions(client, tenantId, normalizedKey),
  );

  const invalidate = async () => {
    await queryClient.invalidateQueries({
      queryKey: ["teamhub", tenantId, "personal-wiki", "annotations"],
    });
  };

  const createMutation = useMutation({
    mutationFn: (input: {
      kind: TeamHubWikiPageAnnotationKind;
      targetSection?: string;
      content: string;
    }) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/personal-wiki/annotations", {
          body: {
            content: input.content,
            kind: input.kind,
            page_key: normalizedKey,
            ...(input.targetSection?.trim()
              ? { target_section: input.targetSection.trim() }
              : {}),
          },
          params: { path: { tenantId } },
        }),
      ),
    onSuccess: invalidate,
  });

  const updateMutation = useMutation({
    mutationFn: (input: {
      annotationId: string;
      kind?: TeamHubWikiPageAnnotationKind;
      targetSection?: string;
      content?: string;
    }) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
          {
            body: {
              ...(input.kind !== undefined ? { kind: input.kind } : {}),
              ...(input.targetSection !== undefined
                ? { target_section: input.targetSection.trim() }
                : {}),
              ...(input.content !== undefined
                ? { content: input.content }
                : {}),
            },
            params: {
              path: { annotationId: input.annotationId, tenantId },
            },
          },
        ),
      ),
    onSuccess: invalidate,
  });

  const deleteMutation = useMutation({
    mutationFn: (annotationId: string) =>
      teamHubData(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
          {
            params: { path: { annotationId, tenantId } },
          },
        ),
      ),
    onSuccess: invalidate,
  });

  const items: readonly TeamHubWikiPageAnnotation[] = Array.isArray(
    query.data?.items,
  )
    ? query.data.items
    : [];

  return {
    items,
    isPending: query.isPending,
    error:
      createMutation.error ??
      updateMutation.error ??
      deleteMutation.error ??
      query.error,
    mutating:
      createMutation.isPending ||
      updateMutation.isPending ||
      deleteMutation.isPending,
    createAnnotation: createMutation.mutateAsync,
    updateAnnotation: updateMutation.mutateAsync,
    deleteAnnotation: deleteMutation.mutateAsync,
  };
}
