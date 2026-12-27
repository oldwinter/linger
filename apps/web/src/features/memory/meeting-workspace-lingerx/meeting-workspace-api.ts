import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import {
  normalizeMeetingMemo,
  normalizeMeetingSummaryTemplate,
  normalizeMeetingTemplateListResponse,
  normalizeMeetingTranscriptWorkspace,
  normalizeMeetingWorkspacePreferences,
  type CreateMeetingSummaryTemplateRequest,
  type MeetingMemo,
  type MeetingSeriesTemplateDefault,
  type MeetingShareRequest,
  type MeetingShareResult,
  type MeetingSummaryRegenerateOptionsRequest,
  type MeetingSummaryRegenerateResponse,
  type MeetingSummaryTemplate,
  type MeetingSummaryTemplateListResponse,
  type MeetingTranscriptEditRequest,
  type MeetingTranscriptWorkspace,
  type MeetingWorkspaceErrorCode,
  type MeetingWorkspacePreferences,
  type PutMeetingSeriesTemplateDefaultRequest,
  type SetMeetingSummaryTemplateFavoriteRequest,
  type UpdateMeetingMemoRequest,
  type UpdateMeetingSummaryTemplateRequest,
  type UpdateMeetingWorkspacePreferencesRequest,
  type UpsertMeetingSpeakerRequest,
  type UpsertMeetingSpeakerResponse,
} from "./meeting-workspace-contract";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

/**
 * Strictly localized typed adapter over `client.api` (openapi-fetch) so all
 * 13 Anarlog Wave 1 endpoints inherit session cookies, Accept-Language, 401
 * logout handling, and TeamHubError middleware regardless of whether PR #2567
 * has landed in `@linger/wire-contracts` yet.
 */
interface MeetingWorkspaceApiResponse<T> {
  data?: T;
}

