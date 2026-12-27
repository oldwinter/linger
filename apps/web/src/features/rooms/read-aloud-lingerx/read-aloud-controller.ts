import { showToast } from "@/components/ui/toast-store";
import type { TeamHubVoiceSettings } from "@/features/teamhub/teamhub-types";
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-query-keys";
import { translate } from "@/i18n/language";

import { readAloudMessages as m } from "./read-aloud.messages";
import type {
  LocalEngineResolution,
  LocalTtsSynthesizeResponse,
  LocalTtsTarget,
} from "./read-aloud-local-engine";
import type { ReadAloudRate } from "./read-aloud-preference";
import {
  beginReadAloudSession,
  finishReadAloudSession,
  getReadAloudSnapshot,
  isReadAloudTokenCurrent,
  registerReadAloudDriver,
  stopReadAloud,
  updateReadAloudSession,
  waitForReadAloudExclusiveAudioReady,
  type ReadAloudPlaybackDriver,
  type StartReadAloudRequest,
} from "./read-aloud-store";
import {
  cleanMarkdownForReadAloud,
  MAX_SYSTEM_SPEECH_CHUNK_CHARS,
  splitSystemSpeechChunks,
  type SpeechLanguage,
} from "./speech-text-cleaner";

const SYSTEM_VOICES_WAIT_MS = 250;
let systemVoicesWaitMsOverride: number | null = null;
const DEFAULT_VOICE_VOLUME_PERCENT = 100;

const LOW_PRIORITY_SYSTEM_URI_PREFIXES = [
  "com.apple.eloquence.",
  "com.apple.speech.synthesis.voice.",
];

const LOW_PRIORITY_SYSTEM_VOICE_NAMES = new Set([
  "albert",
  "bad news",
  "bahh",
  "bells",
  "boing",
  "bubbles",
  "cellos",
  "eddy",
  "flo",
  "fred",
  "good news",
  "grandma",
  "grandpa",
  "jester",
  "junior",
  "kathy",
  "organ",
  "ralph",
  "reed",
  "rocko",
  "sandy",
  "shelley",
  "superstar",
  "trinoids",
  "whisper",
  "wobble",
  "zarvox",
]);

type PrefetchOutcome =
  | { readonly ok: true; readonly value: LocalTtsSynthesizeResponse }
  | { readonly ok: false; readonly error: unknown };

interface PrefetchHandle {
  readonly isSettled: () => boolean;
  readonly promise: Promise<PrefetchOutcome>;
}

type ChunkWaitOutcome =
  | "ended"
  | "error"
  | "external_cancel"
  | "pause"
  | "rate"
  | "stop"
  | "voice_unavailable";

type LocalEngineModule = typeof import("./read-aloud-local-engine");
type LocalEngineLoader = () => Promise<LocalEngineModule>;
type SessionRunner = (
  token: number,
  request: StartReadAloudRequest,
) => Promise<void>;

let sessionRunnerOverride: SessionRunner | null = null;
let localEngineLoaderOverride: LocalEngineLoader | null = null;

function loadLocalEngineModule(): Promise<LocalEngineModule> {
  return localEngineLoaderOverride
    ? localEngineLoaderOverride()
    : import("./read-aloud-local-engine");
}

