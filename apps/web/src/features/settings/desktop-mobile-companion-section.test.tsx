// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";

import type {
  DesktopMobileCompanionBridge,
  DesktopMobileCompanionState,
} from "./desktop-mobile-companion";
import { DesktopMobileCompanionSection } from "./desktop-mobile-companion-section";

function makeCompanionState(
  overrides: Partial<DesktopMobileCompanionState> = {},
): DesktopMobileCompanionState {
  return {
    running: true,
    hostId: "host-1",
    hostName: "Studio Mac",
    desktopVersion: "1.0.0",
    tlsFingerprint: "AA:BB:CC:DD",
    shortFingerprint: "AABBCCDD",
    addresses: {
      lan: ["192.168.1.20"],
      tailscale: [],
    },
    reachableUrls: ["https://192.168.1.20:48210"],
    listenPort: 48210,
    mdnsActive: true,
    config: {
      enabled: true,
      port: 48210,
      advertiseMdns: true,
      tls: true,
    },
    devices: [],
    ...overrides,
  };
}

function createBridge(
  initial: DesktopMobileCompanionState,
): DesktopMobileCompanionBridge {
  return {
    getState: vi.fn(async () => initial),
    onState: vi.fn(() => () => undefined),
    run: vi.fn(async () => initial),
    openWindow: vi.fn(async () => undefined),
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("DesktopMobileCompanionSection lifecycle", () => {
  it("shows the disabled gateway status once and keeps the switch accessible", async () => {
    const state = makeCompanionState({
      running: false,
      config: { ...makeCompanionState().config, enabled: false },
    });
    const bridge = createBridge(state);
    render(<DesktopMobileCompanionSection bridge={bridge} />);
    const toggle = await screen.findByRole("switch", {
      name: "Enable Mobile Companion Gateway",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Disabled")).toBeVisible();
    expect(toggle.parentElement).toHaveTextContent(/^$/u);
  });

  it("stops the pairing countdown interval once the pairing expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));
    const expiresAt = Date.now() + 2_000;
    const bridge = createBridge(
      makeCompanionState({
        pairing: {
          pairId: "pair-1",
          pin: "123456",
          pairingUri: "lingerx://pair?p=1",
          qrSvg: '<svg viewBox="0 0 10 10"><path d="M0 0h1v1z"/></svg>',
          expiresAt,
        },
      }),
    );

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(vi.getTimerCount()).toBe(1);

    // Advance past expiration: the 1-second countdown interval must clear itself.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });

    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the copy-feedback timeout cleanly on unmount", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    const bridge = createBridge(makeCompanionState());

    const { unmount } = render(
      <DesktopMobileCompanionSection bridge={bridge} />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const copyButtons = screen.getAllByRole("button", { name: /Copy/i });
    await act(async () => {
      fireEvent.click(copyButtons[0]!);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("copies the full TLS SPKI fingerprint when clicking Copy TLS Pin", async () => {
    const writeText = vi.fn(async () => undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    const fullPin = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";
    const bridge = createBridge(
      makeCompanionState({
        tlsFingerprint: fullPin,
        shortFingerprint: "ABCD-EFGH-IJKL-MNOP",
      }),
    );

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    const copyPinBtn = screen.getByRole("button", { name: "Copy TLS Pin" });
    await act(async () => {
      fireEvent.click(copyPinBtn);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(fullPin);
  });

  it("syncs non-dirty gateway form fields on external onState updates without clobbering dirty edits", async () => {
    let pushState: ((next: DesktopMobileCompanionState) => void) | undefined;
    const initial = makeCompanionState();
    const bridge: DesktopMobileCompanionBridge = {
      getState: vi.fn(async () => initial),
      onState: vi.fn((cb) => {
        pushState = cb;
        return () => {
          if (pushState === cb) pushState = undefined;
        };
      }),
      run: vi.fn(async () => initial),
      openWindow: vi.fn(async () => undefined),
    };

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    const portInput = screen.getByLabelText<HTMLInputElement>("Listen Port");
    expect(portInput.value).toBe("48210");

    // External tray update while clean -> form updates automatically.
    await act(async () => {
      pushState?.(
        makeCompanionState({
          listenPort: 49100,
          config: {
            enabled: true,
            port: 49100,
            advertiseMdns: false,
            tls: true,
          },
        }),
      );
      await Promise.resolve();
    });
    expect(portInput.value).toBe("49100");

    // User edits port -> form is now dirty and external updates must not clobber it.
    fireEvent.change(portInput, { target: { value: "50000" } });
    expect(portInput.value).toBe("50000");

    await act(async () => {
      pushState?.(
        makeCompanionState({
          listenPort: 49200,
          config: {
            enabled: true,
            port: 49200,
            advertiseMdns: true,
            tls: true,
          },
        }),
      );
      await Promise.resolve();
    });
    expect(portInput.value).toBe("50000");
  });

  it("renders each reachable URL including IPv6 addresses as an unbroken item without break-all splitting ports (#1426)", async () => {
    const ipv6Url = "https://[fd7a:115c:a1e0::6330:f91d]:48210";
    const state = makeCompanionState({
      reachableUrls: [
        "https://192.168.0.100:48210",
        "https://100.69.249.28:48210",
        ipv6Url,
      ],
    });
    const bridge: DesktopMobileCompanionBridge = {
      getState: vi.fn(async () => state),
      onState: vi.fn(() => () => undefined),
      run: vi.fn(async () => state),
      openWindow: vi.fn(async () => undefined),
    };

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    const container = screen.getByTestId("companion-reachable-addresses");
    const items = container.querySelectorAll("[data-reachable-url]");
    expect(items).toHaveLength(3);
    expect(items[2]).toHaveTextContent(ipv6Url);
    expect(items[2]).toHaveClass("whitespace-nowrap");
    expect(items[2]).not.toHaveClass("break-all");
  });

  it("copies each reachable URL independently with a target-specific label", async () => {
    const writeText = vi.fn(async () => undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    const first = "https://192.168.10.20:48210";
    const second = "https://[fd7a:115c:a1e0::1]:48210";
    const bridge = createBridge(
      makeCompanionState({ reachableUrls: [first, second] }),
    );

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    const firstCopy = screen.getByRole("button", {
      name: `Copy Address ${first}`,
    });
    const secondCopy = screen.getByRole("button", {
      name: `Copy Address ${second}`,
    });
    await act(async () => {
      fireEvent.click(firstCopy);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(first);
    expect(
      screen.getByRole("button", { name: `Copied ${first}` }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: `Copy Address ${second}` }),
    ).toBeVisible();

    await act(async () => {
      fireEvent.click(secondCopy);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenLastCalledWith(second);
    expect(
      screen.getByRole("button", { name: `Copied ${second}` }),
    ).toBeVisible();
  });

  it("keeps zh-CN copy button labels consistent with their visible names", async () => {
    await setLanguage("zh-CN");
    try {
      const writeText = vi.fn(async () => undefined);
      defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
      const address = "https://192.168.10.20:48210";
      render(
        <DesktopMobileCompanionSection
          bridge={createBridge(
            makeCompanionState({ reachableUrls: [address] }),
          )}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });

      const copyButton = screen.getByRole("button", {
        name: `\u590d\u5236\u5730\u5740 ${address}`,
      });
      expect(copyButton).toHaveTextContent("\u590d\u5236\u5730\u5740");
      expect(copyButton.getAttribute("aria-label")).toContain(
        "\u590d\u5236\u5730\u5740",
      );

      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
      });
      const copiedButton = screen.getByRole("button", {
        name: `\u5df2\u590d\u5236 ${address}`,
      });
      expect(copiedButton).toHaveTextContent("\u5df2\u590d\u5236");
      expect(copiedButton.getAttribute("aria-label")).toContain(
        "\u5df2\u590d\u5236",
      );
    } finally {
      resetLanguageForTest();
    }
  });

  it("renders cleanly when IPC returns devices: null and addresses: null (#2525)", async () => {
    const nullState = {
      ...makeCompanionState({
        reachableUrls: undefined,
      }),
      addresses: null,
      devices: null,
    } as unknown as DesktopMobileCompanionState;
    const bridge = createBridge(nullState);

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("No mobile devices paired yet.")).toBeVisible();
    expect(screen.getByText("No LAN or Tailscale address")).toBeVisible();
  });

  it("renders cleanly when nested address arrays are null (#2525)", async () => {
    const partialAddresses = {
      ...makeCompanionState({
        reachableUrls: undefined,
      }),
      addresses: { lan: null, tailscale: null, vpn: null, dns: null },
      devices: null,
    } as unknown as DesktopMobileCompanionState;
    const bridge = createBridge(partialAddresses);

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("No mobile devices paired yet.")).toBeVisible();
    expect(screen.getByText("No LAN or Tailscale address")).toBeVisible();
  });

  it("blocks rapid double-clicks on pairing.open, pairing.copyUri, and device.revokeAll via sync ref lock (#2525)", async () => {
    const initial = makeCompanionState({
      pairing: {
        pairId: "pair-1",
        pin: "123456",
        pairingUri: "lingerx://pair?p=1",
        qrSvg: '<svg viewBox="0 0 10 10"><path d="M0 0h1v1z"/></svg>',
        expiresAt: Date.now() + 60_000,
      },
      devices: [
        {
          deviceId: "dev-1",
          deviceName: "Test Phone",
          platform: "ios",
          createdAt: "2026-12-01T00:00:00Z",
          lastSeenAt: "2026-12-01T00:00:00Z",
          sessionMode: "dedicated",
          activeSse: true,
          activeConnections: 1,
        },
      ],
    });

    let resolveRun: ((value: DesktopMobileCompanionState) => void) | undefined;
    const run = vi.fn(
      () =>
        new Promise<DesktopMobileCompanionState>((resolve) => {
          resolveRun = resolve;
        }),
    );
    const bridge: DesktopMobileCompanionBridge = {
      getState: vi.fn(async () => initial),
      onState: vi.fn(() => () => undefined),
      run,
      openWindow: vi.fn(async () => undefined),
    };

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Rapid double-click on Rotate Pairing Code (pairing.open)
    const rotateBtn = screen.getByRole("button", {
      name: "Rotate Pairing Code",
    });
    fireEvent.click(rotateBtn);
    fireEvent.click(rotateBtn);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ op: "pairing.open" });

    await act(async () => {
      resolveRun?.(initial);
      await Promise.resolve();
    });

    // Rapid double-click on Copy Pairing Link (pairing.copyUri)
    const copyLinkBtn = screen.getByRole("button", {
      name: "Copy Pairing Link",
    });
    fireEvent.click(copyLinkBtn);
    fireEvent.click(copyLinkBtn);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith({ op: "pairing.copyUri" });

    await act(async () => {
      resolveRun?.(initial);
      await Promise.resolve();
    });

    // Rapid double-click on Confirm Revoke All (device.revokeAll)
    fireEvent.click(screen.getByRole("button", { name: "Revoke All" }));
    const confirmRevokeAllBtn = screen.getByRole("button", {
      name: "Confirm Revoke All",
    });
    fireEvent.click(confirmRevokeAllBtn);
    fireEvent.click(confirmRevokeAllBtn);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenLastCalledWith({ op: "device.revokeAll" });

    await act(async () => {
      resolveRun?.(makeCompanionState({ devices: [] }));
      await Promise.resolve();
    });
  });

  it("releases the sync lock in finally when a command rejects so the user can retry (#2525)", async () => {
    const initial = makeCompanionState();
    let rejectFirst: ((reason?: unknown) => void) | undefined;
    const run = vi
      .fn<DesktopMobileCompanionBridge["run"]>()
      .mockImplementationOnce(
        () =>
          new Promise<DesktopMobileCompanionState>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(initial);
    const bridge: DesktopMobileCompanionBridge = {
      getState: vi.fn(async () => initial),
      onState: vi.fn(() => () => undefined),
      run,
      openWindow: vi.fn(async () => undefined),
    };

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    const openBtn = screen.getByRole("button", { name: "Open Pairing" });
    fireEvent.click(openBtn);
    fireEvent.click(openBtn);
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectFirst?.(new Error("transient failure"));
      await Promise.resolve();
    });
    expect(screen.getByText("transient failure")).toBeVisible();

    // Retry succeeds after finally released the lock.
    await act(async () => {
      fireEvent.click(openBtn);
      await Promise.resolve();
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("renders accessible QR fallback instead of a blank gap when qrSvg is empty (#2525)", async () => {
    const bridge = createBridge(
      makeCompanionState({
        pairing: {
          pairId: "pair-1",
          pin: "654321",
          pairingUri: `lingerx://pair?p=${"x".repeat(4000)}`,
          qrSvg: "",
          expiresAt: Date.now() + 60_000,
        },
      }),
    );

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    const fallback = screen.getByTestId("companion-qr-fallback");
    expect(fallback).toBeVisible();
    expect(fallback).toHaveTextContent("QR code unavailable");
  });
});
