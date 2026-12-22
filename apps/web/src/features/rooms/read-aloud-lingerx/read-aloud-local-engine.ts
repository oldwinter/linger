import type { QueryClient } from "@tanstack/react-query";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalTtsModel,
  TeamHubLocalTtsSynthesizeResponse,
  TeamHubLocalTtsView,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import {
  DEFAULT_VOICE_SETTINGS,
  localTtsQueryKey,
  resolveSpeechComputer,
  voiceSettingsQueryKey,
} from "@/features/voice-settings/voice-settings-queries";
import { resolveSelectedTtsModel } from "@/features/voice-settings/voice-tts-copy";
import {
  decodeBase64AudioToBlobUrl,
  splitTtsTextChunks,
} from "@/features/voice-settings/voice-tts-player";
import {
  isValidLocalTtsVoiceId,
  synthesizeLocalComputerTts,
} from "@/features/voice-settings/voice-tts-queries";

import type { SpeechLanguage } from "./speech-text-cleaner";

export {
  decodeBase64AudioToBlobUrl,
  splitTtsTextChunks,
  synthesizeLocalComputerTts,
};

const DESKTOP_STATUS_TIMEOUT_MS = 200;
const VOICE_SETTINGS_STALE_TIME_MS = 30_000;
const LOCAL_COMPUTERS_STALE_TIME_MS = 2_000;
const LOCAL_TTS_STALE_TIME_MS = 0;

export interface LocalTtsTarget {
  readonly computerId: string;
  readonly modelId: string;
  readonly sampleRate?: number;
  readonly useGpu: boolean;
  readonly voice?: string;
  readonly volume: number;
}

export type LocalEngineResolution =
  | { readonly kind: "aborted" }
  | { readonly kind: "local"; readonly target: LocalTtsTarget }
  | {
      readonly fallbackFromLocal: boolean;
      readonly kind: "system";
      readonly volume: number;
    };

export function clampVolumeUnit(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

export function normalizeVoiceSettingsVolume(
  rawVolume: number | null | undefined,
): number {
  const defaultPercent = DEFAULT_VOICE_SETTINGS.tts_volume ?? 100;
  const percent =
    typeof rawVolume === "number" && Number.isFinite(rawVolume)
      ? rawVolume
      : defaultPercent;
  return clampVolumeUnit(percent / 100);
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? undefined : value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve(undefined);
        } else {
          reject(error);
        }
      },
    );
  });
}

/**
 * Reads a non-invalidated fresh cache hit from React Query when available, or
 * issues an isolated direct client fetch bound exclusively to `localSignal`.
 *
 * Crucially, this NEVER calls `queryClient.cancelQueries` on shared keys and
 * never joins/cancels another consumer's in-flight query (such as Voice Mode's
 * dictation reply watcher), while still populating the shared cache when no
 * other fetch is currently in progress.
 */
async function readOrFetchIsolated<T>(options: {
  readonly fetchExclusive: (signal: AbortSignal) => Promise<T>;
  readonly localSignal: AbortSignal;
  readonly queryClient: QueryClient | undefined;
  readonly queryKey: readonly unknown[];
  readonly staleTimeMs: number;
}): Promise<T | undefined> {
  const { fetchExclusive, localSignal, queryClient, queryKey, staleTimeMs } =
    options;
  if (localSignal.aborted) return undefined;

  if (queryClient && staleTimeMs > 0) {
    const state = queryClient.getQueryState<T>(queryKey);
    if (
      state &&
      state.status === "success" &&
      state.data !== undefined &&
      !state.isInvalidated &&
      Date.now() - state.dataUpdatedAt < staleTimeMs
    ) {
      return state.data;
    }
  }

  const fetched = await raceWithAbort(fetchExclusive(localSignal), localSignal);
  if (fetched !== undefined && queryClient && !localSignal.aborted) {
    const state = queryClient.getQueryState<T>(queryKey);
    // Avoid overwriting or perturbing an already in-flight shared query.
    if (!state || state.fetchStatus !== "fetching") {
      queryClient.setQueryData<T>(queryKey, fetched);
    }
  }
  return fetched;
}

async function readDesktopComputerId(
  signal: AbortSignal,
): Promise<string | undefined> {
  if (typeof window === "undefined" || signal.aborted) return undefined;
  const getStatus = (
    window as {
      lingerDesktop?: {
        computer?: {
          getStatus?: () => Promise<{ computerId?: string }>;
        };
      };
    }
  ).lingerDesktop?.computer?.getStatus;
  if (typeof getStatus !== "function") return undefined;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), DESKTOP_STATUS_TIMEOUT_MS);
    });
    const status = await Promise.race([
      raceWithAbort(getStatus(), signal).catch(() => undefined),
      timeout,
    ]);
    return status?.computerId;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isLocalModelReady(model: TeamHubLocalTtsModel): boolean {
  return model.state === "idle" || model.state === "loaded";
}

function primaryLanguageTag(tag: string | undefined): string {
  if (!tag) return "";
  return tag.trim().toLowerCase().split(/[-_]/u)[0] ?? "";
}

function resolveLocalVoiceForLanguage(
  model: TeamHubLocalTtsModel,
  configuredVoice: string | null | undefined,
  language: SpeechLanguage,
): string | undefined {
  const voices = Array.isArray(model.voices) ? model.voices : [];
  if (
    isValidLocalTtsVoiceId(configuredVoice) &&
    (voices.length === 0 || voices.some((v) => v.id === configuredVoice))
  ) {
    return configuredVoice;
  }
  const matchedByLang = voices.find(
    (voice) => primaryLanguageTag(voice.language) === language,
  );
  if (matchedByLang && isValidLocalTtsVoiceId(matchedByLang.id)) {
    return matchedByLang.id;
  }
  if (isValidLocalTtsVoiceId(model.default_voice)) {
    return model.default_voice;
  }
  return voices[0]?.id;
}

