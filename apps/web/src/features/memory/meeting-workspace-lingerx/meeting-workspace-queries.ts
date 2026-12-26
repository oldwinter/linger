import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";

import { meetingsQueryKey } from "../memory-queries";
import {
  applyMeetingTranscriptEdit,
  createMeetingSummaryTemplate,
  deleteMeetingSeriesTemplateDefault,
  deleteMeetingSpeaker,
  deleteMeetingSummaryTemplate,
  getMeetingMemo,
  getMeetingTranscript,
  getMeetingWorkspacePreferences,
  isWorkspaceUnsupportedError,
  listMeetingSummaryTemplates,
  putMeetingMemo,
  putMeetingSeriesTemplateDefault,
  regenerateMeetingSummaryWithOptions,
  setMeetingSummaryTemplateFavorite,
  shareMeetingSummary,
  updateMeetingSummaryTemplate,
  updateMeetingWorkspacePreferences,
  upsertMeetingSpeaker,
} from "./meeting-workspace-api";
import type {
  CreateMeetingSummaryTemplateRequest,
  MeetingMemo,
  MeetingShareRequest,
  MeetingSummaryRegenerateOptionsRequest,
  MeetingSummaryTemplateListResponse,
  MeetingTranscriptEditRequest,
  MeetingTranscriptWorkspace,
  MeetingWorkspacePreferences,
  PutMeetingSeriesTemplateDefaultRequest,
  SetMeetingSummaryTemplateFavoriteRequest,
  UpdateMeetingMemoRequest,
  UpdateMeetingSummaryTemplateRequest,
  UpdateMeetingWorkspacePreferencesRequest,
  UpsertMeetingSpeakerRequest,
} from "./meeting-workspace-contract";

export function meetingMemoQueryKey(tenantId: string, captureId: string) {
  return ["teamhub", tenantId, "meeting-workspace", "memo", captureId] as const;
}

export function meetingTranscriptQueryKey(tenantId: string, captureId: string) {
  return [
    "teamhub",
    tenantId,
    "meeting-workspace",
    "transcript",
    captureId,
  ] as const;
}

export function meetingTemplatesQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "meeting-workspace", "templates"] as const;
}

export function meetingPreferencesQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "meeting-workspace", "preferences"] as const;
}

export function useMeetingMemoQuery(
  tenantId: string,
  captureId: string,
  enabled = true,
) {
  const { client } = useTeamHubRuntime();
  const query = useQuery({
    enabled: enabled && Boolean(tenantId) && Boolean(captureId),
    queryFn: ({ signal }) =>
      getMeetingMemo(client, tenantId, captureId, signal),
    queryKey: meetingMemoQueryKey(tenantId, captureId),
    retry: false,
    staleTime: 15_000,
  });
  return {
    ...query,
    workspaceUnsupported: isWorkspaceUnsupportedError(query.error),
  };
}

export function useSaveMeetingMemo(tenantId: string, captureId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateMeetingMemoRequest) =>
      putMeetingMemo(client, tenantId, captureId, body),
    onSuccess: (saved) => {
      queryClient.setQueryData<MeetingMemo>(
        meetingMemoQueryKey(tenantId, captureId),
        saved,
      );
    },
  });
}

export function useShareMeetingSummary(tenantId: string, captureId: string) {
  const { client } = useTeamHubRuntime();
  return useMutation({
    mutationFn: (body: MeetingShareRequest) =>
      shareMeetingSummary(client, tenantId, captureId, body),
  });
}

export function useMeetingTranscriptWorkspaceQuery(
  tenantId: string,
  captureId: string,
  enabled = true,
) {
  const { client } = useTeamHubRuntime();
  const query = useQuery({
    enabled: enabled && Boolean(tenantId) && Boolean(captureId),
    queryFn: ({ signal }) =>
      getMeetingTranscript(client, tenantId, captureId, signal),
    queryKey: meetingTranscriptQueryKey(tenantId, captureId),
    retry: false,
    staleTime: 15_000,
  });
  return {
    ...query,
    workspaceUnsupported: isWorkspaceUnsupportedError(query.error),
  };
}

export function useApplyMeetingTranscriptEdit(
  tenantId: string,
  captureId: string,
) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: MeetingTranscriptEditRequest) =>
      applyMeetingTranscriptEdit(client, tenantId, captureId, body),
    onSuccess: (updated) => {
      queryClient.setQueryData<MeetingTranscriptWorkspace>(
        meetingTranscriptQueryKey(tenantId, captureId),
        updated,
      );
    },
  });
}

export function useUpsertMeetingSpeaker(tenantId: string, captureId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      speakerId,
      body,
    }: {
      speakerId: string;
      body: UpsertMeetingSpeakerRequest;
    }) => upsertMeetingSpeaker(client, tenantId, captureId, speakerId, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: meetingTranscriptQueryKey(tenantId, captureId),
      });
      void queryClient.invalidateQueries({
        queryKey: meetingPreferencesQueryKey(tenantId),
      });
    },
  });
}

export function useDeleteMeetingSpeaker(tenantId: string, captureId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (speakerId: string) =>
      deleteMeetingSpeaker(client, tenantId, captureId, speakerId),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: meetingTranscriptQueryKey(tenantId, captureId),
      });
    },
  });
}

