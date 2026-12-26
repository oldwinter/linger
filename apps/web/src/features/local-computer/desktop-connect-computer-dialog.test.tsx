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
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { DesktopConnectComputerDialog } from "./desktop-connect-computer-dialog";
import type {
  DesktopTailscaleMeshBridge,
  DesktopTailscaleMeshState,
} from "./desktop-tailscale-mesh";

afterEach(cleanup);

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

function makeBridge(
  initial: DesktopTailscaleMeshState = makeMeshState(),
): DesktopTailscaleMeshBridge {
  return {
    getState: vi.fn(async () => initial),
    onState: vi.fn(() => () => {}),
    run: vi.fn(async () => initial),
  };
}

describe("DesktopConnectComputerDialog", () => {
  it("supports arrow, Home, and End keyboard navigation with roving tabIndex on its section tablist", async () => {
    const bridge = makeBridge();
    render(
      <DesktopConnectComputerDialog
        bridge={bridge}
        connected={false}
        onClose={vi.fn()}
        tenantId="tenant-northstar"
      />,
    );

    const addTab = await screen.findByRole("tab", {
      name: "Add a device here",
    });
    const joinTab = screen.getByRole("tab", { name: /Join another Hub/i });

    await waitFor(() => {
      expect(addTab).toHaveAttribute("aria-selected", "true");
    });
    expect(addTab).toHaveAttribute("tabindex", "0");
    expect(joinTab).toHaveAttribute("aria-selected", "false");
    expect(joinTab).toHaveAttribute("tabindex", "-1");

    addTab.focus();
    fireEvent.keyDown(addTab, { key: "ArrowRight" });
    expect(joinTab).toHaveAttribute("aria-selected", "true");
    expect(joinTab).toHaveAttribute("tabindex", "0");
    expect(addTab).toHaveAttribute("tabindex", "-1");
    expect(joinTab).toHaveFocus();

    fireEvent.keyDown(joinTab, { key: "ArrowRight" });
    expect(addTab).toHaveAttribute("aria-selected", "true");
    expect(addTab).toHaveAttribute("tabindex", "0");
    expect(addTab).toHaveFocus();

    fireEvent.keyDown(addTab, { key: "ArrowLeft" });
    expect(joinTab).toHaveAttribute("aria-selected", "true");
    expect(joinTab).toHaveFocus();

    fireEvent.keyDown(joinTab, { key: "Home" });
    expect(addTab).toHaveAttribute("aria-selected", "true");
    expect(addTab).toHaveFocus();

    fireEvent.keyDown(addTab, { key: "End" });
    expect(joinTab).toHaveAttribute("aria-selected", "true");
    expect(joinTab).toHaveFocus();
  });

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
    expect(await screen.findByText("dialog bridge rejected")).toBeTruthy();
    await waitFor(() => {
      expect(inviteButton).toBeEnabled();
    });

    fireEvent.click(inviteButton);
    expect(await screen.findByText("sync dialog failure")).toBeTruthy();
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
});
