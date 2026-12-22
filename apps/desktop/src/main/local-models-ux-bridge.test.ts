import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { LOCAL_MODELS_UX_IPC } from "../shared/local-models-ux-api.js";
import { registerLocalModelsUxIpcHandlers } from "./desktop-ipc-local-models-ux.js";
import {
  LocalModelsUxBridge,
  RESET_DEFAULTS_CONTROL_TIMEOUT_MS,
} from "./local-models-ux-bridge.js";

describe("LocalModelsUxBridge & IPC registration", () => {
  it("fetches sanitized daemon logs, normalizes canonical labels, and clamps line counts", async () => {
    const requestDaemon = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        ok: true,
        data: {
          available: true,
          source: "omlx",
          sources: [
            {
              id: "omlx",
              label: "wrong-label",
              available: true,
              size_bytes: 2048,
            },
            { id: "llama-server", label: "wrong-llama", available: false },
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
      expect(res.sources.map((s) => [s.id, s.label])).toEqual([
        ["omlx", "oMLX"],
        ["llama-server", "llama-server"],
        ["polystrata", "PolyStrata"],
        ["local-daemon", "Local Daemon"],
      ]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("never mislabels computer-daemon.log as omlx when daemon socket is unavailable", async () => {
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

      // Explicitly asking for omlx must NOT return daemon log lines under omlx.
      const omlxRes = await bridge.getEngineLogs({ source: "omlx" });
      expect(omlxRes.source).toBe("omlx");
      expect(omlxRes.available).toBe(false);
      expect(omlxRes.lines).toEqual([]);
      expect(omlxRes.error).toBe("daemon_unavailable");
      expect(
        omlxRes.sources.find((s) => s.id === "local-daemon")?.available,
      ).toBe(true);

      // Explicitly asking for local-daemon returns redacted computer-daemon.log.
      const daemonRes = await bridge.getEngineLogs({ source: "local-daemon" });
      expect(daemonRes.available).toBe(true);
      expect(daemonRes.source).toBe("local-daemon");
      expect(daemonRes.redacted).toBe(true);
      const joined = daemonRes.lines.join("\n");
      expect(joined).toContain("daemon boot ok");
      expect(joined).not.toContain("sk-secret-token-1234567890");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("forwards reset-defaults with >=45s timeout, maps noop, and rejects invalid IPC payloads via Zod", async () => {
    const requestDaemon = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: {
          ok: true,
          data: {
            restored_keys: ["kv_quant"],
            restarted_omlx: true,
            reloaded_model_id: "qwen3-14b:Q4_K_M",
            noop: false,
            summary: "Restored 1 key",
          },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          ok: true,
          data: {
            restored_keys: [],
            restarted_omlx: false,
            noop: true,
            summary: "Already at default parameters; no reset needed.",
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
      expect(RESET_DEFAULTS_CONTROL_TIMEOUT_MS).toBeGreaterThanOrEqual(45_000);
      expect(requestDaemon).toHaveBeenCalledWith(
        "POST",
        "/v1/local-models/reset-defaults",
        { model_id: "qwen3-14b:Q4_K_M" },
        { timeoutMs: RESET_DEFAULTS_CONTROL_TIMEOUT_MS },
      );
      expect(result).toEqual({
        ok: true,
        data: {
          restoredKeys: ["kv_quant"],
          restartedOmlx: true,
          reloadedModelId: "qwen3-14b:Q4_K_M",
          noop: false,
          summary: "Restored 1 key",
        },
      });

      const noopResult = await resetHandler!({});
      expect(noopResult).toEqual({
        ok: true,
        data: {
          restoredKeys: [],
          restartedOmlx: false,
          noop: true,
          summary: "Already at default parameters; no reset needed.",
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
