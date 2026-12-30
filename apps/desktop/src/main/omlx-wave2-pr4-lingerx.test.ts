import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  createLocalModelsUxPreloadApi,
  LOCAL_MODELS_UX_IPC,
  type OmlxBenchEvent,
} from "../shared/local-models-ux-api.js";
import { registerLocalModelsUxIpcHandlers } from "./desktop-ipc-local-models-ux.js";
import { LocalModelsUxBridge } from "./local-models-ux-bridge.js";
import { OmlxWave2Pr4Bridge } from "./local-models-ux-omlx-bench-bridge.js";
import {
  resolveDaemonControlSocketPath,
  type DaemonControlRequester,
} from "./local-vaults.js";

describe("oMLX Wave 2 PR-OM4 Desktop IPC, Zod, SSE Bridge & Preload", () => {
  it("streams OM6 bench SSE events over control.sock and delivers them via IPC and onOmlxBenchEvent", async () => {
    if (process.platform === "win32") return;
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "omlx-bench-"));
    const socketPath = resolveDaemonControlSocketPath(stateDir);
    await fs.mkdir(path.dirname(socketPath), { recursive: true });

    let receivedAccept = "";
    const server = http.createServer((req, res) => {
      if (
        req.method === "POST" &&
        req.url === "/v1/local-models/omlx/bench/start"
      ) {
        receivedAccept = String(req.headers.accept ?? "");
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
        });
        res.write(
          `event: progress\ndata: ${JSON.stringify({
            bench_id: "bench-live-1",
            model_id: "qwen3-8b:4bit",
            phase: "prefill",
            progress: 0.5,
            run: 1,
            total_runs: 2,
            prefill_tok_s: 912.5,
            ttft_ms: 88.2,
            status: "running",
          })}\n\n`,
        );
        res.write(
          `event: done\ndata: ${JSON.stringify({
            bench_id: "bench-live-1",
            model_id: "qwen3-8b:4bit",
            phase: "completed",
            progress: 1,
            run: 2,
            total_runs: 2,
            prefill_tok_s: 920.0,
            decode_tok_s: 68.4,
            ttft_ms: 84.1,
            status: "completed",
            observed_at: "2026-12-30T00:00:00Z",
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const requestDaemon: DaemonControlRequester = vi.fn(async () => ({
        status: 200,
        body: { ok: true, data: {} },
      }));
      const bridge = new LocalModelsUxBridge({
        requestDaemon,
        userDataDir: stateDir,
        resolveStateDirectory: () => stateDir,
      });

      const ipcEvents: unknown[] = [];
      const localEvents: OmlxBenchEvent[] = [];
      const unsub = bridge.onOmlxBenchEvent((ev) => localEvents.push(ev));

      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const dispose = registerLocalModelsUxIpcHandlers(
        (channel, handler) => handlers.set(channel, handler),
        (value) => value,
        bridge,
        (channel, payload) => {
          ipcEvents.push({ channel, payload });
          return true;
        },
      );

      const startHandler = handlers.get(
        LOCAL_MODELS_UX_IPC.localModelsUxStartOmlxBench,
      );
      expect(startHandler).toBeDefined();

      const res = (await startHandler!({
        modelId: "qwen3-8b:4bit",
        promptTokens: 512,
        outputTokens: 128,
        runs: 2,
      })) as {
        ok: true;
        data: {
          status: string;
          decodeTokS?: number;
          events?: OmlxBenchEvent[];
        };
      };

      expect(receivedAccept).toContain("text/event-stream");
      expect(res.ok).toBe(true);
      expect(res.data.status).toBe("completed");
      expect(res.data.decodeTokS).toBe(68.4);
      expect(localEvents).toHaveLength(2);
      expect(localEvents[0]?.phase).toBe("prefill");
      expect(localEvents[1]?.status).toBe("completed");
      expect(ipcEvents).toHaveLength(2);
      expect((ipcEvents[0] as { channel: string }).channel).toBe(
        LOCAL_MODELS_UX_IPC.localModelsUxOmlxBenchEvent,
      );

      unsub();
      dispose();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("propagates busy_active_chat, bench_already_running, readonly_external_engine, and cancel over IPC", async () => {
    const calls: Array<{ method: string; path: string; payload?: unknown }> =
      [];
    let mode: "busy" | "already" | "readonly" | "unsupported" = "busy";
    const requestDaemon: DaemonControlRequester = async (
      method,
      reqPath,
      payload,
    ) => {
      calls.push({ method, path: reqPath, payload });
      if (reqPath === "/v1/local-models/omlx/bench/cancel") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              cancelled: true,
              bench_id: "bench-1",
              status: "cancelled",
            },
          },
        };
      }
      if (mode === "busy") {
        return {
          status: 409,
          body: {
            ok: false,
            error: {
              code: "busy_active_chat",
              message: "Foreground chat is active.",
            },
          },
        };
      }
      if (mode === "already") {
        return {
          status: 409,
          body: {
            ok: false,
            error: {
              code: "bench_already_running",
              message: "Benchmark already running.",
            },
          },
        };
      }
      if (mode === "readonly") {
        return {
          status: 403,
          body: {
            ok: false,
            error: {
              code: "readonly_external_engine",
              message: "External engine is read-only.",
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            supported: false,
            reason: "unsupported_platform",
            model_id: "qwen3-8b:4bit",
          },
        },
      };
    };

    const bridge = new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: os.tmpdir(),
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerLocalModelsUxIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (value) => value,
      bridge,
    );

    const start = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxStartOmlxBench,
    )!;
    const cancel = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxCancelOmlxBench,
    )!;

    expect(await start({ modelId: "qwen3-8b:4bit" })).toMatchObject({
      ok: false,
      code: "busy_active_chat",
    });

    mode = "already";
    expect(await start({ modelId: "qwen3-8b:4bit" })).toMatchObject({
      ok: false,
      code: "bench_already_running",
    });

    mode = "readonly";
    expect(await start({ modelId: "qwen3-8b:4bit" })).toMatchObject({
      ok: false,
      code: "readonly_external_engine",
    });

    mode = "unsupported";
    expect(await start({ modelId: "qwen3-8b:4bit" })).toMatchObject({
      ok: true,
      data: { supported: false, reason: "unsupported_platform" },
    });

    expect(await cancel({ benchId: "bench-1" })).toMatchObject({
      ok: true,
      data: { supported: true, cancelled: true, status: "cancelled" },
    });

    // Negative Zod checks on bench start & cancel.
    expect(() => start({ modelId: "../escape" })).toThrow();
    expect(() =>
      start({ modelId: "qwen3-8b:4bit", promptTokens: 4 }),
    ).toThrow();
    expect(() => start({ modelId: "qwen3-8b:4bit", runs: 99 })).toThrow();
    expect(() => cancel({ benchId: "../bad" })).toThrow();
  });

  it("maps read-only OM6 usage history without leaking prompt text and validates query params", async () => {
    const calls: string[] = [];
    const requestDaemon: DaemonControlRequester = async (_method, reqPath) => {
      calls.push(reqPath);
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            supported: true,
            window: "7d",
            total_requests: 12,
            total_prompt_tokens: 8000,
            total_completion_tokens: 2400,
            total_cached_tokens: 4000,
            avg_prefill_tok_s: 610.2,
            avg_decode_tok_s: 52.4,
            avg_ttft_ms: 120.5,
            prompt: "TOP_SECRET_USER_PROMPT_MUST_NOT_PASS",
            models: [
              {
                model_id: "qwen3-8b:4bit",
                requests: 12,
                prompt_tokens: 8000,
                completion_tokens: 2400,
                completion: "SECRET_COMPLETION_MUST_NOT_PASS",
              },
            ],
            buckets: [
              {
                timestamp: "2026-12-30T00:00:00Z",
                model_id: "qwen3-8b:4bit",
                requests: 12,
                prompt_tokens: 8000,
                completion_tokens: 2400,
                text: "SECRET_BUCKET_TEXT",
              },
            ],
          },
        },
      };
    };

    const bridge = new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: os.tmpdir(),
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerLocalModelsUxIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (value) => value,
      bridge,
    );

    const getUsage = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxUsage,
    )!;
    const res = await getUsage({
      window: "7d",
      limit: 50,
      modelId: "qwen3-8b:4bit",
    });

    expect(calls[0]).toBe(
      "/v1/local-models/omlx/usage?window=7d&limit=50&model_id=qwen3-8b%3A4bit",
    );
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("TOP_SECRET_USER_PROMPT");
    expect(serialized).not.toContain("SECRET_COMPLETION");
    expect(serialized).not.toContain("SECRET_BUCKET_TEXT");
    expect(res).toMatchObject({
      ok: true,
      data: {
        supported: true,
        window: "7d",
        totalRequests: 12,
        totalPromptTokens: 8000,
        totalCompletionTokens: 2400,
        models: [{ modelId: "qwen3-8b:4bit", requests: 12 }],
      },
    });

    expect(() => getUsage({ window: "99y" })).toThrow();
    expect(() => getUsage({ limit: 0 })).toThrow();
    expect(() => getUsage({ limit: 501 })).toThrow();
    expect(() => getUsage({ modelId: "../bad" })).toThrow();
  });

  it("enforces OM7 additionalAliases Zod validation, alias load/unload, and multimodal embedding capabilities", async () => {
    const calls: Array<{ method: string; path: string; payload?: unknown }> =
      [];
    const requestDaemon: DaemonControlRequester = async (
      method,
      reqPath,
      payload,
    ) => {
      calls.push({ method, path: reqPath, payload });
      if (reqPath === "/v1/local-models/presets" && method === "PUT") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              model_id: "qwen3-8b:4bit",
              model_state: "idle",
              has_custom_preset: true,
              preset: {
                additional_aliases: ["fast-coder", "team/coder:v1"],
              },
              defaults: {},
              effective: {
                additional_aliases: ["fast-coder", "team/coder:v1"],
              },
              capabilities: {
                engine: "omlx",
                managed: true,
                read_only: false,
                is_vlm: false,
                supports_common_params: true,
                supports_context: true,
                supports_temperature: true,
                supports_max_tokens: true,
                supports_memory_guard: true,
                supports_hot_cache: true,
                supports_ssd_cache: true,
                supports_kv_cache_compression: true,
                supports_skip_vision_encoder: false,
                supports_gpu_power_limit: true,
                supports_thinking_budget: true,
                supports_speculative_decoding: true,
                supports_additional_aliases: true,
                supports_reload_apply: true,
                bounds: {
                  context_length_min: 512,
                  context_length_max: 65536,
                  temperature_min: 0,
                  temperature_max: 2,
                  max_tokens_min: 64,
                  max_tokens_max: 65536,
                },
              },
              applied_mode: "next_load",
              restarted_omlx: false,
            },
          },
        };
      }
      if (reqPath === "/v1/local-models/omlx/models/load") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              action: "load",
              target: "team/coder:v1",
              resolved_model_id: "qwen3-8b:4bit",
              accepted: true,
              status: "loaded",
            },
          },
        };
      }
      if (reqPath === "/v1/local-models/omlx/models/unload") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              action: "unload",
              target: "team/coder:v1",
              resolved_model_id: "qwen3-8b:4bit",
              accepted: true,
              status: "unloaded",
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            supported: true,
            models: [
              {
                model_id: "jina-embeddings-v5-omni",
                family: "jina-v5-omni",
                multimodal: true,
                modalities: ["text", "image", "audio"],
                capabilities: ["embedding", "multimodal_embedding"],
                dimensions: 1024,
              },
              {
                model_id: "embeddinggemma-2-300m",
                family: "embeddinggemma-2",
                multimodal: true,
                modalities: ["text", "image"],
                capabilities: ["embedding", "multimodal_embedding"],
                dimensions: 768,
              },
            ],
          },
        },
      };
    };

    const bridge = new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: os.tmpdir(),
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerLocalModelsUxIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (value) => value,
      bridge,
    );

    const savePreset = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxSaveModelPreset,
    )!;
    const loadAlias = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxLoadOmlxModelByAlias,
    )!;
    const unloadAlias = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxUnloadOmlxModelByAlias,
    )!;
    const getEmbed = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxEmbeddingCapabilities,
    )!;

    const saved = await savePreset({
      modelId: "qwen3-8b:4bit",
      preset: { additionalAliases: ["fast-coder", "team/coder:v1"] },
    });
    expect(saved).toMatchObject({
      ok: true,
      data: {
        preset: { additionalAliases: ["fast-coder", "team/coder:v1"] },
        capabilities: { supportsAdditionalAliases: true },
      },
    });

    // Negative Zod checks on additionalAliases.
    expect(() =>
      savePreset({
        modelId: "qwen3-8b:4bit",
        preset: { additionalAliases: ["../traversal"] },
      }),
    ).toThrow();
    expect(() =>
      savePreset({
        modelId: "qwen3-8b:4bit",
        preset: { additionalAliases: ["default"] },
      }),
    ).toThrow();
    expect(() =>
      savePreset({
        modelId: "qwen3-8b:4bit",
        preset: { additionalAliases: ["dup", "DUP"] },
      }),
    ).toThrow();
    expect(() =>
      savePreset({
        modelId: "qwen3-8b:4bit",
        preset: { additionalAliases: ["qwen3-8b:4bit"] },
      }),
    ).toThrow();
    expect(() =>
      savePreset({
        modelId: "qwen3-8b:4bit",
        preset: {
          additionalAliases: Array.from({ length: 17 }, (_, i) => `alias-${i}`),
        },
      }),
    ).toThrow();

    expect(await loadAlias({ alias: "team/coder:v1" })).toMatchObject({
      ok: true,
      data: { action: "load", target: "team/coder:v1", accepted: true },
    });
    expect(await unloadAlias({ alias: "team/coder:v1" })).toMatchObject({
      ok: true,
      data: { action: "unload", target: "team/coder:v1", accepted: true },
    });
    expect(() => loadAlias({})).toThrow();
    expect(() => loadAlias({ alias: "../bad" })).toThrow();

    const embedRes = await getEmbed();
    expect(embedRes).toMatchObject({
      ok: true,
      data: {
        supported: true,
        models: [
          {
            modelId: "jina-embeddings-v5-omni",
            multimodal: true,
            modalities: ["text", "image", "audio"],
            dimensions: 1024,
          },
          {
            modelId: "embeddinggemma-2-300m",
            multimodal: true,
            modalities: ["text", "image"],
            dimensions: 768,
          },
        ],
      },
    });
    expect(() => getEmbed({ modelId: "../bad" })).toThrow();
  });

  it("wires preload createLocalModelsUxPreloadApi channels and cleans up bench event listener", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const listeners = new Map<
      string,
      Set<(_ev: unknown, payload: unknown) => void>
    >();
    const on = vi.fn(
      (ch: string, fn: (_ev: unknown, payload: unknown) => void) => {
        const set = listeners.get(ch) ?? new Set();
        set.add(fn);
        listeners.set(ch, set);
      },
    );
    const off = vi.fn(
      (ch: string, fn: (_ev: unknown, payload: unknown) => void) => {
        listeners.get(ch)?.delete(fn);
      },
    );

    const api = createLocalModelsUxPreloadApi({ invoke, on, off });
    await api.startOmlxBench({ modelId: "qwen3-8b:4bit" });
    await api.cancelOmlxBench({ benchId: "bench-1" });
    await api.getOmlxUsage({ window: "24h" });
    await api.loadOmlxModelByAlias({ alias: "fast-coder" });
    await api.unloadOmlxModelByAlias({ alias: "fast-coder" });
    await api.getOmlxEmbeddingCapabilities({
      modelId: "jina-embeddings-v5-omni",
    });

    expect(invoke).toHaveBeenCalledWith(
      LOCAL_MODELS_UX_IPC.localModelsUxStartOmlxBench,
      { modelId: "qwen3-8b:4bit" },
    );
    expect(invoke).toHaveBeenCalledWith(
      LOCAL_MODELS_UX_IPC.localModelsUxCancelOmlxBench,
      { benchId: "bench-1" },
    );
    expect(invoke).toHaveBeenCalledWith(
      LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxUsage,
      { window: "24h" },
    );
    expect(invoke).toHaveBeenCalledWith(
      LOCAL_MODELS_UX_IPC.localModelsUxLoadOmlxModelByAlias,
      { alias: "fast-coder" },
    );
    expect(invoke).toHaveBeenCalledWith(
      LOCAL_MODELS_UX_IPC.localModelsUxUnloadOmlxModelByAlias,
      { alias: "fast-coder" },
    );
    expect(invoke).toHaveBeenCalledWith(
      LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxEmbeddingCapabilities,
      { modelId: "jina-embeddings-v5-omni" },
    );

    const received: OmlxBenchEvent[] = [];
    const unsubscribe = api.onOmlxBenchEvent((ev) => received.push(ev));
    const sample: OmlxBenchEvent = {
      benchId: "bench-1",
      modelId: "qwen3-8b:4bit",
      phase: "decode",
      progress: 0.75,
      decodeTokS: 60.5,
      status: "running",
    };
    for (const fn of listeners.get(
      LOCAL_MODELS_UX_IPC.localModelsUxOmlxBenchEvent,
    ) ?? []) {
      fn({}, sample);
    }
    expect(received).toEqual([sample]);
    unsubscribe();
    expect(
      listeners.get(LOCAL_MODELS_UX_IPC.localModelsUxOmlxBenchEvent)?.size,
    ).toBe(0);
  });

  it("cancels pending SSE stream cleanly with zero http.request calls if stopBenchStream runs during socket path resolution", async () => {
    const requestSpy = vi.spyOn(http, "request");
    try {
      let resolveSocket!: (socketPath: string) => void;
      let resolutionStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        resolutionStarted = resolve;
      });
      const deferredSocketPath = new Promise<string>((resolve) => {
        resolveSocket = resolve;
      });

      const requestDaemon: DaemonControlRequester = vi.fn(async () => ({
        status: 200,
        body: { ok: true, data: {} },
      }));
      const bridge = new OmlxWave2Pr4Bridge({
        requestDaemon,
        resolveStateDirectory: () => "/tmp/fake-linger-state",
        resolveControlSocketPath: async () => {
          resolutionStarted();
          return deferredSocketPath;
        },
      });
      const events: OmlxBenchEvent[] = [];
      const unsub = bridge.onOmlxBenchEvent((ev) => events.push(ev));

      const benchPromise = bridge.startOmlxBench({
        modelId: "qwen3-8b:4bit",
      });

      await startedPromise;
      // Simulate window navigation / destroy / cancel arriving while
      // resolveDaemonControlSocketPathAsync is still pending.
      bridge.stopBenchStream();
      resolveSocket("/tmp/fake-linger-state/control.sock");

      const result = await benchPromise;
      expect(requestSpy).not.toHaveBeenCalled();
      expect(requestDaemon).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
      expect(result).toEqual({
        ok: true,
        data: {
          supported: true,
          modelId: "qwen3-8b:4bit",
          status: "cancelled",
          errorCode: "bench_cancelled",
          events: [],
        },
      });

      // Also verify rejection of pending socket resolution after stopBenchStream
      // resolves cleanly as cancelled with zero http.request calls.
      let rejectSocket!: (err: Error) => void;
      let started2!: () => void;
      const startedPromise2 = new Promise<void>((resolve) => {
        started2 = resolve;
      });
      const deferredReject = new Promise<string>((_resolve, reject) => {
        rejectSocket = reject;
      });
      const bridge2 = new OmlxWave2Pr4Bridge({
        requestDaemon,
        resolveStateDirectory: () => "/tmp/fake-linger-state",
        resolveControlSocketPath: async () => {
          started2();
          return deferredReject;
        },
      });
      const unsub2 = bridge2.onOmlxBenchEvent(() => {});
      const benchPromise2 = bridge2.startOmlxBench({
        modelId: "qwen3-8b:4bit",
      });
      await startedPromise2;
      bridge2.stopBenchStream();
      rejectSocket(new Error("socket vanished"));

      const result2 = await benchPromise2;
      expect(requestSpy).not.toHaveBeenCalled();
      expect(result2).toEqual({
        ok: true,
        data: {
          supported: true,
          modelId: "qwen3-8b:4bit",
          status: "cancelled",
          errorCode: "bench_cancelled",
          events: [],
        },
      });

      unsub();
      unsub2();
    } finally {
      requestSpy.mockRestore();
    }
  });

  it("aborts and fails closed when multi-line SSE data: frames exceed 64 KiB without a blank separator", async () => {
    if (process.platform === "win32") return;
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "omlx-sse-cap-"));
    const socketPath = resolveDaemonControlSocketPath(stateDir);
    await fs.mkdir(path.dirname(socketPath), { recursive: true });

    const chunkLine = `data: ${"x".repeat(1024)}\n`;
    const server = http.createServer((req, res) => {
      if (
        req.method === "POST" &&
        req.url === "/v1/local-models/omlx/bench/start"
      ) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
        });
        for (let i = 0; i < 500; i += 1) {
          if (res.destroyed) break;
          res.write(chunkLine);
        }
        if (!res.destroyed) {
          res.end();
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const requestDaemon: DaemonControlRequester = vi.fn(async () => ({
        status: 200,
        body: { ok: true, data: {} },
      }));
      const bridge = new OmlxWave2Pr4Bridge({
        requestDaemon,
        resolveStateDirectory: () => stateDir,
      });
      const received: OmlxBenchEvent[] = [];
      const unsub = bridge.onOmlxBenchEvent((ev) => received.push(ev));

      const res = await bridge.startOmlxBench({ modelId: "qwen3-8b:4bit" });
      expect(res).toEqual({
        ok: false,
        code: "bench_stream_overflow",
        message: "Benchmark progress event exceeded buffer limit.",
      });
      expect(received).toHaveLength(0);
      unsub();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("preserves final SSE data: frame without trailing newline on EOF", async () => {
    if (process.platform === "win32") return;
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "omlx-sse-eof-"));
    const socketPath = resolveDaemonControlSocketPath(stateDir);
    await fs.mkdir(path.dirname(socketPath), { recursive: true });

    const server = http.createServer((req, res) => {
      if (
        req.method === "POST" &&
        req.url === "/v1/local-models/omlx/bench/start"
      ) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
        });
        res.end('data: {"status":"completed","tps":42,"decode_tok_s":42}');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const requestDaemon: DaemonControlRequester = vi.fn(async () => ({
        status: 200,
        body: { ok: true, data: {} },
      }));
      const bridge = new OmlxWave2Pr4Bridge({
        requestDaemon,
        resolveStateDirectory: () => stateDir,
      });
      const received: OmlxBenchEvent[] = [];
      const unsub = bridge.onOmlxBenchEvent((ev) => received.push(ev));

      const res = await bridge.startOmlxBench({ modelId: "qwen3-8b:4bit" });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.data.status).toBe("completed");
        expect(res.data.decodeTokS).toBe(42);
        expect(res.data.events).toHaveLength(1);
      }
      expect(received).toHaveLength(1);
      expect(received[0]?.status).toBe("completed");
      unsub();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("fails closed on empty or premature running-only SSE EOF while preserving terminal statuses", async () => {
    if (process.platform === "win32") return;
    const stateDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "omlx-sse-premature-"),
    );
    const socketPath = resolveDaemonControlSocketPath(stateDir);
    await fs.mkdir(path.dirname(socketPath), { recursive: true });

    let mode: "empty" | "running" | "canceled_us" | "error_alias" | "failed" =
      "empty";
    const server = http.createServer((req, res) => {
      if (
        req.method === "POST" &&
        req.url === "/v1/local-models/omlx/bench/start"
      ) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
        });
        if (mode === "empty") {
          res.end();
          return;
        }
        if (mode === "running") {
          res.end('data: {"status":"running","progress":0.25}\n\n');
          return;
        }
        if (mode === "canceled_us") {
          res.end(
            'data: {"status":"canceled","error_code":"bench_cancelled"}\n\n',
          );
          return;
        }
        if (mode === "error_alias") {
          res.end(
            'data: {"status":"error","error_code":"bench_stream_error"}\n\n',
          );
          return;
        }
        res.end('data: {"status":"failed","error_code":"bench_timeout"}\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const requestDaemon: DaemonControlRequester = vi.fn(async () => ({
        status: 200,
        body: { ok: true, data: {} },
      }));
      const bridge = new OmlxWave2Pr4Bridge({
        requestDaemon,
        resolveStateDirectory: () => stateDir,
      });
      const unsub = bridge.onOmlxBenchEvent(() => {});

      const emptyRes = await bridge.startOmlxBench({
        modelId: "qwen3-8b:4bit",
      });
      expect(emptyRes.ok).toBe(false);
      if (!emptyRes.ok) {
        expect(emptyRes.code).toBe("bench_stream_incomplete");
      }

      mode = "running";
      const prematureRes = await bridge.startOmlxBench({
        modelId: "qwen3-8b:4bit",
      });
      expect(prematureRes.ok).toBe(false);
      if (!prematureRes.ok) {
        expect(prematureRes.code).toBe("bench_stream_incomplete");
      }

      mode = "canceled_us";
      const canceledRes = await bridge.startOmlxBench({
        modelId: "qwen3-8b:4bit",
      });
      expect(canceledRes).toMatchObject({
        ok: true,
        data: { status: "cancelled", errorCode: "bench_cancelled" },
      });

      mode = "error_alias";
      const errAliasRes = await bridge.startOmlxBench({
        modelId: "qwen3-8b:4bit",
      });
      expect(errAliasRes).toMatchObject({
        ok: true,
        data: { status: "failed", errorCode: "bench_stream_error" },
      });

      mode = "failed";
      const failedRes = await bridge.startOmlxBench({
        modelId: "qwen3-8b:4bit",
      });
      expect(failedRes).toMatchObject({
        ok: true,
        data: { status: "failed", errorCode: "bench_timeout" },
      });

      unsub();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });
});
