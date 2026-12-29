import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { UNIFIED_GATEWAY_IPC } from "../shared/unified-gateway-api.js";
import { AirgapController } from "./airgap-controller.js";
import {
  parseUnifiedGatewayConfigPatch,
  parseUnifiedGatewayLibraryModelId,
  registerUnifiedGatewayIpcHandlers,
} from "./desktop-ipc-unified-gateway.js";
import { excludedFromDiagnostics } from "./diagnostics.js";
import { redactDiagnostics } from "./diagnostics-redaction.js";
import type { DaemonControlRequester } from "./local-vaults.js";
import { UnifiedGatewayBridge } from "./unified-gateway.js";

describe("UnifiedGatewayBridge", () => {
  it("maps daemon status, models, secret, metrics, and airgap-sync", async () => {
    const calls: Array<{
      method: string;
      path: string;
      body: unknown;
    }> = [];

    const requestDaemon: DaemonControlRequester = async (
      method,
      path,
      body,
    ) => {
      calls.push({ method, path, body });
      if (path === "/v1/unified-gateway/status") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              running: true,
              enabled: true,
              port: 23333,
              bound_port: 23333,
              bind_address: "127.0.0.1:23333",
              base_url: "http://127.0.0.1:23333/v1",
              endpoints: {
                base: "http://127.0.0.1:23333/v1",
                openai_chat: "http://127.0.0.1:23333/v1/chat/completions",
                openai_responses: "http://127.0.0.1:23333/v1/responses",
                anthropic_messages: "http://127.0.0.1:23333/v1/messages",
                models: "http://127.0.0.1:23333/v1/models",
              },
              lan_enabled: true,
              lan_effective: false,
              lan_addresses: ["192.168.1.50"],
              lan_base_urls: ["http://192.168.1.50:23333/v1"],
              airgap_enabled: true,
              airgap_lan_suspended: true,
              allow_unauthenticated_localhost: false,
              auth_required_effective: true,
              auto_load_idle: true,
              idle_unload_ttl_sec: 0,
              active_requests: 2,
              has_api_key: true,
              masked_api_key: "sk-lx-abcd...wxyz",
              key_version: 4,
              model_count: 3,
              exposed_model_count: 2,
              loaded_model_count: 1,
              model_exposure: { "qwen-local": true, "hidden-model": false },
            },
          },
        };
      }
      if (path === "/v1/unified-gateway/secret") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              api_key: "sk-lx-testkey_0123456789abcdef0123456789abcdef",
              masked_key: "sk-lx-test...cdef",
              rotated_at: "2026-12-21T00:00:00Z",
              key_version: 4,
            },
          },
        };
      }
      if (path === "/v1/unified-gateway/models") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              models: [
                {
                  id: "qwen-local",
                  name: "Qwen 2.5 7B",
                  pi_model: "qwen2.5-7b",
                  state: "loaded",
                  engine: "omlx",
                  context_tokens: 32768,
                  vision: false,
                  reasoning: true,
                  efforts: ["low", "medium", "high"],
                  max_concurrency: 2,
                  exposed: true,
                  active_requests: 1,
                },
              ],
            },
          },
        };
      }
      if (path === "/v1/unified-gateway/metrics") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              total_requests: 5,
              active_requests: 1,
              error_requests: 1,
              blocked_requests: 2,
              prompt_tokens: 120,
              completion_tokens: 80,
              recent: [
                {
                  at_ms: 1700000000000,
                  protocol: "anthropic_messages",
                  model_id: "qwen-local",
                  boundary: "local",
                  status: 200,
                  duration_ms: 420,
                  ttft_ms: 85,
                  prompt_tokens: 40,
                  completion_tokens: 20,
                  request_bytes: 512,
                  response_bytes: 1024,
                  state: "complete",
                },
              ],
            },
          },
        };
      }
      if (path === "/v1/unified-gateway/config") {
        return {
          status: 409,
          body: {
            ok: false,
            error: {
              code: "GATEWAY_PORT_IN_USE",
              message: "Port 23333 is already in use",
            },
          },
        };
      }
      return { status: 200, body: { ok: true, data: { running: false } } };
    };

    const bridge = new UnifiedGatewayBridge({ requestDaemon });

    const status = await bridge.getStatus();
    expect(status.daemonReachable).toBe(true);
    expect(status.running).toBe(true);
    expect(status.airgapLanSuspended).toBe(true);
    expect(status.authRequiredEffective).toBe(true);
    expect(status.keyVersion).toBe(4);
    expect(status.endpoints.anthropicMessages).toBe(
      "http://127.0.0.1:23333/v1/messages",
    );
    expect(status.modelExposure["hidden-model"]).toBe(false);

    const secret = await bridge.getSecret();
    expect(secret.ok).toBe(true);
    if (secret.ok) {
      expect(secret.data?.apiKey).toContain("sk-lx-");
      expect(secret.data?.keyVersion).toBe(4);
    }

    const models = await bridge.listModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.reasoning).toBe(true);
    expect(models[0]?.maxConcurrency).toBe(2);

    const metrics = await bridge.getMetrics();
    expect(metrics.totalRequests).toBe(5);
    expect(metrics.recent[0]?.protocol).toBe("anthropic_messages");

    const portConflict = await bridge.updateConfig({
      port: 23333,
      lanEnabled: true,
      allowUnauthenticatedLocalhost: false,
    });
    expect(portConflict.ok).toBe(false);
    if (!portConflict.ok) {
      expect(portConflict.code).toBe("GATEWAY_PORT_IN_USE");
    }

    await bridge.setAirgapSuspended(true);
    expect(calls.at(-1)).toEqual({
      method: "POST",
      path: "/v1/unified-gateway/airgap-sync",
      body: {
        enabled: true,
        version: 1,
        epoch: expect.any(String),
      },
    });
    bridge.dispose();
  });

  it("returns daemonReachable=false fallback when daemon socket fails", async () => {
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async () => {
        throw new Error("ENOENT");
      },
    });
    const status = await bridge.getStatus();
    expect(status.daemonReachable).toBe(false);
    expect(status.running).toBe(false);
    expect(status.port).toBe(23333);
    expect(status.authRequiredEffective).toBe(true);
  });
});

