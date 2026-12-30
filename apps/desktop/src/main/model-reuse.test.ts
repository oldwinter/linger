import { describe, expect, it, vi } from "vitest";

import { createLocalModelsUxPreloadApi } from "../shared/local-models-ux-api.js";
import { registerModelStorageIpcHandlers } from "./desktop-ipc-model-storage-lingerx.js";
import { LocalModelsUxBridge } from "./local-models-ux-bridge.js";

function setup(path?: string) {
  const requestDaemon = vi.fn().mockResolvedValue({
    status: 200,
    body: {
      ok: true,
      data: { directories: [], models: [], duplicates: 0, path: "private" },
    },
  });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerModelStorageIpcHandlers(
    (key, fn) => handlers.set(key, fn),
    (v) => v,
    new LocalModelsUxBridge({
      requestDaemon,
      userDataDir: "/tmp",
      pickDirectory: async () => path,
    }),
  );
  const api = createLocalModelsUxPreloadApi({
    invoke: async (key, ...args) => handlers.get(key)?.(...args),
    on: vi.fn(),
    off: vi.fn(),
  });
  return { api, requestDaemon };
}

describe("read-only local models IPC", () => {
  it("takes the path only from a native selection and filters daemon-only fields", async () => {
    const { api, requestDaemon } = setup("/Models/Shared");
    await expect(
      api.reuseModels({ action: "add", path: "/unapproved" } as never),
    ).rejects.toThrow();
    expect(requestDaemon).not.toHaveBeenCalled();
    await expect(api.reuseModels({ action: "add" })).resolves.toEqual({
      ok: true,
      data: { directories: [], models: [], duplicates: 0 },
    });
    expect(requestDaemon).toHaveBeenCalledWith(
      "POST",
      "/v1/local-models/storage/reuse",
      { action: "add", path: "/Models/Shared" },
      { timeoutMs: 25000 },
    );
  });
  it("does not register a cancelled selection or forward an image", async () => {
    const { api, requestDaemon } = setup();
    await expect(api.reuseModels({ action: "add" })).resolves.toMatchObject({
      ok: false,
      code: "PICK_CANCELLED",
    });
    await expect(
      api.reuseModels({
        action: "confirm",
        token: "a".repeat(24),
        image: "private",
      } as never),
    ).rejects.toThrow();
    expect(requestDaemon).not.toHaveBeenCalled();
    await api.reuseModels({ action: "cancel", token: "a".repeat(24) });
    expect(requestDaemon).toHaveBeenCalledTimes(1);
  });
});