interface MeetingWorkspaceApiAdapter {
  GET<T>(
    path: string,
    init: { params: { path: Record<string, string> }; signal?: AbortSignal },
  ): Promise<MeetingWorkspaceApiResponse<T>>;
  POST<T>(
    path: string,
    init: {
      params: { path: Record<string, string> };
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<MeetingWorkspaceApiResponse<T>>;
  PUT<T>(
    path: string,
    init: {
      params: { path: Record<string, string> };
      body: unknown;
      signal?: AbortSignal;
    },
  ): Promise<MeetingWorkspaceApiResponse<T>>;
  PATCH<T>(
    path: string,
    init: {
      params: { path: Record<string, string> };
      body: unknown;
      signal?: AbortSignal;
    },
  ): Promise<MeetingWorkspaceApiResponse<T>>;
  DELETE(
    path: string,
    init: { params: { path: Record<string, string> }; signal?: AbortSignal },
  ): Promise<unknown>;
}

function workspaceApi(client: TeamHubClient): MeetingWorkspaceApiAdapter {
  return client.api as unknown as MeetingWorkspaceApiAdapter;
}

/**
 * Distinguishes an older server missing these Wave 1 routes (route-level 404
 * without business `MEETING_NOT_FOUND`/`TENANT_NOT_FOUND`, or HTTP 501) from
 * real business errors so the UI degrades calmly to read-only Summary/Transcript.
 */
export function isWorkspaceUnsupportedError(error: unknown): boolean {
  if (!(error instanceof TeamHubError)) return false;
  if (error.status === 501) return true;
  if (error.status !== 404) return false;
  const code = error.code.trim().toUpperCase();
  return code !== "MEETING_NOT_FOUND" && code !== "TENANT_NOT_FOUND";
}

export function isWorkspaceErrorCode(
  error: unknown,
  code: MeetingWorkspaceErrorCode,
): boolean {
  return (
    error instanceof TeamHubError && error.code.trim().toUpperCase() === code
  );
}

const ERROR_MESSAGE_BY_CODE = new Map<
  MeetingWorkspaceErrorCode,
  Message<string>
>([
  ["INVALID_REQUEST", m.errorInvalidRequest],
  ["INVALID_TEMPLATE_VARIABLE", m.errorInvalidTemplateVariable],
  ["INVALID_TRANSCRIPT_EDIT", m.errorInvalidTranscriptEdit],
  ["UNAUTHENTICATED", m.errorUnauthenticated],
  ["BUILTIN_TEMPLATE_IMMUTABLE", m.errorBuiltinTemplateImmutable],
  ["ROOM_LEFT", m.errorRoomLeft],
  ["TENANT_NOT_FOUND", m.errorTenantNotFound],
  ["MEETING_NOT_FOUND", m.errorMeetingNotFound],
  ["MEETING_MEMO_CONFLICT", m.errorMeetingMemoConflict],
  ["MEETING_TRANSCRIPT_CONFLICT", m.errorMeetingTranscriptConflict],
  ["TEMPLATE_SLUG_CONFLICT", m.errorTemplateSlugConflict],
  [
    "MEETING_SUMMARY_REGENERATION_UNAVAILABLE",
    m.errorSummaryRegenerationUnavailable,
  ],
  ["MEMORY_UNAVAILABLE", m.errorMemoryUnavailable],
]);

export function formatMeetingWorkspaceError(
  error: unknown,
  t: Translate,
): string {
  if (error instanceof TeamHubError) {
    const code = error.code.trim().toUpperCase() as MeetingWorkspaceErrorCode;
    const message = ERROR_MESSAGE_BY_CODE.get(code);
    if (message) return t(message);
    if (error.status === 503) return t(m.errorMemoryUnavailable);
  }
  return t(m.errorUnknown);
}

export async function getMeetingMemo(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  signal?: AbortSignal,
): Promise<MeetingMemo> {
  const data = await teamHubData(
    workspaceApi(client).GET<MeetingMemo>(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      { params: { path: { tenantId, captureSessionId } }, signal },
    ),
  );
  return normalizeMeetingMemo(data);
}

export async function putMeetingMemo(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  body: UpdateMeetingMemoRequest,
): Promise<MeetingMemo> {
  const data = await teamHubData(
    workspaceApi(client).PUT<MeetingMemo>(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      { params: { path: { tenantId, captureSessionId } }, body },
    ),
  );
  return normalizeMeetingMemo(data);
}

export function shareMeetingSummary(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  body: MeetingShareRequest,
): Promise<MeetingShareResult> {
  return teamHubData(
    workspaceApi(client).POST<MeetingShareResult>(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/share",
      { params: { path: { tenantId, captureSessionId } }, body },
    ),
  );
}

export async function getMeetingTranscript(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  signal?: AbortSignal,
): Promise<MeetingTranscriptWorkspace> {
  const data = await teamHubData(
    workspaceApi(client).GET<MeetingTranscriptWorkspace>(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript",
      { params: { path: { tenantId, captureSessionId } }, signal },
    ),
  );
  return normalizeMeetingTranscriptWorkspace(data);
}

export async function applyMeetingTranscriptEdit(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  body: MeetingTranscriptEditRequest,
): Promise<MeetingTranscriptWorkspace> {
  const data = await teamHubData(
    workspaceApi(client).POST<MeetingTranscriptWorkspace>(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript/edits",
      { params: { path: { tenantId, captureSessionId } }, body },
    ),
  );
  return normalizeMeetingTranscriptWorkspace(data);
}

export function upsertMeetingSpeaker(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  speakerId: string,
  body: UpsertMeetingSpeakerRequest,
): Promise<UpsertMeetingSpeakerResponse> {
  return teamHubData(
    workspaceApi(client).PUT<UpsertMeetingSpeakerResponse>(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}",
      { params: { path: { tenantId, captureSessionId, speakerId } }, body },
    ),
  );
}

export function deleteMeetingSpeaker(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  speakerId: string,
): Promise<void> {
  return teamHubDone(
    workspaceApi(client).DELETE(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}",
      { params: { path: { tenantId, captureSessionId, speakerId } } },
    ),
  );
}

export async function listMeetingSummaryTemplates(
  client: TeamHubClient,
  tenantId: string,
  signal?: AbortSignal,
): Promise<MeetingSummaryTemplateListResponse> {
  const data = await teamHubData(
    workspaceApi(client).GET<MeetingSummaryTemplateListResponse>(
      "/v0/tenants/{tenantId}/me/meetings/templates",
      { params: { path: { tenantId } }, signal },
    ),
  );
  return normalizeMeetingTemplateListResponse(data);
}

