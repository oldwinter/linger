import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { createTeamHubMessageContent } from "@/features/teamhub/teamhub-message-content";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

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
export type PersonalGoalBoundaries =
  components["schemas"]["PersonalGoalBoundaries"];
export type PersonalGoalListResponse =
  components["schemas"]["PersonalGoalListResponse"];
export type PromotePersonalIdeaResponse =
  components["schemas"]["PromotePersonalIdeaResponse"];

export type MomentsCategoryFilter = "all" | PersonalMomentCategory;
export type IdeaStatusFilter = "all" | PersonalIdeaStatus;
export type GoalStatusFilter = "all" | PersonalGoalStatus;

export function momentsEditionQueryKey(
  tenantId: string,
  category: MomentsCategoryFilter = "all",
) {
  return ["personal-pulse", "moments", tenantId, { category }] as const;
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
) {
  return ["personal-pulse", "goals", tenantId, { status }] as const;
}

export function useMomentsEdition(
  tenantId: string,
  category: MomentsCategoryFilter = "all",
) {
  const runtime = useOptionalTeamHubRuntime();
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
              query: { category },
            },
          },
        ),
      );
    },
    queryKey: momentsEditionQueryKey(tenantId, category),
    staleTime: 20_000,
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
      note?: string;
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
              moment_key: input.momentKey,
              note: input.note,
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
) {
  const runtime = useOptionalTeamHubRuntime();
  return useQuery({
    enabled: Boolean(runtime && tenantId),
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
    mutationFn: async (): Promise<DistillPersonalIdeasResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/distill",
          {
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
      const res = await runtime.client.api.DELETE(
        "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
        {
          params: { path: { ideaId, tenantId } },
        },
      );
      if (res.error) {
        throw new Error("Failed to delete idea");
      }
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
) {
  const runtime = useOptionalTeamHubRuntime();
  return useQuery({
    enabled: Boolean(runtime && tenantId),
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/personal-pulse/goals", {
          params: {
            path: { tenantId },
            query: { status },
          },
        }),
      );
    },
    queryKey: personalGoalsQueryKey(tenantId, status),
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
      const res = await runtime.client.api.DELETE(
        "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
        {
          params: { path: { goalId, tenantId } },
        },
      );
      if (res.error) {
        throw new Error("Failed to delete goal");
      }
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
 * Creates a real TeamHub Work Item and binds it to a Goal (and optionally to a
 * specific checkpoint) so Goals drive real local execution instead of static checklists.
 */
export function useSpawnGoalWorkItem(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      goalId: string;
      goalTitle: string;
      title: string;
      description: string;
      checkpointId?: string;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const anotherMe = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
          params: { path: { tenantId } },
        }),
      ).catch(() => null);

      const created = await teamHubData(
        runtime.client.api.POST("/v0/tenants/{tenantId}/work-items", {
          body: {
            description: `${input.description}\n\nGoal: ${input.goalTitle} (${input.goalId})`,
            kind: "issue",
            origin_room_id: anotherMe?.room_id || undefined,
            priority: "medium",
            title: input.title,
          },
          params: {
            header: idempotencyHeader(createTeamHubIdempotencyKey()),
            path: { tenantId },
          },
        }),
      );

      const updatedGoal = await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
          {
            body: {
              checkpoint_verification: input.checkpointId
                ? {
                    checkpoint_id: input.checkpointId,
                    verified: false,
                    work_item_id: created.id,
                  }
                : undefined,
              link_work_item_id: created.id,
            },
            params: { path: { goalId: input.goalId, tenantId } },
          },
        ),
      );

      return { goal: updatedGoal, workItem: created };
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
