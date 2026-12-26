import { describe, expect, it, vi } from "vitest";

import { LOCAL_MODELS_UX_IPC } from "../shared/local-models-ux-api.js";
import { registerLocalModelsUxIpcHandlers } from "./desktop-ipc-local-models-ux.js";
import {
  LocalModelsUxBridge,
  RESET_DEFAULTS_CONTROL_TIMEOUT_MS,
} from "./local-models-ux-bridge.js";
import type { DaemonControlRequester } from "./local-vaults.js";

describe("LocalModelsUxBridge model presets IPC", () => {
  it("maps GET, PUT (next_load & applyNow), and DELETE /v1/local-models/presets", async () => {
    const calls: Array<{
      method: string;
      path: string;
      payload?: unknown;
      timeoutMs?: number;
    }> = [];
    const requestDaemon: DaemonControlRequester = async (
      method,
      requestPath,
      payload,
      options,
    ) => {
      calls.push({
        method,
        path: requestPath,
        payload,
        timeoutMs: options?.timeoutMs,
      });
      if (method === "GET") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              model_id: "qwen3-8b:4bit",
              model_state: "idle",
              has_custom_preset: true,
              preset: {
                context_length: 16384,
                temperature: 0.5,
                max_tokens: 4096,
                memory_guard_gb: 12,
                hot_cache_max_size: "2GB",
                paged_ssd_cache_max_size: "16GB",
              },
              defaults: {
                context_length: 32768,
                temperature: 0.7,
                max_tokens: 4096,
                memory_guard_gb: 15,
                hot_cache_max_size: "1GB",
                paged_ssd_cache_max_size: "32GB",
              },
              effective: {
                context_length: 16384,
                temperature: 0.5,
                max_tokens: 4096,
                memory_guard_gb: 12,
                hot_cache_max_size: "2GB",
                paged_ssd_cache_max_size: "16GB",
              },
              capabilities: {
                engine: "omlx",
                managed: true,
                read_only: false,
                supports_common_params: true,
                supports_context: true,
                supports_temperature: true,
                supports_max_tokens: true,
                supports_memory_guard: true,
                supports_hot_cache: true,
                supports_ssd_cache: true,
                supports_reload_apply: true,
                bounds: {
                  context_length_min: 512,
                  context_length_max: 65536,
                  temperature_min: 0,
                  temperature_max: 2,
                  max_tokens_min: 64,
                  max_tokens_max: 65536,
                  memory_guard_gb_min: 2,
                  memory_guard_gb_max: 20,
                  hot_cache_max_mb_min: 128,
                  hot_cache_max_mb_max: 10240,
                  paged_ssd_cache_max_gb_min: 1,
                  paged_ssd_cache_max_gb_max: 256,
                },
              },
            },
          },
        };
      }
      if (method === "PUT") {
        const body = payload as Record<string, unknown>;
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              model_id: "qwen3-8b:4bit",
              model_state: body.apply_now ? "loaded" : "idle",
              has_custom_preset: true,
              defaults: { context_length: 32768 },
              effective: { context_length: 16384, memory_guard_gb: 12 },
              capabilities: {
                engine: "omlx",
                managed: true,
                read_only: false,
                supports_common_params: true,
                supports_context: true,
                supports_temperature: true,
                supports_max_tokens: true,
                supports_memory_guard: true,
                supports_hot_cache: true,
                supports_ssd_cache: true,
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
              applied_mode: body.apply_now ? "reloaded" : "next_load",
              restarted_omlx: body.apply_now === true,
              reloaded_model_id: body.apply_now ? "qwen3-8b:4bit" : undefined,
            },
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            model_id: "qwen3-8b:4bit",
            deleted: true,
            applied_mode: "next_load",
            restarted_omlx: false,
            defaults: { context_length: 32768 },
            capabilities: {
              engine: "omlx",
              managed: true,
              read_only: false,
              supports_common_params: true,
              supports_context: true,
              supports_temperature: true,
              supports_max_tokens: true,
              supports_memory_guard: true,
              supports_hot_cache: true,
              supports_ssd_cache: true,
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
          },
        },
      };
    };

    const bridge = new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: "/tmp/linger-test",
    });

    const got = await bridge.getModelPreset({
      modelId: "qwen3-8b:4bit",
      engine: "omlx",
      managed: true,
    });
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.data.effective.memoryGuardGb).toBe(12);
      expect(got.data.capabilities.supportsHotCache).toBe(true);
    }
    // Client-supplied managed hints must never be forwarded to the daemon.
    expect(calls[0]?.path).not.toContain("managed=");

    const savedReload = await bridge.saveModelPreset({
      modelId: "qwen3-8b:4bit",
      engine: "omlx",
      managed: true,
      applyNow: true,
      preset: {
        contextLength: 16384,
        memoryGuardGb: 12,
        hotCacheMaxSize: "2GB",
        pagedSsdCacheMaxSize: "16GB",
      },
    });
    expect(savedReload.ok).toBe(true);
    if (savedReload.ok) {
      expect(savedReload.data.appliedMode).toBe("reloaded");
      expect(savedReload.data.restartedOmlx).toBe(true);
    }
    expect(calls[1]?.timeoutMs).toBe(RESET_DEFAULTS_CONTROL_TIMEOUT_MS);
    expect(calls[1]?.payload).not.toHaveProperty("managed");

    const deleted = await bridge.deleteModelPreset({
      modelId: "qwen3-8b:4bit",
      engine: "omlx",
      managed: true,
    });
    expect(deleted.ok).toBe(true);
    if (deleted.ok) {
      expect(deleted.data.deleted).toBe(true);
    }
    expect(calls[2]?.method).toBe("DELETE");
    expect(calls[2]?.path).not.toContain("managed=");
  });

  it("validates preset IPC payloads strictly and forwards valid calls", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const bridge = {
      getEngineLogs: vi.fn(),
      resetDefaults: vi.fn(),
      getModelPreset: vi.fn().mockResolvedValue({ ok: true }),
      saveModelPreset: vi.fn().mockResolvedValue({ ok: true }),
      deleteModelPreset: vi.fn().mockResolvedValue({ ok: true }),
    } as unknown as LocalModelsUxBridge;

    registerLocalModelsUxIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (value) => value,
      bridge,
    );

    const getHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxGetModelPreset,
    );
    const saveHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxSaveModelPreset,
    );
    const deleteHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxDeleteModelPreset,
    );
    expect(getHandler).toBeDefined();
    expect(saveHandler).toBeDefined();
    expect(deleteHandler).toBeDefined();

    await getHandler?.({ modelId: "qwen3-8b:4bit", engine: "omlx" });
    expect(bridge.getModelPreset).toHaveBeenCalledWith({
      modelId: "qwen3-8b:4bit",
      engine: "omlx",
    });

    expect(() =>
      saveHandler?.({
        modelId: "bad\nmodel",
        preset: { contextLength: 8192 },
      }),
    ).toThrow();

    expect(() =>
      saveHandler?.({
        modelId: "qwen3-8b:4bit",
        preset: { contextLength: 8192 },
        unexpectedField: true,
      }),
    ).toThrow();

    await deleteHandler?.({ modelId: "qwen3-8b:4bit" });
    expect(bridge.deleteModelPreset).toHaveBeenCalledWith({
      modelId: "qwen3-8b:4bit",
    });
  });
});
