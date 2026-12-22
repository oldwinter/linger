import path from "node:path";

import type {
  DesktopLocalModelsUxApi,
  LocalModelEngineLogsRequest,
  LocalModelEngineLogsResponse,
  LocalModelLogSourceId,
  LocalModelLogSourceInfo,
  LocalModelResetDefaultsRequest,
  LocalModelResetDefaultsResult,
} from "../shared/local-models-ux-api.js";
import type { DaemonControlRequester } from "./local-vaults.js";
import { readSanitizedLogTail } from "./v2-service-logs.js";

const ALLOWED_LOG_SOURCES: readonly LocalModelLogSourceId[] = [
  "omlx",
  "llama-server",
  "polystrata",
  "local-daemon",
];

interface ControlEnvelope<T = unknown> {
  readonly ok?: boolean;
  readonly data?: T;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
  };
}

interface RawLogSource {
  readonly id?: unknown;
  readonly label?: unknown;
  readonly available?: unknown;
  readonly size_bytes?: unknown;
}

interface RawLogsData {
  readonly available?: unknown;
  readonly source?: unknown;
  readonly sources?: readonly RawLogSource[];
  readonly lines?: readonly unknown[];
  readonly truncated?: unknown;
  readonly updated_at?: unknown;
}

interface RawResetDefaultsData {
  readonly restored_keys?: readonly unknown[];
  readonly restarted_omlx?: unknown;
  readonly reloaded_model_id?: unknown;
  readonly summary?: unknown;
}

function isAllowedSource(value: unknown): value is LocalModelLogSourceId {
  return (
    typeof value === "string" &&
    (ALLOWED_LOG_SOURCES as readonly string[]).includes(value)
  );
}

function defaultSources(): LocalModelLogSourceInfo[] {
  return [
    { id: "omlx", label: "oMLX", available: false },
    { id: "llama-server", label: "llama-server", available: false },
    { id: "polystrata", label: "PolyStrata", available: false },
    { id: "local-daemon", label: "Local Daemon", available: false },
  ];
}

function mapLogSources(
  raw: readonly RawLogSource[] | undefined,
): LocalModelLogSourceInfo[] {
  if (!Array.isArray(raw) || raw.length === 0) return defaultSources();
  const out: LocalModelLogSourceInfo[] = [];
  for (const item of raw) {
    if (!isAllowedSource(item?.id)) continue;
    const sizeBytes =
      typeof item.size_bytes === "number" &&
      Number.isFinite(item.size_bytes) &&
      item.size_bytes >= 0
        ? item.size_bytes
        : undefined;
    out.push({
      id: item.id,
      label:
        typeof item.label === "string" && item.label.trim()
          ? item.label.trim()
          : item.id,
      available: item.available === true,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });
  }
  return out.length > 0 ? out : defaultSources();
}

export interface LocalModelsUxBridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
  readonly userDataDir: string;
}

/**
 * Main-process bridge exposing read-only sanitized local-model engine logs
 * (`/v1/local-models/logs`) and one-click tuning default reset
 * (`/v1/local-models/reset-defaults`) over the owner-only Daemon control.sock.
 */
export class LocalModelsUxBridge implements DesktopLocalModelsUxApi {
  readonly #requestDaemon: DaemonControlRequester;
  readonly #daemonLogPath: string;

