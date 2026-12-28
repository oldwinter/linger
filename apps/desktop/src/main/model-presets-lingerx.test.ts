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

  it("enforces strict oMLX v0.8.9 Zod bounds and maps v2 capabilities and degraded fields", async () => {
    const calls: Array<{ method: string; path: string; payload?: unknown }> =
      [];
    const requestDaemon: DaemonControlRequester = async (
      method,
      requestPath,
      payload,
    ) => {
      calls.push({ method, path: requestPath, payload });
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            model_id: "qwen2.5-vl-7b:4bit",
            model_state: "loaded",
            has_custom_preset: true,
            preset: {
              kv_cache_compression: "affine8",
              skip_vision_encoder: true,
            },
            defaults: {
              context_length: 32768,
              kv_cache_compression: "off",
              skip_vision_encoder: false,
            },
            effective: {
              context_length: 32768,
              kv_cache_compression: "affine8",
              skip_vision_encoder: true,
            },
            capabilities: {
              engine: "omlx",
              managed: true,
              read_only: false,
              is_vlm: true,
              supports_common_params: true,
              supports_context: true,
              supports_temperature: true,
              supports_max_tokens: true,
              supports_memory_guard: true,
              supports_hot_cache: true,
              supports_ssd_cache: true,
              supports_kv_cache_compression: true,
              supports_skip_vision_encoder: true,
              supports_gpu_power_limit: true,
              supports_thinking_budget: true,
              supports_reload_apply: true,
              kv_cache_compression_requires_reload: true,
              kv_cache_compression_invalidates_legacy_prefix_cache: true,
              kv_cache_compression_note:
                "Changing KV cache compression takes effect on next load/reload and invalidates legacy-format prefix cache.",
              bounds: {
                context_length_min: 512,
                context_length_max: 65536,
                temperature_min: 0,
                temperature_max: 2,
                max_tokens_min: 64,
                max_tokens_max: 65536,
                gpu_power_limit_w_min: 10,
                gpu_power_limit_w_max: 120,
                thinking_budget_tokens_min: 256,
                thinking_budget_tokens_max: 32768,
              },
            },
            degraded_capabilities: ["gpu_power_limit_w"],
            unsupported_fields: ["gpu_power_limit_w"],
            kv_cache_compression_notice:
              "Changing KV cache compression takes effect on next load/reload and invalidates legacy-format prefix cache.",
            kv_cache_compression_requires_reload: false,
            legacy_prefix_cache_invalidated: true,
            applied_mode: "reloaded",
            restarted_omlx: false,
            reloaded_model_id: "qwen2.5-vl-7b:4bit",
          },
        },
      };
    };

    const bridge = new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: "/tmp/linger-test",
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerLocalModelsUxIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (value) => value,
      bridge,
    );
    const saveHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxSaveModelPreset,
    );
    expect(saveHandler).toBeDefined();

    // Valid boundary save + explicit null clear passes Zod and serializes cleanly.
    const saved = (await saveHandler?.({
      modelId: "qwen2.5-vl-7b:4bit",
      engine: "omlx",
      applyNow: true,
      preset: {
        kvCacheCompression: "affine8",
        skipVisionEncoder: true,
        gpuPowerLimitW: 10,
        thinkingBudgetTokens: 32768,
      },
    })) as {
      ok: boolean;
      data?: {
        capabilities: {
          isVlm: boolean;
          supportsKvCacheCompression: boolean;
          supportsSkipVisionEncoder: boolean;
          supportsGpuPowerLimit: boolean;
          supportsThinkingBudget: boolean;
          kvCacheCompressionRequiresReload?: boolean;
          kvCacheCompressionInvalidatesLegacyPrefixCache?: boolean;
          bounds: {
            gpuPowerLimitWMin?: number;
            gpuPowerLimitWMax?: number;
            thinkingBudgetTokensMin?: number;
            thinkingBudgetTokensMax?: number;
          };
        };
        degradedCapabilities?: readonly string[];
        unsupportedFields?: readonly string[];
        legacyPrefixCacheInvalidated?: boolean;
      };
    };
    expect(saved.ok).toBe(true);
    expect(saved.data?.capabilities.isVlm).toBe(true);
    expect(saved.data?.capabilities.supportsKvCacheCompression).toBe(true);
    expect(saved.data?.capabilities.supportsSkipVisionEncoder).toBe(true);
    expect(saved.data?.capabilities.supportsGpuPowerLimit).toBe(true);
    expect(saved.data?.capabilities.supportsThinkingBudget).toBe(true);
    expect(saved.data?.capabilities.bounds.gpuPowerLimitWMin).toBe(10);
    expect(saved.data?.capabilities.bounds.gpuPowerLimitWMax).toBe(120);
    expect(saved.data?.capabilities.bounds.thinkingBudgetTokensMin).toBe(256);
    expect(saved.data?.capabilities.bounds.thinkingBudgetTokensMax).toBe(32768);
    expect(saved.data?.degradedCapabilities).toEqual(["gpu_power_limit_w"]);
    expect(saved.data?.unsupportedFields).toEqual(["gpu_power_limit_w"]);
    expect(saved.data?.legacyPrefixCacheInvalidated).toBe(true);
    expect(calls[0]?.payload).toEqual({
      model_id: "qwen2.5-vl-7b:4bit",
      engine: "omlx",
      apply_now: true,
      preset: {
        kv_cache_compression: "affine8",
        skip_vision_encoder: true,
        gpu_power_limit_w: 10,
        thinking_budget_tokens: 32768,
      },
    });

    // Explicit null clears pass through to daemon as JSON null.
    await saveHandler?.({
      modelId: "qwen2.5-vl-7b:4bit",
      preset: {
        kvCacheCompression: "",
        gpuPowerLimitW: null,
        thinkingBudgetTokens: null,
      },
    });
    expect(calls[1]?.payload).toEqual({
      model_id: "qwen2.5-vl-7b:4bit",
      apply_now: false,
      preset: {
        kv_cache_compression: "",
        gpu_power_limit_w: null,
        thinking_budget_tokens: null,
      },
    });

    // Out-of-range and invalid enum payloads MUST fail Zod validation.
    for (const badPreset of [
      { kvCacheCompression: "q4_0" },
      { kvCacheCompression: "affine2" },
      { kvCacheCompression: "AFFINE8" },
      { kvCacheCompression: " affine8 " },
      { gpuPowerLimitW: 9 },
      { gpuPowerLimitW: 121 },
      { gpuPowerLimitW: 45.5 },
      { thinkingBudgetTokens: 255 },
      { thinkingBudgetTokens: 32769 },
      { skipVisionEncoder: "true" },
      { skipVisionEncoder: null },
    ]) {
      expect(() =>
        saveHandler?.({
          modelId: "qwen2.5-vl-7b:4bit",
          preset: badPreset,
        }),
      ).toThrow();
    }
  });

  it("preserves explicit empty kvCacheCompression and null numeric fields in response mapping and partial patches", async () => {
    const calls: Array<{ method: string; path: string; payload?: unknown }> =
      [];
    const requestDaemon: DaemonControlRequester = async (
      method,
      requestPath,
      payload,
    ) => {
      calls.push({ method, path: requestPath, payload });
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            model_id: "qwen2.5-vl-7b:4bit",
            model_state: "idle",
            has_custom_preset: true,
            preset: {
              kv_cache_compression: "",
              skip_vision_encoder: true,
              gpu_power_limit_w: null,
              thinking_budget_tokens: null,
            },
            defaults: {
              context_length: 32768,
              kv_cache_compression: "off",
              gpu_power_limit_w: null,
              thinking_budget_tokens: null,
            },
            effective: {
              context_length: 32768,
              kv_cache_compression: "",
              skip_vision_encoder: true,
              gpu_power_limit_w: null,
              thinking_budget_tokens: null,
            },
            capabilities: {
              engine: "omlx",
              managed: true,
              read_only: false,
              is_vlm: true,
              supports_common_params: true,
              supports_context: true,
              supports_temperature: true,
              supports_max_tokens: true,
              supports_memory_guard: true,
              supports_hot_cache: true,
              supports_ssd_cache: true,
              supports_kv_cache_compression: true,
              supports_skip_vision_encoder: true,
              supports_gpu_power_limit: true,
              supports_thinking_budget: true,
              supports_reload_apply: true,
              bounds: {
                context_length_min: 512,
                context_length_max: 65536,
                temperature_min: 0,
                temperature_max: 2,
                max_tokens_min: 64,
                max_tokens_max: 65536,
                gpu_power_limit_w_min: 10,
                gpu_power_limit_w_max: 120,
                thinking_budget_tokens_min: 256,
                thinking_budget_tokens_max: 32768,
              },
            },
            applied_mode: "next_load",
            restarted_omlx: false,
          },
        },
      };
    };

    const bridge = new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: "/tmp/linger-test",
    });

    // Partial patch sending ONLY gpuPowerLimitW: null must NOT include omitted sibling keys.
    const saved = await bridge.saveModelPreset({
      modelId: "qwen2.5-vl-7b:4bit",
      preset: {
        gpuPowerLimitW: null,
      },
    });
    expect(calls[0]?.payload).toEqual({
      model_id: "qwen2.5-vl-7b:4bit",
      apply_now: false,
      preset: {
        gpu_power_limit_w: null,
      },
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.data.preset).toEqual({
        kvCacheCompression: "",
        skipVisionEncoder: true,
        gpuPowerLimitW: null,
        thinkingBudgetTokens: null,
      });
      expect(saved.data.effective.kvCacheCompression).toBe("");
      expect(saved.data.effective.gpuPowerLimitW).toBeNull();
      expect(saved.data.effective.thinkingBudgetTokens).toBeNull();
      expect(saved.data.defaults.gpuPowerLimitW).toBeNull();
      expect(saved.data.defaults.thinkingBudgetTokens).toBeNull();
    }

    // GET round-trip preserves explicit "" and null verbatim.
    const fetched = await bridge.getModelPreset({
      modelId: "qwen2.5-vl-7b:4bit",
    });
    expect(fetched.ok).toBe(true);
    if (fetched.ok) {
      expect(fetched.data.preset?.kvCacheCompression).toBe("");
      expect(fetched.data.preset?.gpuPowerLimitW).toBeNull();
      expect(fetched.data.preset?.thinkingBudgetTokens).toBeNull();
    }
  });

  it("wires oMLX Wave 2 IPC channels, Zod bounds, speculative decoding mutual exclusion, and graceful degradation", async () => {
    const calls: Array<{ method: string; path: string; payload?: unknown }> =
      [];
    const requestDaemon: DaemonControlRequester = async (
      method,
      requestPath,
      payload,
    ) => {
      calls.push({ method, path: requestPath, payload });
      if (requestPath === "/v1/local-models/omlx/hf-recommendations") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              chip_generation: "M4 Pro",
              total_memory_gb: 24,
              memory_bandwidth_gbps: 273,
              metal_budget_gb: 15.5,
              hardware_tier: "24gb_unified",
              recommendations: [
                {
                  id: "mlx-community/Qwen3-14B-oQe",
                  repo_id: "mlx-community/Qwen3-14B-oQe",
                  catalog_model_id: "qwen3-14b:oQe",
                  name: "Qwen3 14B",
                  quantization: "oQe",
                  estimated_tok_s: 38.4,
                  estimated_memory_gb: 9.8,
                  fit_tier: "optimal",
                  selected_files: ["config.json"],
                },
              ],
            },
          },
        };
      }
      if (requestPath.startsWith("/v1/local-models/omlx/moe-offload-fit")) {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              model_id: "qwen3-30b-a3b:4bit",
              is_moe: true,
              fits_in_memory: false,
              ssd_offload_feasible: true,
              offload_recommended: true,
              expert_resident_ratio: 0.42,
              resident_memory_gb: 9.5,
              offloaded_memory_gb: 8.7,
            },
          },
        };
      }
      if (requestPath === "/v1/local-models/omlx/hot-cache/clear") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              cleared: true,
              scope: "hot",
              freed_bytes: 1048576,
              cleared_entries: 7,
            },
          },
        };
      }
      if (requestPath === "/v1/local-models/omlx/ssd-cache/clear") {
        return {
          status: 403,
          body: {
            ok: false,
            error: {
              code: "readonly_external_engine",
              message: "External read-only attached oMLX engine.",
            },
          },
        };
      }
      if (requestPath === "/v1/local-models/omlx/cache/probe") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              model_id: "qwen3-8b:4bit",
              total_tokens: 1000,
              total_blocks: 4,
              hot_ram_blocks: 2,
              hot_ram_tokens: 500,
              hot_ram_ratio: 0.5,
              cold_ssd_blocks: 1,
              cold_ssd_tokens: 300,
              cold_ssd_ratio: 0.3,
              miss_blocks: 1,
              miss_tokens: 200,
              miss_ratio: 0.2,
              cache_hit_ratio: 0.8,
            },
          },
        };
      }
      if (requestPath === "/v1/local-models/omlx/download") {
        const body = (payload ?? {}) as {
          model_id?: string;
          selected_files?: string[];
        };
        if (body.model_id === "unsupported-host-model:4bit") {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                supported: false,
                reason: "unsupported_platform",
                model_id: body.model_id,
                accepted: false,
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
              model_id: body.model_id ?? "qwen3-8b:4bit",
              accepted: true,
              selected_files: body.selected_files,
              weights_dir: "/tmp/linger-test/models",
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
            model_state: "idle",
            has_custom_preset: true,
            preset: {
              speculative_decoding: "dflash",
              speculative_drafter: "mlx-community/Qwen3-0.6B-4bit",
            },
            defaults: {
              context_length: 32768,
              speculative_decoding: "off",
            },
            effective: {
              context_length: 32768,
              speculative_decoding: "dflash",
              speculative_drafter: "mlx-community/Qwen3-0.6B-4bit",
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
    };

    const bridge = new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: "/tmp/linger-test",
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerLocalModelsUxIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (value) => value,
      bridge,
    );

    const recsHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxHfRecommendations,
    );
    const moeHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxGetOmlxMoeOffloadFit,
    );
    const hotClearHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxClearOmlxHotCache,
    );
    const ssdClearHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxClearOmlxSsdCache,
    );
    const probeHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxProbeOmlxCache,
    );
    const downloadHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxDownloadOmlxModel,
    );
    const saveHandler = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxSaveModelPreset,
    );

    const recsRes = (await recsHandler?.()) as {
      ok: boolean;
      data?: {
        supported: boolean;
        chipGeneration?: string;
        recommendations: readonly {
          id: string;
          repoId?: string;
          catalogModelId?: string;
          quantization?: string;
        }[];
      };
    };
    expect(recsRes.ok).toBe(true);
    expect(recsRes.data?.supported).toBe(true);
    expect(recsRes.data?.chipGeneration).toBe("M4 Pro");
    expect(recsRes.data?.recommendations[0]?.repoId).toBe(
      "mlx-community/Qwen3-14B-oQe",
    );
    expect(recsRes.data?.recommendations[0]?.catalogModelId).toBe(
      "qwen3-14b:oQe",
    );
    expect(recsRes.data?.recommendations[0]?.quantization).toBe("oQe");

    const moeRes = (await moeHandler?.({
      modelId: "qwen3-30b-a3b:4bit",
    })) as {
      ok: boolean;
      data?: {
        supported: boolean;
        ssdOffloadFeasible: boolean;
        expertResidentRatio: number;
      };
    };
    expect(moeRes.ok).toBe(true);
    expect(moeRes.data?.ssdOffloadFeasible).toBe(true);
    expect(moeRes.data?.expertResidentRatio).toBe(0.42);

    const hotRes = (await hotClearHandler?.()) as {
      ok: boolean;
      data?: { cleared: boolean; freedBytes: number };
    };
    expect(hotRes.ok).toBe(true);
    expect(hotRes.data?.cleared).toBe(true);
    expect(hotRes.data?.freedBytes).toBe(1048576);

    const ssdRes = (await ssdClearHandler?.()) as {
      ok: boolean;
      code?: string;
    };
    expect(ssdRes.ok).toBe(false);
    expect(ssdRes.code).toBe("readonly_external_engine");

    const probeRes = (await probeHandler?.({
      prompt: "inspect prefix cache state",
      modelId: "qwen3-8b:4bit",
    })) as {
      ok: boolean;
      data?: {
        hotRamBlocks: number;
        coldSsdBlocks: number;
        missBlocks: number;
        cacheHitRatio: number;
      };
    };
    expect(probeRes.ok).toBe(true);
    expect(probeRes.data?.hotRamBlocks).toBe(2);
    expect(probeRes.data?.coldSsdBlocks).toBe(1);
    expect(probeRes.data?.missBlocks).toBe(1);
    expect(probeRes.data?.cacheHitRatio).toBe(0.8);

    // Legal 65,536-UTF-8-byte prompt with heavy JSON escaping passes Zod cleanly.
    const escaped65536Res = (await probeHandler?.({
      prompt: "foo\n".repeat(16_384),
    })) as { ok: boolean };
    expect(escaped65536Res.ok).toBe(true);

    // Selective file-list download IPC + Zod validation using resolved catalogModelId.
    const dlRes = (await downloadHandler?.({
      modelId: recsRes.data?.recommendations[0]?.catalogModelId ?? "",
      selectedFiles: ["config.json", "model-00001-of-00002.safetensors"],
    })) as {
      ok: boolean;
      data?: {
        supported: boolean;
        reason?: string;
        modelId: string;
        accepted: boolean;
        selectedFiles?: readonly string[];
        weightsDir?: string;
      };
    };
    expect(dlRes.ok).toBe(true);
    expect(dlRes.data?.supported).toBe(true);
    expect(dlRes.data?.accepted).toBe(true);
    expect(dlRes.data?.modelId).toBe("qwen3-14b:oQe");
    expect(dlRes.data?.selectedFiles).toEqual([
      "config.json",
      "model-00001-of-00002.safetensors",
    ]);
    expect(dlRes.data?.weightsDir).toBe("/tmp/linger-test/models");

    // Unsupported-platform download response preserves supported=false and reason.
    const unsupportedDlRes = (await downloadHandler?.({
      modelId: "unsupported-host-model:4bit",
    })) as {
      ok: boolean;
      data?: {
        supported: boolean;
        reason?: string;
        modelId: string;
        accepted: boolean;
      };
    };
    expect(unsupportedDlRes.ok).toBe(true);
    expect(unsupportedDlRes.data?.supported).toBe(false);
    expect(unsupportedDlRes.data?.reason).toBe("unsupported_platform");
    expect(unsupportedDlRes.data?.accepted).toBe(false);

    // Raw HF owner/repo slug MUST be rejected by strict catalog modelId Zod regex.
    expect(() =>
      downloadHandler?.({
        modelId: "mlx-community/Qwen3-14B-oQe",
      }),
    ).toThrow();

    for (const badFiles of [
      ["../evil.safetensors"],
      ["/etc/passwd"],
      ["sub\\file.bin"],
      ["--base-dir"],
      ["*.safetensors"],
      ["file.bin?token=1"],
      Array.from({ length: 65 }, (_, idx) => `shard-${idx}.bin`),
    ]) {
      expect(() =>
        downloadHandler?.({
          modelId: "qwen3-8b:4bit",
          selectedFiles: badFiles,
        }),
      ).toThrow();
    }

    // Valid speculative preset round-trip.
    const savedSpec = (await saveHandler?.({
      modelId: "qwen3-8b:4bit",
      preset: {
        speculativeDecoding: "dflash",
        speculativeDrafter: "mlx-community/Qwen3-0.6B-4bit",
      },
    })) as {
      ok: boolean;
      data?: {
        capabilities: { supportsSpeculativeDecoding: boolean };
        effective: {
          speculativeDecoding?: string;
          speculativeDrafter?: string;
        };
      };
    };
    expect(savedSpec.ok).toBe(true);
    expect(savedSpec.data?.capabilities.supportsSpeculativeDecoding).toBe(true);
    expect(savedSpec.data?.effective.speculativeDecoding).toBe("dflash");
    expect(savedSpec.data?.effective.speculativeDrafter).toBe(
      "mlx-community/Qwen3-0.6B-4bit",
    );

    // Negative Zod security & mutual-exclusion assertions.
    for (const badModelId of [
      "",
      "../secret",
      "a/b",
      "a?b=1",
      "a#c",
      "a%2fb",
    ]) {
      expect(() => moeHandler?.({ modelId: badModelId })).toThrow();
    }
    expect(() => probeHandler?.({ prompt: "   " })).toThrow();
    expect(() => probeHandler?.({ prompt: "a".repeat(65_537) })).toThrow();
    expect(() =>
      saveHandler?.({
        modelId: "qwen3-8b:4bit",
        preset: { speculativeDecoding: "DFLASH" },
      }),
    ).toThrow();
    expect(() =>
      saveHandler?.({
        modelId: "qwen3-8b:4bit",
        preset: {
          speculativeDecoding: "off",
          speculativeDrafter: "draft:4bit",
        },
      }),
    ).toThrow();
    expect(() =>
      saveHandler?.({
        modelId: "qwen3-8b:4bit",
        preset: {
          speculativeDecoding: "dflash",
          speculativeDrafter: "../evil",
        },
      }),
    ).toThrow();
    expect(() =>
      saveHandler?.({
        modelId: "qwen3-8b:4bit",
        preset: {
          speculativeDecoding: "dflash",
          loraAdapter: "my-lora",
        },
      }),
    ).toThrow();
    expect(() =>
      saveHandler?.({
        modelId: "qwen3-8b:4bit",
        preset: {
          speculativeDecoding: "mtp",
          moeOffloadEnabled: true,
        },
      }),
    ).toThrow();

    expect(calls.length).toBeGreaterThanOrEqual(6);
  });
});
