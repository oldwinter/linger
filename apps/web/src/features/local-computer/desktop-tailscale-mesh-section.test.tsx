// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopTailscaleMeshBridge,
  DesktopTailscaleMeshCommand,
  DesktopTailscaleMeshState,
} from "./desktop-tailscale-mesh";
import { DesktopTailscaleMeshSection } from "./desktop-tailscale-mesh-section";

function makeState(
  overrides: Partial<DesktopTailscaleMeshState> = {},
): DesktopTailscaleMeshState {
  return {
    mode: "local_hub",
    hubRunning: false,
    hubUrls: [
      "http://mac-mini.tail1234.ts.net:48220",
      "http://100.64.10.1:48220",
      "http://192.168.1.10:48220",
    ],
    hubEndpoints: [
      { url: "http://mac-mini.tail1234.ts.net:48220", kind: "tailscale" },
      { url: "http://100.64.10.1:48220", kind: "tailscale" },
      { url: "http://192.168.1.10:48220", kind: "lan" },
    ],
    lanAddresses: ["192.168.1.10"],
    currentServerUrl: "http://127.0.0.1:3000",
    hostName: "Mac Mini",
    hasLocalInstance: true,
    tailscale: {
      cliAvailable: true,
      running: true,
      selfIp: "100.64.10.1",
      dnsName: "mac-mini.tail1234.ts.net",
      addresses: ["100.64.10.1"],
      peers: [
        {
          id: "peer-1",
          hostName: "macbook-pro",
          dnsName: "macbook-pro.tail1234.ts.net",
          ip: "100.64.10.2",
          os: "macOS",
          online: true,
          self: false,
        },
      ],
    },
    config: { enabled: false, port: 48220, allowLan: true },
    activeConnections: 0,
    ...overrides,
  };
}

function makeBridge(initial: DesktopTailscaleMeshState) {
  let current = initial;
  const listeners = new Set<(state: DesktopTailscaleMeshState) => void>();
  const run = vi.fn(async (command: DesktopTailscaleMeshCommand) => {
    if (command.op === "config.update") {
      const nextAllowLan =
        command.patch.allowLan ?? current.config.allowLan ?? false;
      const nextEndpoints = (current.hubEndpoints ?? []).filter(
        (endpoint) => nextAllowLan || endpoint.kind !== "lan",
      );
      current = {
        ...current,
        hubRunning: command.patch.enabled ?? current.hubRunning,
        hubEndpoints: nextEndpoints,
        hubUrls: nextEndpoints.map((endpoint) => endpoint.url),
        config: {
          ...current.config,
          enabled: command.patch.enabled ?? current.config.enabled,
          port: command.patch.port ?? current.config.port,
          allowLan: nextAllowLan,
        },
      };
    } else if (command.op === "invite.create") {
      current = {
        ...current,
        invite: {
          inviteToken: "linger-mesh-v1.demoToken123",
          hubUrl:
            command.hubUrl ?? current.hubUrls[0] ?? "http://100.64.10.1:48220",
          expiresAt: Date.now() + 300_000,
        },
      };
    } else if (command.op === "invite.revoke") {
      current = { ...current, invite: undefined };
    } else if (command.op === "hub.join") {
      current = {
        ...current,
        mode: "remote_spoke",
        hubRunning: false,
        currentServerUrl: "http://macbook-pro.tail1234.ts.net:48220",
      };
    } else if (command.op === "hub.leaveToLocal") {
      current = {
        ...current,
        mode: "local_hub",
        currentServerUrl: "http://127.0.0.1:3000",
      };
    }
    for (const listener of listeners) listener(current);
    return current;
  });

  const bridge: DesktopTailscaleMeshBridge = {
    getState: vi.fn(async () => current),
    onState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    run,
  };
  return { bridge, run };
}

describe("DesktopTailscaleMeshSection", () => {
  afterEach(() => {
    cleanup();
  });

  it("enables Hub mode, supports LAN endpoint selection & allowLan toggle, creates/revokes an invite, and joins a peer", async () => {
    const { bridge, run } = makeBridge(makeState());
    render(<DesktopTailscaleMeshSection bridge={bridge} />);

    expect(await screen.findByText("Multi-Device Network")).toBeTruthy();
    expect(screen.getByText("LAN 192.168.1.10")).toBeTruthy();
    expect(screen.getByText("Tailscale Online")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Enable Multi-Device Hub" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "config.update",
        patch: { enabled: true },
      });
    });

    expect(
      await screen.findByText("http://mac-mini.tail1234.ts.net:48220"),
    ).toBeTruthy();
    expect(screen.getByText("http://192.168.1.10:48220")).toBeTruthy();

    // Select the LAN endpoint and generate an invite targeting that LAN address.
    const lanRadio = screen.getByLabelText(/http:\/\/192\.168\.1\.10:48220/);
    fireEvent.click(lanRadio);
    fireEvent.click(
      screen.getByRole("button", { name: "Generate Join Invite" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "invite.create",
        hubUrl: "http://192.168.1.10:48220",
      });
    });
    expect(await screen.findByText("linger-mesh-v1.demoToken123")).toBeTruthy();
    expect(
      screen.getByText("Target address: http://192.168.1.10:48220"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Revoke Invite" }));
    await waitFor(() => {
      expect(screen.queryByText("linger-mesh-v1.demoToken123")).toBeNull();
    });

    // Toggling off Allow LAN updates config.
    const allowLanCheckbox = screen.getByRole("checkbox", {
      name: /Allow local network \(LAN\) devices/,
    });
    fireEvent.click(allowLanCheckbox);
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "config.update",
        patch: { allowLan: false },
      });
    });

    // Click discovered peer button to prefill the Join input, then join.
    fireEvent.click(screen.getByRole("button", { name: "Use macbook-pro" }));
    fireEvent.click(screen.getByRole("button", { name: "Join Hub" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "hub.join",
        target: "http://macbook-pro.tail1234.ts.net:48220",
      });
    });

    // Now in remote spoke mode, user can switch back to local server.
    expect(await screen.findByText("Connected to Remote Hub")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Switch Back to Local Server" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({ op: "hub.leaveToLocal" });
    });
  });

  it("works in pure LAN mode without Tailscale installed", async () => {
    const { bridge, run } = makeBridge(
      makeState({
        hubRunning: true,
        hubUrls: ["http://192.168.1.10:48220"],
        hubEndpoints: [{ url: "http://192.168.1.10:48220", kind: "lan" }],
        lanAddresses: ["192.168.1.10"],
        tailscale: {
          cliAvailable: false,
          running: false,
          addresses: [],
          peers: [],
        },
        config: { enabled: true, port: 48220, allowLan: true },
      }),
    );

    render(<DesktopTailscaleMeshSection bridge={bridge} />);

    expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
    expect(screen.getByText("http://192.168.1.10:48220")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Generate Join Invite" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "invite.create",
        hubUrl: "http://192.168.1.10:48220",
      });
    });
  });
});
