// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { DesktopConnectComputerDialog } from "./desktop-connect-computer-dialog";
import type {
  DesktopTailscaleMeshBridge,
  DesktopTailscaleMeshState,
} from "./desktop-tailscale-mesh";

afterEach(async () => {
  cleanup();
  await setLanguage("en");
});

function makeMeshState(
  overrides: Partial<DesktopTailscaleMeshState> = {},
): DesktopTailscaleMeshState {
  return {
    mode: "local_hub",
    hubRunning: false,
    hubUrls: ["http://192.168.1.10:48220"],
    hubEndpoints: [{ url: "http://192.168.1.10:48220", kind: "lan" }],
    lanAddresses: ["192.168.1.10"],
    currentServerUrl: "http://127.0.0.1:3000",
    hostName: "Mac Mini",
    hasLocalInstance: true,
    tailscale: {
      cliAvailable: false,
      running: false,
      selfIp: "",
      dnsName: "",
      addresses: [],
      peers: [],
    },
    config: { enabled: false, port: 48220, allowLan: true },
    activeConnections: 0,
    ...overrides,
  };
}

describe("DesktopConnectComputerDialog", () => {
  it("blocks same-tick double-clicks on invite.create and releases the lock after success, rejection, and synchronous throw", async () => {
    let resolveFirst!: (state: DesktopTailscaleMeshState) => void;
    let rejectSecond!: (error: Error) => void;
    let callCount = 0;

    const baseState = makeMeshState({
      hubRunning: true,
      config: { enabled: true, port: 48220, allowLan: true },
    });

    const run = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<DesktopTailscaleMeshState>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (callCount === 2) {
        return new Promise<DesktopTailscaleMeshState>((_resolve, reject) => {
          rejectSecond = reject;
        });
      }
      if (callCount === 3) {
        throw new Error("sync dialog failure");
      }
      return Promise.resolve({
        ...baseState,
        invite: {
          inviteToken: `linger-mesh-v1.dialog-${callCount}`,
          hubUrl: "http://192.168.1.10:48220",
          expiresAt: Date.now() + 300_000,
        },
      });
    });

    const bridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => baseState),
      onState: vi.fn(() => () => {}),
      run,
    };

    const runtime = createTestTeamHubRuntime();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <DesktopConnectComputerDialog
          bridge={bridge}
          connected={false}
          onClose={vi.fn()}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    const inviteButton = await screen.findByRole("button", {
      name: "Generate Join Invite",
    });

    act(() => {
      inviteButton.click();
      inviteButton.click();
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({
      op: "invite.create",
      hubUrl: "http://192.168.1.10:48220",
    });

    resolveFirst({
      ...baseState,
      invite: {
        inviteToken: "linger-mesh-v1.dialog-1",
        hubUrl: "http://192.168.1.10:48220",
        expiresAt: Date.now() + 300_000,
      },
    });
    expect(await screen.findByText("linger-mesh-v1.dialog-1")).toBeTruthy();
    await waitFor(() => {
      expect(inviteButton).toBeEnabled();
    });

    act(() => {
      inviteButton.click();
      inviteButton.click();
    });
    expect(run).toHaveBeenCalledTimes(2);
    rejectSecond(new Error("dialog bridge rejected"));
    const secondAlert = await screen.findByRole("alert");
    expect(secondAlert).toHaveTextContent(
      "Multi-device network action failed.",
    );
    expect(secondAlert.textContent).not.toContain("dialog bridge rejected");
    await waitFor(() => {
      expect(inviteButton).toBeEnabled();
    });

    fireEvent.click(inviteButton);
    const thirdAlert = await screen.findByRole("alert");
    expect(thirdAlert).toHaveTextContent("Multi-device network action failed.");
    expect(thirdAlert.textContent).not.toContain("sync dialog failure");
    await waitFor(() => {
      expect(inviteButton).toBeEnabled();
    });

    fireEvent.click(inviteButton);
    expect(await screen.findByText("linger-mesh-v1.dialog-4")).toBeTruthy();
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("blocks same-tick double-clicks on Add another device and remains usable after dialog close and reopen", async () => {
    const baseState = makeMeshState({
      hubRunning: true,
      config: { enabled: true, port: 48220, allowLan: true },
    });
    const onResetConnected = vi.fn();
    let callCount = 0;

    const run = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<DesktopTailscaleMeshState>(() => {});
      }
      return Promise.resolve({
        ...baseState,
        invite: {
          inviteToken: "linger-mesh-v1.reopened",
          hubUrl: "http://192.168.1.10:48220",
          expiresAt: Date.now() + 300_000,
        },
      });
    });

    const bridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => baseState),
      onState: vi.fn(() => () => {}),
      run,
    };

    const runtime = createTestTeamHubRuntime();
    const { unmount } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <DesktopConnectComputerDialog
          bridge={bridge}
          connected
          onClose={vi.fn()}
          onResetConnected={onResetConnected}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    const addAnotherButton = await screen.findByRole("button", {
      name: "Add another device",
    });
    act(() => {
      addAnotherButton.click();
      addAnotherButton.click();
    });
    expect(onResetConnected).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);

    // Close and reopen while the first call is still pending.
    unmount();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <DesktopConnectComputerDialog
          bridge={bridge}
          connected={false}
          onClose={vi.fn()}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    const reopenedInviteButton = await screen.findByRole("button", {
      name: "Generate Join Invite",
    });
    fireEvent.click(reopenedInviteButton);
    expect(await screen.findByText("linger-mesh-v1.reopened")).toBeTruthy();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("redacts raw Electron IPC paths, loopback URLs, and Bearer tokens in en and zh-CN (#3664 P1-4)", async () => {
    const rawLeakyMessage =
      "Error invoking remote method 'desktop.tailscale-mesh.run': open /Users/demo/.lingerx/mesh.key http://127.0.0.1:48220/?token=Bearer%20sk-demo-secret123";
    const baseState = makeMeshState({
      hubRunning: true,
      hubError: rawLeakyMessage,
      config: { enabled: true, port: 48220, allowLan: true },
    });
    const bridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => baseState),
      onState: vi.fn(() => () => {}),
      run: vi.fn(async () => {
        throw Object.assign(new Error(rawLeakyMessage), {
          code: "constructor",
        });
      }),
    };

    const runtime = createTestTeamHubRuntime();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <DesktopConnectComputerDialog
          bridge={bridge}
          connected={false}
          onClose={vi.fn()}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    const inviteButton = await screen.findByRole("button", {
      name: "Generate Join Invite",
    });
    fireEvent.click(inviteButton);

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.length).toBeGreaterThanOrEqual(2);
      for (const alert of alerts) {
        expect(alert).toHaveTextContent("Multi-device network action failed.");
        expect(alert.textContent).not.toMatch(
          /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123|Error invoking remote method/,
        );
      }
    });

    await act(async () => {
      await setLanguage("zh-CN");
    });
    for (const alert of screen.getAllByRole("alert")) {
      expect(alert).toHaveTextContent(zhCN.tailscaleMesh.actionFailed);
      expect(alert.textContent).not.toMatch(
        /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123|Error invoking remote method/,
      );
    }
  });

  it("handles synchronous getState/onState throws and non-function unsubscribes on modal close (#3689 P1-4)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rawLeakyMessage =
      "Error invoking remote method 'desktop.tailscale-mesh.getState': open /Users/demo/.lingerx/mesh.key http://127.0.0.1:48220/?token=Bearer%20sk-demo-secret123";
    const runtime = createTestTeamHubRuntime();

    for (const offReturn of [
      undefined,
      {},
      () => {
        throw new Error("unsubscribe boom");
      },
    ]) {
      let attempt = 0;
      const bridge: DesktopTailscaleMeshBridge = {
        getState: vi.fn(() => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error(rawLeakyMessage);
          }
          return Promise.resolve(makeMeshState());
        }),
        onState: vi.fn(() => offReturn as () => void),
        run: vi.fn(async () => makeMeshState()),
      };

      const { unmount } = render(
        <TeamHubRuntimeProvider runtime={runtime}>
          <DesktopConnectComputerDialog
            bridge={bridge}
            connected={false}
            onClose={vi.fn()}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>,
      );

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "Could not load multi-device network status.",
      );
      expect(alert.textContent).not.toMatch(
        /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123/,
      );

      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
      expect(() => unmount()).not.toThrow();
    }

    const throwingOnStateBridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => makeMeshState()),
      onState: vi.fn(() => {
        throw new Error("sync onState boom");
      }),
      run: vi.fn(async () => makeMeshState()),
    };
    const { unmount } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <DesktopConnectComputerDialog
          bridge={throwingOnStateBridge}
          connected={false}
          onClose={vi.fn()}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );
    expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
    expect(() => unmount()).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("ignores stale initial getState() and stale run() resolutions after live onState() without wiping invite or flipping tab in en and zh-CN (#3748 P1-A)", async () => {
    let resolveInitialGetState!: (state: DesktopTailscaleMeshState) => void;
    let resolveRun!: (state: DesktopTailscaleMeshState) => void;
    const listeners = new Set<(state: DesktopTailscaleMeshState) => void>();

    const staleRemoteOff = makeMeshState({
      mode: "remote_spoke",
      hubRunning: false,
      config: { enabled: false, port: 48220, allowLan: true },
      invite: undefined,
    });
    const liveHubInvite = makeMeshState({
      mode: "local_hub",
      hubRunning: true,
      config: { enabled: true, port: 48220, allowLan: true },
      invite: {
        inviteToken: "linger-mesh-v1.dialogLive3748",
        hubUrl: "http://192.168.1.10:48220",
        expiresAt: Date.now() + 300_000,
      },
    });
    const newerHubInvite = makeMeshState({
      mode: "local_hub",
      hubRunning: true,
      config: { enabled: true, port: 48220, allowLan: true },
      invite: {
        inviteToken: "linger-mesh-v1.dialogNewer3748",
        hubUrl: "http://192.168.1.10:48220",
        expiresAt: Date.now() + 300_000,
      },
    });

    const bridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(
        () =>
          new Promise<DesktopTailscaleMeshState>((resolve) => {
            resolveInitialGetState = resolve;
          }),
      ),
      onState: vi.fn((cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      }),
      run: vi.fn(
        () =>
          new Promise<DesktopTailscaleMeshState>((resolve) => {
            resolveRun = resolve;
          }),
      ),
    };

    const runtime = createTestTeamHubRuntime();
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <DesktopConnectComputerDialog
          bridge={bridge}
          connected={false}
          onClose={vi.fn()}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    act(() => {
      for (const listener of listeners) listener(liveHubInvite);
    });
    expect(
      await screen.findByText("linger-mesh-v1.dialogLive3748"),
    ).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Add a device here" }),
    ).toHaveAttribute("aria-selected", "true");

    // Stale initial getState with remote_spoke + Hub Off resolves late -> discarded, tab stays "add", invite preserved.
    await act(async () => {
      resolveInitialGetState(staleRemoteOff);
      await Promise.resolve();
    });
    expect(screen.getByText("linger-mesh-v1.dialogLive3748")).toBeTruthy();
    expect(screen.getByText("Hub Live")).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Add a device here" }),
    ).toHaveAttribute("aria-selected", "true");

    // Stale run() resolving after a newer onState push does not clobber newer invite.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    act(() => {
      for (const listener of listeners) listener(newerHubInvite);
    });
    expect(
      await screen.findByText("linger-mesh-v1.dialogNewer3748"),
    ).toBeTruthy();
    await act(async () => {
      resolveRun(staleRemoteOff);
      await Promise.resolve();
    });
    expect(screen.getByText("linger-mesh-v1.dialogNewer3748")).toBeTruthy();

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByText("linger-mesh-v1.dialogNewer3748")).toBeTruthy();
    expect(screen.getByText(zhCN.tailscaleMesh.statusHubActive)).toBeTruthy();
  });
});