export async function createMeetingSummaryTemplate(
  client: TeamHubClient,
  tenantId: string,
  body: CreateMeetingSummaryTemplateRequest,
): Promise<MeetingSummaryTemplate> {
  const data = await teamHubData(
    workspaceApi(client).POST<MeetingSummaryTemplate>(
      "/v0/tenants/{tenantId}/me/meetings/templates",
      { params: { path: { tenantId } }, body },
    ),
  );
  return normalizeMeetingSummaryTemplate(data);
}

export async function updateMeetingSummaryTemplate(
  client: TeamHubClient,
  tenantId: string,
  templateId: string,
  body: UpdateMeetingSummaryTemplateRequest,
): Promise<MeetingSummaryTemplate> {
  const data = await teamHubData(
    workspaceApi(client).PATCH<MeetingSummaryTemplate>(
      "/v0/tenants/{tenantId}/me/meetings/templates/{templateId}",
      { params: { path: { tenantId, templateId } }, body },
    ),
  );
  return normalizeMeetingSummaryTemplate(data);
}

export function deleteMeetingSummaryTemplate(
  client: TeamHubClient,
  tenantId: string,
  templateId: string,
): Promise<void> {
  return teamHubDone(
    workspaceApi(client).DELETE(
      "/v0/tenants/{tenantId}/me/meetings/templates/{templateId}",
      { params: { path: { tenantId, templateId } } },
    ),
  );
}

export async function setMeetingSummaryTemplateFavorite(
  client: TeamHubClient,
  tenantId: string,
  templateId: string,
  body: SetMeetingSummaryTemplateFavoriteRequest,
): Promise<MeetingSummaryTemplate> {
  const data = await teamHubData(
    workspaceApi(client).PUT<MeetingSummaryTemplate>(
      "/v0/tenants/{tenantId}/me/meetings/templates/{templateId}/favorite",
      { params: { path: { tenantId, templateId } }, body },
    ),
  );
  return normalizeMeetingSummaryTemplate(data);
}

export function putMeetingSeriesTemplateDefault(
  client: TeamHubClient,
  tenantId: string,
  calendarSeriesId: string,
  body: PutMeetingSeriesTemplateDefaultRequest,
): Promise<MeetingSeriesTemplateDefault> {
  return teamHubData(
    workspaceApi(client).PUT<MeetingSeriesTemplateDefault>(
      "/v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}",
      { params: { path: { tenantId, calendarSeriesId } }, body },
    ),
  );
}

export function deleteMeetingSeriesTemplateDefault(
  client: TeamHubClient,
  tenantId: string,
  calendarSeriesId: string,
): Promise<void> {
  return teamHubDone(
    workspaceApi(client).DELETE(
      "/v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}",
      { params: { path: { tenantId, calendarSeriesId } } },
    ),
  );
}

export async function getMeetingWorkspacePreferences(
  client: TeamHubClient,
  tenantId: string,
  signal?: AbortSignal,
): Promise<MeetingWorkspacePreferences> {
  const data = await teamHubData(
    workspaceApi(client).GET<MeetingWorkspacePreferences>(
      "/v0/tenants/{tenantId}/me/meetings/preferences",
      { params: { path: { tenantId } }, signal },
    ),
  );
  return normalizeMeetingWorkspacePreferences(data);
}

export async function updateMeetingWorkspacePreferences(
  client: TeamHubClient,
  tenantId: string,
  body: UpdateMeetingWorkspacePreferencesRequest,
): Promise<MeetingWorkspacePreferences> {
  const data = await teamHubData(
    workspaceApi(client).PUT<MeetingWorkspacePreferences>(
      "/v0/tenants/{tenantId}/me/meetings/preferences",
      { params: { path: { tenantId } }, body },
    ),
  );
  return normalizeMeetingWorkspacePreferences(data);
}

export function regenerateMeetingSummaryWithOptions(
  client: TeamHubClient,
  tenantId: string,
  captureSessionId: string,
  body: MeetingSummaryRegenerateOptionsRequest,
): Promise<MeetingSummaryRegenerateResponse> {
  return teamHubData(
    workspaceApi(client).POST<MeetingSummaryRegenerateResponse>(
      "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/summary/regenerate",
      { params: { path: { tenantId, captureSessionId } }, body },
    ),
  );
}
