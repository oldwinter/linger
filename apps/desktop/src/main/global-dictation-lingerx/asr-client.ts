// Local-first ASR routing and honest cloud attribution for Global Dictation
// (Anarlog Wave 2 PR-W2-B2).
// - Discovers and prefers LingerX's ready local ASR sidecar (SenseVoice,
//   Qwen3-ASR, FunASR, Whisper, Parakeet) on loopback.
// - Passes PR #2756 `custom_vocabulary` and `spoken_languages` cleanly without
//   ever logging raw vocabulary terms or dictated text.
// - Never creates or mutates TeamHub meeting capture records.
// - Emits honest `transcriptionDestination: "local" | "cloud"` attribution and
//   respects Air-Gap Mode fail-closed.

import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import type { GlobalDictationTranscriptionDestination } from "../../shared/global-dictation-api.js";
import type { Logger } from "../log.js";

const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_API_KEY_BYTES = 4 * 1024;
const MAX_CUSTOM_VOCABULARY_ITEMS = 200;
const MAX_CUSTOM_VOCABULARY_RUNES = 64;
const MAX_SPOKEN_LANGUAGES = 8;
const DEFAULT_ASR_TIMEOUT_MS = 30_000;
const VOICE_SETTINGS_TIMEOUT_MS = 5_000;
const BCP47_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u;

export interface GlobalDictationVoiceProfile {
  readonly speechProvider: string;
  readonly localModelId?: string;
  readonly language?: string;
  readonly spokenLanguages: readonly string[];
  readonly customVocabulary: readonly string[];
}

export interface GlobalDictationAsrRoute {
  readonly transcriptionDestination: GlobalDictationTranscriptionDestination;
  readonly providerLabel: string;
  readonly providerEngine?: string;
  readonly modelId?: string;
  readonly localEndpointUrl?: string;
  readonly localApiKey?: string;
}

export interface GlobalDictationTranscribeRequest {
  readonly wav: Buffer;
  readonly partial: boolean;
  readonly signal: AbortSignal;
}

export interface GlobalDictationTranscribeResult {
  readonly text: string;
  readonly language?: string;
  readonly transcriptionDestination: GlobalDictationTranscriptionDestination;
  readonly providerLabel: string;
  readonly providerEngine?: string;
}

export interface GlobalDictationAsrClient {
  resolveRoute(signal?: AbortSignal): Promise<GlobalDictationAsrRoute>;
  transcribe(
    request: GlobalDictationTranscribeRequest,
  ): Promise<GlobalDictationTranscribeResult>;
}

export class GlobalDictationAsrError extends Error {
  readonly code: "asr_unavailable" | "airgap_cloud_blocked" | "aborted";

  constructor(
    code: "asr_unavailable" | "airgap_cloud_blocked" | "aborted",
    message: string,
  ) {
    super(message);
    this.name = "GlobalDictationAsrError";
    this.code = code;
  }
}

export interface LocalAsrSidecarDescriptor {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly modelId?: string;
}

export interface DefaultGlobalDictationAsrClientOptions {
  readonly getServerUrl: () => string | undefined;
  readonly getTenantId: () => string | undefined;
  readonly getSessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly isAirgapEnabled: () => boolean;
  readonly discoverLocalSidecar?: () => LocalAsrSidecarDescriptor | null;
  readonly resolveVoiceProfile?: (
    signal?: AbortSignal,
  ) => Promise<GlobalDictationVoiceProfile>;
  readonly fetchImpl?: typeof fetch;
  readonly log?: Logger;
  readonly timeoutMs?: number;
}

function hasControlOrBidiChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeCustomVocabulary(
  raw: readonly unknown[] | undefined,
): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || hasControlOrBidiChars(trimmed)) continue;
    if ([...trimmed].length > MAX_CUSTOM_VOCABULARY_RUNES) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(trimmed);
    if (deduped.length >= MAX_CUSTOM_VOCABULARY_ITEMS) break;
  }
  return deduped;
}

