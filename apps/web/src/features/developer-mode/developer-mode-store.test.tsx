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

  it("validates CDP ports strictly within 1024..65535", () => {
    expect(isValidCdpPort(1024)).toBe(true);
    expect(isValidCdpPort(9222)).toBe(true);
    expect(isValidCdpPort(65535)).toBe(true);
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

  it("bridges Desktop IPC state, updates, and openDevTools when window.lingerDesktop.developerMode exists", async () => {
    const listeners = new Set<(next: unknown) => void>();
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
        getState: vi.fn(async () => ({ ...bridgeState })),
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
        onState: (cb: (next: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        openDevTools,
      },
    };

    const { result } = renderHook(() => useDeveloperModeStore());
    await waitFor(() => {
      expect(result.current.state.isDesktop).toBe(true);
    });
    expect(result.current.state.clientId).toBe("desktop-install-uuid-1234");

    await act(async () => {
      const ok = await result.current.setCdpPort(80);
      expect(ok).toBe(false);
    });
    expect(result.current.error).toBe("invalid_port");

    await act(async () => {
      const ok = await result.current.setCdpEnabled(true);
      expect(ok).toBe(true);
    });
    expect(result.current.state.cdpEnabled).toBe(true);
    expect(result.current.state.restartRequired).toBe(true);
    expect(await result.current.openDevTools()).toEqual({ ok: true });
    expect(openDevTools).toHaveBeenCalledTimes(1);
  });

  it("hides in Simple Mode only when developer mode and CDP are completely inactive", () => {
    const inactive = {
      enabled: false,
      cdpEnabled: false,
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
