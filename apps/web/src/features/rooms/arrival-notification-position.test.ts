// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  clearAccountPreferenceKeys,
} from "@/lib/local-preference-keys";

import {
  clearArrivalNotificationPosition,
  clearArrivalNotificationPositions,
  DEFAULT_ARRIVAL_NOTIFICATION_POSITION,
  isArrivalNotificationPosition,
  parseArrivalNotificationPosition,
  readArrivalNotificationPosition,
  useArrivalNotificationPosition,
  writeArrivalNotificationPosition,
} from "./arrival-notification-position";

beforeEach(() => {
  localStorage.clear();
  clearArrivalNotificationPositions();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  clearArrivalNotificationPositions();
});

describe("arrival-notification-position preference", () => {
  it("defaults to top-right and safely falls back on invalid or corrupted values", () => {
    expect(DEFAULT_ARRIVAL_NOTIFICATION_POSITION).toBe("top-right");
    expect(readArrivalNotificationPosition("account-a")).toBe("top-right");

    for (const invalid of [
      null,
      undefined,
      "",
      "center",
      "top-left",
      "TOP-RIGHT",
      "BOTTOM",
      "{}",
      "123",
    ]) {
      expect(isArrivalNotificationPosition(invalid)).toBe(false);
      expect(parseArrivalNotificationPosition(invalid)).toBe("top-right");
    }

    const key = `${ACCOUNT_PREFERENCE_KEY_PREFIXES.arrivalNotificationPosition}account-a`;
    localStorage.setItem(key, "floating-center");
    expect(readArrivalNotificationPosition("account-a")).toBe("top-right");
  });

  it("persists per-account choices across reads and clears on logout cleanup", () => {
    writeArrivalNotificationPosition("account-a", "bottom");
    writeArrivalNotificationPosition("account-b", "top-right");

    expect(readArrivalNotificationPosition("account-a")).toBe("bottom");
    expect(readArrivalNotificationPosition("account-b")).toBe("top-right");
    expect(
      localStorage.getItem(
        `${ACCOUNT_PREFERENCE_KEY_PREFIXES.arrivalNotificationPosition}account-a`,
      ),
    ).toBe("bottom");

    // Ignores invalid runtime writes without clobbering stored choice.
    writeArrivalNotificationPosition("account-a", "invalid" as never);
    expect(readArrivalNotificationPosition("account-a")).toBe("bottom");

    clearAccountPreferenceKeys();
    expect(readArrivalNotificationPosition("account-a")).toBe("top-right");
    expect(readArrivalNotificationPosition("account-b")).toBe("top-right");
  });

  it("updates same-tab hook subscribers immediately and reacts to cross-tab storage events", () => {
    const { result } = renderHook(() =>
      useArrivalNotificationPosition("account-sync"),
    );
    expect(result.current).toBe("top-right");

    act(() => {
      writeArrivalNotificationPosition("account-sync", "bottom");
    });
    expect(result.current).toBe("bottom");

    const key = `${ACCOUNT_PREFERENCE_KEY_PREFIXES.arrivalNotificationPosition}account-sync`;
    act(() => {
      localStorage.setItem(key, "top-right");
      window.dispatchEvent(
        new StorageEvent("storage", { key, newValue: "top-right" }),
      );
    });
    expect(result.current).toBe("top-right");

    act(() => {
      writeArrivalNotificationPosition("account-sync", "bottom");
    });
    expect(result.current).toBe("bottom");

    act(() => {
      clearArrivalNotificationPosition("account-sync");
    });
    expect(result.current).toBe("top-right");
  });

  it("falls back to in-memory storage when localStorage throws and resets to default on sign-out for the same account", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    const { result, unmount } = renderHook(() =>
      useArrivalNotificationPosition("account-blocked"),
    );
    expect(result.current).toBe("top-right");

    act(() => {
      writeArrivalNotificationPosition("account-blocked", "bottom");
    });
    expect(result.current).toBe("bottom");
    expect(readArrivalNotificationPosition("account-blocked")).toBe("bottom");

    // Sign-out preference cleanup must clear the in-memory fallback too.
    act(() => {
      clearAccountPreferenceKeys();
    });
    expect(result.current).toBe("top-right");
    expect(readArrivalNotificationPosition("account-blocked")).toBe(
      "top-right",
    );

    // Also verify full clearLocalAuthenticatedStorage() sign-out path when the
    // same account signs back in.
    act(() => {
      writeArrivalNotificationPosition("account-blocked", "bottom");
    });
    expect(result.current).toBe("bottom");
    unmount();

    clearLocalAuthenticatedStorage();
    const relogin = renderHook(() =>
      useArrivalNotificationPosition("account-blocked"),
    );
    expect(relogin.result.current).toBe("top-right");
    expect(readArrivalNotificationPosition("account-blocked")).toBe(
      "top-right",
    );
    relogin.unmount();
  });
});