describe("Unified Gateway IPC validation & diagnostics protection", () => {
  it("validates config patches strictly and rejects invalid ports or unknown keys", () => {
    expect(
      parseUnifiedGatewayConfigPatch({
        port: 23333,
        lanEnabled: true,
        allowUnauthenticatedLocalhost: false,
        modelExposure: { "qwen-2.5": true },
      }),
    ).toEqual({
      port: 23333,
      lanEnabled: true,
      allowUnauthenticatedLocalhost: false,
      modelExposure: { "qwen-2.5": true },
    });

    expect(() => parseUnifiedGatewayConfigPatch({ port: 80 })).toThrow();
    expect(() => parseUnifiedGatewayConfigPatch({ port: 70000 })).toThrow();
    expect(() =>
      parseUnifiedGatewayConfigPatch({ unexpectedField: true }),
    ).toThrow();
    expect(() =>
      parseUnifiedGatewayConfigPatch({
        modelExposure: { "bad\nmodel": true },
      }),
    ).toThrow();
    expect(() =>
      parseUnifiedGatewayConfigPatch({
        modelExposure: { ["x".repeat(160)]: true },
      }),
    ).not.toThrow();
    expect(() =>
      parseUnifiedGatewayConfigPatch({
        modelExposure: { ["x".repeat(161)]: true },
      }),
    ).toThrow();
    expect(() =>
      parseUnifiedGatewayConfigPatch({
        modelExposure: { ["\u00e9".repeat(81)]: true },
      }),
    ).toThrow();
    expect(() =>
      parseUnifiedGatewayConfigPatch({
        modelExposure: { "--help": true },
      }),
    ).toThrow();
    expect(() =>
      parseUnifiedGatewayConfigPatch({
        modelExposure: { "../etc/passwd": true },
      }),
    ).toThrow();
    expect(
      parseUnifiedGatewayConfigPatch({
        modelExposure: { "mlx-community/Qwen3-8B-4bit": true },
      }),
    ).toEqual({
      modelExposure: { "mlx-community/Qwen3-8B-4bit": true },
    });

    // P1-4: library download/cancel/remove IDs enforce strict localmodels.ValidModelID.
    expect(parseUnifiedGatewayLibraryModelId("qwen3.5-9b:4bit")).toBe(
      "qwen3.5-9b:4bit",
    );
    for (const bad of ["", "--help", "-v", "../etc/passwd", "a/b", "bad id"]) {
      expect(() => parseUnifiedGatewayLibraryModelId(bad)).toThrow();
    }
  });

  it("aborts timed-out setAirgapSuspended via AbortSignal, reconciles once, and versions transitions monotonically", async () => {
    vi.useFakeTimers();
    try {
      const seenSignals: AbortSignal[] = [];
      const seenBodies: Array<{
        enabled: boolean;
        version: number;
        epoch: string;
      }> = [];
      let callCount = 0;

      const bridge = new UnifiedGatewayBridge({
        requestDaemon: (_method, _path, body, options) => {
          callCount += 1;
          seenBodies.push(
            body as { enabled: boolean; version: number; epoch: string },
          );
          if (options?.signal) {
            seenSignals.push(options.signal);
          }
          // First call hangs until aborted; follow-up calls succeed immediately.
          if (callCount === 1) {
            return new Promise((_resolve, reject) => {
              options?.signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              );
            });
          }
          return Promise.resolve({ status: 200, body: { ok: true, data: {} } });
        },
      });

      const pending = bridge.setAirgapSuspended(true, { timeoutMs: 3_000 });
      await vi.advanceTimersByTimeAsync(3_050);
      await pending;

      // The first hung socket request was ACTUALLY aborted via AbortSignal.
      expect(seenSignals[0]?.aborted).toBe(true);
      expect(seenBodies[0]?.enabled).toBe(true);
      expect(seenBodies[0]?.version).toBe(1);

      // Bounded follow-up reconcile fires with version 2 when no newer toggle arrived.
      await vi.advanceTimersByTimeAsync(1_050);
      expect(seenBodies[1]?.enabled).toBe(true);
      expect(seenBodies[1]?.version).toBe(2);
      expect(seenBodies[1]?.epoch).toBe(seenBodies[0]?.epoch);

      // Next toggle advances to version 3 with same epoch.
      await bridge.setAirgapSuspended(false);
      expect(seenBodies[2]?.enabled).toBe(false);
      expect(seenBodies[2]?.version).toBe(3);
      expect(seenBodies[2]?.epoch).toBe(seenBodies[0]?.epoch);

      bridge.dispose();

      // After dispose(), further setAirgapSuspended calls are ignored and no retry fires.
      const callsAfterDispose = seenBodies.length;
      await bridge.setAirgapSuspended(true, { timeoutMs: 3_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(seenBodies.length).toBe(callsAfterDispose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose() cancels pending retry timer when called during an in-flight timed-out airgap sync", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const bridge = new UnifiedGatewayBridge({
        requestDaemon: (_method, _path, _body, options) => {
          calls += 1;
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            );
          });
        },
      });

      const pending = bridge.setAirgapSuspended(true, { timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_050);
      await pending;
      expect(calls).toBe(1);

      // Dispose before the 1s reconcile retry fires: retry MUST be canceled!
      bridge.dispose();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers all unified gateway IPC channels", () => {
    const channels = new Map<string, (...args: unknown[]) => unknown>();
    const bridge = {
      getStatus: vi.fn(),
      getSecret: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      updateConfig: vi.fn(),
      rotateKey: vi.fn(),
      listModels: vi.fn(),
      loadModel: vi.fn(),
      unloadModel: vi.fn(),
      getCatalog: vi.fn(),
      downloadModel: vi.fn(),
      cancelModelDownload: vi.fn(),
      removeModel: vi.fn(),
      getMetrics: vi.fn(),
    } as unknown as UnifiedGatewayBridge;

    registerUnifiedGatewayIpcHandlers(
      (channel, handler) => channels.set(channel, handler),
      (v) => v,
      bridge,
    );

    for (const channel of Object.values(UNIFIED_GATEWAY_IPC)) {
      expect(channels.has(channel)).toBe(true);
    }
  });

  it("maps images_generations endpoint and proxies catalog download/cancel/remove through control.sock", async () => {
    const seen: Array<{
      readonly method: string;
      readonly path: string;
      readonly body: unknown;
    }> = [];
    const requestDaemon: DaemonControlRequester = async (
      method,
      reqPath,
      body,
    ) => {
      seen.push({ method, path: reqPath, body });
      if (reqPath === "/v1/unified-gateway/status") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              running: true,
              enabled: true,
              port: 23333,
              base_url: "http://127.0.0.1:23333/v1",
              endpoints: {
                base: "http://127.0.0.1:23333/v1",
                openai_chat: "http://127.0.0.1:23333/v1/chat/completions",
                openai_responses: "http://127.0.0.1:23333/v1/responses",
                anthropic_messages: "http://127.0.0.1:23333/v1/messages",
                openai_embeddings: "http://127.0.0.1:23333/v1/embeddings",
                audio_transcriptions:
                  "http://127.0.0.1:23333/v1/audio/transcriptions",
                audio_speech: "http://127.0.0.1:23333/v1/audio/speech",
                images_generations:
                  "http://127.0.0.1:23333/v1/images/generations",
                models: "http://127.0.0.1:23333/v1/models",
              },
            },
          },
        };
      }
      if (reqPath.startsWith("/v1/unified-gateway/catalog")) {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              available: true,
              airgap_blocked: false,
              models: [
                {
                  id: "qwen3.5-9b:4bit",
                  name: "Qwen 3.5 9B",
                  fits: true,
                  recommended: true,
                  installed: false,
                  state: "available",
                  download_bytes: 5_800_000_000,
                },
              ],
            },
          },
        };
      }
      if (reqPath === "/v1/unified-gateway/models/download") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              available: true,
              airgap_blocked: false,
              models: [
                {
                  id: "qwen3.5-9b:4bit",
                  name: "Qwen 3.5 9B",
                  fits: true,
                  recommended: true,
                  installed: false,
                  state: "downloading",
                  download_percent: 35,
                  speed_bps: 42_000_000,
                },
              ],
            },
          },
        };
      }
      if (reqPath === "/v1/unified-gateway/models/cancel-download") {
        return {
          status: 200,
          body: {
            ok: true,
            data: { available: true, airgap_blocked: false, models: [] },
          },
        };
      }
      if (reqPath === "/v1/unified-gateway/models/remove") {
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              catalog: { available: true, airgap_blocked: false, models: [] },
              models: [],
              status: { running: true, port: 23333 },
            },
          },
        };
      }
      return { status: 404, body: { ok: false } };
    };
    const bridge = new UnifiedGatewayBridge({ requestDaemon });
    const status = await bridge.getStatus();
    expect(status.endpoints.imagesGenerations).toBe(
      "http://127.0.0.1:23333/v1/images/generations",
    );
    const catalog = await bridge.getCatalog(true);
    expect(catalog.available).toBe(true);
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]!.id).toBe("qwen3.5-9b:4bit");

    const dl = await bridge.downloadModel("qwen3.5-9b:4bit");
    expect(dl.ok).toBe(true);
    if (dl.ok) {
      expect(dl.data.models[0]!.state).toBe("downloading");
      expect(dl.data.models[0]!.downloadPercent).toBe(35);
    }
    const cancel = await bridge.cancelModelDownload("qwen3.5-9b:4bit");
    expect(cancel.ok).toBe(true);
    const rm = await bridge.removeModel("qwen3.5-9b:4bit");
    expect(rm.ok).toBe(true);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /v1/unified-gateway/status",
      "GET /v1/unified-gateway/catalog?refresh=1",
      "POST /v1/unified-gateway/models/download",
      "POST /v1/unified-gateway/models/cancel-download",
      "POST /v1/unified-gateway/models/remove",
    ]);
  });

  it("excludes unified-gateway-secret.json and redacts sk-lx keys in diagnostics", () => {
    expect(
      excludedFromDiagnostics("/tmp/daemon/state/unified-gateway-secret.json"),
    ).toBe(true);
    expect(
      excludedFromDiagnostics(
        "C:\\Users\\demo\\state\\unified-gateway-secret.json",
      ),
    ).toBe(true);

    const syntheticKey = "sk-lx-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcde";
    const redacted = redactDiagnostics(
      `Authorization: Bearer ${syntheticKey} x-api-key: ${syntheticKey} raw=${syntheticKey}`,
    );
    expect(redacted).not.toContain(syntheticKey);
    expect(redacted).not.toContain("sk-lx-");
  });

  it("AirgapController.stop() disposes the unified gateway bridge during host shutdown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-ugw-stop-"));
    try {
      const disposeSpy = vi.fn();
      const controller = new AirgapController({
        homeDir: tmpDir,
        resolveUnifiedGateway: () => ({
          setAirgapSuspended: vi.fn(),
          dispose: disposeSpy,
        }),
      });
      await controller.stop();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("propagates network activity errors instead of swallowing them into [] and reads /v1/daemon-mode", async () => {
    let mode: "ok" | "http_error" | "throw" = "ok";
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (mode === "throw") {
          throw new Error("control.sock disconnected");
        }
        if (mode === "http_error") {
          return {
            status: 503,
            body: {
              ok: false,
              error: { code: "DAEMON_UNAVAILABLE", message: "daemon offline" },
            },
          };
        }
        if (method === "GET" && reqPath === "/v1/daemon-mode") {
          return {
            status: 200,
            body: { ok: true, data: { mode: "gateway_only" } },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              events: [
                {
                  id: "ev-1",
                  at: 1700000000000,
                  source: "daemon",
                  kind: "http",
                  target: "api.example.com",
                  boundary: "internet",
                  sent: 4096,
                  received: 1024,
                  state: "complete",
                },
              ],
            },
          },
        };
      },
    });

    expect(await bridge.getDaemonMode()).toBe("gateway_only");
    const events = await bridge.getNetworkActivity();
    expect(events).toHaveLength(1);
    expect(events[0]?.boundary).toBe("internet");
    expect(events[0]?.sent).toBe(4096);
    expect(events[0]?.received).toBe(1024);

    mode = "http_error";
    await expect(bridge.getDaemonMode()).rejects.toThrow("daemon offline");
    await expect(bridge.getNetworkActivity()).rejects.toThrow("daemon offline");

    mode = "throw";
    await expect(bridge.getDaemonMode()).rejects.toThrow(
      "control.sock disconnected",
    );
    await expect(bridge.getNetworkActivity()).rejects.toThrow(
      "control.sock disconnected",
    );
  });

  it("maps exact Go control.sock CatalogSnapshot JSON across GET catalog, POST download, cancel-download, and remove (P1-1)", async () => {
    const goCatalogIdle = {
      available: true,
      airgap_blocked: false,
      models: [
        {
          id: "qwen3.5-9b:4bit",
          name: "Qwen 3.5 9B",
          kind: "llm",
          capabilities: ["chat", "reasoning"],
          state: "absent",
          installed: false,
          engine: "omlx",
          quant: "4bit",
          context_tokens: 32768,
          download_bytes: 5_800_000_000,
          memory_bytes: 7_400_000_000,
          fit: "unified",
          downloadable: true,
          recommended: true,
          best_for_host: true,
          exposed: true,
        },
        {
          id: "giant-72b:4bit",
          name: "Giant 72B",
          kind: "llm",
          capabilities: ["chat"],
          state: "failed",
          installed: false,
          engine: "omlx",
          quant: "4bit",
          fit: "none",
          downloadable: true,
          recommended: false,
          best_for_host: false,
          exposed: true,
          error: {
            code: "DOWNLOAD_FAILED",
            detail: "Connection reset while fetching weights",
          },
        },
      ],
    };

    const goCatalogDownloading = {
      available: true,
      airgap_blocked: false,
      models: [
        {
          ...goCatalogIdle.models[0],
          state: "downloading",
          download: {
            step: "downloading",
            done_bytes: 2_900_000_000,
            total_bytes: 5_800_000_000,
            bytes_per_second: 84_000_000,
            percent: 50,
          },
        },
        goCatalogIdle.models[1],
      ],
    };

    const goCatalogUnavailableAirgap = {
      available: false,
      airgap_blocked: true,
      unavailable_reason: "TOOL_NOT_INSTALLED",
      models: [],
    };

    let catalogUnavailable = false;
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (method, reqPath) => {
        if (
          method === "GET" &&
          reqPath.startsWith("/v1/unified-gateway/catalog")
        ) {
          return {
            status: 200,
            body: {
              ok: true,
              data: catalogUnavailable
                ? goCatalogUnavailableAirgap
                : goCatalogIdle,
            },
          };
        }
        if (
          method === "POST" &&
          reqPath === "/v1/unified-gateway/models/download"
        ) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                catalog: goCatalogDownloading,
                models: [],
                status: { running: true, port: 23333 },
              },
            },
          };
        }
        if (
          method === "POST" &&
          reqPath === "/v1/unified-gateway/models/cancel-download"
        ) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                catalog: goCatalogIdle,
                models: [],
                status: { running: true, port: 23333 },
              },
            },
          };
        }
        if (
          method === "POST" &&
          reqPath === "/v1/unified-gateway/models/remove"
        ) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                catalog: goCatalogIdle,
                models: [],
                status: { running: true, port: 23333 },
              },
            },
          };
        }
        throw new Error(`unexpected request ${method} ${reqPath}`);
      },
    });

    const snap = await bridge.getCatalog(false);
    expect(snap.available).toBe(true);
    expect(snap.airgapBlocked).toBe(false);
    expect(snap.models).toHaveLength(2);
    expect(snap.models[0]).toMatchObject({
      id: "qwen3.5-9b:4bit",
      fits: true,
      recommended: true,
      state: "absent",
    });
    expect(snap.models[1]).toMatchObject({
      id: "giant-72b:4bit",
      fits: false,
      error: "Connection reset while fetching weights",
    });

    const dlRes = await bridge.downloadModel("qwen3.5-9b:4bit");
    expect(dlRes.ok).toBe(true);
    if (dlRes.ok) {
      expect(dlRes.data.available).toBe(true);
      expect(dlRes.data.models).toHaveLength(2);
      expect(dlRes.data.models[0]).toMatchObject({
        id: "qwen3.5-9b:4bit",
        state: "downloading",
        fits: true,
        downloadPercent: 50,
        downloadedBytes: 2_900_000_000,
        totalBytes: 5_800_000_000,
        speedBps: 84_000_000,
      });
    }

    const cancelRes = await bridge.cancelModelDownload("qwen3.5-9b:4bit");
    expect(cancelRes.ok).toBe(true);
    if (cancelRes.ok) {
      expect(cancelRes.data.available).toBe(true);
      expect(cancelRes.data.models).toHaveLength(2);
      expect(cancelRes.data.models[0]?.state).toBe("absent");
      expect(cancelRes.data.models[0]?.fits).toBe(true);
    }

    const removeRes = await bridge.removeModel("qwen3.5-9b:4bit");
    expect(removeRes.ok).toBe(true);
    if (removeRes.ok) {
      expect(removeRes.data.catalog.available).toBe(true);
      expect(removeRes.data.catalog.models).toHaveLength(2);
    }

    catalogUnavailable = true;
    const unavail = await bridge.getCatalog(true);
    expect(unavail).toEqual({
      available: false,
      airgapBlocked: true,
      reason: "TOOL_NOT_INSTALLED",
      models: [],
    });
  });

  it("discards empty or [object Object]-contaminated catalog error candidates before selecting usable message or code diagnostics (R2 P3-D)", async () => {
    let mode: "models" | "unavailable_fallback" | "http_code_fallback" =
      "models";
    const bridge = new UnifiedGatewayBridge({
      requestDaemon: async (_method, reqPath) => {
        if (reqPath === "/v1/unified-gateway/status") {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                running: false,
                port: 23333,
                last_error: "Error: [object Object]",
                last_error_code: "PORT_IN_USE",
              },
            },
          };
        }
        if (reqPath.startsWith("/v1/unified-gateway/catalog")) {
          if (mode === "http_code_fallback") {
            return {
              status: 503,
              body: {
                ok: false,
                error: {
                  code: "CATALOG_BUSY",
                  message: "Error: [object Object]",
                },
              },
            };
          }
          if (mode === "unavailable_fallback") {
            return {
              status: 200,
              body: {
                ok: true,
                data: {
                  available: false,
                  airgap_blocked: false,
                  unavailable_reason: "Error: [object Object]",
                  reason: "Catalog mirror offline",
                  models: [],
                },
              },
            };
          }
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                available: true,
                airgap_blocked: false,
                models: [
                  {
                    id: "contaminated-detail",
                    name: "Contaminated Detail",
                    installed: false,
                    error: {
                      detail: "Error: [object Object]",
                      message: "Model busy",
                      code: "MODEL_BUSY",
                    },
                  },
                  {
                    id: "contaminated-detail-and-msg",
                    name: "Contaminated Detail and Message",
                    installed: false,
                    error: {
                      detail: "Error: [object Object]",
                      message: "   ",
                      code: "MODEL_BUSY",
                    },
                  },
                  {
                    id: "empty-error-fields",
                    name: "Empty Error Fields",
                    installed: false,
                    error: {
                      detail: "   ",
                      message: "",
                      code: "",
                    },
                  },
                ],
              },
            },
          };
        }
        throw new Error(`unexpected path ${reqPath}`);
      },
    });

    const status = await bridge.getStatus();
    expect(status.lastError).toBe("Error: [object Object]");
    expect(status.lastErrorCode).toBe("PORT_IN_USE");

    const snap = await bridge.getCatalog(false);
    expect(snap.models[0]?.error).toBe("Model busy");
    expect(snap.models[1]?.error).toBe("MODEL_BUSY");
    expect(snap.models[2]?.error).toBeUndefined();

    mode = "unavailable_fallback";
    const unavailableSnap = await bridge.getCatalog(false);
    expect(unavailableSnap.reason).toBe("Catalog mirror offline");

    mode = "http_code_fallback";
    const httpFallbackSnap = await bridge.getCatalog(false);
    expect(httpFallbackSnap.reason).toBe("CATALOG_BUSY");
    bridge.dispose();
  });
});
