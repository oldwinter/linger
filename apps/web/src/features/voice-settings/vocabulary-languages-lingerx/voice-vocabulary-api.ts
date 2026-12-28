import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { publishSpeechConfigChanged } from "@/features/rooms/voice-control/use-voice-media-policy";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";

import { voiceVocabularyLanguagesMessages as m } from "./voice-vocabulary-languages.messages";
import {
  isValidSummaryOutputLanguage,
  MAX_CUSTOM_VOCABULARY_TERM_RUNES,
  MAX_CUSTOM_VOCABULARY_TERMS,
  normalizeWireWikiSuggestions,
  type NormalizedWikiSuggestion,
  type VocabularyAddPlan,
} from "./voice-vocabulary-model";

export type VoiceSettingsWire = components["schemas"]["VoiceSettings"];
export type UpdateVoiceSettingsRequestWire =
  components["schemas"]["UpdateVoiceSettingsRequest"];

export type VoiceSettingsSaveQueue = <T>(
  tenantId: string,
  task: () => Promise<T>,
) => Promise<T>;

const standaloneSaveQueueByTenant = new Map<string, Promise<void>>();

export function enqueueStandaloneVoiceSettingsSave<T>(
  tenantId: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous =
    standaloneSaveQueueByTenant.get(tenantId) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  standaloneSaveQueueByTenant.set(tenantId, tail);
  void tail.finally(() => {
    if (standaloneSaveQueueByTenant.get(tenantId) === tail) {
      standaloneSaveQueueByTenant.delete(tenantId);
    }
  });
  return result;
}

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

export function describeVocabularyAddError(
  plan: Extract<VocabularyAddPlan, { readonly ok: false }>,
  t: Translate,
): string {
  switch (plan.reason) {
    case "empty":
      return t(m.vocabErrorEmpty);
    case "invalid_chars":
      return t(m.vocabErrorInvalidChars);
    case "too_long":
      return t(m.vocabErrorTooLong, { max: MAX_CUSTOM_VOCABULARY_TERM_RUNES });
    case "duplicate_only":
      return t(m.vocabErrorDuplicateOnly);
    case "limit_reached":
      return t(m.vocabErrorLimitReached, { max: MAX_CUSTOM_VOCABULARY_TERMS });
    case "exceeds_limit":
      return t(m.vocabErrorExceedsLimit, {
        max: MAX_CUSTOM_VOCABULARY_TERMS,
        remaining: plan.remaining ?? 0,
      });
    default: {
      const _exhaustive: never = plan.reason;
      return _exhaustive;
    }
  }
}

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
