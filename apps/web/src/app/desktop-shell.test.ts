// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  desktopDiagnostics,
  desktopLocalServerCheck,
  desktopPlatform,
  focusDesktopWindow,
  isDesktopShell,
  markDesktopShell,
  subscribeDesktopPocketNoteUpdated,
  subscribeDesktopWindowNavigate,
  useDesktopLocalWorkspaceState,
} from "./desktop-shell";

const desktop = window as { lingerDesktop?: unknown };

describe("desktop shell", () => {
  afterEach(() => {
    delete desktop.lingerDesktop;
    vi.restoreAllMocks();
  });

  it("leaves the web layout alone in a browser", () => {
    const root = document.createElement("html");
    markDesktopShell(root);
    expect(isDesktopShell()).toBe(false);
    expect(desktopPlatform()).toBeUndefined();
    expect(root).not.toHaveAttribute("data-desktop-shell");
  });

  it("marks the page inside the desktop app", () => {
    desktop.lingerDesktop = {};
    const root = document.createElement("html");
    markDesktopShell(root);
    expect(isDesktopShell()).toBe(true);
    expect(root).toHaveAttribute("data-desktop-shell", "");
  });

  it("validates the desktop shell platform", () => {
    desktop.lingerDesktop = { platform: "darwin" };
    expect(desktopPlatform()).toBe("darwin");
    desktop.lingerDesktop = { platform: "win32" };
    expect(desktopPlatform()).toBe("win32");
    desktop.lingerDesktop = { platform: "linux" };
    expect(desktopPlatform()).toBe("linux");
    desktop.lingerDesktop = { platform: "freebsd" };
    expect(desktopPlatform()).toBeUndefined();
  });

  it("catches synchronous throws and async rejections from preload wake bridges in focusDesktopWindow", () => {
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
    desktop.lingerDesktop = {
      window: {
        showAndFocus: () => {
          throw new Error("sync IPC bridge failure");
        },
      },
    };
    expect(() => focusDesktopWindow()).not.toThrow();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    desktop.lingerDesktop = {
      window: {
        showAndFocus: () => Promise.reject(new Error("async IPC failure")),
      },
    };
    expect(() => focusDesktopWindow()).not.toThrow();
    expect(focusSpy).toHaveBeenCalledTimes(2);
  });

  it("degrades useDesktopLocalWorkspaceState safely when localServer.owned or localAccount.available throws synchronously or returns a non-Promise (#3748 P1-F)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Sync throw in localServer.owned() degrades to "remote" with 0 uncaught throws.
    desktop.lingerDesktop = {
      localServer: {
        owned: vi.fn(() => {
          throw new Error("sync localServer.owned boom");
        }),
      },
    };
    const first = renderHook(() => useDesktopLocalWorkspaceState());
    await waitFor(() => expect(first.result.current).toBe("remote"));
    first.unmount();

    // Sync throw in localAccount.available() fallback degrades to "remote".
    desktop.lingerDesktop = {
      localAccount: {
        available: vi.fn(() => {
          throw new Error("sync localAccount.available boom");
        }),
      },
    };
    const second = renderHook(() => useDesktopLocalWorkspaceState());
    await waitFor(() => expect(second.result.current).toBe("remote"));
    second.unmount();

    // Non-Promise boolean return resolves cleanly to "local".
    desktop.lingerDesktop = {
      localServer: {
        owned: vi.fn(() => true as unknown as Promise<boolean>),
      },
    };
    const third = renderHook(() => useDesktopLocalWorkspaceState());
    await waitFor(() => expect(third.result.current).toBe("local"));
    third.unmount();

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("guards preload listeners and window focus against sync throws and bad unsubscribes (#3748 P1-F)", () => {
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
    desktop.lingerDesktop = {
      window: {
        showAndFocus: vi.fn(() => {
          throw new Error("sync focus boom");
        }),
        onNavigate: vi.fn(() => {
          throw new Error("sync onNavigate boom");
        }),
      },
      pocketNotes: {
        onUpdated: vi.fn(() => () => {
          throw new Error("pocketNotes unsubscribe boom");
        }),
      },
    };

    expect(() => focusDesktopWindow()).not.toThrow();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    const offNav = subscribeDesktopWindowNavigate(vi.fn());
    expect(() => offNav()).not.toThrow();

    const offPocket = subscribeDesktopPocketNoteUpdated(vi.fn());
    expect(() => offPocket()).not.toThrow();
  });

  it("wraps desktopLocalServerCheck and desktopDiagnostics thunks so sync throws become rejected promises", async () => {
    desktop.lingerDesktop = {
      localServer: {
        owned: vi.fn(() => {
          throw new Error("localServer.owned sync boom");
        }),
      },
      diagnostics: {
        save: vi.fn(() => {
          throw new Error("diagnostics.save sync boom");
        }),
      },
    };
    const checkOwned = desktopLocalServerCheck();
    expect(checkOwned).toBeTypeOf("function");
    await expect(checkOwned!()).rejects.toThrow("localServer.owned sync boom");

    const diag = desktopDiagnostics();
    expect(diag).toBeDefined();
    await expect(diag!.save()).rejects.toThrow("diagnostics.save sync boom");

    desktop.lingerDesktop = {
      localAccount: {
        available: vi.fn(() => {
          throw new Error("localAccount.available sync boom");
        }),
      },
    };
    const checkFallback = desktopLocalServerCheck();
    expect(checkFallback).toBeTypeOf("function");
    await expect(checkFallback!()).rejects.toThrow(
      "localAccount.available sync boom",
    );
  });
});
