import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { LOCAL_MODELS_UX_IPC } from "../shared/local-models-ux-api.js";
import { registerLocalModelsUxIpcHandlers } from "./desktop-ipc-local-models-ux.js";
import { LocalModelsUxBridge } from "./local-models-ux-bridge.js";

describe("LocalModelsUxBridge & IPC registration", () => {
  it("fetches sanitized daemon logs and clamps line counts", async () => {
    const requestDaemon = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        ok: true,
        data: {
          available: true,
          source: "omlx",
          sources: [
            { id: "omlx", label: "oMLX", available: true, size_bytes: 2048 },
            { id: "llama-server", label: "llama-server", available: false },
          ],
          lines: ["2026-12-22 omlx ready"],
          truncated: true,
          updated_at: "2026-12-22T01:00:00Z",
        },
      },
    });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ux-logs-"));
    try {
      const bridge = new LocalModelsUxBridge({
        requestDaemon,
        userDataDir: tmpDir,
      });
      const res = await bridge.getEngineLogs({ source: "omlx", lines: 5000 });
      expect(requestDaemon).toHaveBeenCalledWith(
        "GET",
        "/v1/local-models/logs?source=omlx&lines=1000",
      );
      expect(res.available).toBe(true);
      expect(res.redacted).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.lines).toEqual(["2026-12-22 omlx ready"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to redacted local computer-daemon.log when daemon socket is unavailable", async () => {
    const requestDaemon = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "ux-logs-fallback-"),
    );
    try {
      const logsDir = path.join(tmpDir, "logs");
      await fs.mkdir(logsDir, { recursive: true });
      await fs.writeFile(
        path.join(logsDir, "computer-daemon.log"),
        "daemon boot ok\nAuthorization: Bearer sk-secret-token-1234567890\n",
        "utf8",
      );
      const bridge = new LocalModelsUxBridge({
        requestDaemon,
        userDataDir: tmpDir,
      });
      const res = await bridge.getEngineLogs({ source: "local-daemon" });
      expect(res.available).toBe(true);
      expect(res.source).toBe("local-daemon");
      expect(res.redacted).toBe(true);
      const joined = res.lines.join("\n");
      expect(joined).toContain("daemon boot ok");
      expect(joined).not.toContain("sk-secret-token-1234567890");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("forwards reset-defaults and rejects invalid IPC payloads via Zod", async () => {
    const requestDaemon = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        ok: true,
        data: {
          restored_keys: ["kv_quant"],
          restarted_omlx: true,
          reloaded_model_id: "qwen3-14b:Q4_K_M",
          summary: "Restored 1 key",
        },
      },
    });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ux-reset-"));
    try {
      const bridge = new LocalModelsUxBridge({
        requestDaemon,
        userDataDir: tmpDir,
      });
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      registerLocalModelsUxIpcHandlers(
        (channel, handler) => handlers.set(channel, handler),
        (value) => value,
        bridge,
      );

      const resetHandler = handlers.get(
        LOCAL_MODELS_UX_IPC.localModelsUxResetDefaults,
      );
      expect(resetHandler).toBeDefined();
      const result = await resetHandler!({ modelId: "qwen3-14b:Q4_K_M" });
      expect(result).toEqual({
        ok: true,
        data: {
          restoredKeys: ["kv_quant"],
          restartedOmlx: true,
          reloadedModelId: "qwen3-14b:Q4_K_M",
          summary: "Restored 1 key",
        },
      });

      const logsHandler = handlers.get(
        LOCAL_MODELS_UX_IPC.localModelsUxGetEngineLogs,
      );
      expect(() => logsHandler!({ source: "../../etc/passwd" })).toThrow();
      expect(() => resetHandler!({ modelId: "bad\nmodel" })).toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
