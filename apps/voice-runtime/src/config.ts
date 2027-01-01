import {
  isLoopbackLiveKitUrl,
  serviceCredential,
} from "@linger/service-kit/node";

import {
  assertLoopbackEndpoint,
  hasAsciiControlChars,
  normalizeLoopbackChatCompletionsUrl,
} from "./local-companion/loopback.js";
import { DEFAULT_LOCAL_TTS_ENDPOINT_URL } from "./local-companion/voice-clone.js";
import { providerProxy, type ProviderProxy } from "./provider-proxy.js";

export interface VoiceRuntimeConfig {
  healthPort: number;
  livekitUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  warmOnlyWhenIdle: boolean;
  teamhubBaseUrl: string;
  teamhubToken: string;
  nodeServicesInternalUrl: string;
  nodeServicesInternalToken: string;
  localAsrUrl?: string;
  /** The pause, in ms, that ends a dictation turn on local speech. */
  localAsrTurnEndMs?: number;
  sonioxApiKey: string;
  xaiApiKey: string;
  openaiLiveApiKey: string;
  xaiLiveWebSocketUrl: string;
  xaiLiveAudioTransport?: "binary" | "json";
  providerProxy?: ProviderProxy;
  initializeProcessTimeoutMs: number;
}

// LIVEKIT_* default to the LiveKit service of the root docker-compose.yml on
// its published port; TeamHub reads the same names with the same defaults.
const livekitDefaults = {
  LIVEKIT_URL: "ws://127.0.0.1:17880",
  LIVEKIT_API_KEY: "devkey",
  LIVEKIT_API_SECRET: "devsecret-livekit-voice-local-only-32-bytes",
};
// Built-in constants; not configurable per deployment. TeamHub's archive
// recovery uses the same Soniox language hints.
const defaultHealthPort = 4324;
export const maxSessions = 16;
const initializeProcessTimeoutMs = 60_000;
export const sonioxRealtimeModel = "stt-rt-v6";
// Hints bias short openings that sound alike across languages (a Mandarin
// greeting vs. "Hallo") without excluding other languages.
export const sonioxLanguageHints = ["zh", "en"];

const readHealthPort = (env: NodeJS.ProcessEnv): number => {
  const healthPort = Number(env.VOICE_WORKER_PORT ?? defaultHealthPort);
  if (!Number.isInteger(healthPort) || healthPort < 1024 || healthPort > 65535)
    throw new Error("VOICE_WORKER_PORT is invalid");
  return healthPort;
};