export function sanitizeSpokenLanguages(
  raw: readonly unknown[] | undefined,
  legacyLanguage?: string,
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushCode = (candidate: unknown): void => {
    if (typeof candidate !== "string") return;
    const trimmed = candidate.trim();
    if (
      !trimmed ||
      trimmed === "auto" ||
      trimmed === "auto_dominant" ||
      trimmed.length < 2 ||
      trimmed.length > 32 ||
      !BCP47_RE.test(trimmed)
    ) {
      return;
    }
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      pushCode(item);
      if (out.length >= MAX_SPOKEN_LANGUAGES) break;
    }
  }
  if (out.length === 0 && legacyLanguage) {
    pushCode(legacyLanguage);
  }
  return out;
}

export function resolveLocalAsrProviderEngine(
  modelId?: string,
): string | undefined {
  const normalized = (modelId ?? "").trim().toLowerCase();
  if (!normalized || normalized === "default") return undefined;
  if (normalized.includes("sensevoice")) return "SenseVoice";
  if (normalized.includes("qwen3-asr") || normalized.includes("qwen3_asr")) {
    return "Qwen3-ASR";
  }
  if (normalized.includes("funasr")) return "FunASR";
  if (normalized.includes("whisper")) return "Whisper";
  if (normalized.includes("parakeet")) return "Parakeet";
  return undefined;
}

export function resolveLocalAsrProviderLabel(modelId?: string): string {
  const engine = resolveLocalAsrProviderEngine(modelId);
  return engine ? `Local ASR (${engine})` : "Local ASR";
}

export function resolveCloudAsrProviderEngine(
  speechProvider?: string,
): string | undefined {
  const normalized = (speechProvider ?? "").trim().toLowerCase();
  if (normalized === "soniox") return "Soniox";
  if (normalized && normalized !== "auto" && normalized !== "local") {
    return normalized;
  }
  return undefined;
}

export function resolveCloudAsrProviderLabel(speechProvider?: string): string {
  const engine = resolveCloudAsrProviderEngine(speechProvider);
  return engine ? `Cloud Transcription (${engine})` : "Cloud Transcription";
}

function isLoopbackUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host !== "127.0.0.1" &&
      host !== "localhost" &&
      host !== "::1" &&
      host !== "[::1]"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function normalizeLoopbackTranscriptionsUrl(
  rawBase: string,
): string | null {
  const trimmed = rawBase.trim();
  if (!trimmed || hasControlOrBidiChars(trimmed)) return null;
  const parsed = isLoopbackUrl(trimmed);
  if (!parsed) return null;
  const base = parsed.toString().replace(/\/+$/u, "");
  if (base.endsWith("/v1/audio/transcriptions")) return base;
  if (base.endsWith("/v1")) return `${base}/audio/transcriptions`;
  return `${base}/v1/audio/transcriptions`;
}

