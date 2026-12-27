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

export interface SaveMeetingMemoVariables {
  tenantId: string;
  captureId: string;
  body: UpdateMeetingMemoRequest;
}

export function useSaveMeetingMemo() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, captureId, body }: SaveMeetingMemoVariables) =>
      putMeetingMemo(client, tenantId, captureId, body),
    onSuccess: (saved, variables) => {
      if (
        saved.capture_session_id &&
        saved.capture_session_id !== variables.captureId
      ) {
        return;
      }
      queryClient.setQueryData<MeetingMemo>(
        meetingMemoQueryKey(variables.tenantId, variables.captureId),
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

export interface ApplyTranscriptEditVariables {
  tenantId: string;
  captureId: string;
  body: MeetingTranscriptEditRequest;
}

export function useApplyMeetingTranscriptEdit() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, captureId, body }: ApplyTranscriptEditVariables) =>
      applyMeetingTranscriptEdit(client, tenantId, captureId, body),
    onSuccess: (updated, variables) => {
      if (
        updated.capture_session_id &&
        updated.capture_session_id !== variables.captureId
      ) {
        return;
      }
      queryClient.setQueryData<MeetingTranscriptWorkspace>(
        meetingTranscriptQueryKey(variables.tenantId, variables.captureId),
        updated,
      );
    },
  });
}

export interface UpsertMeetingSpeakerVariables {
  tenantId: string;
  captureId: string;
  speakerId: string;
  body: UpsertMeetingSpeakerRequest;
}

export function useUpsertMeetingSpeaker() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      tenantId,
      captureId,
      speakerId,
      body,
    }: UpsertMeetingSpeakerVariables) =>
      upsertMeetingSpeaker(client, tenantId, captureId, speakerId, body),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: meetingTranscriptQueryKey(
          variables.tenantId,
          variables.captureId,
        ),
      });
      void queryClient.invalidateQueries({
        queryKey: meetingPreferencesQueryKey(variables.tenantId),
      });
    },
  });
}

export interface DeleteMeetingSpeakerVariables {
  tenantId: string;
  captureId: string;
  speakerId: string;
}

export function useDeleteMeetingSpeaker() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      tenantId,
      captureId,
      speakerId,
    }: DeleteMeetingSpeakerVariables) =>
      deleteMeetingSpeaker(client, tenantId, captureId, speakerId),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: meetingTranscriptQueryKey(
          variables.tenantId,
          variables.captureId,
        ),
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
            ? {
                ...current,
                items: [
                  ...(Array.isArray(current.items) ? current.items : []),
                  created,
                ],
              }
            : current,
      );
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: meetingPreferencesQueryKey(tenantId),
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
                items: (Array.isArray(current.items) ? current.items : []).map(
                  (item) => (item?.id === updated.id ? updated : item),
                ),
              }
            : current,
      );
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: meetingPreferencesQueryKey(tenantId),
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
                items: (Array.isArray(current.items)
                  ? current.items
                  : []
                ).filter((item) => item && item.id !== templateId),
              }
            : current,
      );
      void queryClient.invalidateQueries({
        queryKey: meetingTemplatesQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: meetingPreferencesQueryKey(tenantId),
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
                items: (Array.isArray(current.items) ? current.items : []).map(
                  (item) => (item?.id === updated.id ? updated : item),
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
      void queryClient.invalidateQueries({
        queryKey: meetingPreferencesQueryKey(tenantId),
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
      void queryClient.invalidateQueries({
        queryKey: meetingPreferencesQueryKey(tenantId),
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

export interface RegenerateMeetingSummaryVariables {
  tenantId: string;
  captureId: string;
  entryId?: string;
  body: MeetingSummaryRegenerateOptionsRequest;
}

export function useRegenerateMeetingSummaryWithOptions() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      tenantId,
      captureId,
      body,
    }: RegenerateMeetingSummaryVariables) =>
      regenerateMeetingSummaryWithOptions(client, tenantId, captureId, body),
    onSuccess: (result, variables) => {
      if (result.capture_id && result.capture_id !== variables.captureId) {
        return;
      }
      const meetingsKey = meetingsQueryKey(variables.tenantId);
      const applyPending = (entry: TeamHubMemoryEntry): TeamHubMemoryEntry =>
        entry.meeting?.capture_id === variables.captureId &&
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
      if (variables.entryId) {
        queryClient.setQueryData<TeamHubMemoryEntry>(
          [...meetingsKey, variables.entryId],
          (entry) => (entry ? applyPending(entry) : entry),
        );
      }
      void queryClient.invalidateQueries({ queryKey: meetingsKey });
    },
  });
}