export function nativeInferenceDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.LINGER_DISABLE_NATIVE_INFERENCE?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}
export const loadConfig = (
  env: NodeJS.ProcessEnv = process.env,
): VoiceRuntimeConfig => {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const withDefault = (name: keyof typeof livekitDefaults) =>
    env[name] || livekitDefaults[name];
  const audioTransport =
    env.VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT?.trim() || undefined;
  if (
    audioTransport !== undefined &&
    audioTransport !== "binary" &&
    audioTransport !== "json"
  )
    throw new Error(
      "VOICE_RUNTIME_XAI_LIVE_AUDIO_TRANSPORT must be binary or json",
    );
  const healthPort = readHealthPort(env);
  const localAsrUrl = env.VOICE_LOCAL_ASR_URL?.trim() || undefined;
  const localAsrTurnEndMs = optionalInteger(
    env.VOICE_LOCAL_ASR_TURN_END_MS,
    "VOICE_LOCAL_ASR_TURN_END_MS",
    400,
    10_000,
  );
  const livekitUrl = withDefault("LIVEKIT_URL");
  const config: VoiceRuntimeConfig = {
    healthPort,
    livekitUrl,
    warmOnlyWhenIdle:
      env.VOICE_WARM_ONLY_WHEN_IDLE === "1" && isLoopbackLiveKitUrl(livekitUrl),
    livekitApiKey: withDefault("LIVEKIT_API_KEY"),
    livekitApiSecret: withDefault("LIVEKIT_API_SECRET"),
    teamhubBaseUrl: required("TEAMHUB_BASE_URL"),
    teamhubToken:
      serviceCredential("voice-runtime", env) ?? required("LINGER_SECRET_SEED"),
    nodeServicesInternalUrl:
      env.NODE_SERVICES_INTERNAL_URL?.trim() || "http://127.0.0.1:4319",
    nodeServicesInternalToken:
      env.NODE_SERVICES_INTERNAL_TOKEN?.trim() ||
      serviceCredential("node-services-internal", env) ||
      "",
    ...(localAsrUrl ? { localAsrUrl } : {}),
    ...(localAsrTurnEndMs === undefined ? {} : { localAsrTurnEndMs }),
    // Each provider key turns on only its own workers: Soniox or local speech
    // transcribes, xAI and OpenAI run cloud Live.
    sonioxApiKey: env.SONIOX_API_KEY?.trim() ?? "",
    xaiApiKey: env.XAI_API_KEY?.trim() ?? "",
    openaiLiveApiKey: env.OPENAI_LIVE_API_KEY?.trim() ?? "",
    xaiLiveWebSocketUrl:
      env.VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL?.trim() ||
      "wss://api.x.ai/v1/realtime",
    xaiLiveAudioTransport: audioTransport,
    // Only cloud speech provider websockets use it. The Desktop's system proxy
    // arrives as HTTPS_PROXY too, when the person set none.
    providerProxy: providerProxy(
      env.HTTPS_PROXY ?? env.https_proxy,
      env.NO_PROXY ?? env.no_proxy,
    ),
    initializeProcessTimeoutMs,
  };
  validateUrl(config.livekitUrl, ["ws:", "wss:"], "LIVEKIT_URL");
  // Like TeamHub, LIVEKIT_URL is an origin: the API URL is derived from it.
  if (!["", "/"].includes(new URL(config.livekitUrl).pathname)) {
    throw new Error("LIVEKIT_URL is invalid");
  }
  validateLiveKitCredentials(
    config.livekitUrl,
    config.livekitApiKey,
    config.livekitApiSecret,
    env.WEB_PUBLIC_ORIGIN?.trim(),
  );
  validateUrl(config.teamhubBaseUrl, ["http:", "https:"], "TEAMHUB_BASE_URL");
  validateUrl(
    config.nodeServicesInternalUrl,
    ["http:", "https:"],
    "NODE_SERVICES_INTERNAL_URL",
  );
  if (config.localAsrUrl) {
    validateUrl(config.localAsrUrl, ["http:", "https:"], "VOICE_LOCAL_ASR_URL");
  }
  validateUrl(
    config.xaiLiveWebSocketUrl,
    ["ws:", "wss:"],
    "VOICE_RUNTIME_XAI_LIVE_WEBSOCKET_URL",
  );
  return config;
};

export interface VoiceBridgeConfig {
  healthPort: number;
  livekitUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  /** The per-process token node-services presents on every Bridge socket. */
  token: string;
}

/**
 * The Voice Bridge needs no TeamHub or provider credential: it joins Rooms
 * with the phone's own grant on this computer's LiveKit, and verifies that
 * grant with the LiveKit secret before it attaches a socket to a session.
 */
export function loadBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
): VoiceBridgeConfig {
  const token = env.VOICE_BRIDGE_TOKEN?.trim();
  if (!token) throw new Error("VOICE_BRIDGE_TOKEN is required");
  const config: VoiceBridgeConfig = {
    healthPort: readHealthPort(env),
    livekitUrl: env.LIVEKIT_URL || livekitDefaults.LIVEKIT_URL,
    livekitApiKey: env.LIVEKIT_API_KEY || livekitDefaults.LIVEKIT_API_KEY,
    livekitApiSecret:
      env.LIVEKIT_API_SECRET || livekitDefaults.LIVEKIT_API_SECRET,
    token,
  };
  validateUrl(config.livekitUrl, ["ws:", "wss:"], "LIVEKIT_URL");
  validateLiveKitCredentials(
    config.livekitUrl,
    config.livekitApiKey,
    config.livekitApiSecret,
    env.WEB_PUBLIC_ORIGIN?.trim(),
  );
  return config;
}

export interface VoiceCompanionWorkerConfig {
  healthPort: number;
  token: string;
  storageDir: string;
  asrEndpointUrl: string;
  ttsEndpointUrl: string;
  ttsAuthToken?: string;
  llmEndpointUrl?: string;
  llmModel: string;
}

/**
 * The offline Voice Companion runs strictly on loopback (127.0.0.1) with no
 * cloud provider credentials, serving local voice cloning, commute briefing
 * podcasts, and live private meeting coach endpoints.
 */