/**
 * Resolves whether an online read-aloud session should use a ready local TTS
 * model or degrade to system speech:
 * - reuses fresh non-invalidated React Query cache entries when valid
 * - issues isolated `localSignal`-bound client requests on cache miss /
 *   invalidation without ever cancelling shared React Query observers
 * - forwards `localSignal` to settings, local-computers, and local-tts GETs
 * - re-checks online state before and after every step so offline transitions
 *   never stall in `loading`
 * - propagates normalized `tts_volume` (preserving `0` mute) across every path
 */
export async function resolveOnlineReadAloudEngine(options: {
  readonly client: TeamHubClient;
  readonly fallbackVolume: number;
  readonly isOffline: () => boolean;
  readonly isTokenCurrent: () => boolean;
  readonly language: SpeechLanguage;
  readonly localSignal: AbortSignal;
  readonly queryClient?: QueryClient;
  readonly sessionSignal: AbortSignal;
  readonly tenantId: string;
}): Promise<LocalEngineResolution> {
  const {
    client,
    fallbackVolume,
    isOffline,
    isTokenCurrent,
    language,
    localSignal,
    queryClient,
    sessionSignal,
    tenantId,
  } = options;

  let settings: TeamHubVoiceSettings = DEFAULT_VOICE_SETTINGS;
  let volume = fallbackVolume;

  const checkBoundary = (): LocalEngineResolution | null => {
    if (sessionSignal.aborted || !isTokenCurrent()) {
      return { kind: "aborted" };
    }
    if (localSignal.aborted || isOffline()) {
      return { fallbackFromLocal: true, kind: "system", volume };
    }
    return null;
  };

  const beforeSettings = checkBoundary();
  if (beforeSettings) return beforeSettings;

  try {
    const loaded = await readOrFetchIsolated<TeamHubVoiceSettings>({
      fetchExclusive: (signal) =>
        teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/voice-settings", {
            params: { path: { tenantId } },
            signal,
          }),
        ),
      localSignal,
      queryClient,
      queryKey: voiceSettingsQueryKey(tenantId),
      staleTimeMs: VOICE_SETTINGS_STALE_TIME_MS,
    });
    if (loaded) {
      settings = loaded;
      volume = normalizeVoiceSettingsVolume(loaded.tts_volume);
    }
    const afterSettings = checkBoundary();
    if (afterSettings) return afterSettings;
  } catch {
    if (sessionSignal.aborted || !isTokenCurrent()) {
      return { kind: "aborted" };
    }
    return { fallbackFromLocal: true, kind: "system", volume };
  }

  if (settings.tts_engine === "system") {
    return { fallbackFromLocal: false, kind: "system", volume };
  }

  const desktopComputerId = await readDesktopComputerId(localSignal);
  const afterDesktop = checkBoundary();
  if (afterDesktop) return afterDesktop;

  let computersPage: TeamHubLocalComputerPage | undefined;
  try {
    computersPage = await readOrFetchIsolated<TeamHubLocalComputerPage>({
      fetchExclusive: (signal) =>
        client.listTenantLocalComputers(tenantId, { signal }),
      localSignal,
      queryClient,
      queryKey: localComputersQueryKey(tenantId),
      staleTimeMs: LOCAL_COMPUTERS_STALE_TIME_MS,
    });
  } catch {
    if (sessionSignal.aborted || !isTokenCurrent()) {
      return { kind: "aborted" };
    }
    return { fallbackFromLocal: true, kind: "system", volume };
  }

  const afterComputers = checkBoundary();
  if (afterComputers) return afterComputers;

  const computer = resolveSpeechComputer({
    computers: computersPage?.items ?? [],
    configuredComputerId: settings.local_computer_id,
    desktopComputerId,
  });

  if (!computer || computer.status !== "online") {
    return { fallbackFromLocal: true, kind: "system", volume };
  }

  let ttsView: TeamHubLocalTtsView | undefined;
  try {
    ttsView = await readOrFetchIsolated<TeamHubLocalTtsView>({
      fetchExclusive: (signal) =>
        teamHubData(
          client.api.GET(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
            {
              params: {
                path: { computerId: computer.computer_id, tenantId },
              },
              signal,
            },
          ),
        ),
      localSignal,
      queryClient,
      queryKey: localTtsQueryKey(tenantId, computer.computer_id),
      staleTimeMs: LOCAL_TTS_STALE_TIME_MS,
    });
  } catch {
    if (sessionSignal.aborted || !isTokenCurrent()) {
      return { kind: "aborted" };
    }
    return { fallbackFromLocal: true, kind: "system", volume };
  }

  const afterModels = checkBoundary();
  if (afterModels) return afterModels;

  if (!ttsView?.available || !Array.isArray(ttsView.models)) {
    return { fallbackFromLocal: true, kind: "system", volume };
  }

  const selected = resolveSelectedTtsModel(
    ttsView.models,
    settings.tts_model_id,
  );
  const readyModel =
    selected && isLocalModelReady(selected)
      ? selected
      : ttsView.models.find(isLocalModelReady);

  if (!readyModel) {
    return { fallbackFromLocal: true, kind: "system", volume };
  }

  return {
    kind: "local",
    target: {
      computerId: computer.computer_id,
      modelId: readyModel.id,
      sampleRate: readyModel.sample_rate,
      useGpu: settings.use_gpu,
      voice: resolveLocalVoiceForLanguage(
        readyModel,
        settings.tts_voice,
        language,
      ),
      volume,
    },
  };
}

export type LocalTtsSynthesizeResponse = TeamHubLocalTtsSynthesizeResponse;
