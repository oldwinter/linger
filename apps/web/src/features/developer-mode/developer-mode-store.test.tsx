// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLIENT_ID_STORAGE_KEY,
  DEVELOPER_MODE_STORAGE_KEY,
  getOrCreateWebClientId,
  isValidCdpPort,
  resetDeveloperModeStoreForTest,
  shouldShowDeveloperModeSection,
  useDeveloperModeStore,
} from "./developer-mode-store";

describe("developer-mode-store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    resetDeveloperModeStoreForTest();
  });

  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    resetDeveloperModeStoreForTest();
  });

  it("validates CDP ports strictly within 1024..65534 (rejects 65535)", () => {
    expect(isValidCdpPort(1024)).toBe(true);
    expect(isValidCdpPort(9222)).toBe(true);
    expect(isValidCdpPort(65534)).toBe(true);
    expect(isValidCdpPort(65535)).toBe(false);
    expect(isValidCdpPort(80)).toBe(false);
    expect(isValidCdpPort(1023)).toBe(false);
    expect(isValidCdpPort(65536)).toBe(false);
    expect(isValidCdpPort(9222.5)).toBe(false);
  });

  it("persists Web fallback Client ID and instant developer mode toggle in localStorage", async () => {
    const firstId = getOrCreateWebClientId();
    expect(firstId.length).toBeGreaterThanOrEqual(8);
    expect(window.localStorage.getItem(CLIENT_ID_STORAGE_KEY)).toBe(firstId);
    expect(getOrCreateWebClientId()).toBe(firstId);

    const { result } = renderHook(() => useDeveloperModeStore());
    expect(result.current.state.isDesktop).toBe(false);
    expect(result.current.state.loadStatus).toBe("ready");
    expect(result.current.state.enabled).toBe(false);
    expect(result.current.state.clientId).toBe(firstId);

    await act(async () => {
      const ok = await result.current.setEnabled(true);
      expect(ok).toBe(true);
    });

    expect(result.current.state.enabled).toBe(true);
    expect(
      JSON.parse(
        window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY) ?? "{}",
      ),
    ).toMatchObject({ enabled: true });
    expect(await result.current.openDevTools()).toEqual({
      ok: false,
      reason: "unsupported",
    });
  });

  it("never writes linger.clientId.v1 on Desktop, shares a single IPC subscription, and ignores stale getState responses (P1-10)", async () => {
    const listeners = new Set<(next: unknown) => void>();
    const onStateSpy = vi.fn((cb: (next: unknown) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    });
    let resolveInitialGetState: ((value: unknown) => void) | undefined;
    const getStateSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveInitialGetState = resolve;
        }),
    );

    const bridgeState = {
      enabled: false,
      cdpEnabled: false,
      cdpPort: 9222,
      savedCdpAddress: "127.0.0.1:9222",
      clientId: "desktop-install-uuid-1234",
      cdpRuntime: {
        active: false,
        host: "127.0.0.1" as const,
        source: "disabled" as const,
        bindState: "inactive" as const,
      },
      restartRequired: false,
      devToolsAvailable: true,
    };
    const openDevTools = vi.fn(async () => ({ ok: true as const }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState: getStateSpy,
        update: vi.fn(
          async (patch: {
            enabled?: boolean;
            cdpEnabled?: boolean;
            cdpPort?: number;
          }) => {
            Object.assign(bridgeState, patch);
            bridgeState.savedCdpAddress = `127.0.0.1:${bridgeState.cdpPort}`;
            bridgeState.restartRequired = bridgeState.cdpEnabled;
            for (const fn of listeners) fn({ ...bridgeState });
            return { ...bridgeState };
          },
        ),
        onState: onStateSpy,
        openDevTools,
      },
    };

    const hookA = renderHook(() => useDeveloperModeStore());
    const hookB = renderHook(() => useDeveloperModeStore());

    // Single shared subscription across multiple hooks & never writes Web UUID on Desktop.
    expect(onStateSpy).toHaveBeenCalledTimes(1);
    expect(getStateSpy).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(CLIENT_ID_STORAGE_KEY)).toBeNull();
    expect(hookA.result.current.state.isDesktop).toBe(true);
    expect(hookA.result.current.state.loadStatus).toBe("loading");

    // A newer update() completes before the initial getState() settles.
    await act(async () => {
      const ok = await hookA.result.current.setEnabled(true);
      expect(ok).toBe(true);
    });
    expect(hookA.result.current.state.enabled).toBe(true);
    expect(hookB.result.current.state.enabled).toBe(true);

    // Late stale getState() resolving with enabled:false must NOT overwrite newer state!
    await act(async () => {
      resolveInitialGetState?.({
        ...bridgeState,
        enabled: false,
      });
      await Promise.resolve();
    });
    expect(hookA.result.current.state.enabled).toBe(true);
    expect(hookA.result.current.state.clientId).toBe(
      "desktop-install-uuid-1234",
    );
    expect(window.localStorage.getItem(CLIENT_ID_STORAGE_KEY)).toBeNull();

    // Rejects invalid port 65535 as well as 80.
    await act(async () => {
      expect(await hookA.result.current.setCdpPort(65535)).toBe(false);
    });
    expect(hookA.result.current.error).toBe("invalid_port");

    expect(await hookA.result.current.openDevTools()).toEqual({ ok: true });
    expect(openDevTools).toHaveBeenCalledTimes(1);
  });

  it("surfaces Desktop IPC load failure without silently downgrading to Web and recovers on retryLoad (P1-10)", async () => {
    let failNext = true;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState: vi.fn(async () => {
          if (failNext) throw new Error("IPC offline");
          return {
            enabled: true,
            cdpEnabled: false,
            cdpPort: 9222,
            savedCdpAddress: "127.0.0.1:9222",
            clientId: "desktop-uuid-recovered",
            cdpRuntime: {
              active: false,
              host: "127.0.0.1" as const,
              source: "disabled" as const,
              bindState: "inactive" as const,
            },
            restartRequired: false,
            devToolsAvailable: true,
          };
        }),
        update: vi.fn(),
        onState: () => () => {},
        openDevTools: vi.fn(async () => ({ ok: true as const })),
      },
    };

    const { result } = renderHook(() => useDeveloperModeStore());
    await waitFor(() => {
      expect(result.current.state.loadStatus).toBe("error");
    });
    expect(result.current.state.isDesktop).toBe(true);
    expect(window.localStorage.getItem(CLIENT_ID_STORAGE_KEY)).toBeNull();

    failNext = false;
    act(() => {
      result.current.retryLoad();
    });
    await waitFor(() => {
      expect(result.current.state.loadStatus).toBe("ready");
    });
    expect(result.current.state.clientId).toBe("desktop-uuid-recovered");
  });

  it("hides in Simple Mode only when inactive and healthy; stays visible on active state or Desktop IPC error", () => {
    const inactive = {
      enabled: false,
      cdpEnabled: false,
      loadStatus: "ready" as const,
      cdpRuntime: {
        active: false,
        host: "127.0.0.1" as const,
        source: "disabled" as const,
        bindState: "inactive" as const,
      },
    };
    expect(
      shouldShowDeveloperModeSection({ isSimpleMode: false, state: inactive }),
    ).toBe(true);
    expect(
      shouldShowDeveloperModeSection({ isSimpleMode: true, state: inactive }),
    ).toBe(false);
    expect(
      shouldShowDeveloperModeSection({
        isSimpleMode: true,
        state: { ...inactive, enabled: true },
      }),
    ).toBe(true);
    expect(
      shouldShowDeveloperModeSection({
        isSimpleMode: true,
        state: { ...inactive, cdpEnabled: true },
      }),
    ).toBe(true);
    expect(
      shouldShowDeveloperModeSection({
        isSimpleMode: true,
        state: { ...inactive, loadStatus: "error" },
      }),
    ).toBe(true);
    expect(
      shouldShowDeveloperModeSection({
        isSimpleMode: true,
        state: {
          ...inactive,
          cdpRuntime: {
            ...inactive.cdpRuntime,
            active: true,
            port: 9222,
            source: "cli",
          },
        },
      }),
    ).toBe(true);
  });

  it("handles synchronous bridge throws, non-function unsubscribes, and { cdpRuntime: null } payloads safely (#3748 P1-D)", async () => {
    for (const offReturn of [
      undefined,
      {},
      () => {
        throw new Error("devMode unsubscribe boom");
      },
    ]) {
      resetDeveloperModeStoreForTest();
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        developerMode: {
          getState: vi.fn(() => {
            throw new Error("sync getState boom");
          }),
          update: vi.fn(() => {
            throw new Error("sync update boom");
          }),
          onState: vi.fn(() => offReturn as () => void),
          openDevTools: vi.fn(() => {
            throw new Error("sync openDevTools boom");
          }),
        },
      };

      const { result, unmount } = renderHook(() => useDeveloperModeStore());
      await waitFor(() => {
        expect(result.current.state.loadStatus).toBe("error");
      });
      await act(async () => {
        expect(await result.current.setEnabled(true)).toBe(false);
        expect(await result.current.openDevTools()).toEqual({
          ok: false,
          reason: "window_unavailable",
        });
      });
      expect(result.current.error).toBe("save_failed");
      expect(() => unmount()).not.toThrow();
    }

    // Also survive synchronous onState throw AND normalize { cdpRuntime: null } + stale getState().
    resetDeveloperModeStoreForTest();
    let resolveInitial!: (value: unknown) => void;
    const listeners = new Set<(next: unknown) => void>();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveInitial = resolve;
            }),
        ),
        update: vi.fn(),
        onState: vi.fn((cb: (next: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }),
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    const { result } = renderHook(() => useDeveloperModeStore());
    act(() => {
      for (const listener of listeners) {
        listener({
          enabled: true,
          cdpEnabled: false,
          cdpPort: 9222,
          savedCdpAddress: "127.0.0.1:9222",
          clientId: "live-null-cdp",
          cdpRuntime: null,
          restartRequired: false,
          devToolsAvailable: true,
        });
      }
    });
    expect(result.current.state.enabled).toBe(true);
    expect(result.current.state.cdpRuntime).toEqual({
      active: false,
      host: "127.0.0.1",
      source: "disabled",
      bindState: "inactive",
    });

    // Stale getState resolving late must not overwrite newer live onState push.
    await act(async () => {
      resolveInitial({
        enabled: false,
        cdpEnabled: false,
        cdpPort: 9222,
        savedCdpAddress: "127.0.0.1:9222",
        clientId: "stale-id",
        cdpRuntime: null,
        restartRequired: false,
        devToolsAvailable: false,
      });
      await Promise.resolve();
    });
    expect(result.current.state.enabled).toBe(true);
    expect(result.current.state.clientId).toBe("live-null-cdp");
  });

  it("normalizes malformed cdpRuntime via allowlist and absorbs throwing getters on getState/onState with zero unhandled rejections (#3748 R2 P1)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const throwingRuntime = {};
      Object.defineProperty(throwingRuntime, "address", {
        enumerable: true,
        get() {
          throw new Error("getter boom");
        },
      });
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        developerMode: {
          getState: vi.fn(async () => ({
            enabled: true,
            cdpEnabled: true,
            cdpPort: 9222,
            savedCdpAddress: "127.0.0.1:9222",
            clientId: "throwing-getter-id",
            cdpRuntime: throwingRuntime,
            restartRequired: false,
            devToolsAvailable: true,
          })),
          update: vi.fn(),
          onState: vi.fn(() => () => {}),
          openDevTools: vi.fn(async () => ({ ok: true })),
        },
      };

      const { result, unmount } = renderHook(() => useDeveloperModeStore());
      await waitFor(() => {
        expect(result.current.state.loadStatus).toBe("error");
      });
      expect(result.current.state.loadStatus).not.toBe("loading");
      expect(result.current.state.cdpRuntime).toEqual({
        active: false,
        host: "127.0.0.1",
        source: "disabled",
        bindState: "inactive",
      });
      unmount();

      // Now verify malformed non-string cdpRuntime fields AND throwing getter via onState().
      resetDeveloperModeStoreForTest();
      const listeners = new Set<(next: unknown) => void>();
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        developerMode: {
          getState: vi.fn(async () => ({
            enabled: true,
            cdpEnabled: true,
            cdpPort: 9222,
            savedCdpAddress: "127.0.0.1:9222",
            clientId: "allowlist-id",
            cdpRuntime: {
              active: true,
              host: "0.0.0.0",
              address: {},
              port: "bad",
              bindState: 123,
              source: "evil",
              cliPort: Number.NaN,
              cliOverrideExitHint: "unexpected",
              extraUntrustedField: "strip-me",
            },
            restartRequired: false,
            devToolsAvailable: true,
          })),
          update: vi.fn(),
          onState: vi.fn((cb: (next: unknown) => void) => {
            listeners.add(cb);
            return () => listeners.delete(cb);
          }),
          openDevTools: vi.fn(async () => ({ ok: true })),
        },
      };

      const second = renderHook(() => useDeveloperModeStore());
      await waitFor(() => {
        expect(second.result.current.state.loadStatus).toBe("ready");
      });
      expect(second.result.current.state.cdpRuntime).toEqual({
        active: true,
        host: "127.0.0.1",
        source: "disabled",
        bindState: "inactive",
      });
      expect(
        "extraUntrustedField" in second.result.current.state.cdpRuntime,
      ).toBe(false);

      // Throwing getter pushed over onState() must not throw or clobber ready state.
      expect(() => {
        act(() => {
          for (const listener of listeners) {
            listener({
              enabled: false,
              cdpRuntime: throwingRuntime,
            });
          }
        });
      }).not.toThrow();
      expect(second.result.current.state.loadStatus).toBe("ready");
      expect(second.result.current.state.clientId).toBe("allowlist-id");

      // Valid allowlisted runtime fields pass through intact.
      act(() => {
        for (const listener of listeners) {
          listener({
            enabled: true,
            cdpEnabled: true,
            cdpPort: 9229,
            savedCdpAddress: "127.0.0.1:9229",
            clientId: "allowlist-id",
            cdpRuntime: {
              active: true,
              host: "127.0.0.1",
              port: 9229,
              address: "127.0.0.1:9229",
              source: "cli",
              bindState: "listening",
              cliPort: 9229,
              cliOverrideExitHint: "restart_clears_cli",
            },
            restartRequired: false,
            devToolsAvailable: true,
          });
        }
      });
      expect(second.result.current.state.cdpRuntime).toEqual({
        active: true,
        host: "127.0.0.1",
        port: 9229,
        address: "127.0.0.1:9229",
        source: "cli",
        bindState: "listening",
        cliPort: 9229,
        cliOverrideExitHint: "restart_clears_cli",
      });

      await Promise.resolve();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("serializes same-frame update(), prevents stale update() from clobbering live onState(), and guards unmount (#3748 R2 P2-1)", async () => {
    const listeners = new Set<(next: unknown) => void>();
    let resolveUpdate!: (value: unknown) => void;
    let rejectSecondUpdate!: (reason: unknown) => void;
    let updateCall = 0;
    const updateSpy = vi.fn(() => {
      updateCall += 1;
      if (updateCall === 1) {
        return new Promise((resolve) => {
          resolveUpdate = resolve;
        });
      }
      return new Promise((_, reject) => {
        rejectSecondUpdate = reject;
      });
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: {
        getState: vi.fn(async () => ({
          enabled: false,
          cdpEnabled: false,
          cdpPort: 9222,
          savedCdpAddress: "127.0.0.1:9222",
          clientId: "initial-id",
          cdpRuntime: {
            active: false,
            host: "127.0.0.1",
            source: "disabled",
            bindState: "inactive",
          },
          restartRequired: false,
          devToolsAvailable: true,
        })),
        update: updateSpy,
        onState: vi.fn((cb: (next: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        }),
        openDevTools: vi.fn(async () => ({ ok: true })),
      },
    };

    const { result, unmount } = renderHook(() => useDeveloperModeStore());
    await waitFor(() => {
      expect(result.current.state.loadStatus).toBe("ready");
    });

    // (a) Same-frame double-click emits strictly 1x developerMode.update() IPC.
    let firstPromise!: Promise<boolean>;
    let secondResult!: boolean;
    await act(async () => {
      firstPromise = result.current.setEnabled(true);
      secondResult = await result.current.setEnabled(false);
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(secondResult).toBe(false);

    // (b) Live onState() push arriving while update() is in flight must NOT be clobbered.
    act(() => {
      for (const listener of listeners) {
        listener({
          enabled: false,
          cdpEnabled: true,
          cdpPort: 9333,
          savedCdpAddress: "127.0.0.1:9333",
          clientId: "live-push-id",
          cdpRuntime: {
            active: false,
            host: "127.0.0.1",
            source: "disabled",
            bindState: "inactive",
          },
          restartRequired: true,
          devToolsAvailable: true,
        });
      }
    });
    expect(result.current.state.clientId).toBe("live-push-id");
    expect(result.current.state.cdpPort).toBe(9333);

    await act(async () => {
      resolveUpdate({
        enabled: true,
        cdpEnabled: false,
        cdpPort: 9222,
        savedCdpAddress: "127.0.0.1:9222",
        clientId: "stale-update-id",
        cdpRuntime: {
          active: false,
          host: "127.0.0.1",
          source: "disabled",
          bindState: "inactive",
        },
        restartRequired: false,
        devToolsAvailable: true,
      });
      expect(await firstPromise).toBe(true);
    });
    expect(result.current.state.enabled).toBe(false);
    expect(result.current.state.clientId).toBe("live-push-id");
    expect(result.current.state.cdpPort).toBe(9333);

    // (c) Unmounting while update() is in flight produces 0 React state-update warnings/throws.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      let inFlight!: Promise<boolean>;
      act(() => {
        inFlight = result.current.setEnabled(true);
      });
      expect(updateSpy).toHaveBeenCalledTimes(2);
      unmount();
      rejectSecondUpdate(new Error("after-unmount-failure"));
      expect(await inFlight).toBe(false);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("uses crypto.getRandomValues RFC 4122 v4 CSPRNG fallback and degrades cleanly when localStorage throws (#3748 R2 P2-2)", () => {
    const getRandomValues = vi.fn(<T extends ArrayBufferView>(array: T): T => {
      const bytes = new Uint8Array(
        array.buffer,
        array.byteOffset,
        array.byteLength,
      );
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = (i * 17 + 0xa5) & 0xff;
      }
      return array;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    try {
      const id = getOrCreateWebClientId();
      expect(getRandomValues).toHaveBeenCalledTimes(1);
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    } finally {
      vi.unstubAllGlobals();
    }

    // Verify browserStorage() catches SecurityError on restricted environments.
    resetDeveloperModeStoreForTest();
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "localStorage",
    );
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    try {
      const fallbackId = getOrCreateWebClientId();
      expect(fallbackId.length).toBeGreaterThanOrEqual(8);
      const { result } = renderHook(() => useDeveloperModeStore());
      expect(result.current.state.isDesktop).toBe(false);
      expect(result.current.state.loadStatus).toBe("ready");
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "localStorage", originalDescriptor);
      }
    }
  });

  it("ignores stale getState rejection and resolution from a prior mount after unmount and remount against the same bridge", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    let callCount = 0;

    const sameBridge = {
      getState: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((_, reject) => {
            rejectFirst = reject;
          });
        }
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      }),
      update: vi.fn(),
      onState: vi.fn(() => () => undefined),
      openDevTools: vi.fn(async () => ({ ok: true as const })),
    };

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      developerMode: sameBridge,
    };

    // Mount #1 starts getState() #1, then unmounts before it settles.
    const first = renderHook(() => useDeveloperModeStore());
    expect(sameBridge.getState).toHaveBeenCalledTimes(1);
    first.unmount();

    // Remount #2 against the exact same bridge starts getState() #2.
    const second = renderHook(() => useDeveloperModeStore());
    expect(sameBridge.getState).toHaveBeenCalledTimes(2);

    // Late reject from mount #1 must NOT enter error state or poison mount #2.
    await act(async () => {
      rejectFirst(new Error("stale mount #1 failure"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(second.result.current.state.loadStatus).toBe("loading");

    // Fresh resolve from mount #2 must be accepted and rendered.
    await act(async () => {
      resolveSecond({
        enabled: true,
        cdpEnabled: true,
        cdpPort: 9222,
        savedCdpAddress: "127.0.0.1:9222",
        clientId: "cid-fresh-mount-2",
        cdpRuntime: {
          active: true,
          host: "127.0.0.1",
          port: 9222,
          address: "127.0.0.1:9222",
          source: "config",
          bindState: "listening",
        },
        restartRequired: false,
        devToolsAvailable: true,
      });
      await Promise.resolve();
    });

    expect(second.result.current.state.loadStatus).toBe("ready");
    expect(second.result.current.state.enabled).toBe(true);
    expect(second.result.current.state.clientId).toBe("cid-fresh-mount-2");
    second.unmount();
  });
});
