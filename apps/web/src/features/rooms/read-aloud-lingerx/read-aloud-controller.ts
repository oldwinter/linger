import { showToast } from "@/components/ui/toast-store";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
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
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import {
  resolvePlayableSystemVoice,
  resolveSelectedTtsModel,
} from "@/features/voice-settings/voice-tts-copy";
import {
  decodeBase64AudioToBlobUrl,
  splitTtsTextChunks,
} from "@/features/voice-settings/voice-tts-player";
import {
  isValidLocalTtsVoiceId,
  localTtsQueryOptions,
  synthesizeLocalComputerTts,
} from "@/features/voice-settings/voice-tts-queries";
import { translate } from "@/i18n/language";

import { readAloudMessages as m } from "./read-aloud.messages";
import type { ReadAloudRate } from "./read-aloud-preference";
import {
  finishReadAloudSession,
  getReadAloudSnapshot,
  isReadAloudTokenCurrent,
  registerReadAloudDriver,
  updateReadAloudSession,
  type ReadAloudPlaybackDriver,
  type StartReadAloudRequest,
} from "./read-aloud-store";
import {
  cleanMarkdownForReadAloud,
  MAX_SYSTEM_SPEECH_CHUNK_CHARS,
  splitSystemSpeechChunks,
  type SpeechLanguage,
} from "./speech-text-cleaner";

const DESKTOP_STATUS_TIMEOUT_MS = 200;
const SYSTEM_VOICES_WAIT_MS = 250;

interface LocalTtsTarget {
  readonly computerId: string;
  readonly modelId: string;
  readonly sampleRate?: number;
  readonly useGpu: boolean;
  readonly voice?: string;
  readonly volume: number;
}

type EngineResolution =
  | { readonly kind: "aborted" }
  | { readonly kind: "local"; readonly target: LocalTtsTarget }
  | { readonly kind: "system"; readonly fallbackFromLocal: boolean };

type PrefetchOutcome =
  | { readonly ok: true; readonly value: TeamHubLocalTtsSynthesizeResponse }
  | { readonly ok: false; readonly error: unknown };

interface PrefetchHandle {
  readonly isSettled: () => boolean;
  readonly promise: Promise<PrefetchOutcome>;
}

type ChunkWaitOutcome = "ended" | "error" | "pause" | "rate" | "stop";

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

/**
 * In airplane mode / offline on a remote Web origin, avoid issuing network
 * requests to TeamHub and degrade straight to offline system speech.
 */
function isOfflineRemoteBrowser(): boolean {
  if (typeof navigator === "undefined" || navigator.onLine !== false) {
    return false;
  }
  if (typeof window === "undefined") return false;
  return !isLoopbackHostname(window.location.hostname);
}

function isSystemSpeechAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    Boolean(window.speechSynthesis) &&
    typeof window.speechSynthesis.speak === "function" &&
    typeof window.speechSynthesis.cancel === "function" &&
    typeof SpeechSynthesisUtterance !== "undefined"
  );
}

/** Idempotent cancellation guard for `window.speechSynthesis`. */
export function safeCancelSystemSpeech(): void {
  if (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis?.cancel === "function"
  ) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore idle or browser-specific cancel errors.
    }
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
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

