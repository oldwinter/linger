import { observeBrowser } from "./network-observation";

export interface WorldRadioBridgeConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly airGapped?: boolean;
}

export interface WorldRadioHealthResponse {
  readonly ok: boolean;
  readonly hasLocalAsr?: boolean;
  readonly hasLocalTts?: boolean;
  readonly hasLocalLlm?: boolean;
  readonly airGapped?: boolean;
  readonly activeSessionId?: string;
  readonly bufferSeconds?: number;
  readonly version?: string;
}

export interface WorldRadioProbeResponse {
  readonly ok: boolean;
  readonly contentType?: string;
  readonly bitrateKbps?: number;
  readonly icyName?: string;
  readonly icyMetaInt?: number;
  readonly latencyMs?: number;
  readonly finalUrl?: string;
  readonly error?: string;
}

export interface WorldRadioTranslateRecentRequest {
  readonly session_id?: string;
  readonly seconds?: number;
  readonly target_language: string;
  readonly audio_wav_base64?: string;
}

export interface WorldRadioTranslateRecentResponse {
  readonly ok: boolean;
  readonly original_text?: string;
  readonly translated_text?: string;
  readonly detected_language?: string;
  readonly model_name?: string;
  readonly unavailable_reason?: string;
}

export interface WorldRadioAiTuneRequest {
  readonly prompt: string;
  readonly now_utc_iso: string;
  readonly user_languages: readonly string[];
}

export interface WorldRadioAiTuneResponse {
  readonly filters?: {
    readonly countries?: readonly string[];
    readonly exclude_languages?: readonly string[];
    readonly include_languages?: readonly string[];
    readonly tags?: readonly string[];
    readonly local_hour_min?: number;
    readonly local_hour_max?: number;
    readonly solar_phase?: "day" | "night" | "dawn" | "dusk";
  };
  // Flat contract returned by local-daemon POST /v0/world-radio/ai-tune
  readonly utc_offset_min?: number;
  readonly utc_offset_max?: number;
  readonly tags?: readonly string[];
  readonly exclude_languages?: readonly string[];
  readonly whitelist_languages?: readonly string[];
  readonly country_codes?: readonly string[];
  readonly min_bitrate_kbps?: number;
  readonly mood_label?: string;
  readonly used_local_llm?: boolean;
  readonly llm_model?: string;
  readonly external_bytes?: number;
  readonly chips?: readonly {
    readonly key: string;
    readonly label: string;
  }[];
  readonly explanation?: string;
}

export interface WorldRadioTtsWhisperRequest {
  readonly text: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly language?: string;
}

export interface WorldRadioTtsWhisperResponse {
  readonly ok?: boolean;
  readonly audio_base64?: string;
  readonly audio_wav_base64?: string;
  readonly content_type?: string;
  readonly text?: string;
  readonly skipped_reason?: string;
}

export interface WorldRadioWeatherSnapshot {
  readonly temperatureC: number;
  readonly weatherCode: number;
  readonly isDay: boolean;
  readonly fetchedAtMs: number;
}

export type WorldRadioIcyEvent =
  | {
      readonly type: "icy_title";
      readonly title: string;
      readonly artist?: string;
      readonly stationId?: string;
    }
  | {
      readonly type: "stream_stats";
      readonly bitrateKbps?: number;
      /** Cumulative downstream bytes reported by local-daemon (bytes_received). */
      readonly bytesReceived?: number;
      /** Incremental downstream bytes fallback for legacy emitters (bytes_down). */
      readonly bytesDown?: number;
      readonly bufferSeconds?: number;
      readonly codec?: string;
    }
  | {
      readonly type: "stream_error";
      readonly message: string;
      readonly code?: string;
    };

let fetchOverride: typeof fetch | null = null;

function activeFetch(): typeof fetch {
  return fetchOverride ?? fetch;
}

/** Test hook to stub World Radio HTTP calls cleanly without patching globals. */
export function setWorldRadioFetchForTest(impl: typeof fetch | null): void {
  fetchOverride = impl;
}

function normalizeBridgeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/u, "");
}

function bridgeHeaders(
  token: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

function safeUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    const origin =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "http://127.0.0.1";
    return new URL(raw, origin);
  }
}

