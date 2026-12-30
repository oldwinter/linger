import http from "node:http";

import type {
  OmlxAliasModelActionData,
  OmlxAliasModelActionRequest,
  OmlxBenchCancelData,
  OmlxBenchCancelRequest,
  OmlxBenchEvent,
  OmlxBenchStartData,
  OmlxBenchStartRequest,
  OmlxBenchStatus,
  OmlxEmbeddingCapabilitiesData,
  OmlxEmbeddingCapabilitiesRequest,
  OmlxUsageData,
  OmlxUsageRequest,
  OmlxWave2Result,
} from "../shared/local-models-ux-api.js";
import {
  resolveDaemonControlSocketPathAsync,
  type DaemonControlRequester,
} from "./local-vaults.js";
import {
  mapOmlxAliasModelActionData,
  mapOmlxBenchCancelData,
  mapOmlxBenchEvent,
  mapOmlxBenchStartData,
  mapOmlxEmbeddingCapabilitiesData,
  mapOmlxUsageData,
} from "./local-models-ux-wave2-pr4-mappers.js";

const BENCH_SSE_MAX_BUFFER_BYTES = 64 * 1024;
const BENCH_SSE_MAX_EVENTS = 4_096;
const BENCH_STREAM_TIMEOUT_MS = 310_000;

const TERMINAL_BENCH_STATUSES = new Set<OmlxBenchStatus>([
  "completed",
  "cancelled",
  "failed",
  "rejected",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeRawBenchEventPayload(
  raw: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  if (raw.status === "canceled") {
    return { ...raw, status: "cancelled" };
  }
  if (raw.status === "error") {
    return { ...raw, status: "failed" };
  }
  return raw;
}

interface ControlEnvelope<T = unknown> {
  readonly ok?: boolean;
  readonly data?: T;
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
  };
}

export interface OmlxWave2Pr4BridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
  readonly resolveStateDirectory?: () => string;
  readonly resolveControlSocketPath?: (
    stateDirectory: string,
    platform: NodeJS.Platform,
  ) => Promise<string>;
  readonly platform?: NodeJS.Platform;
}

/**
 * Control-socket bridge for oMLX Wave 2 PR-OM4 (OM6 benchmark SSE + read-only
 * usage history, OM7 alias load/unload + multimodal embedding capabilities).
 */