  constructor(options: LocalModelsUxBridgeOptions) {
    this.#requestDaemon = options.requestDaemon;
    this.#daemonLogPath = path.join(
      options.userDataDir,
      "logs",
      "computer-daemon.log",
    );
  }

  async getEngineLogs(
    request: LocalModelEngineLogsRequest = {},
  ): Promise<LocalModelEngineLogsResponse> {
    const source: LocalModelLogSourceId = isAllowedSource(request.source)
      ? request.source
      : "omlx";
    const lines = Math.max(
      20,
      Math.min(1000, Math.trunc(request.lines ?? 250)),
    );
    const query = `/v1/local-models/logs?source=${encodeURIComponent(source)}&lines=${lines}`;
    try {
      const res = await this.#requestDaemon("GET", query);
      const env = res.body as ControlEnvelope<RawLogsData> | null;
      if (
        res.status >= 200 &&
        res.status < 300 &&
        env?.ok === true &&
        env.data
      ) {
        const data = env.data;
        const resolvedSource = isAllowedSource(data.source)
          ? data.source
          : source;
        let mappedSources = mapLogSources(data.sources);
        let mappedLines = Array.isArray(data.lines)
          ? data.lines.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [];
        let available = data.available === true;

        // If local-daemon log wasn't visible from daemon's state dir, safely
        // fall back to the allowlisted Desktop computer-daemon.log file.
        if (resolvedSource === "local-daemon" && mappedLines.length === 0) {
          const fallbackTail = await readSanitizedLogTail(this.#daemonLogPath, {
            maxBytes: 128 * 1024,
            maxLines: lines,
            maxChars: 128 * 1024,
          });
          if (fallbackTail) {
            mappedLines = fallbackTail.split("\n");
            available = true;
            mappedSources = mappedSources.map((item) =>
              item.id === "local-daemon" ? { ...item, available: true } : item,
            );
          }
        }
        return {
          available,
          source: resolvedSource,
          sources: mappedSources,
          lines: mappedLines,
          truncated: data.truncated === true,
          redacted: true,
          updatedAt:
            typeof data.updated_at === "string" && data.updated_at
              ? data.updated_at
              : new Date().toISOString(),
        };
      }
    } catch {
      // Fall through to safe local-daemon fallback when daemon control.sock is temporarily down.
    }

    const fallbackTail = await readSanitizedLogTail(this.#daemonLogPath, {
      maxBytes: 128 * 1024,
      maxLines: lines,
      maxChars: 128 * 1024,
    });
    const fallbackLines = fallbackTail ? fallbackTail.split("\n") : [];
    const sources = defaultSources().map((item) =>
      item.id === "local-daemon" && fallbackLines.length > 0
        ? { ...item, available: true }
        : item,
    );
    return {
      available: fallbackLines.length > 0,
      source: fallbackLines.length > 0 ? "local-daemon" : source,
      sources,
      lines: fallbackLines,
      truncated: false,
      redacted: true,
      updatedAt: new Date().toISOString(),
    };
  }

  async resetDefaults(
    request: LocalModelResetDefaultsRequest = {},
  ): Promise<LocalModelResetDefaultsResult> {
    const modelId =
      typeof request.modelId === "string" ? request.modelId.trim() : "";
    try {
      const res = await this.#requestDaemon(
        "POST",
        "/v1/local-models/reset-defaults",
        modelId ? { model_id: modelId } : {},
      );
      const env = res.body as ControlEnvelope<RawResetDefaultsData> | null;
      if (
        res.status >= 200 &&
        res.status < 300 &&
        env?.ok === true &&
        env.data
      ) {
        const restoredKeys = Array.isArray(env.data.restored_keys)
          ? env.data.restored_keys.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [];
        const reloadedModelId =
          typeof env.data.reloaded_model_id === "string" &&
          env.data.reloaded_model_id
            ? env.data.reloaded_model_id
            : undefined;
        return {
          ok: true,
          data: {
            restoredKeys,
            restartedOmlx: env.data.restarted_omlx === true,
            ...(reloadedModelId ? { reloadedModelId } : {}),
            summary:
              typeof env.data.summary === "string" && env.data.summary
                ? env.data.summary
                : "Restored local model parameters to defaults.",
          },
        };
      }
      return {
        ok: false,
        code:
          typeof env?.error?.code === "string" && env.error.code
            ? env.error.code
            : "RESET_DEFAULTS_FAILED",
        message:
          typeof env?.error?.message === "string" && env.error.message
            ? env.error.message
            : "Could not restore default local model parameters.",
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
