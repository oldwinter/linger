import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  idempotencyHeader,
  teamHubData,
  teamHubDone,
} from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { createTeamHubMessageContent } from "@/features/teamhub/teamhub-message-content";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { getLanguage } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { dayKey } from "@/lib/date-format";

export type PersonalMomentsEdition =
  components["schemas"]["PersonalMomentsEditionResponse"];
export type PersonalMomentItem = components["schemas"]["PersonalMomentItem"];
export type PersonalMomentCategory =
  components["schemas"]["PersonalMomentCategory"];
export type PersonalMomentFeedbackAction =
  components["schemas"]["PersonalMomentFeedbackAction"];
export type PersonalMomentFeedbackResponse =
  components["schemas"]["PersonalMomentFeedbackResponse"];
export type PersonalMomentsEditionSlot =
  components["schemas"]["PersonalMomentsEditionSlot"];
export type PersonalIdea = components["schemas"]["PersonalIdea"];
export type PersonalIdeaStatus = components["schemas"]["PersonalIdeaStatus"];
export type PersonalIdeaOriginKind =
  components["schemas"]["PersonalIdeaOriginKind"];
export type PersonalIdeaListResponse =
  components["schemas"]["PersonalIdeaListResponse"];
export type DistillPersonalIdeasResponse =
  components["schemas"]["DistillPersonalIdeasResponse"];
export type PersonalGoal = components["schemas"]["PersonalGoal"];
export type PersonalGoalStatus = components["schemas"]["PersonalGoalStatus"];
export type PersonalGoalHealth = components["schemas"]["PersonalGoalHealth"];
export type PersonalGoalCadence = components["schemas"]["PersonalGoalCadence"];
export type PersonalGoalCheckpoint =
  components["schemas"]["PersonalGoalCheckpoint"];
export type PersonalGoalCheckpointInput =
  components["schemas"]["PersonalGoalCheckpointInput"];
export type PersonalGoalLinkedWorkItem =
  components["schemas"]["PersonalGoalLinkedWorkItem"];
export type PersonalGoalBoundaries =
  components["schemas"]["PersonalGoalBoundaries"];
export type PersonalGoalListResponse =
  components["schemas"]["PersonalGoalListResponse"];
export type PersonalGoalRecommendation =
  components["schemas"]["PersonalGoalRecommendation"];
export type PersonalGoalNextAction =
  components["schemas"]["PersonalGoalNextAction"];
export type PersonalPulseSynthesisMode =
  components["schemas"]["PersonalPulseSynthesisMode"];
export type PromotePersonalIdeaResponse =
  components["schemas"]["PromotePersonalIdeaResponse"];
export type SpawnPersonalGoalWorkItemRequest =
  components["schemas"]["SpawnPersonalGoalWorkItemRequest"];
export type SpawnPersonalGoalWorkItemResponse =
  components["schemas"]["SpawnPersonalGoalWorkItemResponse"];
export type MarkPersonalMomentsSeenResponse =
  components["schemas"]["MarkPersonalMomentsSeenResponse"];

export type MomentsCategoryFilter = "all" | PersonalMomentCategory;
export type IdeaStatusFilter = "all" | PersonalIdeaStatus;
export type GoalStatusFilter = "all" | PersonalGoalStatus;

export function momentsEditionQueryKey(
  tenantId: string,
  category: MomentsCategoryFilter = "all",
  day?: string,
  includeHidden = false,
  locale?: string,
) {
  return [
    "personal-pulse",
    "moments",
    tenantId,
    {
      category,
      day: day ?? "today",
      includeHidden,
      ...(locale ? { locale } : {}),
    },
  ] as const;
}

export function personalIdeasQueryKey(
  tenantId: string,
  status: IdeaStatusFilter = "all",
) {
  return ["personal-pulse", "ideas", tenantId, { status }] as const;
}