async function resolveEngineForSession(
  request: StartReadAloudRequest,
  language: SpeechLanguage,
  token: number,
  signal: AbortSignal,
): Promise<EngineResolution> {
  if (!request.client || isOfflineRemoteBrowser()) {
    return { fallbackFromLocal: true, kind: "system" };
  }

  const { client, queryClient, tenantId } = request;

  let settings: TeamHubVoiceSettings = DEFAULT_VOICE_SETTINGS;
  try {
    const cached = queryClient?.getQueryData<TeamHubVoiceSettings>(
      voiceSettingsQueryKey(tenantId),
    );
    const loaded =
      cached ??
      (await raceWithAbort(
        queryClient
          ? queryClient.ensureQueryData(
              voiceSettingsQueryOptions(client, tenantId),
            )
          : teamHubData(
              client.api.GET("/v0/tenants/{tenantId}/voice-settings", {
                params: { path: { tenantId } },
                signal,
              }),
            ),
        signal,
      ));
    if (signal.aborted || !isReadAloudTokenCurrent(token)) {
      return { kind: "aborted" };
    }
    if (loaded) settings = loaded;
  } catch {
    if (signal.aborted || !isReadAloudTokenCurrent(token)) {
      return { kind: "aborted" };
    }
    return { fallbackFromLocal: true, kind: "system" };
  }

  if (settings.tts_engine === "system") {
    return { fallbackFromLocal: false, kind: "system" };
  }

  const desktopComputerId = await readDesktopComputerId(signal);
  if (signal.aborted || !isReadAloudTokenCurrent(token)) {
    return { kind: "aborted" };
  }

  let computersPage: TeamHubLocalComputerPage | undefined;
  try {
    computersPage = await raceWithAbort(
      queryClient
        ? queryClient.ensureQueryData(
            localComputersQueryOptions(client, tenantId),
          )
        : client.listTenantLocalComputers(tenantId),
      signal,
    );
  } catch {
    if (signal.aborted || !isReadAloudTokenCurrent(token)) {
      return { kind: "aborted" };
    }
    return { fallbackFromLocal: true, kind: "system" };
  }

  if (signal.aborted || !isReadAloudTokenCurrent(token)) {
    return { kind: "aborted" };
  }

  const computer = resolveSpeechComputer({
    computers: computersPage?.items ?? [],
    configuredComputerId: settings.local_computer_id,
    desktopComputerId,
  });

  if (!computer || computer.status !== "online") {
    return { fallbackFromLocal: true, kind: "system" };
  }

  let ttsView: TeamHubLocalTtsView | undefined;
  try {
    const cachedView = queryClient?.getQueryData<TeamHubLocalTtsView>(
      localTtsQueryKey(tenantId, computer.computer_id),
    );
    ttsView =
      cachedView ??
      (await raceWithAbort(
        queryClient
          ? queryClient.ensureQueryData(
              localTtsQueryOptions(client, tenantId, computer.computer_id),
            )
          : teamHubData(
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
        signal,
      ));
  } catch {
    if (signal.aborted || !isReadAloudTokenCurrent(token)) {
      return { kind: "aborted" };
    }
    return { fallbackFromLocal: true, kind: "system" };
  }

  if (signal.aborted || !isReadAloudTokenCurrent(token)) {
    return { kind: "aborted" };
  }

  if (!ttsView?.available || !Array.isArray(ttsView.models)) {
    return { fallbackFromLocal: true, kind: "system" };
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
    return { fallbackFromLocal: true, kind: "system" };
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
      volume: settings.tts_volume ?? DEFAULT_VOICE_SETTINGS.tts_volume ?? 100,
    },
  };
}

function preferredLanguagesForSpeech(language: SpeechLanguage): string[] {
  return language === "zh"
    ? ["zh-CN", "zh-TW", "zh-HK", "zh"]
    : ["en-US", "en-GB", "en"];
}

