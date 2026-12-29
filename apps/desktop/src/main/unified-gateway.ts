import { randomUUID } from "node:crypto";

import type { GatewayConsoleNetworkEvent } from "../shared/gateway-mode-api.js";
import type {
  DesktopUnifiedGatewayApi,
  DesktopUnifiedGatewayCatalogModel,
  DesktopUnifiedGatewayCatalogSnapshot,
  DesktopUnifiedGatewayConfigPatch,
  DesktopUnifiedGatewayMetrics,
  DesktopUnifiedGatewayModelEntry,
  DesktopUnifiedGatewayRequestMetric,
  DesktopUnifiedGatewayResult,
  DesktopUnifiedGatewaySecret,
  DesktopUnifiedGatewayStatus,
} from "../shared/unified-gateway-api.js";
import type { DaemonControlRequester } from "./local-vaults.js";

const DEFAULT_PORT = 23333;
const AIRGAP_SYNC_TIMEOUT_MS = 3_000;
const AIRGAP_RECONCILE_RETRY_MS = 1_000;

interface ControlEnvelope<T = unknown> {
  readonly ok?: unknown;
  readonly data?: T;
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
  };
}

interface RawStatus {
  readonly running?: unknown;
  readonly enabled?: unknown;
  readonly port?: unknown;
  readonly bound_port?: unknown;
  readonly bind_address?: unknown;
  readonly base_url?: unknown;
  readonly endpoints?: {
    readonly base?: unknown;
    readonly openai_chat?: unknown;
    readonly openai_responses?: unknown;
    readonly anthropic_messages?: unknown;
    readonly openai_embeddings?: unknown;
    readonly audio_transcriptions?: unknown;
    readonly audio_speech?: unknown;
    readonly images_generations?: unknown;
    readonly models?: unknown;
  };
  readonly lan_enabled?: unknown;
  readonly lan_effective?: unknown;
  readonly lan_addresses?: unknown;
  readonly lan_base_urls?: unknown;
  readonly airgap_enabled?: unknown;
  readonly airgap_lan_suspended?: unknown;
  readonly allow_unauthenticated_localhost?: unknown;
  readonly auth_required_effective?: unknown;
  readonly auto_load_idle?: unknown;
  readonly idle_unload_ttl_sec?: unknown;
  readonly active_requests?: unknown;
  readonly has_api_key?: unknown;
  readonly masked_api_key?: unknown;
  readonly key_rotated_at?: unknown;
  readonly key_version?: unknown;
  readonly model_count?: unknown;
  readonly exposed_model_count?: unknown;
  readonly loaded_model_count?: unknown;
  readonly last_error_code?: unknown;
  readonly last_error?: unknown;
  readonly model_exposure?: unknown;
  readonly updated_at?: unknown;
}

interface RawModelEntry {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly kind?: unknown;
  readonly capabilities?: unknown;
  readonly pi_model?: unknown;
  readonly state?: unknown;
  readonly engine?: unknown;
  readonly context_tokens?: unknown;
  readonly size_bytes?: unknown;
  readonly vram_bytes?: unknown;
  readonly vision?: unknown;
  readonly reasoning?: unknown;
  readonly efforts?: unknown;
  readonly voices?: unknown;
  readonly default_voice?: unknown;
  readonly max_concurrency?: unknown;
  readonly exposed?: unknown;
  readonly active_requests?: unknown;
}

interface RawSecret {
  readonly api_key?: unknown;
  readonly masked_key?: unknown;
  readonly rotated_at?: unknown;
  readonly key_version?: unknown;
}

interface RawMetric {
  readonly at_ms?: unknown;
  readonly protocol?: unknown;
  readonly model_id?: unknown;
  readonly boundary?: unknown;
  readonly status?: unknown;
  readonly duration_ms?: unknown;
  readonly ttft_ms?: unknown;
  readonly prompt_tokens?: unknown;
  readonly completion_tokens?: unknown;
  readonly request_bytes?: unknown;
  readonly response_bytes?: unknown;
  readonly state?: unknown;
}

interface RawMetrics {
  readonly total_requests?: unknown;
  readonly active_requests?: unknown;
  readonly error_requests?: unknown;
  readonly blocked_requests?: unknown;
  readonly prompt_tokens?: unknown;
  readonly completion_tokens?: unknown;
  readonly recent?: unknown;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asBool(v: unknown, fallback = false): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((item): item is string => typeof item === "string");
}

function asBoolRecord(v: unknown): Record<string, boolean> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "boolean") out[k] = val;
  }
  return out;
}