function readBoundedPrivateFile(
  filePath: string,
  maxBytes: number,
): string | undefined {
  const trimmed = filePath.trim();
  if (!trimmed || hasControlOrBidiChars(trimmed) || !path.isAbsolute(trimmed)) {
    return undefined;
  }
  try {
    const stat = lstatSync(trimmed);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > maxBytes
    ) {
      return undefined;
    }
    return readFileSync(trimmed, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Auto-discovers a running local speech sidecar descriptor written by
 * LingerX's localmodels runtime (`runtime-index.json` or `speech/runtime.json`).
 * Strictly accepts loopback endpoints and refuses symlinks.
 */
export function discoverLocalAsrSidecarFromDirs(
  stateDirs: readonly string[],
): LocalAsrSidecarDescriptor | null {
  for (const rawDir of stateDirs) {
    const trimmed = rawDir.trim();
    if (!trimmed || hasControlOrBidiChars(trimmed)) continue;
    const stateDir = path.resolve(trimmed);
    const defaultKeyFile = path.join(stateDir, "speech", "api-key");

    const candidates = [
      path.join(stateDir, "runtime-index.json"),
      path.join(stateDir, "speech", "runtime.json"),
    ];
    for (const filePath of candidates) {
      const content = readBoundedPrivateFile(filePath, MAX_DESCRIPTOR_BYTES);
      if (!content) continue;
      try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        const speechObj =
          parsed && typeof parsed.speech === "object" && parsed.speech !== null
            ? (parsed.speech as Record<string, unknown>)
            : parsed &&
                typeof parsed.sidecars === "object" &&
                parsed.sidecars !== null &&
                typeof (parsed.sidecars as Record<string, unknown>).speech ===
                  "object" &&
                (parsed.sidecars as Record<string, unknown>).speech !== null
              ? ((parsed.sidecars as Record<string, unknown>).speech as Record<
                  string,
                  unknown
                >)
              : parsed;
        if (
          !speechObj ||
          speechObj.running === false ||
          speechObj.state === "stopped" ||
          typeof speechObj.base_url !== "string"
        ) {
          continue;
        }
        const endpointUrl = normalizeLoopbackTranscriptionsUrl(
          speechObj.base_url,
        );
        if (!endpointUrl) continue;
        const keyFile =
          typeof speechObj.api_key_file === "string"
            ? speechObj.api_key_file
            : typeof speechObj.key_file === "string"
              ? speechObj.key_file
              : defaultKeyFile;
        const apiKey = readBoundedPrivateFile(
          keyFile,
          MAX_API_KEY_BYTES,
        )?.trim();
        const modelId =
          typeof speechObj.model_id === "string"
            ? speechObj.model_id.trim()
            : typeof speechObj.model === "string"
              ? speechObj.model.trim()
              : undefined;
        return {
          endpointUrl,
          ...(apiKey && !hasControlOrBidiChars(apiKey) ? { apiKey } : {}),
          ...(modelId ? { modelId } : {}),
        };
      } catch {
        // Ignore malformed descriptor and continue checking candidates.
      }
    }
  }
  return null;
}

function modelSupportsPromptHints(modelId: string | undefined): boolean {
  const normalized = (modelId ?? "").trim().toLowerCase();
  if (!normalized || normalized === "default") return false;
  if (
    normalized.includes("sensevoice") ||
    normalized.includes("parakeet") ||
    normalized.includes("qwen3-asr") ||
    normalized.includes("funasr")
  ) {
    return false;
  }
  return true;
}

function buildHotwordPrompt(vocabulary: readonly string[]): string | undefined {
  if (vocabulary.length === 0) return undefined;
  const joined = vocabulary.slice(0, 64).join(", ");
  return joined.slice(0, 1024);
}

export class DefaultGlobalDictationAsrClient implements GlobalDictationAsrClient {
  readonly #options: DefaultGlobalDictationAsrClientOptions;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: DefaultGlobalDictationAsrClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_ASR_TIMEOUT_MS;
  }

  async resolveRoute(signal?: AbortSignal): Promise<GlobalDictationAsrRoute> {
    const profile = await this.#loadVoiceProfile(signal);
    return this.#resolveRouteWithProfile(profile);
  }

  #resolveRouteWithProfile(
    profile: GlobalDictationVoiceProfile,
  ): GlobalDictationAsrRoute {
    const localSidecar = this.#options.discoverLocalSidecar?.() ?? null;
    const provider = profile.speechProvider.trim().toLowerCase();

    if (provider === "local") {
      const effectiveModel = profile.localModelId ?? localSidecar?.modelId;
      const providerEngine = resolveLocalAsrProviderEngine(effectiveModel);
      return {
        transcriptionDestination: "local",
        providerLabel: resolveLocalAsrProviderLabel(effectiveModel),
        ...(providerEngine ? { providerEngine } : {}),
        ...(effectiveModel ? { modelId: effectiveModel } : {}),
        ...(localSidecar
          ? {
              localEndpointUrl: localSidecar.endpointUrl,
              ...(localSidecar.apiKey
                ? { localApiKey: localSidecar.apiKey }
                : {}),
            }
          : {}),
      };
    }

    if (provider === "auto" || provider === "") {
      if (localSidecar) {
        const effectiveModel = profile.localModelId ?? localSidecar.modelId;
        const providerEngine = resolveLocalAsrProviderEngine(effectiveModel);
        return {
          transcriptionDestination: "local",
          providerLabel: resolveLocalAsrProviderLabel(effectiveModel),
          ...(providerEngine ? { providerEngine } : {}),
          ...(effectiveModel ? { modelId: effectiveModel } : {}),
          localEndpointUrl: localSidecar.endpointUrl,
          ...(localSidecar.apiKey ? { localApiKey: localSidecar.apiKey } : {}),
        };
      }
      if (this.#options.isAirgapEnabled()) {
        const providerEngine = resolveLocalAsrProviderEngine(
          profile.localModelId,
        );
        return {
          transcriptionDestination: "local",
          providerLabel: resolveLocalAsrProviderLabel(profile.localModelId),
          ...(providerEngine ? { providerEngine } : {}),
          ...(profile.localModelId ? { modelId: profile.localModelId } : {}),
        };
      }
      return {
        transcriptionDestination: "cloud",
        providerLabel: resolveCloudAsrProviderLabel("auto"),
      };
    }

    // Explicit cloud provider configured (e.g. Soniox).
    const providerEngine = resolveCloudAsrProviderEngine(provider);
    return {
      transcriptionDestination: "cloud",
      providerLabel: resolveCloudAsrProviderLabel(provider),
      ...(providerEngine ? { providerEngine } : {}),
    };
  }

  async transcribe(
    request: GlobalDictationTranscribeRequest,
  ): Promise<GlobalDictationTranscribeResult> {
    if (request.signal.aborted) {
      throw new GlobalDictationAsrError(
        "aborted",
        "Dictation transcription was cancelled.",
      );
    }

    const profile = await this.#loadVoiceProfile(request.signal);
    if (request.signal.aborted) {
      throw new GlobalDictationAsrError(
        "aborted",
        "Dictation transcription was cancelled.",
      );
    }
    const route = this.#resolveRouteWithProfile(profile);

    this.#options.log?.info("global_dictation.asr_request", {
      destination: route.transcriptionDestination,
      provider_label: route.providerLabel,
      partial: request.partial,
      audio_bytes: request.wav.byteLength,
      spoken_languages_count: profile.spokenLanguages.length,
      vocabulary_count: profile.customVocabulary.length,
    });

    if (route.transcriptionDestination === "local") {
      if (!route.localEndpointUrl) {
        if (
          profile.speechProvider.trim().toLowerCase() === "local" ||
          this.#options.isAirgapEnabled()
        ) {
          throw new GlobalDictationAsrError(
            this.#options.isAirgapEnabled()
              ? "airgap_cloud_blocked"
              : "asr_unavailable",
            this.#options.isAirgapEnabled()
              ? "Local ASR is not ready and Air-Gap Mode blocks cloud transcription."
              : "Local speech recognition model is not ready.",
          );
        }
        return await this.#transcribeViaServerEndpoint(
          request,
          profile,
          "cloud",
          resolveCloudAsrProviderLabel(profile.speechProvider),
          resolveCloudAsrProviderEngine(profile.speechProvider),
        );
      }
      return await this.#transcribeDirectLocal(request, profile, route);
    }

    // Cloud transcription configured: strictly refuse under Air-Gap Mode.
    if (this.#options.isAirgapEnabled()) {
      throw new GlobalDictationAsrError(
        "airgap_cloud_blocked",
        "Air-Gap Mode blocks cloud dictation transcription.",
      );
    }

    return await this.#transcribeViaServerEndpoint(
      request,
      profile,
      "cloud",
      route.providerLabel,
      route.providerEngine,
    );
  }

  async #loadVoiceProfile(
    signal?: AbortSignal,
  ): Promise<GlobalDictationVoiceProfile> {
    if (this.#options.resolveVoiceProfile) {
      const profile = await this.#options.resolveVoiceProfile(signal);
      return {
        speechProvider: profile.speechProvider || "auto",
        ...(profile.localModelId ? { localModelId: profile.localModelId } : {}),
        ...(profile.language ? { language: profile.language } : {}),
        spokenLanguages: sanitizeSpokenLanguages(
          profile.spokenLanguages,
          profile.language,
        ),
        customVocabulary: sanitizeCustomVocabulary(profile.customVocabulary),
      };
    }

    const serverUrl = this.#options.getServerUrl()?.trim();
    const tenantId = this.#options.getTenantId()?.trim();
    if (!serverUrl || !tenantId) {
      return {
        speechProvider: "auto",
        spokenLanguages: [],
        customVocabulary: [],
      };
    }

    const cookie = await this.#options
      .getSessionCookie(serverUrl)
      .catch(() => undefined);
    if (!cookie) {
      return {
        speechProvider: "auto",
        spokenLanguages: [],
        customVocabulary: [],
      };
    }

    const timeout = AbortSignal.timeout(VOICE_SETTINGS_TIMEOUT_MS);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeout])
      : timeout;
    try {
      const url = new URL(
        `/v0/tenants/${encodeURIComponent(tenantId)}/voice-settings`,
        serverUrl,
      ).toString();
      const res = await this.#fetch(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          cookie,
        },
        signal: combinedSignal,
      });
      if (!res.ok) {
        return {
          speechProvider: "auto",
          spokenLanguages: [],
          customVocabulary: [],
        };
      }
      const data = (await res.json()) as Record<string, unknown>;
      const speechProvider =
        typeof data.speech_provider === "string" && data.speech_provider.trim()
          ? data.speech_provider.trim()
          : "auto";
      const localModelId =
        typeof data.local_model_id === "string" && data.local_model_id.trim()
          ? data.local_model_id.trim()
          : undefined;
      const language =
        typeof data.language === "string" && data.language.trim()
          ? data.language.trim()
          : undefined;
      const spokenLanguages = sanitizeSpokenLanguages(
        Array.isArray(data.spoken_languages)
          ? data.spoken_languages
          : undefined,
        language,
      );
      const customVocabulary = sanitizeCustomVocabulary(
        Array.isArray(data.custom_vocabulary)
          ? data.custom_vocabulary
          : undefined,
      );
      return {
        speechProvider,
        ...(localModelId ? { localModelId } : {}),
        ...(language ? { language } : {}),
        spokenLanguages,
        customVocabulary,
      };
    } catch {
      return {
        speechProvider: "auto",
        spokenLanguages: [],
        customVocabulary: [],
      };
    }
  }

  async #transcribeDirectLocal(
    request: GlobalDictationTranscribeRequest,
    profile: GlobalDictationVoiceProfile,
    route: GlobalDictationAsrRoute,
  ): Promise<GlobalDictationTranscribeResult> {
    const endpointUrl = route.localEndpointUrl!;
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(request.wav)], { type: "audio/wav" }),
      "dictation.wav",
    );
    form.append("model", route.modelId || "default");
    form.append("response_format", "json");
    if (profile.spokenLanguages.length > 0) {
      form.append("language", profile.spokenLanguages[0]!);
      form.append("language_hints", JSON.stringify(profile.spokenLanguages));
    }
    if (
      profile.customVocabulary.length > 0 &&
      modelSupportsPromptHints(route.modelId)
    ) {
      const prompt = buildHotwordPrompt(profile.customVocabulary);
      if (prompt) form.append("prompt", prompt);
    }

    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (route.localApiKey) {
      headers.authorization = `Bearer ${route.localApiKey}`;
    }

    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    let res: Response;
    try {
      res = await this.#fetch(endpointUrl, {
        method: "POST",
        headers,
        body: form,
        redirect: "error",
        signal,
      });
    } catch {
      if (request.signal.aborted) {
        throw new GlobalDictationAsrError(
          "aborted",
          "Dictation transcription was cancelled.",
        );
      }
      this.#options.log?.warn("global_dictation.local_asr_unreachable", {
        provider_label: route.providerLabel,
      });
      throw new GlobalDictationAsrError(
        "asr_unavailable",
        "Local speech recognition service is unreachable.",
      );
    }

    if (!res.ok) {
      this.#options.log?.warn("global_dictation.local_asr_http_error", {
        status: res.status,
        provider_label: route.providerLabel,
      });
      throw new GlobalDictationAsrError(
        "asr_unavailable",
        `Local speech recognition failed with status ${res.status}.`,
      );
    }

    const parsed = (await res.json()) as Record<string, unknown>;
    const rawText =
      typeof parsed.text === "string"
        ? parsed.text
        : typeof parsed.transcript === "string"
          ? parsed.transcript
          : "";
    const detectedLanguage =
      typeof parsed.language === "string" ? parsed.language.trim() : undefined;
    return {
      text: rawText.trim(),
      ...(detectedLanguage ? { language: detectedLanguage } : {}),
      transcriptionDestination: "local",
      providerLabel: route.providerLabel,
      ...(route.providerEngine ? { providerEngine: route.providerEngine } : {}),
    };
  }

  async #transcribeViaServerEndpoint(
    request: GlobalDictationTranscribeRequest,
    profile: GlobalDictationVoiceProfile,
    destination: GlobalDictationTranscriptionDestination,
    providerLabel: string,
    providerEngine?: string,
  ): Promise<GlobalDictationTranscribeResult> {
    const serverUrl = this.#options.getServerUrl()?.trim();
    if (!serverUrl) {
      throw new GlobalDictationAsrError(
        "asr_unavailable",
        "LingerX server is not configured for transcription.",
      );
    }
    const cookie = await this.#options
      .getSessionCookie(serverUrl)
      .catch(() => undefined);
    if (!cookie) {
      throw new GlobalDictationAsrError(
        "asr_unavailable",
        "Sign in to LingerX to use cloud speech transcription.",
      );
    }

    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    const url = new URL(
      "/v1/voice-companion/audio/transcribe",
      serverUrl,
    ).toString();
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          cookie,
        },
        body: JSON.stringify({
          audio_wav_base64: request.wav.toString("base64"),
          mime_type: "audio/wav",
          ...(profile.spokenLanguages.length > 0
            ? {
                language: profile.spokenLanguages[0],
                spoken_languages: profile.spokenLanguages,
              }
            : {}),
          ...(profile.customVocabulary.length > 0
            ? { custom_vocabulary: profile.customVocabulary }
            : {}),
        }),
        signal,
      });
    } catch {
      if (request.signal.aborted) {
        throw new GlobalDictationAsrError(
          "aborted",
          "Dictation transcription was cancelled.",
        );
      }
      this.#options.log?.warn("global_dictation.server_asr_unreachable", {
        destination,
      });
      throw new GlobalDictationAsrError(
        "asr_unavailable",
        "Voice transcription service is unreachable.",
      );
    }

    if (!res.ok) {
      this.#options.log?.warn("global_dictation.server_asr_http_error", {
        status: res.status,
        destination,
      });
      throw new GlobalDictationAsrError(
        "asr_unavailable",
        `Voice transcription failed with status ${res.status}.`,
      );
    }

    const parsed = (await res.json()) as Record<string, unknown>;
    const rawText =
      typeof parsed.transcript === "string"
        ? parsed.transcript
        : typeof parsed.text === "string"
          ? parsed.text
          : "";
    const detectedLanguage =
      typeof parsed.language === "string" ? parsed.language.trim() : undefined;
    return {
      text: rawText.trim(),
      ...(detectedLanguage ? { language: detectedLanguage } : {}),
      transcriptionDestination: destination,
      providerLabel,
      ...(providerEngine ? { providerEngine } : {}),
    };
  }
}