function racePromiseWithAbort<T>(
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

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

function normalizeVolumePercent(raw: number | null | undefined): number {
  const percent =
    typeof raw === "number" && Number.isFinite(raw)
      ? raw
      : DEFAULT_VOICE_VOLUME_PERCENT;
  return clampUnit(percent / 100);
}

function readCachedVoiceVolume(request: StartReadAloudRequest): number {
  const cached = request.queryClient?.getQueryData<TeamHubVoiceSettings>(
    voiceSettingsQueryKey(request.tenantId),
  );
  return normalizeVolumePercent(cached?.tts_volume);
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
 * requests to TeamHub (including lazy chunk fetches) and degrade straight to
 * statically bundled offline system speech.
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

function bindVerifiedLocalVoice(
  utterance: SpeechSynthesisUtterance,
  voice: SpeechSynthesisVoice,
): boolean {
  try {
    utterance.voice = voice;
    utterance.lang = voice.lang;
    return utterance.voice === voice;
  } catch {
    return false;
  }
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

function preferredLanguagesForSpeech(language: SpeechLanguage): string[] {
  return language === "zh"
    ? ["zh-CN", "zh-TW", "zh-HK", "zh"]
    : ["en-US", "en-GB", "en"];
}

function primaryLangSubtag(tag: string | undefined): string {
  if (!tag) return "";
  return tag.trim().toLowerCase().split(/[-_]/u)[0] ?? "";
}

function normalizedLangTag(tag: string | undefined): string {
  return (tag ?? "").trim().toLowerCase().replace(/_/gu, "-");
}

function isLowPrioritySystemVoice(voice: SpeechSynthesisVoice): boolean {
  const uri = (voice.voiceURI ?? "").toLowerCase();
  if (
    LOW_PRIORITY_SYSTEM_URI_PREFIXES.some((prefix) => uri.startsWith(prefix))
  ) {
    return true;
  }
  const baseName = voice.name
    .replace(/\s*\([^)]*\)\s*$/u, "")
    .trim()
    .toLowerCase();
  return LOW_PRIORITY_SYSTEM_VOICE_NAMES.has(baseName);
}

function systemVoiceQualityRank(voice: SpeechSynthesisVoice): number {
  const uri = (voice.voiceURI ?? "").toLowerCase();
  const lowerName = voice.name.toLowerCase();
  if (
    uri.startsWith("com.apple.voice.premium.") ||
    /\bpremium\b/u.test(lowerName)
  ) {
    return 0;
  }
  if (
    uri.startsWith("com.apple.voice.enhanced.") ||
    /\benhanced\b/u.test(lowerName)
  ) {
    return 1;
  }
  if (uri.startsWith("com.apple.voice.super-compact.")) {
    return 3;
  }
  return 2;
}

/**
 * Selects a strictly on-device (`localService === true`) OS voice by matching
 * the reply's target language FIRST and ranking voice quality within that
 * language pool, falling back to other on-device voices only when no on-device
 * voice exists for the target language.
 */
function selectOnDeviceSystemVoice(
  localVoices: readonly SpeechSynthesisVoice[],
  preferredLanguages: readonly string[],
): SpeechSynthesisVoice | undefined {
  if (localVoices.length === 0) return undefined;

  const preferred = preferredLanguages.map((lang) => ({
    full: normalizedLangTag(lang),
    primary: primaryLangSubtag(lang),
  }));

  const langRank = (lang: string | undefined): number => {
    const full = normalizedLangTag(lang);
    const primary = primaryLangSubtag(lang);
    if (!primary) return Number.POSITIVE_INFINITY;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < preferred.length; i += 1) {
      const entry = preferred[i]!;
      if (entry.full === full) {
        best = Math.min(best, i * 2);
      } else if (entry.primary === primary) {
        best = Math.min(best, i * 2 + 1);
      }
    }
    return best;
  };

  // 1. Match target language first across ALL on-device voices.
  const langMatched = localVoices.filter((voice) =>
    Number.isFinite(langRank(voice.lang)),
  );
  const languagePool = langMatched.length > 0 ? langMatched : [...localVoices];

  // 2. Within the matched language pool, prefer modern non-novelty voices.
  const modernInLang = languagePool.filter(
    (voice) => !isLowPrioritySystemVoice(voice),
  );
  const candidates = modernInLang.length > 0 ? modernInLang : languagePool;

  return [...candidates].sort((left, right) => {
    const leftLang = langRank(left.lang);
    const rightLang = langRank(right.lang);
    if (leftLang !== rightLang) return leftLang - rightLang;
    const qualityDiff =
      systemVoiceQualityRank(left) - systemVoiceQualityRank(right);
    if (qualityDiff !== 0) return qualityDiff;
    const defaultDiff =
      Number(Boolean(right.default)) - Number(Boolean(left.default));
    if (defaultDiff !== 0) return defaultDiff;
    return left.name.localeCompare(right.name);
  })[0];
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
        import.meta.env.MODE === "test" && systemVoicesWaitMsOverride !== null
          ? systemVoicesWaitMsOverride
          : SYSTEM_VOICES_WAIT_MS,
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
 * - Routes local-first (high-quality local speech -> strictly on-device offline
 *   system speech), statically self-contained for cold-cache offline playback.
 * - Guards every async boundary with `token` + `AbortController`, isolates local
 *   prefetch aborts, revokes every allocated `blob:` URL, and ensures stale
 *   sessions never clobber a newer session's active speech handle.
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

  const abortController = new AbortController();
  const { signal } = abortController;
  const localAbortController = new AbortController();
  const ownedObjectUrls = new Set<string>();

  let activeAudio: HTMLAudioElement | null = null;
  let activeAudioBaseVolume = 1;
  let activeChunkPlayError: (() => void) | null = null;
  let activeUtterance: SpeechSynthesisUtterance | null = null;
  let activeEngine: "local" | "system" | null = null;
  let ownsSystemSpeech = false;
  let playAttemptSeq = 0;
  // Inherit any pause requested while status was "loading" before driver setup.
  let paused = getReadAloudSnapshot().status === "paused";
  let currentRate: ReadAloudRate = getReadAloudSnapshot().rate;
  let pauseWaiters: Array<() => void> = [];
  let interruptChunk: ((reason: "pause" | "rate" | "stop") => void) | null =
    null;
  let detachOfflineListener: (() => void) | null = null;

  const abortLocalEngine = () => {
    if (!localAbortController.signal.aborted) {
      localAbortController.abort();
    }
  };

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

  const revokeAllOwnedUrls = () => {
    for (const url of [...ownedObjectUrls]) {
      revokeOwnedUrl(url);
    }
  };

  const cleanupAudioElement = () => {
    activeChunkPlayError = null;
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

  const cancelOwnSystemSpeech = () => {
    if (!ownsSystemSpeech) return;
    ownsSystemSpeech = false;
    safeCancelSystemSpeech();
  };

  const detachOfflineWatcher = () => {
    detachOfflineListener?.();
    detachOfflineListener = null;
  };

  const disposeOwnResources = (options: {
    readonly allowSystemCancel: boolean;
  }) => {
    playAttemptSeq += 1;
    detachOfflineWatcher();
    abortLocalEngine();
    if (!signal.aborted) {
      abortController.abort();
    }
    wakePauseWaiters();
    cleanupAudioElement();
    cleanupUtterance();
    revokeAllOwnedUrls();
    const interrupt = interruptChunk;
    interruptChunk = null;
    interrupt?.("stop");
    // Only cancel global speechSynthesis when synchronously stopping a session
    // that currently owns system speech; stale async cleanups never touch it.
    if (options.allowSystemCancel) {
      cancelOwnSystemSpeech();
    } else {
      ownsSystemSpeech = false;
    }
  };

  const settingsQueryKey = voiceSettingsQueryKey(request.tenantId);
  const initialSettingsState =
    request.queryClient?.getQueryState<TeamHubVoiceSettings>(settingsQueryKey);
  const initialSettingsUpdateCount = initialSettingsState?.dataUpdateCount ?? 0;
  const initialSettingsUpdatedAt = initialSettingsState?.dataUpdatedAt ?? 0;
  const initialSettingsData = initialSettingsState?.data;
  const initialSettingsInvalidated = Boolean(
    initialSettingsState?.isInvalidated,
  );
  const sessionStartedAt = Date.now();

  // Unified read-only live volume resolver consulted right before EVERY
  // `audio.play()` (initial, chunk transition, and resume) and EVERY
  // `speechSynthesis.speak()` (initial, sentence transition, and resume) so
  // shared cache updates — including 0 mute saved while paused or while a
  // synthesis POST is in flight — take effect immediately.
  const resolveLiveAuthoritativeVolume = (candidateVolume: number): number => {
    const latestState =
      request.queryClient?.getQueryState<TeamHubVoiceSettings>(
        settingsQueryKey,
      );
    if (
      latestState &&
      latestState.status === "success" &&
      latestState.data !== undefined &&
      !latestState.isInvalidated
    ) {
      const updatedSinceStart =
        latestState.dataUpdateCount > initialSettingsUpdateCount ||
        latestState.dataUpdatedAt > initialSettingsUpdatedAt ||
        initialSettingsInvalidated ||
        (latestState.data !== initialSettingsData &&
          latestState.dataUpdatedAt >= sessionStartedAt);
      if (updatedSinceStart) {
        return normalizeVolumePercent(latestState.data.tts_volume);
      }
    }
    return clampUnit(candidateVolume);
  };

  const triggerLocalAudioPlay = (
    audio: HTMLAudioElement,
    onPlaybackFailed: () => void,
  ) => {
    const attemptId = ++playAttemptSeq;
    audio.volume = resolveLiveAuthoritativeVolume(activeAudioBaseVolume);
    audio.playbackRate = currentRate;
    let playPromise: Promise<void> | undefined;
    try {
      playPromise = audio.play();
    } catch {
      if (
        attemptId === playAttemptSeq &&
        !paused &&
        !signal.aborted &&
        isReadAloudTokenCurrent(token)
      ) {
        onPlaybackFailed();
      }
      return;
    }
    void Promise.resolve(playPromise).catch(() => {
      // Ignore rejections caused by a subsequent pause, resume, or stop.
      if (attemptId !== playAttemptSeq) return;
      if (paused || signal.aborted || !isReadAloudTokenCurrent(token)) {
        return;
      }
      onPlaybackFailed();
    });
  };

  const driver: ReadAloudPlaybackDriver = {
    pause() {
      if (paused || signal.aborted || !isReadAloudTokenCurrent(token)) return;
      paused = true;
      playAttemptSeq += 1;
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
        cancelOwnSystemSpeech();
      }
    },
    resume() {
      if (!paused || signal.aborted || !isReadAloudTokenCurrent(token)) return;
      paused = false;
      if (activeEngine === "local" && activeAudio) {
        const audio = activeAudio;
        const onFail = activeChunkPlayError;
        updateReadAloudSession(token, { status: "playing" });
        triggerLocalAudioPlay(audio, () => {
          onFail?.();
        });
      } else if (activeEngine === "local" || activeEngine === null) {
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
        cancelOwnSystemSpeech();
      }
    },
    stop() {
      disposeOwnResources({ allowSystemCancel: true });
    },
  };

  let exclusiveAudioFailed = false;
  const failClosedForExclusiveAudio = () => {
    if (exclusiveAudioFailed) return;
    if (signal.aborted || !isReadAloudTokenCurrent(token)) return;
    exclusiveAudioFailed = true;
    disposeOwnResources({ allowSystemCancel: false });
    finishReadAloudSession(token);
    showToast({
      message: translate(m.playbackFailedToast),
      tone: "neutral",
    });
  };

  if (!registerReadAloudDriver(token, driver)) {
    return;
  }

  // Concurrently monitor exclusive-audio readiness (e.g. Voice Mode dictation
  // muting its physical microphone) so a hardware mute failure immediately
  // aborts any hanging GET/POST, settles back to idle, and surfaces one toast
  // instead of waiting on an in-flight synthesis request.
  void waitForReadAloudExclusiveAudioReady(token, signal).then((outcome) => {
    if (outcome === "failed") {
      failClosedForExclusiveAudio();
    }
  });

  // Re-sync pause state right after driver registration in case pause occurred
  // synchronously before registration completed.
  paused = getReadAloudSnapshot().status === "paused";

  const startLocalChunkPrefetch = (
    localEngine: LocalEngineModule,
    target: LocalTtsTarget,
    chunk: string,
  ): PrefetchHandle => {
    let settled = false;
    const promise: Promise<PrefetchOutcome> = localEngine
      .synthesizeLocalComputerTts(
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
        localAbortController.signal,
      )
      .then(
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
    localEngine: LocalEngineModule,
    synthesized: LocalTtsSynthesizeResponse,
    volume: number,
  ): Promise<ChunkWaitOutcome> => {
    if (signal.aborted || !isReadAloudTokenCurrent(token)) return "stop";
    if (
      typeof synthesized.audio_wav_base64 !== "string" ||
      synthesized.audio_wav_base64.trim().length === 0
    ) {
      return "error";
    }

    let url: string | null = null;
    let audio: HTMLAudioElement;
    try {
      url = localEngine.decodeBase64AudioToBlobUrl(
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
      activeAudioBaseVolume = clampUnit(volume);
      audio = new Audio(url);
      audio.volume = resolveLiveAuthoritativeVolume(activeAudioBaseVolume);
      audio.playbackRate = currentRate;
    } catch {
      if (url) revokeOwnedUrl(url);
      cleanupAudioElement();
      return "error";
    }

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
          if (activeChunkPlayError === onPlayError) {
            activeChunkPlayError = null;
          }
          resolve(outcome);
        };
        const onInterrupt = (reason: "pause" | "rate" | "stop") => {
          if (reason === "stop") finish("stop");
        };
        const onPlayError = () => {
          if (signal.aborted || !isReadAloudTokenCurrent(token)) {
            finish("stop");
          } else {
            finish("error");
          }
        };
        interruptChunk = onInterrupt;
        activeChunkPlayError = onPlayError;

        audio.onended = () => finish("ended");
        audio.onerror = () => finish("error");

        if (!paused) {
          triggerLocalAudioPlay(audio, onPlayError);
        }
      });
    } finally {
      cleanupAudioElement();
      if (url) revokeOwnedUrl(url);
    }
  };

  const playSystemSpeechQueue = async (
    textToSpeak: string,
    fallbackFromLocal: boolean,
    volume: number,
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

    const rawVoices = await loadSystemVoices(synth, signal);
    if (signal.aborted || !isReadAloudTokenCurrent(token)) return;

    // Strictly require a verified on-device offline voice (`localService === true`).
    // Never invoke `speechSynthesis.speak()` with an empty voice list or an
    // unbound/remote voice.
    const localVoices = rawVoices.filter(
      (voice) => voice.localService === true,
    );
    const preferredLanguages = preferredLanguagesForSpeech(cleaned.language);
    const matchedVoice = selectOnDeviceSystemVoice(
      localVoices,
      preferredLanguages,
    );
    if (!matchedVoice) {
      finishReadAloudSession(token);
      showToast({
        message: translate(m.unavailableToast),
        tone: "neutral",
      });
      return;
    }

    // Verify that the host allows binding our selected on-device voice before
    // claiming speechSynthesis or speaking any chunk.
    let canBindVoice: boolean;
    try {
      canBindVoice = bindVerifiedLocalVoice(
        new SpeechSynthesisUtterance(""),
        matchedVoice,
      );
    } catch {
      canBindVoice = false;
    }
    if (!canBindVoice) {
      finishReadAloudSession(token);
      showToast({
        message: translate(m.unavailableToast),
        tone: "neutral",
      });
      return;
    }

    // Wait until any competing audio producer (e.g. Voice Mode dictation muting
    // its physical microphone) has confirmed exclusive audio readiness before
    // claiming speechSynthesis or producing sound. Fail closed if hardware mute
    // fails so speech never plays into a live microphone.
    const exclusiveReady = await waitForReadAloudExclusiveAudioReady(
      token,
      signal,
    );
    if (
      exclusiveReady === "aborted" ||
      signal.aborted ||
      !isReadAloudTokenCurrent(token)
    ) {
      return;
    }
    if (exclusiveReady === "failed") {
      failClosedForExclusiveAudio();
      return;
    }

    // Clear any stale non-read-aloud browser speech only once we are confirmed
    // current and ready to claim system speech with a verified local voice.
    safeCancelSystemSpeech();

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
        utterance.volume = resolveLiveAuthoritativeVolume(volume);
        if (!bindVerifiedLocalVoice(utterance, matchedVoice)) {
          finish("voice_unavailable");
          return;
        }

        utterance.onend = () => {
          ownsSystemSpeech = false;
          finish("ended");
        };
        utterance.onerror = (event) => {
          ownsSystemSpeech = false;
          const code = (event as { error?: string }).error;
          if (signal.aborted || !isReadAloudTokenCurrent(token)) {
            finish("stop");
            return;
          }
          if (code === "canceled" || code === "interrupted") {
            finish(paused ? "pause" : "external_cancel");
            return;
          }
          finish("error");
        };

        try {
          ownsSystemSpeech = true;
          synth.speak(utterance);
        } catch {
          ownsSystemSpeech = false;
          finish("error");
        }
      });

      if (outcome === "stop") return;
      if (outcome === "voice_unavailable") {
        if (!signal.aborted && isReadAloudTokenCurrent(token)) {
          finishReadAloudSession(token);
          showToast({
            message: translate(m.unavailableToast),
            tone: "neutral",
          });
        }
        return;
      }
      if (outcome === "external_cancel") {
        // External OS/browser speech interruption: silently settle back to idle
        // without continuing remaining chunks or flashing an error toast.
        finishReadAloudSession(token);
        return;
      }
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
    const fallbackVolume = readCachedVoiceVolume(request);
    let localEngine: LocalEngineModule | null = null;
    let resolution: LocalEngineResolution;

    const attachOfflineWatcher = () => {
      if (detachOfflineListener || typeof window === "undefined") return;
      const onBrowserOffline = () => {
        if (isOfflineRemoteBrowser()) {
          abortLocalEngine();
        }
      };
      window.addEventListener("offline", onBrowserOffline);
      detachOfflineListener = () => {
        window.removeEventListener("offline", onBrowserOffline);
      };
    };

    if (!request.client || isOfflineRemoteBrowser()) {
      resolution = {
        fallbackFromLocal: true,
        kind: "system",
        volume: fallbackVolume,
      };
    } else {
      // Watch for mid-resolution offline transitions before issuing any remote
      // GET or chunk import so hanging network calls immediately degrade.
      attachOfflineWatcher();
      try {
        const loaded = await racePromiseWithAbort(
          loadLocalEngineModule(),
          localAbortController.signal,
        );
        localEngine = loaded ?? null;
      } catch {
        // Dynamic chunk unavailable (e.g. cold cache after network drop):
        // degrade smoothly to statically bundled offline system speech.
        localEngine = null;
      }
      if (signal.aborted || !isReadAloudTokenCurrent(token)) {
        return;
      }
      if (
        !localEngine ||
        localAbortController.signal.aborted ||
        isOfflineRemoteBrowser()
      ) {
        resolution = {
          fallbackFromLocal: true,
          kind: "system",
          volume: fallbackVolume,
        };
      } else {
        resolution = await localEngine.resolveOnlineReadAloudEngine({
          client: request.client,
          fallbackVolume,
          isOffline: isOfflineRemoteBrowser,
          isTokenCurrent: () => isReadAloudTokenCurrent(token),
          language: cleaned.language,
          localSignal: localAbortController.signal,
          queryClient: request.queryClient,
          sessionSignal: signal,
          tenantId: request.tenantId,
        });
      }
    }

    if (
      resolution.kind === "aborted" ||
      signal.aborted ||
      !isReadAloudTokenCurrent(token)
    ) {
      return;
    }

    if (resolution.kind === "system" || !localEngine) {
      detachOfflineWatcher();
      const volume =
        resolution.kind === "system" ? resolution.volume : fallbackVolume;
      const fallbackFromLocal =
        resolution.kind === "system" ? resolution.fallbackFromLocal : true;
      await playSystemSpeechQueue(cleaned.text, fallbackFromLocal, volume);
      return;
    }

    const { target } = resolution;
    const localChunks = localEngine.splitTtsTextChunks(cleaned.text, {
      modelId: target.modelId,
      sampleRate: target.sampleRate,
      speed: 1,
    });
    if (localChunks.length === 0) {
      finishReadAloudSession(token);
      return;
    }

    if (localAbortController.signal.aborted || isOfflineRemoteBrowser()) {
      detachOfflineWatcher();
      await playSystemSpeechQueue(cleaned.text, true, target.volume);
      return;
    }

    attachOfflineWatcher();

    const degradeRemainingToSystem = async (fromIndex: number) => {
      detachOfflineWatcher();
      abortLocalEngine();
      cleanupAudioElement();
      revokeAllOwnedUrls();
      const remainingText = localChunks.slice(fromIndex).join(" ");
      await playSystemSpeechQueue(remainingText, true, target.volume);
    };

    activeEngine = "local";
    updateReadAloudSession(token, {
      chunkCount: localChunks.length,
      chunkIndex: 0,
      engine: "local",
      fallbackFromLocal: false,
      status: paused ? "paused" : "loading",
    });

    let currentHandle: PrefetchHandle | null = startLocalChunkPrefetch(
      localEngine,
      target,
      localChunks[0]!,
    );

    for (let i = 0; i < localChunks.length; i += 1) {
      if (signal.aborted || !isReadAloudTokenCurrent(token)) {
        return;
      }

      if (!currentHandle) {
        if (isOfflineRemoteBrowser()) {
          await degradeRemainingToSystem(i);
          return;
        }
        currentHandle = startLocalChunkPrefetch(
          localEngine,
          target,
          localChunks[i]!,
        );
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
        await degradeRemainingToSystem(i);
        return;
      }

      // Ensure competing Voice Mode dictation microphone mute is confirmed
      // before starting local audio playback or prefetching further chunks.
      // Fail closed (never fall back to system speech) if hardware mute fails.
      const exclusiveReady = await waitForReadAloudExclusiveAudioReady(
        token,
        signal,
      );
      if (
        exclusiveReady === "aborted" ||
        signal.aborted ||
        !isReadAloudTokenCurrent(token)
      ) {
        return;
      }
      if (exclusiveReady === "failed") {
        failClosedForExclusiveAudio();
        return;
      }

      // Only prefetch the next chunk when still online; if the remote browser
      // dropped offline mid-playback, skip future POSTs and finish playing the
      // already-downloaded chunk before handing off remaining text offline.
      const nextHandle =
        i + 1 < localChunks.length && !isOfflineRemoteBrowser()
          ? startLocalChunkPrefetch(localEngine, target, localChunks[i + 1]!)
          : null;

      if (paused) {
        updateReadAloudSession(token, {
          chunkIndex: i,
          engine: "local",
          status: "paused",
        });
        await waitWhilePaused();
        if (signal.aborted || !isReadAloudTokenCurrent(token)) return;
      }

      updateReadAloudSession(token, {
        chunkIndex: i,
        engine: "local",
        status: paused ? "paused" : "playing",
      });

      const playOutcome = await playLocalAudioChunk(
        localEngine,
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
        await degradeRemainingToSystem(i);
        return;
      }

      currentHandle = nextHandle;
    }

    finishReadAloudSession(token);
  } catch {
    if (!signal.aborted && isReadAloudTokenCurrent(token)) {
      disposeOwnResources({ allowSystemCancel: true });
      finishReadAloudSession(token);
      showToast({
        message: translate(m.playbackFailedToast),
        tone: "neutral",
      });
    }
  } finally {
    detachOfflineWatcher();
    if (signal.aborted || !isReadAloudTokenCurrent(token)) {
      // Stale or already-stopped session: release only own local resources and
      // never cancel global speechSynthesis (which may belong to a new session).
      disposeOwnResources({ allowSystemCancel: false });
    } else {
      abortLocalEngine();
      revokeAllOwnedUrls();
    }
  }
}