function defaultOfflineStatus(): DesktopUnifiedGatewayStatus {
  const base = `http://127.0.0.1:${DEFAULT_PORT}/v1`;
  return {
    daemonReachable: false,
    running: false,
    enabled: false,
    port: DEFAULT_PORT,
    baseUrl: base,
    endpoints: {
      base,
      openaiChat: `${base}/chat/completions`,
      openaiResponses: `${base}/responses`,
      anthropicMessages: `${base}/messages`,
      openaiEmbeddings: `${base}/embeddings`,
      audioTranscriptions: `${base}/audio/transcriptions`,
      audioSpeech: `${base}/audio/speech`,
      imagesGenerations: `${base}/images/generations`,
      models: `${base}/models`,
    },
    lanEnabled: false,
    lanEffective: false,
    lanAddresses: [],
    lanBaseUrls: [],
    airgapEnabled: false,
    airgapLanSuspended: false,
    allowUnauthenticatedLocalhost: false,
    authRequiredEffective: true,
    autoLoadIdle: true,
    idleUnloadTtlSec: 0,
    activeRequests: 0,
    hasApiKey: false,
    maskedApiKey: "",
    modelCount: 0,
    exposedModelCount: 0,
    loadedModelCount: 0,
    modelExposure: {},
  };
}

