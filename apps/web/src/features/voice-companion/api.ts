import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import type {
  AudioTranscribeRequest,
  AudioTranscribeResponse,
  BriefingSessionView,
  CoachCard,
  CoachCardCategory,
  DjSpeakRequest,
  DjSpeakResponse,
  GenerateBriefingRequest,
  MeetingCoachStateSnapshot,
  PlaybackCommandRequest,
  PlaybackCommandResponse,
  RegisterVoiceProfileRequest,
  VoiceProfile,
  VoiceProfileRole,
  VoiceRegistrySnapshot,
  VoiceRoleAssignments,
} from "./types";

export class VoiceCompanionApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly requestId?: string;

  constructor(options: {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
    readonly requestId?: string;
  }) {
    super(options.message);
    this.name = "VoiceCompanionApiError";
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
  }
}

export interface VoiceCompanionClientOptions {
  /** Base origin for Wave-2 TeamHub relay or loopback companion service. */
  readonly baseOrigin?: string;
  /** Optional path prefix (defaults to `/v1/voice-companion`). */
  readonly basePath?: string;
  /** Optional bearer token for direct loopback companion calls. */
  readonly authToken?: string;
  /** Injectable fetch implementation for testing. */
  readonly fetchImpl?: typeof fetch;
}

export interface VoiceCompanionClient {
  listVoices(signal?: AbortSignal): Promise<VoiceRegistrySnapshot>;
  registerVoice(input: RegisterVoiceProfileRequest): Promise<{
    readonly profile: VoiceProfile;
    readonly assignments: VoiceRoleAssignments;
  }>;
  assignVoiceRole(
    role: VoiceProfileRole,
    profileId: string | null,
  ): Promise<{ readonly assignments: VoiceRoleAssignments }>;
  deleteVoice(profileId: string): Promise<{
    readonly deleted: boolean;
    readonly id: string;
    readonly assignments: VoiceRoleAssignments;
  }>;
  getLatestBriefing(
    signal?: AbortSignal,
  ): Promise<{ readonly briefing: BriefingSessionView | null }>;
  generateBriefing(
    input: GenerateBriefingRequest,
  ): Promise<BriefingSessionView>;
  controlPlayback(
    briefingId: string,
    command: PlaybackCommandRequest,
  ): Promise<PlaybackCommandResponse>;
  getChapterAudioUrl(briefingId: string, chapterIndex: number): string;
  transcribeAudio(
    input: AudioTranscribeRequest,
    signal?: AbortSignal,
  ): Promise<AudioTranscribeResponse>;
  speakDjDrop(input: DjSpeakRequest): Promise<DjSpeakResponse>;
  getMeetingCoachState(
    category?: CoachCardCategory,
    signal?: AbortSignal,
  ): Promise<MeetingCoachStateSnapshot>;
  setMeetingCoachQuietMode(
    quietMode: boolean,
  ): Promise<{ readonly quietMode: boolean }>;
  setMeetingCoachCardPinned(
    cardId: string,
    pinned: boolean,
  ): Promise<{ readonly card: CoachCard }>;
  resetMeetingCoach(): Promise<MeetingCoachStateSnapshot>;
}

function defaultBaseOrigin(): string {
  try {
    return resolveTeamHubBaseUrl().origin;
  } catch {
    if (typeof window !== "undefined" && window.location?.origin) {
      return window.location.origin;
    }
    return "http://127.0.0.1:3000";
  }
}

/**
 * Typed HTTP client for the offline Voice Companion service.
 * Keeps no persistent browser storage state.
 */
