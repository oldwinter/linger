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

import {
  desktopMobileCompanion,
  normalizeDesktopMobileCompanionState,
  type DesktopMobileCompanionBridge,
  type DesktopMobileCompanionState,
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

  it("renders paired devices and supports revoke when platform is null or omitted, devices contain null entries, and pin is non-string", async () => {
    let pushState: ((next: DesktopMobileCompanionState) => void) | undefined;
    const malformedInitial = {
      ...makeCompanionState({
        pairing: {
          pairId: "pair-bad-pin",
          pin: null as unknown as string,
          pairingUri: "lingerx://pair?p=1",
          qrSvg: 42 as unknown as string,
          expiresAt: Date.now() + 60_000,
        },
      }),
      devices: [
        null,
        "invalid-entry",
        { deviceName: "Missing ID" },
        {
          deviceId: "dev-null-platform",
          deviceName: "Pixel Null Platform",
          platform: null,
          appVersion: "1.4.0",
          createdAt: null,
          lastSeenAt: null,
          sessionMode: "dedicated",
          activeSse: false,
          activeConnections: "bad",
        },
        {
          id: "dev-missing-platform",
          name: "Legacy Phone",
          activeSse: true,
        },
      ],
    } as unknown as DesktopMobileCompanionState;

    const afterRevoke = makeCompanionState({
      devices: [
        {
          deviceId: "dev-missing-platform",
          deviceName: "Legacy Phone",
          platform: "",
          createdAt: "",
          lastSeenAt: "",
          sessionMode: "delegated",
          activeSse: true,
          activeConnections: 0,
        },
      ],
    });
    const run = vi.fn(async () => afterRevoke);
    const bridge: DesktopMobileCompanionBridge = {
      getState: vi.fn(async () => malformedInitial),
      onState: vi.fn((cb) => {
        pushState = cb;
        return () => {
          if (pushState === cb) pushState = undefined;
        };
      }),
      run,
      openWindow: vi.fn(async () => undefined),
    };

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("Pixel Null Platform")).toBeVisible();
    expect(screen.getByText("Unknown platform · v1.4.0")).toBeVisible();
    expect(screen.getByText("Last seen unavailable")).toBeVisible();
    expect(screen.getByText("Legacy Phone")).toBeVisible();
    expect(screen.getByText("Unknown platform")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Copy PIN" })).toBeNull();

    // Revoking a device with null platform must succeed cleanly.
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke Pixel Null Platform" }),
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Confirm revoke Pixel Null Platform",
        }),
      );
      await Promise.resolve();
    });

    expect(run).toHaveBeenCalledWith({
      op: "device.revoke",
      deviceId: "dev-null-platform",
    });
    expect(screen.queryByText("Pixel Null Platform")).toBeNull();
    expect(screen.getByText("Legacy Phone")).toBeVisible();

    // Pushing a null root state via onState must preserve active paired devices without wiping state (#3760 P1-5).
    await act(async () => {
      pushState?.(null as unknown as DesktopMobileCompanionState);
      await Promise.resolve();
    });
    expect(screen.getByText("Legacy Phone")).toBeVisible();
    expect(screen.queryByText("No mobile devices paired yet.")).toBeNull();

    await act(async () => {
      pushState?.({
        ...makeCompanionState(),
        pairing: {
          pairId: "pair-num-pin",
          pin: 123456,
          pairingUri: "lingerx://pair?p=2",
          qrSvg: "",
          expiresAt: Date.now() + 60_000,
        },
      } as unknown as DesktopMobileCompanionState);
      await Promise.resolve();
    });
    expect(screen.getByTestId("companion-qr-fallback")).toBeVisible();
  });

  it("normalizes getState, onState, and run payloads at the desktopMobileCompanion bridge boundary with stable identity", async () => {
    let rawPush: ((next: DesktopMobileCompanionState) => void) | undefined;
    const rawPayload = {
      running: true,
      hostName: "Desk Mac",
      pairing: {
        pairId: "p1",
        pin: 987654,
        pairingUri: null,
        qrSvg: undefined,
        expiresAt: Number.NaN,
      },
      devices: [
        null,
        {
          deviceId: "dev-1",
          deviceName: "Phone 1",
          platform: null,
          activeSse: true,
        },
      ],
    } as unknown as DesktopMobileCompanionState;

    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        mobileCompanion: {
          getState: vi.fn(async () => rawPayload),
          onState: vi.fn((cb: (next: DesktopMobileCompanionState) => void) => {
            rawPush = cb;
            return () => undefined;
          }),
          run: vi.fn(
            async () => null as unknown as DesktopMobileCompanionState,
          ),
          openWindow: vi.fn(async () => undefined),
        },
      },
    });

    const first = desktopMobileCompanion();
    const second = desktopMobileCompanion();
    expect(first).toBeDefined();
    expect(first).toBe(second);

    const initial = await first!.getState();
    expect(initial.pairing?.pin).toBe("");
    expect(initial.pairing?.expiresAt).toBe(0);
    expect(initial.devices).toHaveLength(1);
    expect(initial.devices[0]?.platform).toBe("");

    const pushed: DesktopMobileCompanionState[] = [];
    first!.onState((next) => pushed.push(next));
    rawPush?.(rawPayload);
    rawPush?.(null as unknown as DesktopMobileCompanionState);
    rawPush?.({} as unknown as DesktopMobileCompanionState);
    rawPush?.("malformed" as unknown as DesktopMobileCompanionState);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.devices[0]?.platform).toBe("");

    await expect(first!.run({ op: "pairing.close" })).rejects.toThrow(
      TypeError,
    );
    expect(normalizeDesktopMobileCompanionState(undefined).devices).toEqual([]);
  });

  it("localizes unknown platform fallback in zh-CN and keeps device revoke working", async () => {
    await setLanguage("zh-CN");
    try {
      const malformedZh = {
        ...makeCompanionState(),
        devices: [
          {
            deviceId: "dev-zh-null",
            deviceName: "Phone ZH Null",
            platform: null,
            appVersion: "1.4.0",
            activeSse: false,
            lastSeenAt: null,
          },
          {
            deviceId: "dev-zh-omitted",
            deviceName: "Phone ZH Omitted",
            activeSse: true,
          },
        ],
      } as unknown as DesktopMobileCompanionState;
      const run = vi.fn(async () => makeCompanionState({ devices: [] }));
      const bridge: DesktopMobileCompanionBridge = {
        getState: vi.fn(async () => malformedZh),
        onState: vi.fn(() => () => undefined),
        run,
        openWindow: vi.fn(async () => undefined),
      };

      render(<DesktopMobileCompanionSection bridge={bridge} />);
      await act(async () => {
        await Promise.resolve();
      });

      const zhUnknownPlatform = "\u672a\u77e5\u5e73\u53f0";
      const zhUnknownLastSeen =
        "\u4e0a\u6b21\u5728\u7ebf\u65f6\u95f4\u672a\u77e5";
      expect(
        screen.getByText(`${zhUnknownPlatform} \u00b7 v1.4.0`),
      ).toBeVisible();
      expect(screen.getByText(zhUnknownPlatform)).toBeVisible();
      expect(screen.getByText(zhUnknownLastSeen)).toBeVisible();
      expect(screen.queryByText(/Unknown/u)).toBeNull();

      fireEvent.click(
        screen.getByRole("button", { name: "\u64a4\u9500 Phone ZH Null" }),
      );
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: "\u786e\u8ba4\u64a4\u9500 Phone ZH Null",
          }),
        );
        await Promise.resolve();
      });
      expect(run).toHaveBeenCalledWith({
        op: "device.revoke",
        deviceId: "dev-zh-null",
      });
    } finally {
      resetLanguageForTest();
    }
  });

  it("sanitizes raw socket path errors, handles { toString: null } rejections without pageerror, and preserves paired state on onState(null) (#3760 P1-5)", async () => {
    let pushState: ((next: DesktopMobileCompanionState) => void) | undefined;
    const activeState = makeCompanionState({
      devices: [
        {
          activeConnections: 1,
          activeSse: true,
          createdAt: "2026-12-01T00:00:00Z",
          deviceId: "dev-active-1",
          deviceName: "Active Paired iPhone",
          lastSeenAt: "2026-12-02T00:00:00Z",
          platform: "ios",
          sessionMode: "dedicated",
        },
      ],
      error:
        "EACCES: permission denied, open '/Users/qa-user/.lingerx/mobile-companion.sock'",
    });
    let runCall = 0;
    const bridge: DesktopMobileCompanionBridge = {
      getState: vi.fn(async () => activeState),
      onState: vi.fn((cb) => {
        pushState = cb;
        return () => undefined;
      }),
      openWindow: vi.fn(async () => undefined),
      run: vi.fn(async () => {
        runCall += 1;
        if (runCall === 1) {
          throw new Error(
            "EACCES: permission denied, open '/Users/qa-user/.lingerx/mobile-companion.sock'",
          );
        }
        const nonPrimitiveRejection = { toString: null } as unknown as Error;
        return Promise.reject(nonPrimitiveRejection);
      }),
    };

    render(<DesktopMobileCompanionSection bridge={bridge} />);
    expect(await screen.findByText("Active Paired iPhone")).toBeVisible();
    // Raw socket path in state.error must be sanitized immediately.
    expect(document.body.textContent).not.toContain("mobile-companion.sock");
    expect(document.body.textContent).not.toContain("/Users/qa-user");
    expect(
      screen.getByText("Could not load Mobile Companion status."),
    ).toBeVisible();

    // Null push must NOT wipe active paired gateway or paired device count.
    await act(async () => {
      pushState?.(null as unknown as DesktopMobileCompanionState);
      await Promise.resolve();
    });
    expect(screen.getByText("Active Paired iPhone")).toBeVisible();

    // Trigger bridge.run rejecting with socket path error -> sanitized fallback, no leak.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Pairing" }));
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain("mobile-companion.sock");
    expect(
      screen.getByText("Could not load Mobile Companion status."),
    ).toBeVisible();

    // Trigger bridge.run rejecting with { toString: null } -> no uncaught TypeError.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Pairing" }));
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain("[object Object]");
    expect(screen.getByText("Active Paired iPhone")).toBeVisible();
  });

  it("ignores onState({}), preserves active paired state on run() -> null/{} with sanitized error, and survives non-function onState unsubscribe (#3813 P1-1/P1-2)", async () => {
    let rawPush: ((next: unknown) => void) | undefined;
    const activeState = makeCompanionState({
      devices: [
        {
          activeConnections: 1,
          activeSse: true,
          createdAt: "2026-12-01T00:00:00Z",
          deviceId: "dev-qa-1",
          deviceName: "QA Synthetic iPhone",
          lastSeenAt: "2026-12-02T00:00:00Z",
          platform: "ios",
          sessionMode: "dedicated",
        },
      ],
    });
    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        mobileCompanion: {
          getState: vi.fn(async () => activeState),
          onState: vi.fn((cb: (next: unknown) => void) => {
            rawPush = cb;
            return undefined as unknown as () => void;
          }),
          openWindow: vi.fn(async () => undefined),
          run: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({}),
        },
      },
    });
    const bridge = desktopMobileCompanion()!;
    const { unmount } = render(
      <DesktopMobileCompanionSection bridge={bridge} />,
    );
    expect(await screen.findByText("QA Synthetic iPhone")).toBeVisible();

    await act(async () => {
      rawPush?.({});
      rawPush?.(null);
      await Promise.resolve();
    });
    expect(screen.getByText("QA Synthetic iPhone")).toBeVisible();
    expect(screen.queryByText("Disabled")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Pairing" }));
      await Promise.resolve();
    });
    expect(screen.getByText("QA Synthetic iPhone")).toBeVisible();
    expect(screen.queryByText("Disabled")).toBeNull();
    expect(
      screen.getByText("Could not load Mobile Companion status."),
    ).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Pairing" }));
      await Promise.resolve();
    });
    expect(screen.getByText("QA Synthetic iPhone")).toBeVisible();

    expect(() => unmount()).not.toThrow();
  });

  it("ignores a stale initial getState() resolution once a newer onState push has already arrived (#3813 P2/P3)", async () => {
    let pushState: ((next: DesktopMobileCompanionState) => void) | undefined;
    let resolveInitial:
      | ((value: DesktopMobileCompanionState) => void)
      | undefined;
    const staleInitial = makeCompanionState({
      running: false,
      config: { ...makeCompanionState().config, enabled: false },
      devices: [],
    });
    const freshPush = makeCompanionState({
      running: true,
      devices: [
        {
          activeConnections: 1,
          activeSse: true,
          createdAt: "2026-12-01T00:00:00Z",
          deviceId: "dev-fresh-1",
          deviceName: "Freshly Paired Phone",
          lastSeenAt: "2026-12-02T00:00:00Z",
          platform: "ios",
          sessionMode: "dedicated",
        },
      ],
    });
    const bridge: DesktopMobileCompanionBridge = {
      getState: vi.fn(
        () =>
          new Promise<DesktopMobileCompanionState>((resolve) => {
            resolveInitial = resolve;
          }),
      ),
      onState: vi.fn((cb) => {
        pushState = cb;
        return () => undefined;
      }),
      openWindow: vi.fn(async () => undefined),
      run: vi.fn(async () => freshPush),
    };

    render(<DesktopMobileCompanionSection bridge={bridge} />);

    // Invalid empty push must not block valid initial state, whereas valid push wins.
    await act(async () => {
      pushState?.({} as unknown as DesktopMobileCompanionState);
      pushState?.(freshPush);
      await Promise.resolve();
    });
    expect(screen.getByText("Freshly Paired Phone")).toBeVisible();

    await act(async () => {
      resolveInitial?.(staleInitial);
      await Promise.resolve();
    });
    expect(screen.getByText("Freshly Paired Phone")).toBeVisible();
    expect(screen.queryByText("Disabled")).toBeNull();
  });
});