export function personalGoalsQueryKey(
  tenantId: string,
  status: GoalStatusFilter = "all",
  locale?: string,
) {
  return [
    "personal-pulse",
    "goals",
    tenantId,
    { status, ...(locale ? { locale } : {}) },
  ] as const;
}

function localTimezoneOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export function useMomentsEdition(
  tenantId: string,
  category: MomentsCategoryFilter = "all",
  day?: string,
  includeHidden = false,
) {
  const runtime = useOptionalTeamHubRuntime();
  const { language } = useTranslation();
  const effectiveDay = day ?? dayKey(new Date());
  return useQuery({
    enabled: Boolean(runtime && tenantId),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-pulse/moments",
          {
            params: {
              path: { tenantId },
              query: {
                category,
                day: effectiveDay,
                include_hidden: includeHidden || undefined,
                locale: language,
                tz_offset_minutes: localTimezoneOffsetMinutes(),
              },
            },
          },
        ),
      );
    },
    queryKey: momentsEditionQueryKey(
      tenantId,
      category,
      day,
      includeHidden,
      language,
    ),
    staleTime: 20_000,
  });
}

export function useRefreshMomentsEdition(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      category?: MomentsCategoryFilter;
      day?: string;
      includeHidden?: boolean;
      locale?: string;
    }): Promise<PersonalMomentsEdition> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const category = input.category ?? "all";
      const effectiveDay = input.day ?? dayKey(new Date());
      const includeHidden = Boolean(input.includeHidden);
      const locale = input.locale ?? getLanguage();
      const edition = await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-pulse/moments",
          {
            params: {
              path: { tenantId },
              query: {
                category,
                day: effectiveDay,
                include_hidden: includeHidden || undefined,
                locale,
                refresh: true,
                tz_offset_minutes: localTimezoneOffsetMinutes(),
              },
            },
          },
        ),
      );
      queryClient.setQueryData(
        momentsEditionQueryKey(
          tenantId,
          category,
          input.day,
          includeHidden,
          locale,
        ),
        edition,
      );
      return edition;
    },
  });
}

export function useMarkMomentsSeen(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<MarkPersonalMomentsSeenResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/moments/seen",
          {
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function useRecordMomentFeedback(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      momentKey: string;
      action: PersonalMomentFeedbackAction;
      subjectTitle?: string;
      momentKind?: string;
      note?: string;
      promoteToRule?: boolean;
      ruleText?: string;
      snoozeHours?: number;
    }): Promise<PersonalMomentFeedbackResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
          {
            body: {
              action: input.action,
              locale: getLanguage(),
              moment_key: input.momentKey,
              moment_kind: input.momentKind,
              note: input.note,
              promote_to_rule: Boolean(input.promoteToRule),
              rule_text: input.ruleText,
              snooze_hours: input.snoozeHours,
              subject_title: input.subjectTitle,
            },
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "proactive-rules"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "pocket-notes"],
      });
    },
  });
}

export function usePersonalIdeas(
  tenantId: string,
  status: IdeaStatusFilter = "all",
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  return useQuery({
    enabled: Boolean(runtime && tenantId) && (options?.enabled ?? true),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/personal-pulse/ideas", {
          params: {
            path: { tenantId },
            query: { status },
          },
        }),
      );
    },
    queryKey: personalIdeasQueryKey(tenantId, status),
    staleTime: 15_000,
  });
}

