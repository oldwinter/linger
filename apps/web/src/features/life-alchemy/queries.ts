import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

export type LifeAlchemyOverview =
  components["schemas"]["LifeAlchemyOverviewResponse"];
export type LifeTicket = components["schemas"]["LifeTicket"];
export type LifeTicketHighlight = components["schemas"]["LifeTicketHighlight"];
export type LifeTicketStampKind = components["schemas"]["LifeTicketStampKind"];
export type LifeTicketSourceKind =
  components["schemas"]["LifeTicketSourceKind"];
export type LifeSlowFlashback = components["schemas"]["LifeSlowFlashback"];
export type LifeUndercurrentSummary =
  components["schemas"]["LifeUndercurrentSummary"];
export type LifeUndercurrentExperiment =
  components["schemas"]["LifeUndercurrentExperiment"];
export type LifeUndercurrentActionKind =
  components["schemas"]["LifeUndercurrentActionKind"];
export type LifeFlashbackActionKind =
  components["schemas"]["LifeFlashbackActionKind"];

export const LIFE_ALCHEMY_STAMP_KINDS: readonly LifeTicketStampKind[] = [
  "paper",
  "compass",
  "lantern",
  "sprout",
  "archive",
  "spark",
] as const;

export function lifeAlchemyOverviewQueryKey(
  tenantId: string,
  redact: boolean,
  months = 6,
) {
  return ["life-alchemy", "overview", tenantId, { months, redact }] as const;
}

export function isSensitiveLifeAlchemyError(error: unknown): boolean {
  return error instanceof TeamHubError && error.status === 422;
}

/**
 * Fetches `GET /v0/tenants/{tenantId}/life-alchemy/overview` with `redact=true`
 * enforced by default so screenshot-safe masking is always active first.
 */
export function useLifeAlchemyOverview(
  tenantId: string,
  redact = true,
  months = 6,
) {
  const runtime = useOptionalTeamHubRuntime();
  const enabled = Boolean(runtime && tenantId);

  return useQuery<LifeAlchemyOverview>({
    enabled,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/life-alchemy/overview", {
          params: {
            path: { tenantId },
            query: { months, redact },
          },
          signal,
        }),
      );
    },
    queryKey: lifeAlchemyOverviewQueryKey(tenantId, redact, months),
    refetchOnWindowFocus: false,
    retry: (failureCount, error) => {
      if (error instanceof TeamHubError && error.status < 500) {
        return false;
      }
      return failureCount < 1;
    },
    staleTime: 30_000,
  });
}

export function useGenerateLifeTicket(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: { monthKey?: string; redact?: boolean }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/life-alchemy/tickets/generate",
          {
            body: {
              month_key: input.monthKey,
              redact: input.redact ?? true,
            },
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
    },
  });
}

export function useUpdateLifeTicket(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: {
      ticketId: string;
      flippedNote?: string;
      stampKind?: LifeTicketStampKind;
      redact?: boolean;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/life-alchemy/tickets/{ticketId}",
          {
            body: {
              flipped_note: input.flippedNote,
              redact: input.redact ?? true,
              stamp_kind: input.stampKind,
            },
            params: { path: { tenantId, ticketId: input.ticketId } },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
    },
  });
}

export function useFlashbackAction(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: {
      sourceRef: string;
      action: LifeFlashbackActionKind;
      flashbackDate?: string;
      noteExcerpt?: string;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/life-alchemy/flashback/action",
          {
            body: {
              action: input.action,
              flashback_date: input.flashbackDate,
              note_excerpt: input.noteExcerpt,
              source_ref: input.sourceRef,
            },
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
    },
  });
}

export function useUndercurrentAction(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: {
      experimentId: string;
      action: LifeUndercurrentActionKind;
      feedbackNote?: string;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/life-alchemy/undercurrents/{experimentId}/action",
          {
            body: {
              action: input.action,
              feedback_note: input.feedbackNote,
            },
            params: {
              path: { experimentId: input.experimentId, tenantId },
            },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
    },
  });
}
