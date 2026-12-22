import { describe, expect, it, vi } from "vitest";

import { LOCAL_MODELS_UX_IPC } from "../shared/local-models-ux-api.js";
import { registerModelStorageIpcHandlers } from "./desktop-ipc-model-storage-lingerx.js";
import { LocalModelsUxBridge } from "./local-models-ux-bridge.js";

function bridgeWith(
  response: { status: number; body: unknown },
  pickDirectory?: () => Promise<string | undefined>,
) {
  const requestDaemon = vi.fn().mockResolvedValue(response);
  const bridge = new LocalModelsUxBridge({
    requestDaemon: requestDaemon as never,
    userDataDir: "/tmp",
    ...(pickDirectory ? { pickDirectory } : {}),
  });
  return { bridge, requestDaemon };
}

describe("model storage bridge (trash + relocate)", () => {
  it("maps storage snapshot incl. relocation progress", async () => {
    const { bridge } = bridgeWith({
      status: 200,
      body: {
        ok: true,
        data: {
          models_dir: "/home/me/models",
          base_dir: "/home/me/base",
          total_bytes: 5_000_000,
          free_bytes: 9_000_000,
          busy: false,
          relocation: {
            phase: "copying",
            source_dir: "/home/me/models",
            target_dir: "/Volumes/Data/models",
            files_total: 10,
            files_copied: 4,
            bytes_total: 1000,
            bytes_copied: 400,
            current_file: "a/model.gguf",
            speed_bps: 1234,
            same_filesystem: false,
          },
        },
      },
    });
    const res = await bridge.getModelStorage();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.modelsDir).toBe("/home/me/models");
      expect(res.data.relocation).toMatchObject({
        phase: "copying",
        filesCopied: 4,
        bytesCopied: 400,
        sameFilesystem: false,
      });
    }
  });

  it("forwards trash-delete with the explicit permanent flag and maps daemon refusals", async () => {
    const { bridge, requestDaemon } = bridgeWith({
      status: 409,
      body: {
        ok: false,
        error: { code: "TRASH_UNAVAILABLE", message: "Trash unavailable" },
      },
    });
    const res = await bridge.trashDeleteModel({
      modelId: "qwen3-4b:Q4_K_M",
      permanent: false,
    });
    expect(requestDaemon).toHaveBeenCalledWith(
      "POST",
      "/v1/local-models/trash-delete",
      { model_id: "qwen3-4b:Q4_K_M", permanent: false },
      { timeoutMs: 210_000 },
    );
    expect(res).toMatchObject({ ok: false, code: "TRASH_UNAVAILABLE" });
  });

  it("passes through DELETE_OUTCOME_UNCONFIRMED with a deadline-aligned timeout", async () => {
    const { bridge, requestDaemon } = bridgeWith({
      status: 504,
      body: {
        ok: false,
        error: {
          code: "DELETE_OUTCOME_UNCONFIRMED",
          message: "permanent delete outcome is unconfirmed",
        },
      },
    });
    const res = await bridge.trashDeleteModel({
      modelId: "qwen3-4b:Q4_K_M",
      permanent: true,
    });
    expect(requestDaemon).toHaveBeenCalledWith(
      "POST",
      "/v1/local-models/trash-delete",
      { model_id: "qwen3-4b:Q4_K_M", permanent: true },
      { timeoutMs: 210_000 },
    );
    expect(res).toMatchObject({
      ok: false,
      code: "DELETE_OUTCOME_UNCONFIRMED",
    });
  });

  it("maps indeterminate trash-delete transport timeouts to DELETE_OUTCOME_UNCONFIRMED", async () => {
    const timeoutError = Object.assign(new Error("control request timed out"), {
      kind: "timeout",
    });
    const requestDaemon = vi.fn().mockRejectedValue(timeoutError);
    const bridge = new LocalModelsUxBridge({
      requestDaemon: requestDaemon as never,
      userDataDir: "/tmp",
    });
    const res = await bridge.trashDeleteModel({
      modelId: "qwen3-4b:Q4_K_M",
      permanent: true,
    });
    expect(res).toMatchObject({
      ok: false,
      code: "DELETE_OUTCOME_UNCONFIRMED",
    });
    // Non-delete calls keep the generic unavailable mapping.
    const storageRes = await bridge.getModelStorage();
    expect(storageRes).toMatchObject({ ok: false, code: "DAEMON_UNAVAILABLE" });
  });

  it("forwards relocate + cancel and returns the native picker path", async () => {
    const { bridge, requestDaemon } = bridgeWith(
      {
        status: 200,
        body: {
          ok: true,
          data: {
            accepted: true,
            relocation: { phase: "switching", same_filesystem: true },
          },
        },
      },
      async () => "/Volumes/Data",
    );
    const res = await bridge.relocateModels({ targetDir: "/Volumes/Data" });
    expect(requestDaemon).toHaveBeenCalledWith(
      "POST",
      "/v1/local-models/storage/relocate",
      { target_dir: "/Volumes/Data" },
      { timeoutMs: 120_000 },
    );
    expect(res.ok && res.data.relocation.phase).toBe("switching");
    await expect(bridge.pickModelsDir()).resolves.toEqual({
      path: "/Volumes/Data",
    });
  });

  it("registers IPC handlers with Zod validation", async () => {
    const { bridge } = bridgeWith({
      status: 200,
      body: { ok: true, data: { models_dir: "/m", relocation: {} } },
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerModelStorageIpcHandlers(
      (channel, handler) => {
        handlers.set(channel, handler);
      },
      (value) => value,
      bridge,
    );
    const trash = handlers.get(
      LOCAL_MODELS_UX_IPC.localModelsUxTrashDeleteModel,
    );
    expect(trash).toBeDefined();
    expect(() => trash?.({ modelId: "x", permanent: "yes" })).toThrow();
    expect(() =>
      trash?.({ modelId: "x", permanent: true, extra: 1 }),
    ).toThrow();
    await expect(
      trash?.({ modelId: "x", permanent: true }),
    ).resolves.toMatchObject({
      ok: true,
    });
    const pick = handlers.get(LOCAL_MODELS_UX_IPC.localModelsUxPickModelsDir);
    await expect(pick?.(undefined)).resolves.toEqual({ path: null });
  });
});
