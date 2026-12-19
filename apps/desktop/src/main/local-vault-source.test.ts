import { describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/api.js";
import {
  registerLocalVaultsIpcHandlers,
  type DesktopLocalVaultsIpcHost,
} from "./desktop-ipc-local-vaults.js";
import {
  LocalVaultsBridge,
  type DaemonControlRequester,
} from "./local-vaults.js";

const request = {
  tenantId: "tenant",
  actorId: "owner",
  vaultId: "lvlt_12345678",
  relativePath: "Notes/Plan.md",
};
const mount = {
  tenant_id: request.tenantId,
  owner_actor_id: request.actorId,
  vault_id: request.vaultId,
  status: "ready",
};
const response = {
  vault_id: request.vaultId,
  rel_path: request.relativePath,
  content: "Quoted text",
  truncated: false,
  frontmatter: { private: "omitted" },
};
const ready = { status: 200, body: mount };

function setup() {
  const daemon = vi.fn<DaemonControlRequester>();
  const bridge = new LocalVaultsBridge({
    requestDaemon: daemon,
    pickDirectory: async () => undefined,
    openObsidianUri: async () => undefined,
    showItemInFolder: vi.fn(),
    resolveDaemonExecutable: () => "",
    resolveTenantId: () => request.tenantId,
    resolveOwnerActorId: () => request.actorId,
  });
  return { bridge, daemon };
}

describe("read-only citation IPC", () => {
  it("accepts only the strict main-frame request and strips note metadata", async () => {
    const { bridge, daemon } = setup();
    const channels = new Map<string, (...args: unknown[]) => unknown>();
    registerLocalVaultsIpcHandlers(
      (name, handler) => channels.set(name, handler),
      () => true,
      (value) => value,
      {
        localVaults: bridge,
        setDeepLinkDeliverer: vi.fn(),
      } as unknown as DesktopLocalVaultsIpcHost,
    );
    const read = channels.get(IPC.localVaultsReadSource)!;
    expect(() => read({ ...request, path: "raw" })).toThrow();
    expect(() => read({ ...request, vaultId: "alias" })).toThrow();
    expect(daemon).not.toHaveBeenCalled();
    daemon
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce({ status: 200, body: response })
      .mockResolvedValueOnce(ready);
    await expect(read(request)).resolves.toEqual({
      status: "ok",
      content: response.content,
    });
    const status = ["GET", "/vaults/status?vault=" + request.vaultId];
    expect(daemon.mock.calls).toEqual([
      status,
      [
        "POST",
        "/vaults/read",
        {
          vault: request.vaultId,
          path: request.relativePath,
          max_chars: 16000,
        },
      ],
      status,
    ]);
  });

  it("refuses traversal, arbitrary files and other enrolled identities before reading", async () => {
    const { bridge, daemon } = setup();
    for (const relativePath of [
      "../Plan.md",
      "/Plan.md",
      ".env.md",
      "C:\\a.md",
      "file.txt",
      "Notes/.hidden/file.md",
    ]) {
      expect(await bridge.readSource({ ...request, relativePath })).toEqual({
        status: "denied",
      });
    }
    expect(await bridge.readSource({ ...request, actorId: "other" })).toEqual({
      status: "denied",
    });
    expect(await bridge.readSource({ ...request, tenantId: "other" })).toEqual({
      status: "denied",
    });
    expect(daemon).not.toHaveBeenCalled();
  });

  it("rejects host-global and foreign mounts and revocation during a read", async () => {
    const { bridge, daemon } = setup();
    for (const owner_actor_id of [undefined, "other"]) {
      daemon.mockResolvedValueOnce({
        status: 200,
        body: { ...mount, owner_actor_id },
      });
      expect(await bridge.readSource(request)).toEqual({ status: "denied" });
    }
    expect(daemon).toHaveBeenCalledTimes(2);
    daemon
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce({ status: 200, body: response })
      .mockResolvedValueOnce({ status: 404, body: {} });
    expect(await bridge.readSource(request)).toEqual({ status: "denied" });
  });

  it.each([
    [
      { status: 404, body: { error: { code: "VAULT_FILE_NOT_FOUND" } } },
      "missing",
    ],
    [
      { status: 403, body: { error: { code: "VAULT_SYMLINK_ESCAPE" } } },
      "unavailable",
    ],
    [{ status: 200, body: { ...response, truncated: true } }, "tooLarge"],
    [{ status: 200, body: { ...response, rel_path: "Other.md" } }, "denied"],
  ] as const)(
    "discards unsafe or incomplete response %#",
    async (result, status) => {
      const { bridge, daemon } = setup();
      daemon
        .mockResolvedValueOnce(ready)
        .mockResolvedValueOnce(result)
        .mockResolvedValueOnce(ready);
      expect(await bridge.readSource(request)).toEqual({ status });
    },
  );
});