export class OmlxWave2Pr4Bridge {
  readonly #requestDaemon: DaemonControlRequester;
  readonly #resolveStateDirectory?: () => string;
  readonly #resolveControlSocketPath?: (
    stateDirectory: string,
    platform: NodeJS.Platform,
  ) => Promise<string>;
  readonly #platform: NodeJS.Platform;
  #benchDeliver?: (event: OmlxBenchEvent) => boolean;
  readonly #benchListeners = new Set<(event: OmlxBenchEvent) => void>();
  readonly #activeBenchReqs = new Set<http.ClientRequest>();
  #benchStopGeneration = 0;

  constructor(options: OmlxWave2Pr4BridgeOptions) {
    this.#requestDaemon = options.requestDaemon;
    this.#resolveStateDirectory = options.resolveStateDirectory;
    this.#resolveControlSocketPath = options.resolveControlSocketPath;
    this.#platform = options.platform ?? process.platform;
  }

  setBenchEventDeliverer(
    deliver: ((event: OmlxBenchEvent) => boolean) | undefined,
  ): void {
    this.#benchDeliver = deliver;
  }

  onOmlxBenchEvent(callback: (event: OmlxBenchEvent) => void): () => void {
    this.#benchListeners.add(callback);
    return () => {
      this.#benchListeners.delete(callback);
    };
  }

  #emitBenchEvent(event: OmlxBenchEvent): void {
    this.#benchDeliver?.(event);
    for (const listener of this.#benchListeners) {
      listener(event);
    }
  }

  stopBenchStream(): void {
    this.#benchStopGeneration += 1;
    for (const req of this.#activeBenchReqs) {
      req.destroy();
    }
    this.#activeBenchReqs.clear();
  }

  async #controlCall<T>(
    method: "GET" | "POST",
    route: string,
    payload: unknown,
    map: (data: Record<string, unknown>) => T,
    fallbackCode: string,
    timeoutMs = 15_000,
  ): Promise<OmlxWave2Result<T>> {
    try {
      const res = await this.#requestDaemon(method, route, payload, {
        timeoutMs,
      });
      const env = res.body as ControlEnvelope<Record<string, unknown>> | null;
      if (res.status >= 200 && res.status < 300 && env?.ok && env.data) {
        return { ok: true, data: map(env.data) };
      }
      return {
        ok: false,
        code:
          typeof env?.error?.code === "string" && env.error.code
            ? env.error.code
            : fallbackCode,
        message:
          typeof env?.error?.message === "string" && env.error.message
            ? env.error.message
            : "Local oMLX control request failed.",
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

  async startOmlxBench(
    request: OmlxBenchStartRequest,
  ): Promise<OmlxWave2Result<OmlxBenchStartData>> {
    const modelId = request.modelId.trim();
    const body: Record<string, unknown> = {
      model_id: modelId,
      ...(request.promptTokens !== undefined
        ? { prompt_tokens: Math.trunc(request.promptTokens) }
        : {}),
      ...(request.outputTokens !== undefined
        ? { output_tokens: Math.trunc(request.outputTokens) }
        : {}),
      ...(request.runs !== undefined ? { runs: Math.trunc(request.runs) } : {}),
    };

    if (
      this.#resolveStateDirectory &&
      (this.#benchDeliver || this.#benchListeners.size > 0)
    ) {
      return this.#streamOmlxBenchSSE(body, modelId);
    }

    const res = await this.#controlCall<OmlxBenchStartData>(
      "POST",
      "/v1/local-models/omlx/bench/start",
      body,
      (data) => mapOmlxBenchStartData(data, modelId),
      "OMLX_BENCH_START_FAILED",
      BENCH_STREAM_TIMEOUT_MS,
    );
    if (res.ok && res.data.events) {
      for (const ev of res.data.events) {
        this.#emitBenchEvent(ev);
      }
    }
    return res;
  }

  async #streamOmlxBenchSSE(
    body: Record<string, unknown>,
    modelId: string,
  ): Promise<OmlxWave2Result<OmlxBenchStartData>> {
    const startStopGeneration = this.#benchStopGeneration;
    let socketPath: string;
    try {
      const resolveSocket =
        this.#resolveControlSocketPath ?? resolveDaemonControlSocketPathAsync;
      socketPath = await resolveSocket(
        this.#resolveStateDirectory!(),
        this.#platform,
      );
    } catch (err) {
      if (this.#benchStopGeneration !== startStopGeneration) {
        return {
          ok: true,
          data: {
            supported: true,
            modelId,
            status: "cancelled",
            errorCode: "bench_cancelled",
            events: [],
          },
        };
      }
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        message:
          err instanceof Error
            ? err.message
            : "Local Computer Daemon control socket is unavailable.",
      };
    }

    if (this.#benchStopGeneration !== startStopGeneration) {
      return {
        ok: true,
        data: {
          supported: true,
          modelId,
          status: "cancelled",
          errorCode: "bench_cancelled",
          events: [],
        },
      };
    }

    const bodyText = JSON.stringify(body);
    return await new Promise<OmlxWave2Result<OmlxBenchStartData>>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const events: OmlxBenchEvent[] = [];

      const finish = (result: OmlxWave2Result<OmlxBenchStartData>): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.#activeBenchReqs.delete(req);
        resolve(result);
      };

      const req = http.request(
        {
          socketPath,
          path: "/v1/local-models/omlx/bench/start",
          method: "POST",
          headers: {
            Accept: "text/event-stream, application/json",
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(bodyText),
          },
        },
        (res) => {
          const contentType = String(
            res.headers["content-type"] ?? "",
          ).toLowerCase();
          if (
            (res.statusCode ?? 500) !== 200 ||
            !contentType.includes("text/event-stream")
          ) {
            const chunks: Buffer[] = [];
            let total = 0;
            res.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total <= 256 * 1024) chunks.push(chunk);
            });
            res.on("error", (err) => {
              finish({
                ok: false,
                code: "OMLX_BENCH_START_FAILED",
                message: err.message || "Benchmark stream failed.",
              });
            });
            res.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf8");
              let env: ControlEnvelope<Record<string, unknown>> | null = null;
              try {
                env = JSON.parse(raw) as ControlEnvelope<
                  Record<string, unknown>
                >;
              } catch {
                // Keep null on malformed non-JSON control socket payload.
              }
              if (
                (res.statusCode ?? 500) >= 200 &&
                (res.statusCode ?? 500) < 300 &&
                env?.ok &&
                env.data
              ) {
                finish({
                  ok: true,
                  data: mapOmlxBenchStartData(env.data, modelId),
                });
                return;
              }
              finish({
                ok: false,
                code:
                  typeof env?.error?.code === "string" && env.error.code
                    ? env.error.code
                    : "OMLX_BENCH_START_FAILED",
                message:
                  typeof env?.error?.message === "string" && env.error.message
                    ? env.error.message
                    : "Local oMLX benchmark start failed.",
              });
            });
            return;
          }

          let buffer = "";
          let dataLines: string[] = [];
          let dataLinesBytes = 0;
          res.setEncoding("utf8");

          const abortBufferOverflow = (): void => {
            finish({
              ok: false,
              code: "bench_stream_overflow",
              message: "Benchmark progress event exceeded buffer limit.",
            });
            res.destroy();
            req.destroy();
          };

          const flushEvent = (): boolean => {
            if (dataLines.length === 0) return true;
            const joined = dataLines.join("\n").trim();
            dataLines = [];
            dataLinesBytes = 0;
            if (!joined || joined === "[DONE]") return true;
            if (events.length >= BENCH_SSE_MAX_EVENTS) {
              finish({
                ok: false,
                code: "bench_stream_overflow",
                message: "Benchmark progress stream exceeded event limit.",
              });
              res.destroy();
              req.destroy();
              return false;
            }
            try {
              const parsed: unknown = JSON.parse(joined);
              const normalized = normalizeRawBenchEventPayload(parsed);
              const mapped = normalized
                ? mapOmlxBenchEvent(normalized, modelId)
                : undefined;
              if (mapped) {
                events.push(mapped);
                this.#emitBenchEvent(mapped);
              }
            } catch {
              // Ignore malformed intermediate frame.
            }
            return true;
          };

          const processSseLine = (rawLine: string): boolean => {
            const line = rawLine.replace(/\r$/, "");
            if (line === "") {
              return flushEvent();
            }
            if (line.startsWith(":")) {
              return true;
            }
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim();
              const separatorBytes = dataLines.length > 0 ? 1 : 0;
              dataLinesBytes +=
                separatorBytes + Buffer.byteLength(payload, "utf8");
              if (dataLinesBytes > BENCH_SSE_MAX_BUFFER_BYTES) {
                abortBufferOverflow();
                return false;
              }
              dataLines.push(payload);
            }
            return true;
          };

          res.on("data", (chunk: string) => {
            if (settled) return;
            let cursor = 0;
            while (cursor < chunk.length) {
              const newlineIdx = chunk.indexOf("\n", cursor);
              if (newlineIdx === -1) {
                buffer += chunk.slice(cursor);
                if (
                  dataLinesBytes + Buffer.byteLength(buffer, "utf8") >
                  BENCH_SSE_MAX_BUFFER_BYTES
                ) {
                  abortBufferOverflow();
                }
                return;
              }
              const segment = chunk.slice(cursor, newlineIdx);
              if (
                dataLinesBytes +
                  Buffer.byteLength(buffer, "utf8") +
                  Buffer.byteLength(segment, "utf8") >
                BENCH_SSE_MAX_BUFFER_BYTES
              ) {
                abortBufferOverflow();
                return;
              }
              const fullLine = buffer ? buffer + segment : segment;
              buffer = "";
              cursor = newlineIdx + 1;
              if (!processSseLine(fullLine)) return;
            }
          });

          res.on("error", (err) => {
            if (this.#benchStopGeneration !== startStopGeneration) {
              const last = events[events.length - 1];
              finish({
                ok: true,
                data: {
                  supported: true,
                  ...(last?.benchId ? { benchId: last.benchId } : {}),
                  modelId,
                  status: "cancelled",
                  errorCode: last?.errorCode ?? "bench_cancelled",
                  ...(last?.prefillTokS !== undefined
                    ? { prefillTokS: last.prefillTokS }
                    : {}),
                  ...(last?.decodeTokS !== undefined
                    ? { decodeTokS: last.decodeTokS }
                    : {}),
                  ...(last?.ttftMs !== undefined
                    ? { ttftMs: last.ttftMs }
                    : {}),
                  events,
                },
              });
              return;
            }
            finish({
              ok: false,
              code: "bench_stream_error",
              message:
                err.message ||
                "Benchmark progress stream failed before completion.",
            });
          });

          res.on("end", () => {
            if (settled) return;
            if (buffer.length > 0) {
              if (
                dataLinesBytes + Buffer.byteLength(buffer, "utf8") >
                BENCH_SSE_MAX_BUFFER_BYTES
              ) {
                abortBufferOverflow();
                return;
              }
              const trailingLine = buffer;
              buffer = "";
              if (!processSseLine(trailingLine)) return;
            }
            if (!flushEvent()) return;
            const last = events[events.length - 1];
            if (!last || !TERMINAL_BENCH_STATUSES.has(last.status)) {
              finish({
                ok: false,
                code: "bench_stream_incomplete",
                message:
                  "Benchmark progress stream ended before reaching a terminal status.",
              });
              return;
            }
            finish({
              ok: true,
              data: {
                supported: true,
                ...(last.benchId ? { benchId: last.benchId } : {}),
                modelId,
                status: last.status,
                ...(last.errorCode ? { errorCode: last.errorCode } : {}),
                ...(last.prefillTokS !== undefined
                  ? { prefillTokS: last.prefillTokS }
                  : {}),
                ...(last.decodeTokS !== undefined
                  ? { decodeTokS: last.decodeTokS }
                  : {}),
                ...(last.ttftMs !== undefined ? { ttftMs: last.ttftMs } : {}),
                events,
                ...(last.observedAt ? { observedAt: last.observedAt } : {}),
              },
            });
          });
        },
      );

      this.#activeBenchReqs.add(req);
      timer = setTimeout(() => {
        req.destroy();
        finish({
          ok: false,
          code: "bench_timeout",
          message: "Timed out waiting for local oMLX benchmark.",
        });
      }, BENCH_STREAM_TIMEOUT_MS);
      timer.unref?.();

      req.on("error", (err) => {
        if (this.#benchStopGeneration !== startStopGeneration) {
          const last = events[events.length - 1];
          finish({
            ok: true,
            data: {
              supported: true,
              ...(last?.benchId ? { benchId: last.benchId } : {}),
              modelId,
              status: "cancelled",
              errorCode: last?.errorCode ?? "bench_cancelled",
              ...(last?.prefillTokS !== undefined
                ? { prefillTokS: last.prefillTokS }
                : {}),
              ...(last?.decodeTokS !== undefined
                ? { decodeTokS: last.decodeTokS }
                : {}),
              ...(last?.ttftMs !== undefined ? { ttftMs: last.ttftMs } : {}),
              events,
            },
          });
          return;
        }
        finish({
          ok: false,
          code: "DAEMON_UNAVAILABLE",
          message: err.message || "Local Computer Daemon is unavailable.",
        });
      });

      req.write(bodyText);
      req.end();
    });
  }

  async cancelOmlxBench(
    request: OmlxBenchCancelRequest = {},
  ): Promise<OmlxWave2Result<OmlxBenchCancelData>> {
    this.stopBenchStream();
    const benchId = request.benchId?.trim();
    const body = benchId ? { bench_id: benchId } : {};
    return this.#controlCall<OmlxBenchCancelData>(
      "POST",
      "/v1/local-models/omlx/bench/cancel",
      body,
      (data) => mapOmlxBenchCancelData(data, benchId),
      "OMLX_BENCH_CANCEL_FAILED",
      10_000,
    );
  }

  async getOmlxUsage(
    request: OmlxUsageRequest = {},
  ): Promise<OmlxWave2Result<OmlxUsageData>> {
    const params = new URLSearchParams();
    if (request.window) params.set("window", request.window);
    if (request.limit !== undefined) {
      params.set("limit", String(Math.trunc(request.limit)));
    }
    if (request.modelId?.trim()) {
      params.set("model_id", request.modelId.trim());
    }
    const qs = params.toString();
    const route = qs
      ? `/v1/local-models/omlx/usage?${qs}`
      : "/v1/local-models/omlx/usage";
    return this.#controlCall<OmlxUsageData>(
      "GET",
      route,
      undefined,
      mapOmlxUsageData,
      "OMLX_USAGE_FAILED",
      10_000,
    );
  }

  async loadOmlxModelByAlias(
    request: OmlxAliasModelActionRequest,
  ): Promise<OmlxWave2Result<OmlxAliasModelActionData>> {
    return this.#aliasAction("load", request);
  }

  async unloadOmlxModelByAlias(
    request: OmlxAliasModelActionRequest,
  ): Promise<OmlxWave2Result<OmlxAliasModelActionData>> {
    return this.#aliasAction("unload", request);
  }

  async #aliasAction(
    action: "load" | "unload",
    request: OmlxAliasModelActionRequest,
  ): Promise<OmlxWave2Result<OmlxAliasModelActionData>> {
    const alias = request.alias?.trim();
    const modelId = request.modelId?.trim();
    const target = alias || modelId || "";
    const body: Record<string, unknown> = {
      ...(alias ? { alias } : {}),
      ...(modelId ? { model_id: modelId } : {}),
    };
    return this.#controlCall<OmlxAliasModelActionData>(
      "POST",
      `/v1/local-models/omlx/models/${action}`,
      body,
      (data) => mapOmlxAliasModelActionData(data, action, target),
      action === "load" ? "OMLX_ALIAS_LOAD_FAILED" : "OMLX_ALIAS_UNLOAD_FAILED",
      30_000,
    );
  }

  async getOmlxEmbeddingCapabilities(
    request: OmlxEmbeddingCapabilitiesRequest = {},
  ): Promise<OmlxWave2Result<OmlxEmbeddingCapabilitiesData>> {
    const modelId = request.modelId?.trim();
    const route = modelId
      ? `/v1/local-models/omlx/embedding-capabilities?${new URLSearchParams({ model_id: modelId }).toString()}`
      : "/v1/local-models/omlx/embedding-capabilities";
    return this.#controlCall<OmlxEmbeddingCapabilitiesData>(
      "GET",
      route,
      undefined,
      mapOmlxEmbeddingCapabilitiesData,
      "OMLX_EMBEDDING_CAPABILITIES_FAILED",
      10_000,
    );
  }
}