export function buildWorldRadioStreamUrl(
  bridge: WorldRadioBridgeConfig,
  params: {
    readonly url: string;
    readonly stationId: string;
    readonly sessionId: string;
  },
): string {
  const base = normalizeBridgeBase(bridge.baseUrl);
  const query = new URLSearchParams({
    url: params.url,
    station_id: params.stationId,
    session_id: params.sessionId,
    token: bridge.token,
  });
  return `${base}/v0/world-radio/stream?${query.toString()}`;
}

export function buildWorldRadioIcyEventsUrl(
  bridge: WorldRadioBridgeConfig,
  sessionId: string,
): string {
  const base = normalizeBridgeBase(bridge.baseUrl);
  const query = new URLSearchParams({
    session_id: sessionId,
    token: bridge.token,
  });
  return `${base}/v0/world-radio/icy-events?${query.toString()}`;
}

export async function fetchWorldRadioHealth(
  bridge: WorldRadioBridgeConfig,
  signal?: AbortSignal,
): Promise<WorldRadioHealthResponse | null> {
  const url = `${normalizeBridgeBase(bridge.baseUrl)}/v0/world-radio/health`;
  const record = observeBrowser(safeUrl(url), "world_radio", "metadata");
  record("active");
  try {
    const response = await activeFetch()(url, {
      method: "GET",
      headers: bridgeHeaders(bridge.token, { Accept: "application/json" }),
      signal: signal ?? AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      record("failed");
      return null;
    }
    const text = await response.text();
    record("complete", 0, text.length, true);
    if (!text.trim()) return { ok: true };
    const raw = JSON.parse(text) as Record<string, unknown>;
    return {
      ok: raw.ok !== false,
      hasLocalAsr: Boolean(raw.local_asr_available ?? raw.hasLocalAsr),
      hasLocalTts: Boolean(raw.local_tts_available ?? raw.hasLocalTts),
      hasLocalLlm: Boolean(raw.local_llm_available ?? raw.hasLocalLlm),
      airGapped: Boolean(raw.air_gapped ?? raw.airGapped),
      ...(typeof raw.active_session_id === "string"
        ? { activeSessionId: raw.active_session_id }
        : {}),
      ...(typeof raw.buffer_seconds === "number"
        ? { bufferSeconds: raw.buffer_seconds }
        : {}),
      ...(typeof raw.version === "string" ? { version: raw.version } : {}),
    };
  } catch {
    record("failed");
    return null;
  }
}

export async function probeWorldRadioStream(
  bridge: WorldRadioBridgeConfig,
  streamUrl: string,
  timeoutMs = 3_000,
  signal?: AbortSignal,
): Promise<WorldRadioProbeResponse | null> {
  const url = `${normalizeBridgeBase(bridge.baseUrl)}/v0/world-radio/probe`;
  const body = JSON.stringify({ url: streamUrl, timeout_ms: timeoutMs });
  const record = observeBrowser(safeUrl(url), "world_radio", "metadata");
  record("active", body.length, 0, true);
  try {
    const response = await activeFetch()(url, {
      method: "POST",
      headers: bridgeHeaders(bridge.token, {
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body,
      signal: signal ?? AbortSignal.timeout(Math.max(1_500, timeoutMs + 500)),
    });
    const text = await response.text();
    if (!response.ok) {
      record("failed");
      try {
        const rawErr = JSON.parse(text) as Record<string, unknown>;
        return {
          ok: false,
          error:
            (typeof rawErr.error_code === "string" && rawErr.error_code) ||
            (typeof rawErr.code === "string" && rawErr.code) ||
            (typeof rawErr.message === "string" && rawErr.message) ||
            `http_${response.status}`,
        };
      } catch {
        return null;
      }
    }
    record("complete", 0, text.length, true);
    if (!text.trim()) return null;
    const raw = JSON.parse(text) as Record<string, unknown>;
    const bitrateRaw = raw.bitrate_kbps ?? raw.bitrateKbps;
    const finalUrlRaw = raw.resolved_url ?? raw.finalUrl;
    const contentTypeRaw = raw.content_type ?? raw.contentType;
    const icyNameRaw = raw.icy_name ?? raw.icyName;
    const icyMetaIntRaw = raw.icy_metaint ?? raw.icyMetaInt;
    const latencyRaw = raw.latency_ms ?? raw.latencyMs;
    const errRaw = raw.error_code ?? raw.error ?? raw.message;
    return {
      ok: Boolean(raw.ok),
      ...(typeof contentTypeRaw === "string" && contentTypeRaw
        ? { contentType: contentTypeRaw }
        : {}),
      ...(typeof bitrateRaw === "number" &&
      Number.isFinite(bitrateRaw) &&
      bitrateRaw > 0
        ? { bitrateKbps: bitrateRaw }
        : {}),
      ...(typeof icyNameRaw === "string" && icyNameRaw
        ? { icyName: icyNameRaw }
        : {}),
      ...(typeof icyMetaIntRaw === "number" && Number.isFinite(icyMetaIntRaw)
        ? { icyMetaInt: icyMetaIntRaw }
        : {}),
      ...(typeof latencyRaw === "number" && Number.isFinite(latencyRaw)
        ? { latencyMs: latencyRaw }
        : {}),
      ...(typeof finalUrlRaw === "string" && finalUrlRaw
        ? { finalUrl: finalUrlRaw }
        : {}),
      ...(typeof errRaw === "string" && errRaw ? { error: errRaw } : {}),
    };
  } catch {
    record("failed");
    return null;
  }
}

export function subscribeWorldRadioIcyEvents(
  bridge: WorldRadioBridgeConfig,
  sessionId: string,
  onEvent: (event: WorldRadioIcyEvent) => void,
): () => void {
  if (typeof EventSource === "undefined") {
    return () => {};
  }
  const url = buildWorldRadioIcyEventsUrl(bridge, sessionId);
  const record = observeBrowser(safeUrl(url), "world_radio", "metadata");
  record("active");

  let closed = false;
  let source: EventSource;
  try {
    source = new EventSource(url);
  } catch {
    record("failed");
    return () => {};
  }

  const parseJson = (raw: unknown): Record<string, unknown> | null => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let lastReportedBytesReceived = 0;

  source.addEventListener("icy_title", (event) => {
    if (closed) return;
    const rawData: unknown = event.data;
    const data = parseJson(rawData);
    const title =
      typeof data?.stream_title === "string" && data.stream_title.trim()
        ? data.stream_title.trim()
        : typeof data?.title === "string" && data.title.trim()
          ? data.title.trim()
          : typeof rawData === "string"
            ? rawData.trim()
            : "";
    if (!title) return;
    record("receiving", 0, title.length, true);
    onEvent({
      type: "icy_title",
      title,
      ...(typeof data?.artist === "string" && data.artist.trim()
        ? { artist: data.artist.trim() }
        : {}),
      stationId:
        typeof data?.station_id === "string" ? data.station_id : undefined,
    });
  });

  source.addEventListener("stream_stats", (event) => {
    if (closed) return;
    const data = parseJson(event.data);
    if (!data) return;
    const bytesReceived =
      typeof data.bytes_received === "number" &&
      Number.isFinite(data.bytes_received)
        ? data.bytes_received
        : undefined;
    const bytesDown =
      typeof data.bytes_down === "number" && Number.isFinite(data.bytes_down)
        ? data.bytes_down
        : undefined;
    const bitrateKbps =
      typeof data.bitrate_kbps === "number" &&
      Number.isFinite(data.bitrate_kbps) &&
      data.bitrate_kbps > 0
        ? data.bitrate_kbps
        : undefined;
    const bufferSeconds =
      typeof data.buffer_seconds === "number" &&
      Number.isFinite(data.buffer_seconds)
        ? data.buffer_seconds
        : undefined;
    const codec = typeof data.codec === "string" ? data.codec : undefined;
    const deltaBytes =
      bytesReceived !== undefined
        ? Math.max(0, bytesReceived - lastReportedBytesReceived)
        : (bytesDown ?? 0);
    if (bytesReceived !== undefined) {
      lastReportedBytesReceived = Math.max(
        lastReportedBytesReceived,
        bytesReceived,
      );
    }
    record("receiving", 0, deltaBytes, false);
    onEvent({
      type: "stream_stats",
      bitrateKbps,
      bytesReceived,
      bytesDown,
      bufferSeconds,
      codec,
    });
  });

  source.addEventListener("stream_error", (event) => {
    if (closed) return;
    const data = parseJson(event.data);
    const message =
      typeof data?.message === "string"
        ? data.message
        : typeof data?.error === "string"
          ? data.error
          : "Stream interrupted";
    const code = typeof data?.code === "string" ? data.code : undefined;
    record("failed");
    onEvent({ type: "stream_error", message, code });
  });

  return () => {
    closed = true;
    try {
      source.close();
    } catch {
      // Ignore close races on teardown.
    }
    record("complete");
  };
}

export async function translateWorldRadioRecent(
  bridge: WorldRadioBridgeConfig,
  payload: WorldRadioTranslateRecentRequest,
  signal?: AbortSignal,
): Promise<WorldRadioTranslateRecentResponse | null> {
  const url = `${normalizeBridgeBase(bridge.baseUrl)}/v0/world-radio/translate-recent`;
  const body = JSON.stringify(payload);
  const record = observeBrowser(safeUrl(url), "world_radio", "audio");
  record("active", body.length, 0, true);
  try {
    const response = await activeFetch()(url, {
      method: "POST",
      headers: bridgeHeaders(bridge.token, {
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body,
      signal: signal ?? AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      record("failed");
      try {
        const rawErr = JSON.parse(text) as Record<string, unknown>;
        const code =
          typeof rawErr.code === "string" ? rawErr.code.toUpperCase() : "";
        const mappedReason =
          typeof rawErr.unavailable_reason === "string"
            ? rawErr.unavailable_reason
            : code === "LOCAL_ASR_UNAVAILABLE"
              ? "no_local_asr"
              : code === "AUDIO_WAV_REQUIRED"
                ? "audio_required"
                : code === "LOCAL_ASR_FAILED"
                  ? "asr_failed"
                  : code
                    ? code.toLowerCase()
                    : `http_${response.status}`;
        return { ok: false, unavailable_reason: mappedReason };
      } catch {
        return { ok: false, unavailable_reason: `http_${response.status}` };
      }
    }
    record("complete", 0, text.length, true);
    if (!text.trim()) return null;
    const raw = JSON.parse(text) as Record<string, unknown>;
    const originalText =
      typeof raw.transcript === "string"
        ? raw.transcript
        : typeof raw.original_text === "string"
          ? raw.original_text
          : undefined;
    const translatedText =
      typeof raw.translation === "string"
        ? raw.translation
        : typeof raw.translated_text === "string"
          ? raw.translated_text
          : undefined;
    const detectedLanguage =
      typeof raw.detected_language === "string"
        ? raw.detected_language
        : undefined;
    const modelName =
      typeof raw.asr_model === "string" && raw.asr_model
        ? raw.asr_model
        : typeof raw.model_name === "string"
          ? raw.model_name
          : undefined;
    return {
      ok: raw.ok !== false,
      ...(originalText !== undefined ? { original_text: originalText } : {}),
      ...(translatedText !== undefined
        ? { translated_text: translatedText }
        : {}),
      ...(detectedLanguage !== undefined
        ? { detected_language: detectedLanguage }
        : {}),
      ...(modelName !== undefined ? { model_name: modelName } : {}),
      ...(typeof raw.unavailable_reason === "string"
        ? { unavailable_reason: raw.unavailable_reason }
        : {}),
    };
  } catch {
    record("failed");
    return null;
  }
}

export async function requestWorldRadioAiTune(
  bridge: WorldRadioBridgeConfig,
  payload: WorldRadioAiTuneRequest,
  signal?: AbortSignal,
): Promise<WorldRadioAiTuneResponse | null> {
  const url = `${normalizeBridgeBase(bridge.baseUrl)}/v0/world-radio/ai-tune`;
  const body = JSON.stringify(payload);
  const record = observeBrowser(safeUrl(url), "world_radio", "prompt");
  record("active", body.length, 0, true);
  try {
    const response = await activeFetch()(url, {
      method: "POST",
      headers: bridgeHeaders(bridge.token, {
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body,
      signal: signal ?? AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      record("failed");
      return null;
    }
    const text = await response.text();
    record("complete", 0, text.length, true);
    if (!text.trim()) return null;
    return JSON.parse(text) as WorldRadioAiTuneResponse;
  } catch {
    record("failed");
    return null;
  }
}

export async function requestWorldRadioTtsWhisper(
  bridge: WorldRadioBridgeConfig,
  payload: WorldRadioTtsWhisperRequest,
  signal?: AbortSignal,
): Promise<WorldRadioTtsWhisperResponse | null> {
  const url = `${normalizeBridgeBase(bridge.baseUrl)}/v0/world-radio/tts-whisper`;
  const body = JSON.stringify(payload);
  const record = observeBrowser(safeUrl(url), "world_radio", "audio");
  record("active", body.length, 0, true);
  try {
    const response = await activeFetch()(url, {
      method: "POST",
      headers: bridgeHeaders(bridge.token, {
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      body,
      signal: signal ?? AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      record("failed");
      return null;
    }
    const text = await response.text();
    record("complete", 0, text.length, true);
    if (!text.trim()) return null;
    const raw = JSON.parse(text) as WorldRadioTtsWhisperResponse;
    const audio = raw.audio_wav_base64 ?? raw.audio_base64;
    return {
      ...raw,
      ok: raw.ok !== false,
      ...(audio ? { audio_base64: audio } : {}),
    };
  } catch {
    record("failed");
    return null;
  }
}

export async function requestBotFmDjWhisper(
  payload: {
    readonly event_kind: string;
    readonly summary: string;
    readonly actor_name?: string;
    readonly room_name?: string;
    readonly locale?: string;
  },
  signal?: AbortSignal,
): Promise<WorldRadioTtsWhisperResponse | null> {
  const url = "/v1/voice-companion/dj/speak";
  const body = JSON.stringify(payload);
  try {
    const response = await activeFetch()(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body,
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (!text.trim()) return null;
    return JSON.parse(text) as WorldRadioTtsWhisperResponse;
  } catch {
    return null;
  }
}

/**
 * Strictly opt-in Open-Meteo current weather lookup. Never called unless the
 * user explicitly enables weather telemetry in World Radio settings.
 */
export async function fetchWorldRadioWeather(
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<WorldRadioWeatherSnapshot | null> {
  const roundedLat = lat.toFixed(2);
  const roundedLon = lon.toFixed(2);
  const urlString = `https://api.open-meteo.com/v1/forecast?latitude=${roundedLat}&longitude=${roundedLon}&current=temperature_2m,weather_code,is_day`;
  const parsedUrl = safeUrl(urlString);
  const record = observeBrowser(parsedUrl, "world_radio", "metadata");
  record("active");
  try {
    const response = await activeFetch()(urlString, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: signal ?? AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      record("failed");
      return null;
    }
    const text = await response.text();
    record("complete", 0, text.length, true);
    const parsed = JSON.parse(text) as {
      current?: {
        temperature_2m?: number;
        weather_code?: number;
        is_day?: number;
      };
    };
    const current = parsed.current;
    if (
      !current ||
      typeof current.temperature_2m !== "number" ||
      typeof current.weather_code !== "number"
    ) {
      return null;
    }
    return {
      temperatureC: Math.round(current.temperature_2m),
      weatherCode: current.weather_code,
      isDay: current.is_day !== 0,
      fetchedAtMs: Date.now(),
    };
  } catch {
    record("failed");
    return null;
  }
}

async function gunzipToString(response: Response): Promise<string | null> {
  if (
    typeof DecompressionStream !== "function" ||
    !response.body ||
    typeof response.body.pipeThrough !== "function"
  ) {
    return null;
  }
  const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

/**
 * Loads the static offline-curated World Radio catalog from the local Web origin.
 * Prefers gzip-compressed columnar snapshot decoded via DecompressionStream,
 * falling back cleanly to the plain JSON asset when unavailable.
 */
export async function fetchWorldRadioCatalogJson(
  signal?: AbortSignal,
): Promise<unknown> {
  const canDecompress = typeof DecompressionStream === "function";
  if (canDecompress) {
    try {
      const gzResponse = await activeFetch()(
        "/world-radio/catalog.v1.json.gz",
        {
          method: "GET",
          signal,
        },
      );
      if (gzResponse.ok) {
        const contentEncoding =
          gzResponse.headers.get("content-encoding")?.toLowerCase() ?? "";
        const text =
          contentEncoding === "gzip"
            ? await gzResponse.text()
            : await gunzipToString(gzResponse);
        if (text && text.trim().startsWith("{")) {
          return JSON.parse(text) as unknown;
        }
      }
    } catch {
      // Fall through to plain JSON snapshot.
    }
  }

  const jsonResponse = await activeFetch()("/world-radio/catalog.v1.json", {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!jsonResponse.ok) {
    throw new Error(`Catalog HTTP ${jsonResponse.status}`);
  }
  return (await jsonResponse.json()) as unknown;
}

/**
 * Records direct browser HTTPS audio stream playback in Network Activity when
 * running without the local-daemon loopback bridge.
 */
export function observeWorldRadioDirectStream(streamUrl: string) {
  return observeBrowser(safeUrl(streamUrl), "world_radio", "audio");
}
