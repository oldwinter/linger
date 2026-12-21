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
});
