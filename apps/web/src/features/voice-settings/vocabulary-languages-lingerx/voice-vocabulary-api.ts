import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { publishSpeechConfigChanged } from "@/features/rooms/voice-control/use-voice-media-policy";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import {
  isValidSummaryOutputLanguage,
  normalizeWireWikiSuggestions,
  type NormalizedWikiSuggestion,
} from "./voice-vocabulary-model";

export type VoiceSettingsWire = components["schemas"]["VoiceSettings"];
export type UpdateVoiceSettingsRequestWire =
  components["schemas"]["UpdateVoiceSettingsRequest"];

const VOICE_SETTINGS_PATH = "/v0/tenants/{tenantId}/voice-settings";
const WIKI_SUGGESTIONS_PATH =
  "/v0/tenants/{tenantId}/voice-settings/vocabulary/wiki-suggestions";

export function voiceVocabularyWikiSuggestionsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "voice-vocabulary-wiki-suggestions"] as const;
}

export function voiceVocabularyWikiSuggestionsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  enabled: boolean,
) {
  return queryOptions<NormalizedWikiSuggestion[]>({
    enabled,
    gcTime: 60_000,
    queryFn: async ({ signal }) => {
      const raw = await teamHubData(
        client.api.GET(WIKI_SUGGESTIONS_PATH, {
          params: { path: { tenantId } },
          signal,
        }),
      );
      return normalizeWireWikiSuggestions(raw);
    },
    queryKey: voiceVocabularyWikiSuggestionsQueryKey(tenantId),
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 0,
  });
}

export type WikiSuggestionsErrorKind =
  | "failed"
  | "unauthorized"
  | "unsupported";

export function classifyWikiSuggestionsError(
  error: unknown,
): WikiSuggestionsErrorKind {
  if (error instanceof TeamHubError) {
    if (error.status === 404 || error.status === 501) {
      return "unsupported";
    }
    if (error.status === 401) {
      return "unauthorized";
    }
  }
  return "failed";
}

/**
 * Isolated PATCH carrying ONLY `custom_vocabulary` so TeamHub skips
 * `awaitVoiceWorkers` and never touches unrelated language or provider fields.
 */
export async function patchCustomVocabulary(
  client: TeamHubClient,
  tenantId: string,
  customVocabulary: readonly string[],
): Promise<VoiceSettingsWire> {
  const updated = await teamHubData(
    client.api.PATCH(VOICE_SETTINGS_PATH, {
      body: { custom_vocabulary: [...customVocabulary] },
      params: { path: { tenantId } },
    }),
  );
  publishSpeechConfigChanged(tenantId);
  return updated;
}

/**
 * Isolated PATCH carrying ONLY `spoken_languages` so untouched
 * `summary_output_language` NULL semantics on TeamHub are never overwritten.
 */
export async function patchSpokenLanguages(
  client: TeamHubClient,
  tenantId: string,
  spokenLanguages: readonly string[],
): Promise<VoiceSettingsWire> {
  const updated = await teamHubData(
    client.api.PATCH(VOICE_SETTINGS_PATH, {
      body: { spoken_languages: [...spokenLanguages] },
      params: { path: { tenantId } },
    }),
  );
  publishSpeechConfigChanged(tenantId);
  return updated;
}

/**
 * Isolated PATCH carrying ONLY `summary_output_language` ("auto_dominant" or
 * strict language code; never null or "auto").
 */
export async function patchSummaryOutputLanguage(
  client: TeamHubClient,
  tenantId: string,
  summaryOutputLanguage: string,
): Promise<VoiceSettingsWire> {
  if (!isValidSummaryOutputLanguage(summaryOutputLanguage)) {
    throw new Error("Invalid summary output language selection.");
  }
  return teamHubData(
    client.api.PATCH(VOICE_SETTINGS_PATH, {
      body: { summary_output_language: summaryOutputLanguage },
      params: { path: { tenantId } },
    }),
  );
}