async function loadSystemVoices(
  synth: SpeechSynthesis,
  signal: AbortSignal,
): Promise<SpeechSynthesisVoice[]> {
  let voices = typeof synth.getVoices === "function" ? synth.getVoices() : [];
  if (
    voices.length === 0 &&
    !signal.aborted &&
    typeof synth.getVoices === "function" &&
    typeof synth.addEventListener === "function" &&
    typeof synth.removeEventListener === "function"
  ) {
    voices = await new Promise<SpeechSynthesisVoice[]>((resolve) => {
      let done = false;
      const finish = (list: SpeechSynthesisVoice[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        synth.removeEventListener("voiceschanged", onChanged);
        signal.removeEventListener("abort", onAbort);
        resolve(list);
      };
      const onChanged = () => {
        const loaded = synth.getVoices();
        if (loaded.length > 0) finish(loaded);
      };
      const onAbort = () => finish([]);
      const timer = setTimeout(
        () => finish(synth.getVoices()),
        SYSTEM_VOICES_WAIT_MS,
      );
      synth.addEventListener("voiceschanged", onChanged);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  return voices;
}

/**
 * Executes a single read-aloud session bound to monotonic `token`.
 * - Cleans Markdown prior to speech.
 * - Routes local-first (high-quality local speech -> offline system speech).
 * - Guards every async boundary with `token` + `AbortController` and revokes
 *   every allocated `blob:` URL so overlapping tracks and leaks cannot occur.
 */
export async function runReadAloudSession(
  token: number,
  request: StartReadAloudRequest,
): Promise<void> {
  if (!isReadAloudTokenCurrent(token)) return;

  const cleaned = cleanMarkdownForReadAloud(request.rawText, {
    fallbackLanguage: request.fallbackLanguage,
  });

  if (!cleaned.text) {
    finishReadAloudSession(token);
    showToast({
      message: translate(m.nothingToReadToast),
      tone: "neutral",
    });
    return;
  }

  updateReadAloudSession(token, {
    previewText: cleaned.text.slice(0, 96),
  });

  // Pause background Bot FM cleanly so only one audio source speaks.
  void import("@/features/bot-fm/store")
    .then(({ pauseBotFmForExclusiveAudio }) => pauseBotFmForExclusiveAudio())
    .catch(() => undefined);

  const abortController = new AbortController();
  const { signal } = abortController;
  const ownedObjectUrls = new Set<string>();
  let activeAudio: HTMLAudioElement | null = null;
  let activeUtterance: SpeechSynthesisUtterance | null = null;
  let activeEngine: "local" | "system" | null = null;
  let paused = false;
  let currentRate: ReadAloudRate = getReadAloudSnapshot().rate;
  let pauseWaiters: Array<() => void> = [];
  let interruptChunk: ((reason: "pause" | "rate" | "stop") => void) | null =
    null;

  const wakePauseWaiters = () => {
    const pending = pauseWaiters;
    pauseWaiters = [];
    for (const resolve of pending) resolve();
  };

  const waitWhilePaused = async () => {
    while (paused && !signal.aborted && isReadAloudTokenCurrent(token)) {
      await new Promise<void>((resolve) => {
        pauseWaiters.push(resolve);
      });
    }
  };

  const revokeOwnedUrl = (url: string) => {
    if (!ownedObjectUrls.has(url)) return;
    ownedObjectUrls.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked URL errors in synthetic test environments.
    }
  };

  const cleanupAudioElement = () => {
    if (!activeAudio) return;
    const audio = activeAudio;
    activeAudio = null;
    audio.onended = null;
    audio.onerror = null;
    try {
      audio.pause();
    } catch {
      // Ignore jsdom or already-stopped element errors.
    }
  };

  const cleanupUtterance = () => {
    if (!activeUtterance) return;
    activeUtterance.onend = null;
    activeUtterance.onerror = null;
    activeUtterance = null;
  };

  const disposeAllResources = () => {
    if (!signal.aborted) {
      abortController.abort();
    }
    wakePauseWaiters();
    cleanupAudioElement();
    cleanupUtterance();
    for (const url of [...ownedObjectUrls]) {
      revokeOwnedUrl(url);
    }
    safeCancelSystemSpeech();
    const interrupt = interruptChunk;
    interruptChunk = null;
    interrupt?.("stop");
  };

  const driver: ReadAloudPlaybackDriver = {
    pause() {
      if (paused || signal.aborted || !isReadAloudTokenCurrent(token)) return;
      paused = true;
      updateReadAloudSession(token, { status: "paused" });
      if (activeEngine === "local" && activeAudio) {
        try {
          activeAudio.pause();
        } catch {
          // Ignore pause errors on synthetic audio elements.
        }
      } else if (activeEngine === "system") {
        const interrupt = interruptChunk;
        interruptChunk = null;
        interrupt?.("pause");
        safeCancelSystemSpeech();
      }
    },
    resume() {
      if (!paused || signal.aborted || !isReadAloudTokenCurrent(token)) return;
      paused = false;
      if (activeEngine === "local" && activeAudio) {
        activeAudio.playbackRate = currentRate;
        updateReadAloudSession(token, { status: "playing" });
        void Promise.resolve(activeAudio.play()).catch(() => undefined);
      } else if (activeEngine === "local") {
        updateReadAloudSession(token, { status: "loading" });
      }
      wakePauseWaiters();
    },
    setRate(rate: ReadAloudRate) {
      currentRate = rate;
      if (signal.aborted || !isReadAloudTokenCurrent(token)) return;
      if (activeEngine === "local" && activeAudio) {
        activeAudio.playbackRate = rate;
      } else if (activeEngine === "system" && !paused && interruptChunk) {
        const interrupt = interruptChunk;
        interruptChunk = null;
        interrupt("rate");
        safeCancelSystemSpeech();
      }
    },
    stop() {
      disposeAllResources();
    },
  };

  if (!registerReadAloudDriver(token, driver)) {
    return;
  }

  const startLocalChunkPrefetch = (
    target: LocalTtsTarget,
    chunk: string,
  ): PrefetchHandle => {
    let settled = false;
    const promise: Promise<PrefetchOutcome> = synthesizeLocalComputerTts(
      request.client!,
      request.tenantId,
      target.computerId,
      {
        input: chunk,
        model_id: target.modelId,
        response_format: "wav",
        speed: 1,
        use_gpu: target.useGpu,
        ...(target.voice ? { voice: target.voice } : {}),
      },
      signal,
    ).then(
      (value) => {
        settled = true;
        return { ok: true as const, value };
      },
      (error: unknown) => {
        settled = true;
        return { error, ok: false as const };
      },
    );
    return {
      isSettled: () => settled,
      promise,
    };
  };

  const playLocalAudioChunk = async (
    synthesized: TeamHubLocalTtsSynthesizeResponse,
    volume: number,
  ): Promise<ChunkWaitOutcome> => {
    if (signal.aborted || !isReadAloudTokenCurrent(token)) return "stop";
    const url = decodeBase64AudioToBlobUrl(
      synthesized.audio_wav_base64,
      synthesized.content_type || "audio/wav",
    );
    ownedObjectUrls.add(url);

    // Re-check immediately after decoding so a superseded session never starts audio.
    if (signal.aborted || !isReadAloudTokenCurrent(token)) {
      revokeOwnedUrl(url);
      return "stop";
    }

    cleanupAudioElement();
    const audio = new Audio(url);
    audio.volume = clampUnit(volume / 100);
    audio.playbackRate = currentRate;
    activeAudio = audio;

    try {
      return await new Promise<ChunkWaitOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ChunkWaitOutcome) => {
          if (settled) return;
          settled = true;
          if (interruptChunk === onInterrupt) {
            interruptChunk = null;
          }
          resolve(outcome);
        };
        const onInterrupt = (reason: "pause" | "rate" | "stop") => {
          if (reason === "stop") finish("stop");
        };
        interruptChunk = onInterrupt;

        audio.onended = () => finish("ended");
        audio.onerror = () => finish("error");

        if (!paused) {
          void Promise.resolve(audio.play()).catch(() => {
            if (signal.aborted || !isReadAloudTokenCurrent(token)) {
              finish("stop");
            } else {
              finish("error");
            }
          });
        }
      });
    } finally {
      cleanupAudioElement();
      revokeOwnedUrl(url);
    }
  };

  const playSystemSpeechQueue = async (
    textToSpeak: string,
    fallbackFromLocal: boolean,
  ): Promise<void> => {
    if (signal.aborted || !isReadAloudTokenCurrent(token)) return;
    if (!isSystemSpeechAvailable()) {
      finishReadAloudSession(token);
      showToast({
        message: translate(m.unavailableToast),
        tone: "neutral",
      });
      return;
    }

    const chunks = splitSystemSpeechChunks(
      textToSpeak,
      MAX_SYSTEM_SPEECH_CHUNK_CHARS,
    );
    if (chunks.length === 0) {
      finishReadAloudSession(token);
      return;
    }

    const synth = window.speechSynthesis;
    activeEngine = "system";
    safeCancelSystemSpeech();

    const rawVoices = await loadSystemVoices(synth, signal);
    if (signal.aborted || !isReadAloudTokenCurrent(token)) return;

    // Prefer strictly on-device OS voices when offline so airplane mode stays 100% local.
    const offlineOnly =
      typeof navigator !== "undefined" && navigator.onLine === false
        ? rawVoices.filter((voice) => voice.localService !== false)
        : rawVoices;
    const voicePool = offlineOnly.length > 0 ? offlineOnly : rawVoices;
    const preferredLanguages = preferredLanguagesForSpeech(cleaned.language);
    const matchedVoice = resolvePlayableSystemVoice(
      voicePool,
      undefined,
      preferredLanguages,
    );

    updateReadAloudSession(token, {
      chunkCount: chunks.length,
      chunkIndex: 0,
      engine: "system",
      fallbackFromLocal,
      status: paused ? "paused" : "playing",
    });

    let index = 0;
    while (index < chunks.length) {
      if (signal.aborted || !isReadAloudTokenCurrent(token)) return;
      if (paused) {
        await waitWhilePaused();
        continue;
      }
      if (signal.aborted || !isReadAloudTokenCurrent(token)) return;

      const chunk = chunks[index]!;
      updateReadAloudSession(token, {
        chunkCount: chunks.length,
        chunkIndex: index,
        engine: "system",
        fallbackFromLocal,
        status: "playing",
      });

      const outcome = await new Promise<ChunkWaitOutcome>((resolve) => {
        let settled = false;
        const utterance = new SpeechSynthesisUtterance(chunk);
        const finish = (result: ChunkWaitOutcome) => {
          if (settled) return;
          settled = true;
          if (interruptChunk === onInterrupt) {
            interruptChunk = null;
          }
          if (activeUtterance === utterance) {
            cleanupUtterance();
          } else {
            utterance.onend = null;
            utterance.onerror = null;
          }
          resolve(result);
        };
        const onInterrupt = (reason: "pause" | "rate" | "stop") => {
          finish(reason);
        };
        interruptChunk = onInterrupt;
        activeUtterance = utterance;

        utterance.rate = currentRate;
        utterance.volume = 1;
        if (matchedVoice) {
          try {
            utterance.voice = matchedVoice;
          } catch {
            // Keep utterance.lang fallback if a host rejects a synthetic voice descriptor.
          }
          utterance.lang = matchedVoice.lang;
        } else {
          utterance.lang = cleaned.language === "zh" ? "zh-CN" : "en-US";
        }

        utterance.onend = () => finish("ended");
        utterance.onerror = (event) => {
          const code = (event as { error?: string }).error;
          if (signal.aborted || !isReadAloudTokenCurrent(token)) {
            finish("stop");
            return;
          }
          if (code === "canceled" || code === "interrupted") {
            finish(paused ? "pause" : "stop");
            return;
          }
          finish("error");
        };

        try {
          synth.speak(utterance);
        } catch {
          finish("error");
        }
      });

      if (outcome === "stop") return;
      if (outcome === "pause" || outcome === "rate") {
        // Re-speak the current short chunk after resume or rate change.
        continue;
      }
      if (outcome === "error") {
        if (!signal.aborted && isReadAloudTokenCurrent(token)) {
          finishReadAloudSession(token);
          showToast({
            message: translate(m.playbackFailedToast),
            tone: "neutral",
          });
        }
        return;
      }
      index += 1;
    }

    finishReadAloudSession(token);
  };

  try {
    const resolution = await resolveEngineForSession(
      request,
      cleaned.language,
      token,
      signal,
    );
    if (
      resolution.kind === "aborted" ||
      signal.aborted ||
      !isReadAloudTokenCurrent(token)
    ) {
      return;
    }

    if (resolution.kind === "system") {
      await playSystemSpeechQueue(cleaned.text, resolution.fallbackFromLocal);
      return;
    }

    const { target } = resolution;
    const localChunks = splitTtsTextChunks(cleaned.text, {
      modelId: target.modelId,
      sampleRate: target.sampleRate,
      speed: 1,
    });
    if (localChunks.length === 0) {
      finishReadAloudSession(token);
      return;
    }

    activeEngine = "local";
    updateReadAloudSession(token, {
      chunkCount: localChunks.length,
      chunkIndex: 0,
      engine: "local",
      fallbackFromLocal: false,
      status: paused ? "paused" : "loading",
    });

    let currentHandle: PrefetchHandle | null = startLocalChunkPrefetch(
      target,
      localChunks[0]!,
    );

    for (let i = 0; i < localChunks.length; i += 1) {
      if (!currentHandle || signal.aborted || !isReadAloudTokenCurrent(token)) {
        return;
      }

      if (!currentHandle.isSettled() && !paused) {
        updateReadAloudSession(token, {
          chunkIndex: i,
          engine: "local",
          status: "loading",
        });
      }

      const outcome = await currentHandle.promise;
      if (signal.aborted || !isReadAloudTokenCurrent(token)) {
        return;
      }

      if (!outcome.ok) {
        // Gracefully degrade remaining chunks to zero-config offline system speech.
        cleanupAudioElement();
        for (const url of [...ownedObjectUrls]) {
          revokeOwnedUrl(url);
        }
        const remainingText = localChunks.slice(i).join(" ");
        await playSystemSpeechQueue(remainingText, true);
        return;
      }

      const nextHandle =
        i + 1 < localChunks.length
          ? startLocalChunkPrefetch(target, localChunks[i + 1]!)
          : null;

      if (paused) {
        await waitWhilePaused();
        if (signal.aborted || !isReadAloudTokenCurrent(token)) return;
      }

      updateReadAloudSession(token, {
        chunkIndex: i,
        engine: "local",
        status: paused ? "paused" : "playing",
      });

      const playOutcome = await playLocalAudioChunk(
        outcome.value,
        target.volume,
      );
      if (
        playOutcome === "stop" ||
        signal.aborted ||
        !isReadAloudTokenCurrent(token)
      ) {
        return;
      }
      if (playOutcome === "error") {
        const remainingText = localChunks.slice(i).join(" ");
        await playSystemSpeechQueue(remainingText, true);
        return;
      }

      currentHandle = nextHandle;
    }

    finishReadAloudSession(token);
  } finally {
    if (signal.aborted || !isReadAloudTokenCurrent(token)) {
      disposeAllResources();
    } else {
      for (const url of [...ownedObjectUrls]) {
        revokeOwnedUrl(url);
      }
    }
  }
}
