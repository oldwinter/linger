// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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
});