export function useCreatePersonalIdea(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: components["schemas"]["CreatePersonalIdeaRequest"],
    ): Promise<PersonalIdea> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.POST("/v0/tenants/{tenantId}/personal-pulse/ideas", {
          body,
          params: { path: { tenantId } },
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function useDistillPersonalIdeas(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input?: {
      forceRefresh?: boolean;
      locale?: string;
    }): Promise<DistillPersonalIdeasResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/distill",
          {
            body: {
              force_refresh: Boolean(input?.forceRefresh),
              locale: input?.locale ?? getLanguage(),
            },
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function useUpdatePersonalIdea(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      ideaId: string;
      body: components["schemas"]["UpdatePersonalIdeaRequest"];
    }): Promise<PersonalIdea> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
          {
            body: input.body,
            params: { path: { ideaId: input.ideaId, tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function useDeletePersonalIdea(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ideaId: string) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      await teamHubDone(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
          {
            params: { path: { ideaId, tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function usePromoteIdeaToGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      ideaId: string;
      body?: components["schemas"]["PromotePersonalIdeaRequest"];
    }): Promise<PromotePersonalIdeaResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
          {
            body: {
              ...input.body,
              locale: input.body?.locale ?? getLanguage(),
            },
            params: { path: { ideaId: input.ideaId, tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "ideas", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "goals", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function usePersonalGoals(
  tenantId: string,
  status: GoalStatusFilter = "all",
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const { language } = useTranslation();
  return useQuery({
    enabled: Boolean(runtime && tenantId) && (options?.enabled ?? true),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/personal-pulse/goals", {
          params: {
            path: { tenantId },
            query: {
              locale: language,
              status,
            },
          },
        }),
      );
    },
    queryKey: personalGoalsQueryKey(tenantId, status, language),
    staleTime: 15_000,
  });
}

export function useCreatePersonalGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: components["schemas"]["CreatePersonalGoalRequest"],
    ): Promise<PersonalGoal> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.POST("/v0/tenants/{tenantId}/personal-pulse/goals", {
          body,
          params: { path: { tenantId } },
        }),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "goals", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function useUpdatePersonalGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      goalId: string;
      body: components["schemas"]["UpdatePersonalGoalRequest"];
    }): Promise<PersonalGoal> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
          {
            body: input.body,
            params: { path: { goalId: input.goalId, tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "goals", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

export function useDeletePersonalGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (goalId: string) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      await teamHubDone(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
          {
            params: { path: { goalId, tenantId } },
          },
        ),
      );
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "goals", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

/**
 * Posts a structured prompt directly into the signed-in Human's Another Me room.
 * Used both for "Run with Another Me" on Ideas and "Steer Another Me" on Goals.
 */
export function useSendToAnotherMe(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  return useMutation({
    mutationFn: async (text: string): Promise<{ roomId: string }> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const anotherMe = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
          params: { path: { tenantId } },
        }),
      );
      if (!anotherMe.room_id) {
        throw new Error("Another Me room unavailable");
      }
      const content = createTeamHubMessageContent({
        files: [],
        mentions: [],
        text,
      });
      await teamHubData(
        runtime.client.api.POST("/v0/rooms/{roomId}/messages", {
          body: content,
          params: {
            header: idempotencyHeader(createTeamHubIdempotencyKey()),
            path: { roomId: anotherMe.room_id },
          },
        }),
      );
      return { roomId: anotherMe.room_id };
    },
  });
}

/**
 * Atomically creates a TeamHub Work Item bound to a Goal (and optionally a
 * checkpoint) via work_items.goal_id, assigns Another Me when available, and
 * embeds active Goal guardrails in one server transaction.
 */
export function useSpawnGoalWorkItem(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      goalId: string;
      goalTitle?: string;
      title: string;
      description?: string;
      checkpointId?: string;
      priority?: SpawnPersonalGoalWorkItemRequest["priority"];
      assignAnotherMe?: boolean;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const response = await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}/spawn-work-item",
          {
            body: {
              assign_another_me: input.assignAnotherMe ?? true,
              checkpoint_id: input.checkpointId,
              description: input.description,
              locale: getLanguage(),
              priority: input.priority ?? "medium",
              title: input.title,
            },
            params: { path: { goalId: input.goalId, tenantId } },
          },
        ),
      );
      return { goal: response.goal, workItem: response.work_item };
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "goals", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "work-items"],
      });
    },
  });
}