function mapStatus(
  raw: RawStatus | undefined,
  daemonReachable = true,
): DesktopUnifiedGatewayStatus {
  if (!raw || typeof raw !== "object") {
    return defaultOfflineStatus();
  }
  const port = asNumber(raw.port, DEFAULT_PORT);
  const boundPort =
    typeof raw.bound_port === "number" && raw.bound_port > 0
      ? raw.bound_port
      : undefined;
  const fallbackBase = `http://127.0.0.1:${boundPort ?? port}/v1`;
  const base = asString(
    raw.endpoints?.base,
    asString(raw.base_url, fallbackBase),
  );
  const bindAddress = asString(raw.bind_address);
  const keyRotatedAt = asString(raw.key_rotated_at);
  const keyVersion =
    typeof raw.key_version === "number" &&
    Number.isFinite(raw.key_version) &&
    raw.key_version > 0
      ? raw.key_version
      : undefined;
  const lastErrorCode = asString(raw.last_error_code);
  const lastError = asString(raw.last_error);
  const updatedAt = asString(raw.updated_at);
  return {
    daemonReachable,
    running: asBool(raw.running),
    enabled: asBool(raw.enabled),
    port,
    ...(boundPort !== undefined ? { boundPort } : {}),
    ...(bindAddress ? { bindAddress } : {}),
    baseUrl: asString(raw.base_url, base),
    endpoints: {
      base,
      openaiChat: asString(
        raw.endpoints?.openai_chat,
        `${base}/chat/completions`,
      ),
      openaiResponses: asString(
        raw.endpoints?.openai_responses,
        `${base}/responses`,
      ),
      anthropicMessages: asString(
        raw.endpoints?.anthropic_messages,
        `${base}/messages`,
      ),
      openaiEmbeddings: asString(
        raw.endpoints?.openai_embeddings,
        `${base}/embeddings`,
      ),
      audioTranscriptions: asString(
        raw.endpoints?.audio_transcriptions,
        `${base}/audio/transcriptions`,
      ),
      audioSpeech: asString(
        raw.endpoints?.audio_speech,
        `${base}/audio/speech`,
      ),
      imagesGenerations: asString(
        raw.endpoints?.images_generations,
        `${base}/images/generations`,
      ),
      models: asString(raw.endpoints?.models, `${base}/models`),
    },
    lanEnabled: asBool(raw.lan_enabled),
    lanEffective: asBool(raw.lan_effective),
    lanAddresses: asStringArray(raw.lan_addresses),
    lanBaseUrls: asStringArray(raw.lan_base_urls),
    airgapEnabled: asBool(raw.airgap_enabled),
    airgapLanSuspended: asBool(raw.airgap_lan_suspended),
    allowUnauthenticatedLocalhost: asBool(raw.allow_unauthenticated_localhost),
    authRequiredEffective: asBool(raw.auth_required_effective, true),
    autoLoadIdle: asBool(raw.auto_load_idle, true),
    idleUnloadTtlSec: asNumber(raw.idle_unload_ttl_sec, 0),
    activeRequests: asNumber(raw.active_requests, 0),
    hasApiKey: asBool(raw.has_api_key),
    maskedApiKey: asString(raw.masked_api_key),
    ...(keyRotatedAt ? { keyRotatedAt } : {}),
    ...(keyVersion !== undefined ? { keyVersion } : {}),
    modelCount: asNumber(raw.model_count, 0),
    exposedModelCount: asNumber(raw.exposed_model_count, 0),
    loadedModelCount: asNumber(raw.loaded_model_count, 0),
    ...(lastErrorCode ? { lastErrorCode } : {}),
    ...(lastError ? { lastError } : {}),
    modelExposure: asBoolRecord(raw.model_exposure),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function mapSecret(raw: RawSecret | undefined): DesktopUnifiedGatewaySecret {
  const rotatedAt = asString(raw?.rotated_at);
  const keyVersion =
    typeof raw?.key_version === "number" &&
    Number.isFinite(raw.key_version) &&
    raw.key_version > 0
      ? raw.key_version
      : undefined;
  return {
    apiKey: asString(raw?.api_key),
    maskedKey: asString(raw?.masked_key),
    ...(rotatedAt ? { rotatedAt } : {}),
    ...(keyVersion !== undefined ? { keyVersion } : {}),
  };
}

function mapModel(raw: RawModelEntry): DesktopUnifiedGatewayModelEntry {
  const kind = asString(raw.kind);
  const capabilities = asStringArray(raw.capabilities);
  const engine = asString(raw.engine);
  const contextTokens = asNumber(raw.context_tokens, 0);
  const sizeBytes = asNumber(raw.size_bytes, 0);
  const vramBytes = asNumber(raw.vram_bytes, 0);
  const efforts = asStringArray(raw.efforts);
  const voices = asStringArray(raw.voices);
  const defaultVoice = asString(raw.default_voice);
  return {
    id: asString(raw.id),
    name: asString(raw.name, asString(raw.id)),
    ...(kind ? { kind } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    piModel: asString(raw.pi_model),
    state: asString(raw.state, "idle"),
    ...(engine ? { engine } : {}),
    ...(contextTokens > 0 ? { contextTokens } : {}),
    ...(sizeBytes > 0 ? { sizeBytes } : {}),
    ...(vramBytes > 0 ? { vramBytes } : {}),
    vision: asBool(raw.vision),
    reasoning: asBool(raw.reasoning),
    ...(efforts.length > 0 ? { efforts } : {}),
    ...(voices.length > 0 ? { voices } : {}),
    ...(defaultVoice ? { defaultVoice } : {}),
    maxConcurrency: Math.max(1, asNumber(raw.max_concurrency, 1)),
    exposed: asBool(raw.exposed, true),
    activeRequests: asNumber(raw.active_requests, 0),
  };
}

function mapMetric(raw: RawMetric): DesktopUnifiedGatewayRequestMetric {
  return {
    atMs: asNumber(raw.at_ms, 0),
    protocol: asString(raw.protocol),
    modelId: asString(raw.model_id),
    boundary: asString(raw.boundary, "local"),
    status: asNumber(raw.status, 0),
    durationMs: asNumber(raw.duration_ms, 0),
    ttftMs: asNumber(raw.ttft_ms, 0),
    promptTokens: asNumber(raw.prompt_tokens, 0),
    completionTokens: asNumber(raw.completion_tokens, 0),
    requestBytes: asNumber(raw.request_bytes, 0),
    responseBytes: asNumber(raw.response_bytes, 0),
    state: asString(raw.state, "complete"),
  };
}

function mapMetrics(raw: RawMetrics | undefined): DesktopUnifiedGatewayMetrics {
  const recentRaw = Array.isArray(raw?.recent)
    ? (raw.recent as RawMetric[])
    : [];
  return {
    totalRequests: asNumber(raw?.total_requests, 0),
    activeRequests: asNumber(raw?.active_requests, 0),
    errorRequests: asNumber(raw?.error_requests, 0),
    blockedRequests: asNumber(raw?.blocked_requests, 0),
    promptTokens: asNumber(raw?.prompt_tokens, 0),
    completionTokens: asNumber(raw?.completion_tokens, 0),
    recent: recentRaw.map(mapMetric),
  };
}

interface RawCatalogModelDownload {
  readonly step?: unknown;
  readonly done_bytes?: unknown;
  readonly total_bytes?: unknown;
  readonly bytes_per_second?: unknown;
  readonly percent?: unknown;
}

interface RawCatalogModel {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly publisher?: unknown;
  readonly quant?: unknown;
  readonly engine?: unknown;
  readonly capabilities?: unknown;
  readonly context_tokens?: unknown;
  readonly download_bytes?: unknown;
  readonly memory_bytes?: unknown;
  readonly fits?: unknown;
  readonly fit?: unknown;
  readonly fits_now?: unknown;
  readonly best_for_host?: unknown;
  readonly recommended?: unknown;
  readonly installed?: unknown;
  readonly state?: unknown;
  readonly download?: unknown;
  readonly download_percent?: unknown;
  readonly downloaded_bytes?: unknown;
  readonly total_bytes?: unknown;
  readonly speed_bps?: unknown;
  readonly error?: unknown;
}

interface RawCatalogSnapshot {
  readonly available?: unknown;
  readonly airgap_blocked?: unknown;
  readonly unavailable_reason?: unknown;
  readonly reason?: unknown;
  readonly models?: unknown;
}

function resolveCatalogModelFits(raw: RawCatalogModel): boolean {
  if (typeof raw.fits === "boolean") return raw.fits;
  if (typeof raw.fit === "string") {
    const normalized = raw.fit.trim().toLowerCase();
    if (
      normalized === "gpu" ||
      normalized === "unified" ||
      normalized === "system" ||
      normalized === "fits_comfortably" ||
      normalized === "tight_fit"
    ) {
      return true;
    }
    if (normalized === "none" || normalized === "exceeds_budget") {
      return false;
    }
  }
  if (typeof raw.fits_now === "boolean") return raw.fits_now;
  return asBool(raw.best_for_host);
}

function sanitizeDiagnosticText(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("[object Object]")) return "";
  return trimmed;
}

function extractUsableDiagnosticText(
  value: unknown,
  seen: Set<object>,
): string {
  if (value == null) return "";
  if (typeof value === "string") return sanitizeDiagnosticText(value);
  if (typeof value !== "object" || Array.isArray(value)) return "";
  if (seen.has(value)) return "";
  seen.add(value);
  try {
    if ("detail" in value) {
      const detail = extractUsableDiagnosticText(value.detail, seen);
      if (detail) return detail;
    }
    if ("message" in value) {
      const message = extractUsableDiagnosticText(value.message, seen);
      if (message) return message;
    }
    if ("error" in value) {
      const nestedError = extractUsableDiagnosticText(value.error, seen);
      if (nestedError) return nestedError;
    }
    if ("reason" in value) {
      const reason = extractUsableDiagnosticText(value.reason, seen);
      if (reason) return reason;
    }
    if ("code" in value) {
      const code = sanitizeDiagnosticText(value.code);
      if (code) return code;
    }
  } catch {
    return "";
  }
  return "";
}

function extractRawDiagnosticMarker(value: unknown, seen: Set<object>): string {
  if (value == null || value === false) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value !== "object" || Array.isArray(value)) return "";
  if (seen.has(value)) return "[object Object]";
  seen.add(value);
  try {
    if ("detail" in value) {
      const detail = extractRawDiagnosticMarker(value.detail, seen);
      if (detail) return detail;
    }
    if ("message" in value) {
      const message = extractRawDiagnosticMarker(value.message, seen);
      if (message) return message;
    }
    if ("error" in value) {
      const nestedError = extractRawDiagnosticMarker(value.error, seen);
      if (nestedError) return nestedError;
    }
    if ("reason" in value) {
      const reason = extractRawDiagnosticMarker(value.reason, seen);
      if (reason) return reason;
    }
    if ("code" in value) {
      const code = extractRawDiagnosticMarker(value.code, seen);
      if (code) return code;
    }
  } catch {
    return "[object Object]";
  }
  return "";
}

function extractCatalogModelError(rawError: unknown): string {
  return (
    extractUsableDiagnosticText(rawError, new Set()) ||
    extractRawDiagnosticMarker(rawError, new Set())
  );
}

function unwrapCatalogSnapshotPayload(
  data: unknown,
): RawCatalogSnapshot | undefined {
  if (!data || typeof data !== "object") return undefined;
  const record = data as Record<string, unknown>;
  if (record.catalog && typeof record.catalog === "object") {
    return record.catalog;
  }
  return record;
}

function mapCatalogModel(
  raw: RawCatalogModel,
): DesktopUnifiedGatewayCatalogModel {
  const publisher = asString(raw.publisher);
  const quant = asString(raw.quant);
  const engine = asString(raw.engine);
  const capabilities = asStringArray(raw.capabilities);
  const contextTokens = asNumber(raw.context_tokens, 0);
  const downloadBytes = asNumber(raw.download_bytes, 0);
  const memoryBytes = asNumber(raw.memory_bytes, 0);
  const downloadObj =
    raw.download && typeof raw.download === "object"
      ? (raw.download as RawCatalogModelDownload)
      : undefined;
  const downloadedBytes = asNumber(
    downloadObj?.done_bytes ?? raw.downloaded_bytes,
    0,
  );
  const totalBytes = asNumber(downloadObj?.total_bytes ?? raw.total_bytes, 0);
  const speedBps = asNumber(downloadObj?.bytes_per_second ?? raw.speed_bps, 0);
  const rawPercent = downloadObj?.percent ?? raw.download_percent;
  const downloadPercent =
    typeof rawPercent === "number" && Number.isFinite(rawPercent)
      ? rawPercent
      : totalBytes > 0 && downloadedBytes > 0
        ? Math.min(100, Math.round((downloadedBytes * 100) / totalBytes))
        : undefined;
  const error = extractCatalogModelError(raw.error);
  return {
    id: asString(raw.id),
    name: asString(raw.name, asString(raw.id)),
    ...(publisher ? { publisher } : {}),
    ...(quant ? { quant } : {}),
    ...(engine ? { engine } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
    ...(contextTokens > 0 ? { contextTokens } : {}),
    ...(downloadBytes > 0 ? { downloadBytes } : {}),
    ...(memoryBytes > 0 ? { memoryBytes } : {}),
    fits: resolveCatalogModelFits(raw),
    recommended: asBool(raw.recommended),
    installed: asBool(raw.installed),
    state: asString(raw.state, "available"),
    ...(downloadPercent !== undefined ? { downloadPercent } : {}),
    ...(downloadedBytes > 0 ? { downloadedBytes } : {}),
    ...(totalBytes > 0 ? { totalBytes } : {}),
    ...(speedBps > 0 ? { speedBps } : {}),
    ...(error ? { error } : {}),
  };
}

function mapCatalogSnapshot(
  raw: RawCatalogSnapshot | undefined,
): DesktopUnifiedGatewayCatalogSnapshot {
  if (!raw || typeof raw !== "object") {
    return { available: false, airgapBlocked: false, models: [] };
  }
  const reason =
    extractUsableDiagnosticText(raw.unavailable_reason, new Set()) ||
    extractUsableDiagnosticText(raw.reason, new Set()) ||
    asString(raw.unavailable_reason).trim() ||
    asString(raw.reason).trim();
  const modelsRaw = Array.isArray(raw.models)
    ? (raw.models as RawCatalogModel[])
    : [];
  return {
    available: asBool(raw.available),
    airgapBlocked: asBool(raw.airgap_blocked),
    ...(reason ? { reason } : {}),
    models: modelsRaw.map(mapCatalogModel),
  };
}

function extractError(
  envelope: ControlEnvelope | null,
  fallbackMessage: string,
): { readonly code: string; readonly message: string } {
  const cleanCode = sanitizeDiagnosticText(envelope?.error?.code);
  const code = cleanCode || "DAEMON_ERROR";
  const cleanMessage = sanitizeDiagnosticText(envelope?.error?.message);
  const rawMessage = asString(envelope?.error?.message).trim();
  const message = cleanMessage || cleanCode || rawMessage || fallbackMessage;
  return { code, message };
}

export interface UnifiedGatewayBridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
}

/**
 * Main-process bridge for the Local Computer Daemon's Unified Gateway control
 * endpoints (`/v1/unified-gateway/*` on `control.sock`).
 */
export class UnifiedGatewayBridge implements DesktopUnifiedGatewayApi {
  readonly #requestDaemon: DaemonControlRequester;
  readonly #airgapEpoch = randomUUID();
  #disposed = false;
  #airgapSeq = 0;
  #lastDesiredAirgap: boolean | undefined;
  #pendingAirgapAbort: AbortController | null = null;
  #reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #activityListeners = new Set<() => void>();

  constructor(options: UnifiedGatewayBridgeOptions) {
    this.#requestDaemon = options.requestDaemon;
  }

  onActivityChange(listener: () => void): () => void {
    this.#activityListeners.add(listener);
    return () => {
      this.#activityListeners.delete(listener);
    };
  }

  #emitActivityChange(): void {
    if (this.#disposed) return;
    for (const listener of this.#activityListeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#activityListeners.clear();
    this.#airgapSeq += 1;
    this.#lastDesiredAirgap = undefined;
    if (this.#reconcileTimer) {
      clearTimeout(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
    this.#pendingAirgapAbort?.abort();
    this.#pendingAirgapAbort = null;
  }

  /**
   * Probes Unified Gateway status while explicitly distinguishing transport or
   * daemon failures (`{ ok: false }`) from a confirmed idle status snapshot.
   */
  async probeStatus(): Promise<
    | { readonly ok: true; readonly status: DesktopUnifiedGatewayStatus }
    | { readonly ok: false }
  > {
    try {
      const res = await this.#requestDaemon(
        "GET",
        "/v1/unified-gateway/status",
      );
      const env = res.body as ControlEnvelope<RawStatus> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        return { ok: true, status: mapStatus(env.data, true) };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async getStatus(): Promise<DesktopUnifiedGatewayStatus> {
    const probed = await this.probeStatus();
    return probed.ok ? probed.status : defaultOfflineStatus();
  }

  async getSecret(): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>
  > {
    try {
      const res = await this.#requestDaemon(
        "GET",
        "/v1/unified-gateway/secret",
      );
      const env = res.body as ControlEnvelope<RawSecret> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        return { ok: true, data: mapSecret(env.data) };
      }
      const err = extractError(env, "Unable to read Unified Gateway API key.");
      return { ok: false, ...err };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  async start(): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>
  > {
    const res = await this.#runStatusAction(
      "POST",
      "/v1/unified-gateway/start",
    );
    this.#emitActivityChange();
    return res;
  }

  async stop(): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>
  > {
    const res = await this.#runStatusAction("POST", "/v1/unified-gateway/stop");
    this.#emitActivityChange();
    return res;
  }

  async updateConfig(
    patch: DesktopUnifiedGatewayConfigPatch,
  ): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>> {
    const wirePatch: Record<string, unknown> = {};
    if (patch.port !== undefined) wirePatch.port = patch.port;
    if (patch.lanEnabled !== undefined)
      wirePatch.lan_enabled = patch.lanEnabled;
    if (patch.allowUnauthenticatedLocalhost !== undefined) {
      wirePatch.allow_unauthenticated_localhost =
        patch.allowUnauthenticatedLocalhost;
    }
    if (patch.autoLoadIdle !== undefined) {
      wirePatch.auto_load_idle = patch.autoLoadIdle;
    }
    if (patch.idleUnloadTtlSec !== undefined) {
      wirePatch.idle_unload_ttl_sec = patch.idleUnloadTtlSec;
    }
    if (patch.modelExposure !== undefined) {
      wirePatch.model_exposure = patch.modelExposure;
    }
    return this.#runStatusAction(
      "PUT",
      "/v1/unified-gateway/config",
      wirePatch,
    );
  }

  async rotateKey(): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewaySecret>
  > {
    try {
      const res = await this.#requestDaemon(
        "POST",
        "/v1/unified-gateway/rotate-key",
      );
      const env = res.body as ControlEnvelope<RawSecret> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        return { ok: true, data: mapSecret(env.data) };
      }
      const err = extractError(
        env,
        "Unable to rotate Unified Gateway API key.",
      );
      return { ok: false, ...err };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  /**
   * Probes local/gateway models while distinguishing transport failures from an
   * empty model catalog.
   */
  async probeModels(): Promise<
    | {
        readonly ok: true;
        readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      }
    | { readonly ok: false }
  > {
    try {
      const res = await this.#requestDaemon(
        "GET",
        "/v1/unified-gateway/models",
      );
      const env = res.body as ControlEnvelope<{
        models?: RawModelEntry[];
      }> | null;
      if (
        res.status >= 200 &&
        res.status < 300 &&
        env?.ok === true &&
        Array.isArray(env.data?.models)
      ) {
        return { ok: true, models: env.data.models.map(mapModel) };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

  async listModels(): Promise<readonly DesktopUnifiedGatewayModelEntry[]> {
    const probed = await this.probeModels();
    return probed.ok ? probed.models : [];
  }

  async getMetrics(): Promise<DesktopUnifiedGatewayMetrics> {
    try {
      const res = await this.#requestDaemon(
        "GET",
        "/v1/unified-gateway/metrics",
      );
      const env = res.body as ControlEnvelope<RawMetrics> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        return mapMetrics(env.data);
      }
      return mapMetrics(undefined);
    } catch {
      return mapMetrics(undefined);
    }
  }

  async loadModel(modelId: string): Promise<
    DesktopUnifiedGatewayResult<{
      readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      readonly status: DesktopUnifiedGatewayStatus;
    }>
  > {
    const res = await this.#runModelLifecycleAction(
      "/v1/unified-gateway/models/load",
      modelId,
      "Failed to load local model.",
    );
    this.#emitActivityChange();
    return res;
  }

  async unloadModel(modelId: string): Promise<
    DesktopUnifiedGatewayResult<{
      readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      readonly status: DesktopUnifiedGatewayStatus;
    }>
  > {
    const res = await this.#runModelLifecycleAction(
      "/v1/unified-gateway/models/unload",
      modelId,
      "Failed to unload local model.",
    );
    this.#emitActivityChange();
    return res;
  }

  async getCatalog(
    refresh = false,
  ): Promise<DesktopUnifiedGatewayCatalogSnapshot> {
    try {
      const path = refresh
        ? "/v1/unified-gateway/catalog?refresh=1"
        : "/v1/unified-gateway/catalog";
      const res = await this.#requestDaemon("GET", path, undefined, {
        timeoutMs: 20_000,
      });
      const env = res.body as ControlEnvelope<RawCatalogSnapshot> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        return mapCatalogSnapshot(env.data);
      }
      const err = extractError(env, "Unable to read local model catalog.");
      return {
        available: false,
        airgapBlocked: err.code === "AIRGAP_BLOCKED",
        reason: err.message,
        models: [],
      };
    } catch (error) {
      return {
        available: false,
        airgapBlocked: false,
        reason:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
        models: [],
      };
    }
  }

  async downloadModel(
    modelId: string,
  ): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>
  > {
    try {
      const res = await this.#requestDaemon(
        "POST",
        "/v1/unified-gateway/models/download",
        { model_id: modelId },
        { timeoutMs: 30_000 },
      );
      const env = res.body as ControlEnvelope<
        RawCatalogSnapshot | { readonly catalog?: RawCatalogSnapshot }
      > | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        this.#emitActivityChange();
        return {
          ok: true,
          data: mapCatalogSnapshot(unwrapCatalogSnapshotPayload(env.data)),
        };
      }
      const err = extractError(env, "Failed to start local model download.");
      return { ok: false, ...err };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  async cancelModelDownload(
    modelId: string,
  ): Promise<
    DesktopUnifiedGatewayResult<DesktopUnifiedGatewayCatalogSnapshot>
  > {
    try {
      const res = await this.#requestDaemon(
        "POST",
        "/v1/unified-gateway/models/cancel-download",
        { model_id: modelId },
        { timeoutMs: 15_000 },
      );
      const env = res.body as ControlEnvelope<
        RawCatalogSnapshot | { readonly catalog?: RawCatalogSnapshot }
      > | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        this.#emitActivityChange();
        return {
          ok: true,
          data: mapCatalogSnapshot(unwrapCatalogSnapshotPayload(env.data)),
        };
      }
      const err = extractError(env, "Failed to cancel local model download.");
      return { ok: false, ...err };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  async removeModel(modelId: string): Promise<
    DesktopUnifiedGatewayResult<{
      readonly catalog: DesktopUnifiedGatewayCatalogSnapshot;
      readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      readonly status: DesktopUnifiedGatewayStatus;
    }>
  > {
    try {
      const res = await this.#requestDaemon(
        "POST",
        "/v1/unified-gateway/models/remove",
        { model_id: modelId },
        { timeoutMs: 30_000 },
      );
      const env = res.body as ControlEnvelope<{
        readonly catalog?: RawCatalogSnapshot;
        readonly models?: RawModelEntry[];
        readonly status?: RawStatus;
      }> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        this.#emitActivityChange();
        return {
          ok: true,
          data: {
            catalog: mapCatalogSnapshot(env.data?.catalog),
            models: Array.isArray(env.data?.models)
              ? env.data.models.map(mapModel)
              : [],
            status: mapStatus(env.data?.status, true),
          },
        };
      }
      const err = extractError(env, "Failed to remove local model.");
      return { ok: false, ...err };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  async getDaemonMode(): Promise<"full" | "gateway_only" | undefined> {
    const res = await this.#requestDaemon("GET", "/v1/daemon-mode", undefined, {
      timeoutMs: 3_000,
    });
    const env = res.body as ControlEnvelope<{
      readonly mode?: unknown;
    }> | null;
    if (res.status >= 200 && res.status < 300 && env?.ok === true) {
      const mode = asString(env.data?.mode);
      if (mode === "full" || mode === "gateway_only") {
        return mode;
      }
    }
    const errMsg = asString(env?.error?.message);
    throw new Error(
      errMsg ?? `Failed to read daemon mode (HTTP ${String(res.status)}).`,
    );
  }

  async getNetworkActivity(): Promise<readonly GatewayConsoleNetworkEvent[]> {
    const res = await this.#requestDaemon(
      "GET",
      "/v1/unified-gateway/network-activity",
      undefined,
      { timeoutMs: 5_000 },
    );
    const env = res.body as ControlEnvelope<{
      readonly events?: unknown;
    }> | null;
    if (
      res.status >= 200 &&
      res.status < 300 &&
      env?.ok === true &&
      Array.isArray(env.data?.events)
    ) {
      return env.data.events
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .map((item) => {
          const reason = asString(item.reason);
          return {
            id: asString(item.id),
            at: asNumber(item.at, 0),
            source: asString(item.source),
            kind: asString(item.kind),
            target: asString(item.target),
            boundary: asString(item.boundary, "unknown"),
            sent: asNumber(item.sent, 0),
            received: asNumber(item.received, 0),
            state: asString(item.state, "complete"),
            ...(reason ? { reason } : {}),
          };
        });
    }
    const { message } = extractError(
      env,
      `Failed to load network activity (HTTP ${res.status}).`,
    );
    throw new Error(message);
  }

  async clearNetworkActivity(): Promise<void> {
    try {
      await this.#requestDaemon(
        "POST",
        "/v1/unified-gateway/network-activity/clear",
      );
    } catch {
      // Best-effort clear when daemon is unavailable.
    }
  }

  async #runModelLifecycleAction(
    path: string,
    modelId: string,
    fallbackMessage: string,
  ): Promise<
    DesktopUnifiedGatewayResult<{
      readonly models: readonly DesktopUnifiedGatewayModelEntry[];
      readonly status: DesktopUnifiedGatewayStatus;
    }>
  > {
    try {
      const res = await this.#requestDaemon(
        "POST",
        path,
        { model_id: modelId },
        { timeoutMs: 60_000 },
      );
      const env = res.body as ControlEnvelope<{
        readonly models?: RawModelEntry[];
        readonly status?: RawStatus;
      }> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        return {
          ok: true,
          data: {
            models: Array.isArray(env.data?.models)
              ? env.data.models.map(mapModel)
              : [],
            status: mapStatus(env.data?.status, true),
          },
        };
      }
      const err = extractError(env, fallbackMessage);
      return { ok: false, ...err };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }

  /**
   * Notifies the daemon's Unified Gateway when Air-Gapped Mode toggles so LAN
   * sharing suspends cleanly to 127.0.0.1-only without mutating user settings.
   *
   * Uses a monotonic (epoch, version) sequence and real AbortController
   * cancellation so timed-out or superseded requests are actively destroyed on
   * the socket and can never overwrite a newer Airgap state out of order.
   */
  async setAirgapSuspended(
    suspended: boolean,
    options?: { readonly timeoutMs?: number; readonly allowRetry?: boolean },
  ): Promise<void> {
    if (this.#disposed) {
      return;
    }
    const version = ++this.#airgapSeq;
    this.#lastDesiredAirgap = suspended;
    if (this.#reconcileTimer) {
      clearTimeout(this.#reconcileTimer);
      this.#reconcileTimer = null;
    }
    this.#pendingAirgapAbort?.abort();
    const controller = new AbortController();
    this.#pendingAirgapAbort = controller;

    const timeoutMs = options?.timeoutMs ?? AIRGAP_SYNC_TIMEOUT_MS;
    const allowRetry = options?.allowRetry ?? true;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    try {
      const res = await this.#requestDaemon(
        "POST",
        "/v1/unified-gateway/airgap-sync",
        {
          enabled: suspended,
          version,
          epoch: this.#airgapEpoch,
        },
        { signal: controller.signal, timeoutMs },
      );
      if (res.status >= 200 && res.status < 300) {
        return;
      }
      throw new Error(`airgap-sync returned HTTP ${String(res.status)}`);
    } catch {
      // Schedule a single bounded follow-up reconcile with a fresh version if
      // this transition timed out and was not superseded or disposed.
      if (
        !this.#disposed &&
        allowRetry &&
        timedOut &&
        this.#airgapSeq === version &&
        this.#lastDesiredAirgap === suspended
      ) {
        this.#reconcileTimer = setTimeout(() => {
          this.#reconcileTimer = null;
          if (!this.#disposed && this.#lastDesiredAirgap === suspended) {
            void this.setAirgapSuspended(suspended, {
              timeoutMs,
              allowRetry: false,
            });
          }
        }, AIRGAP_RECONCILE_RETRY_MS);
        this.#reconcileTimer.unref?.();
      }
    } finally {
      clearTimeout(timer);
      if (this.#pendingAirgapAbort === controller) {
        this.#pendingAirgapAbort = null;
      }
    }
  }

  async #runStatusAction(
    method: "POST" | "PUT",
    path: string,
    payload?: unknown,
  ): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>> {
    try {
      const res = await this.#requestDaemon(method, path, payload);
      const env = res.body as ControlEnvelope<RawStatus> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok === true) {
        return { ok: true, data: mapStatus(env.data, true) };
      }
      const err = extractError(env, "Unified Gateway request failed.");
      return {
        ok: false,
        ...err,
        ...(env?.data ? { data: mapStatus(env.data, true) } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unavailable.",
      };
    }
  }
}