export function useMeetingTemplatesQuery(tenantId: string, enabled = true) {
  const { client } = useTeamHubRuntime();
  const query = useQuery({
    enabled: enabled && Boolean(tenantId),
    queryFn: ({ signal }) =>
      listMeetingSummaryTemplates(client, tenantId, signal),
    queryKey: meetingTemplatesQueryKey(tenantId),
    retry: false,
    staleTime: 30_000,
  });
  return {
    ...query,
    workspaceUnsupported: isWorkspaceUnsupportedError(query.error),
  };
}

export function useCreateMeetingTemplate(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateMeetingSummaryTemplateRequest) =>
      createMeetingSummaryTemplate(client, tenantId, body),
    onSuccess: (created) => {
      queryClient.setQueryData<MeetingSummaryTemplateListResponse>(
        meetingTemplatesQueryKey(tenantId),
        (current) =>
          current
            ? { ...current, items: [...current.items, created] }
            : current,
      );
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
    },
  });
}

export function useUpdateMeetingTemplate(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      templateId,
      body,
    }: {
      templateId: string;
      body: UpdateMeetingSummaryTemplateRequest;
    }) => updateMeetingSummaryTemplate(client, tenantId, templateId, body),
    onSuccess: (updated) => {
      queryClient.setQueryData<MeetingSummaryTemplateListResponse>(
        meetingTemplatesQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: current.items.map((item) =>
                  item.id === updated.id ? updated : item,
                ),
              }
            : current,
      );
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
    },
  });
}

export function useDeleteMeetingTemplate(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (templateId: string) =>
      deleteMeetingSummaryTemplate(client, tenantId, templateId),
    onSuccess: (_data, templateId) => {
      queryClient.setQueryData<MeetingSummaryTemplateListResponse>(
        meetingTemplatesQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: current.items.filter((item) => item.id !== templateId),
              }
            : current,
      );
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
    },
  });
}

export function useToggleMeetingTemplateFavorite(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      templateId,
      body,
    }: {
      templateId: string;
      body: SetMeetingSummaryTemplateFavoriteRequest;
    }) => setMeetingSummaryTemplateFavorite(client, tenantId, templateId, body),
    onSuccess: (updated) => {
      queryClient.setQueryData<MeetingSummaryTemplateListResponse>(
        meetingTemplatesQueryKey(tenantId),
        (current) =>
          current
            ? {
                ...current,
                items: current.items.map((item) =>
                  item.id === updated.id ? updated : item,
                ),
              }
            : current,
      );
    },
  });
}

export function usePutMeetingSeriesDefault(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      calendarSeriesId,
      body,
    }: {
      calendarSeriesId: string;
      body: PutMeetingSeriesTemplateDefaultRequest;
    }) =>
      putMeetingSeriesTemplateDefault(client, tenantId, calendarSeriesId, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
    },
  });
}

export function useDeleteMeetingSeriesDefault(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (calendarSeriesId: string) =>
      deleteMeetingSeriesTemplateDefault(client, tenantId, calendarSeriesId),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
    },
  });
}

export function useMeetingPreferencesQuery(tenantId: string, enabled = true) {
  const { client } = useTeamHubRuntime();
  const query = useQuery({
    enabled: enabled && Boolean(tenantId),
    queryFn: ({ signal }) =>
      getMeetingWorkspacePreferences(client, tenantId, signal),
    queryKey: meetingPreferencesQueryKey(tenantId),
    retry: false,
    staleTime: 30_000,
  });
  return {
    ...query,
    workspaceUnsupported: isWorkspaceUnsupportedError(query.error),
  };
}

export function useUpdateMeetingPreferences(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateMeetingWorkspacePreferencesRequest) =>
      updateMeetingWorkspacePreferences(client, tenantId, body),
    onSuccess: (updated) => {
      queryClient.setQueryData<MeetingWorkspacePreferences>(
        meetingPreferencesQueryKey(tenantId),
        updated,
      );
    },
  });
}

export function useRegenerateMeetingSummaryWithOptions(
  tenantId: string,
  captureId: string,
  entryId?: string,
) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const meetingsKey = meetingsQueryKey(tenantId);
  return useMutation({
    mutationFn: (body: MeetingSummaryRegenerateOptionsRequest) =>
      regenerateMeetingSummaryWithOptions(client, tenantId, captureId, body),
    onSuccess: (result) => {
      const applyPending = (entry: TeamHubMemoryEntry): TeamHubMemoryEntry =>
        entry.meeting?.capture_id === captureId &&
        result.summary_status === "pending"
          ? {
              ...entry,
              meeting: {
                ...entry.meeting,
                summary_status: "pending",
              },
            }
          : entry;
      queryClient.setQueryData<TeamHubMemoryEntry[]>(meetingsKey, (entries) =>
        entries?.map(applyPending),
      );
      if (entryId) {
        queryClient.setQueryData<TeamHubMemoryEntry>(
          [...meetingsKey, entryId],
          (entry) => (entry ? applyPending(entry) : entry),
        );
      }
      void queryClient.invalidateQueries({ queryKey: meetingsKey });
    },
  });
}