export function loadCompanionConfig(
  env: NodeJS.ProcessEnv = process.env,
): VoiceCompanionWorkerConfig {
  const token = env.VOICE_COMPANION_TOKEN?.trim();
  if (!token) throw new Error("VOICE_COMPANION_TOKEN is required");
  const storageDir = env.VOICE_COMPANION_STORAGE_DIR?.trim();
  if (
    !storageDir ||
    storageDir.includes("\0") ||
    hasAsciiControlChars(storageDir)
  ) {
    throw new Error("VOICE_COMPANION_STORAGE_DIR is required");
  }
  const asrEndpointUrl =
    env.VOICE_LOCAL_ASR_URL?.trim() ||
    "http://127.0.0.1:18771/v1/audio/transcriptions";
  validateUrl(asrEndpointUrl, ["http:", "https:"], "VOICE_LOCAL_ASR_URL");
  assertLoopbackEndpoint(asrEndpointUrl, { label: "VOICE_LOCAL_ASR_URL" });

  const ttsEndpointUrl =
    env.VOICE_LOCAL_TTS_URL?.trim() || DEFAULT_LOCAL_TTS_ENDPOINT_URL;
  validateUrl(ttsEndpointUrl, ["http:", "https:"], "VOICE_LOCAL_TTS_URL");
  assertLoopbackEndpoint(ttsEndpointUrl, { label: "VOICE_LOCAL_TTS_URL" });

  const ttsAuthToken = env.VOICE_LOCAL_TTS_TOKEN?.trim() || undefined;
  if (ttsAuthToken && hasAsciiControlChars(ttsAuthToken)) {
    throw new Error("VOICE_LOCAL_TTS_TOKEN is invalid");
  }

  const llmCandidate: readonly [string, string] | undefined =
    env.VOICE_LOCAL_LLM_URL?.trim()
      ? ["VOICE_LOCAL_LLM_URL", env.VOICE_LOCAL_LLM_URL.trim()]
      : env.LINGER_LOCAL_INFERENCE_URL?.trim()
        ? ["LINGER_LOCAL_INFERENCE_URL", env.LINGER_LOCAL_INFERENCE_URL.trim()]
        : env.OMLX_BASE_URL?.trim()
          ? ["OMLX_BASE_URL", env.OMLX_BASE_URL.trim()]
          : undefined;
  let llmEndpointUrl: string | undefined;
  if (llmCandidate) {
    const [label, rawUrl] = llmCandidate;
    validateUrl(rawUrl, ["http:", "https:"], label);
    llmEndpointUrl = normalizeLoopbackChatCompletionsUrl(rawUrl, { label });
  }
  const llmModel = env.VOICE_LOCAL_LLM_MODEL?.trim() || "default";

  return {
    healthPort: readHealthPort(env),
    token,
    storageDir,
    asrEndpointUrl,
    ttsEndpointUrl,
    ...(ttsAuthToken ? { ttsAuthToken } : {}),
    ...(llmEndpointUrl ? { llmEndpointUrl } : {}),
    llmModel,
  };
}

export const calculateWorkerLoad = (activeJobs: number, maxSessions: number) =>
  activeJobs / maxSessions;

const validateUrl = (raw: string, protocols: string[], name: string) => {
  if (raw.includes("\\") || hasAsciiControlChars(raw)) {
    throw new Error(`${name} is invalid`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is invalid`);
  }
  if (
    !protocols.includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.port === "0"
  ) {
    throw new Error(`${name} is invalid`);
  }
};

const isLoopbackOrigin = (raw: string): boolean => {
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
};

const validateLiveKitCredentials = (
  livekitUrl: string,
  apiKey: string,
  apiSecret: string,
  webPublicOrigin?: string,
) => {
  let nonLoopback = !isLoopbackOrigin(livekitUrl);
  if (!nonLoopback && webPublicOrigin) {
    try {
      nonLoopback = !isLoopbackOrigin(webPublicOrigin);
    } catch {
      nonLoopback = true;
    }
  }
  if (
    nonLoopback &&
    (apiKey === livekitDefaults.LIVEKIT_API_KEY ||
      apiSecret === livekitDefaults.LIVEKIT_API_SECRET)
  ) {
    throw new Error(
      "LIVEKIT_API_KEY and LIVEKIT_API_SECRET must not use the public development defaults when LIVEKIT_URL or WEB_PUBLIC_ORIGIN is not loopback",
    );
  }
};

function optionalInteger(
  raw: string | undefined,
  name: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum)
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  return parsed;
}