export function createVoiceCompanionClient(
  options: VoiceCompanionClientOptions = {},
): VoiceCompanionClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const origin = (options.baseOrigin ?? defaultBaseOrigin()).replace(
    /\/$/u,
    "",
  );
  const prefix = (options.basePath ?? "/v1/voice-companion").replace(
    /\/$/u,
    "",
  );
  const baseUrl = `${origin}${prefix}`;

  async function requestJson<T>(
    path: string,
    init: {
      readonly method?: string;
      readonly body?: unknown;
      readonly query?: Readonly<Record<string, string | undefined>>;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const url = new URL(`${baseUrl}${path}`);
    if (init.query) {
      for (const [key, value] of Object.entries(init.query)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, value);
        }
      }
    }

    const headers: Record<string, string> = {};
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (options.authToken) {
      headers.authorization = `Bearer ${options.authToken}`;
    }

    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: init.method ?? "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        credentials: options.authToken ? "omit" : "include",
        signal: init.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      throw new VoiceCompanionApiError({
        status: 0,
        code: "network_error",
        message: formatSafeUiError(
          error,
          "Unable to reach local voice companion service.",
        ),
      });
    }

    if (!response.ok) {
      let code: string | undefined;
      let requestId: string | undefined;
      const fallbackMessage = `Voice companion request failed (${response.status})`;
      let message = fallbackMessage;
      try {
        const parsed = (await response.json()) as {
          readonly error?: {
            readonly code?: string;
            readonly message?: string;
            readonly request_id?: string;
          };
        };
        if (parsed.error?.code) code = parsed.error.code;
        if (parsed.error?.request_id) requestId = parsed.error.request_id;
        if (response.status < 500 && parsed.error?.message) {
          message = formatSafeUiError(
            { message: parsed.error.message },
            fallbackMessage,
          );
        }
      } catch {
        // Non-JSON error body from gateway or proxy.
      }
      throw new VoiceCompanionApiError({
        status: response.status,
        code,
        requestId,
        message,
      });
    }

    const contentType =
      response.headers.get("content-type")?.toLowerCase() ?? "";
    const text = await response.text();
    if (!text.trim()) {
      return {} as T;
    }
    if (contentType.includes("text/html") || text.trimStart().startsWith("<")) {
      throw new VoiceCompanionApiError({
        status: 404,
        code: "NOT_FOUND",
        message: "Voice companion API route is not mounted on this host.",
      });
    }
    return JSON.parse(text) as T;
  }

  return {
    listVoices: (signal) =>
      requestJson<VoiceRegistrySnapshot>("/voices", { signal }),
    registerVoice: (input) =>
      requestJson("/voices", { method: "POST", body: input }),
    assignVoiceRole: (role, profileId) =>
      requestJson(`/voices/assignments/${encodeURIComponent(role)}`, {
        method: "PUT",
        body: { profileId },
      }),
    deleteVoice: (profileId) =>
      requestJson(`/voices/${encodeURIComponent(profileId)}`, {
        method: "DELETE",
      }),
    getLatestBriefing: (signal) => requestJson("/briefings/latest", { signal }),
    generateBriefing: (input) =>
      requestJson("/briefings/generate", { method: "POST", body: input }),
    controlPlayback: (briefingId, command) =>
      requestJson(`/briefings/${encodeURIComponent(briefingId)}/playback`, {
        method: "POST",
        body: command,
      }),
    getChapterAudioUrl: (briefingId, chapterIndex) =>
      `${baseUrl}/briefings/${encodeURIComponent(briefingId)}/chapters/${chapterIndex}/audio`,
    transcribeAudio: (input, signal) =>
      requestJson<AudioTranscribeResponse>("/audio/transcribe", {
        method: "POST",
        body: input,
        signal,
      }),
    speakDjDrop: (input) =>
      requestJson<DjSpeakResponse>("/dj/speak", {
        method: "POST",
        body: input,
      }),
    getMeetingCoachState: (category, signal) =>
      requestJson("/meeting-coach/state", {
        query: category ? { category } : undefined,
        signal,
      }),
    setMeetingCoachQuietMode: (quietMode) =>
      requestJson("/meeting-coach/mode", {
        method: "POST",
        body: { quietMode },
      }),
    setMeetingCoachCardPinned: (cardId, pinned) =>
      requestJson(`/meeting-coach/cards/${encodeURIComponent(cardId)}/pin`, {
        method: "POST",
        body: { pinned },
      }),
    resetMeetingCoach: () =>
      requestJson<MeetingCoachStateSnapshot>("/meeting-coach/reset", {
        method: "POST",
      }),
  };
}
