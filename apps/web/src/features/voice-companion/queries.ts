import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import type { VoiceCompanionClient } from "./api";
import type {
  BriefingSessionView,
  GenerateBriefingRequest,
  MeetingCoachStateSnapshot,
  PlaybackCommandRequest,
  RegisterVoiceProfileRequest,
  VoiceProfileRole,
  VoiceRegistrySnapshot,
} from "./types";

export function voiceCompanionVoicesKey(scope = "local") {
  return ["voice-companion", scope, "voices"] as const;
}

export function voiceCompanionBriefingKey(scope = "local") {
  return ["voice-companion", scope, "briefing", "latest"] as const;
}

export function voiceCompanionCoachKey(scope = "local") {
  return ["voice-companion", scope, "meeting-coach"] as const;
}

export function voiceRegistryQueryOptions(
  client: VoiceCompanionClient,
  scope = "local",
) {
  return queryOptions({
    queryKey: voiceCompanionVoicesKey(scope),
    queryFn: ({ signal }) => client.listVoices(signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function latestBriefingQueryOptions(
  client: VoiceCompanionClient,
  scope = "local",
) {
  return queryOptions({
    queryKey: voiceCompanionBriefingKey(scope),
    queryFn: ({ signal }) => client.getLatestBriefing(signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export const MEETING_COACH_POLL_INTERVAL_MS = 3_000;

export function meetingCoachQueryOptions(
  client: VoiceCompanionClient,
  scope = "local",
) {
  return queryOptions({
    queryKey: voiceCompanionCoachKey(scope),
    queryFn: ({ signal }) => client.getMeetingCoachState(undefined, signal),
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: (query) =>
      query.state.status === "error" || query.state.data?.quietMode === true
        ? false
        : MEETING_COACH_POLL_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

export function useVoiceRegistry(
  client: VoiceCompanionClient,
  scope = "local",
) {
  return useQuery(voiceRegistryQueryOptions(client, scope));
}

export function useRegisterVoiceMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RegisterVoiceProfileRequest) =>
      client.registerVoice(input),
    onSuccess: (result) => {
      queryClient.setQueryData<VoiceRegistrySnapshot>(
        voiceCompanionVoicesKey(scope),
        (previous) => ({
          profiles: [
            ...(Array.isArray(previous?.profiles) ? previous.profiles : []),
            result.profile,
          ],
          assignments: result.assignments,
        }),
      );
    },
  });
}

export function useAssignVoiceRoleMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      readonly role: VoiceProfileRole;
      readonly profileId: string | null;
    }) => client.assignVoiceRole(input.role, input.profileId),
    onSuccess: (result) => {
      queryClient.setQueryData<VoiceRegistrySnapshot>(
        voiceCompanionVoicesKey(scope),
        (previous) => ({
          profiles: Array.isArray(previous?.profiles) ? previous.profiles : [],
          assignments: result.assignments,
        }),
      );
    },
  });
}

export function useDeleteVoiceMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (profileId: string) => client.deleteVoice(profileId),
    onSuccess: (result) => {
      queryClient.setQueryData<VoiceRegistrySnapshot>(
        voiceCompanionVoicesKey(scope),
        (previous) => ({
          profiles: (Array.isArray(previous?.profiles)
            ? previous.profiles
            : []
          ).filter(
            (item) => typeof item?.id === "string" && item.id !== result.id,
          ),
          assignments: result.assignments,
        }),
      );
    },
  });
}

export function useLatestBriefing(
  client: VoiceCompanionClient,
  scope = "local",
) {
  return useQuery(latestBriefingQueryOptions(client, scope));
}

export function useGenerateBriefingMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: GenerateBriefingRequest) =>
      client.generateBriefing(input),
    onSuccess: (session) => {
      queryClient.setQueryData<{
        readonly briefing: BriefingSessionView | null;
      }>(voiceCompanionBriefingKey(scope), { briefing: session });
    },
  });
}

export function usePlaybackControlMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      readonly briefingId: string;
      readonly command: PlaybackCommandRequest;
    }) => client.controlPlayback(input.briefingId, input.command),
    onSuccess: (result, variables) => {
      queryClient.setQueryData<{
        readonly briefing: BriefingSessionView | null;
      }>(voiceCompanionBriefingKey(scope), (previous) => {
        if (!previous?.briefing) return previous;
        if (previous.briefing.manifest.id !== variables.briefingId) {
          return previous;
        }
        return {
          briefing: {
            ...previous.briefing,
            playback: result.playback,
          },
        };
      });
    },
  });
}

export function useMeetingCoachState(
  client: VoiceCompanionClient,
  scope = "local",
  enabled = true,
) {
  return useQuery({
    ...meetingCoachQueryOptions(client, scope),
    enabled,
  });
}

export function useToggleCoachQuietModeMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (quietMode: boolean) =>
      client.setMeetingCoachQuietMode(quietMode),
    onSuccess: (result) => {
      queryClient.setQueryData<MeetingCoachStateSnapshot>(
        voiceCompanionCoachKey(scope),
        (previous) =>
          previous ? { ...previous, quietMode: result.quietMode } : previous,
      );
    },
  });
}

export function usePinCoachCardMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      readonly cardId: string;
      readonly pinned: boolean;
    }) => client.setMeetingCoachCardPinned(input.cardId, input.pinned),
    onSuccess: (result) => {
      queryClient.setQueryData<MeetingCoachStateSnapshot>(
        voiceCompanionCoachKey(scope),
        (previous) => {
          if (!previous) return previous;
          const previousCards = Array.isArray(previous.cards)
            ? previous.cards.filter((card) => typeof card?.id === "string")
            : [];
          const cards = previousCards.map((card) =>
            card.id === result.card.id ? result.card : card,
          );
          return {
            ...previous,
            cards,
            pinnedCardIds: cards
              .filter((card) => card.pinned)
              .map((card) => card.id),
          };
        },
      );
    },
  });
}

export function useResetMeetingCoachMutation(
  client: VoiceCompanionClient,
  scope = "local",
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.resetMeetingCoach(),
    onSuccess: (snapshot) => {
      queryClient.setQueryData<MeetingCoachStateSnapshot>(
        voiceCompanionCoachKey(scope),
        (previous) => {
          if (snapshot && Array.isArray(snapshot.cards)) {
            return snapshot;
          }
          if (!previous) return previous;
          return {
            ...previous,
            cards: [],
            pinnedCardIds: [],
            windowChunkCount: 0,
          };
        },
      );
    },
  });
}