/**
 * Starts read-aloud playback for an already-claimed session `token`.
 * Returns immediately without starting playback when `token` was invalidated
 * while the controller chunk was loading asynchronously.
 */
export function startReadAloudSessionWithToken(
  token: number,
  request: StartReadAloudRequest,
): void {
  if (!isReadAloudTokenCurrent(token)) return;
  const runner = sessionRunnerOverride ?? runReadAloudSession;
  void Promise.resolve()
    .then(() => {
      if (!isReadAloudTokenCurrent(token)) return;
      return runner(token, request);
    })
    .catch(() => {
      if (isReadAloudTokenCurrent(token)) {
        finishReadAloudSession(token);
        showToast({
          message: translate(m.playbackFailedToast),
          tone: "neutral",
        });
      }
    });
}

/**
 * Toggles read-aloud for a single Assistant reply:
 * - clicking the currently reading message stops immediately
 * - clicking another message stops the previous message and starts the new one
 * Claims the session token synchronously before running the playback pipeline
 * and surfaces a gentle toast on any unexpected failure instead of dropping
 * silently to idle.
 */
export function toggleMessageReadAloud(request: StartReadAloudRequest): void {
  const current = getReadAloudSnapshot();
  if (current.status !== "idle" && current.messageId === request.messageId) {
    stopReadAloud();
    return;
  }

  const token = beginReadAloudSession({
    messageId: request.messageId,
    previewText: request.rawText.trim().slice(0, 96),
    roomId: request.roomId,
    tenantId: request.tenantId,
  });

  startReadAloudSessionWithToken(token, request);
}

/** Test hook to simulate unexpected controller runner failures cleanly. */
export function setReadAloudSessionRunnerForTest(
  runner: SessionRunner | null,
): void {
  sessionRunnerOverride = runner;
}

/** Test hook to simulate a hanging or failing dynamic local-engine import. */
export function setReadAloudLocalEngineLoaderForTest(
  loader: LocalEngineLoader | null,
): void {
  localEngineLoaderOverride = loader;
}

/** Test hook to shorten or skip the voiceschanged fallback wait in jsdom. */
export function setSystemVoicesWaitMsForTest(ms: number | null): void {
  systemVoicesWaitMsOverride = ms;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    systemVoicesWaitMsOverride = null;
  });
}
