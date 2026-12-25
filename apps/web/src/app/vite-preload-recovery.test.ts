import { afterEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import {
  installVitePreloadRecovery,
  withLocalPreloadRetry,
  withVitePreloadRecoverySuppressed,
} from "./vite-preload-recovery";

describe("Vite preload recovery", () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );

  afterEach(() => {
    vi.useRealTimers();
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    }
  });
  it("preserves global recovery across consecutive local failures and a successful retry", async () => {
    vi.useFakeTimers();
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    const stop = installVitePreloadRecovery({
      buildId: "local",
      eventTarget,
      reload,
      storage,
    });
    for (let i = 0; i < 2; i++) {
      const failure = createPreloadError("module unavailable");
      await expect(
        withLocalPreloadRetry(async () => {
          eventTarget.dispatchEvent(failure);
          expect(failure.defaultPrevented).toBe(false);
          throw failure.payload;
        }),
      ).rejects.toBe(failure.payload);
      await vi.runAllTimersAsync();
    }
    await expect(withLocalPreloadRetry(async () => "loaded")).resolves.toBe(
      "loaded",
    );
    expect(reload).not.toHaveBeenCalled();
    expect(storage.length).toBe(0);
    eventTarget.dispatchEvent(createPreloadError("module unavailable"));
    expect(reload).toHaveBeenCalledOnce();
    stop();
  });

  it("recovers an unrelated import even when its error text matches a pending local import", async () => {
    vi.useFakeTimers();
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    const stop = installVitePreloadRecovery({
      buildId: "concurrent",
      eventTarget,
      reload,
      storage,
    });
    const first = createPreloadError("module unavailable");
    const other = createPreloadError("module unavailable");
    let finish!: () => void;
    const pending = withLocalPreloadRetry(
      () =>
        new Promise<void>((_, reject) => {
          finish = () => {
            eventTarget.dispatchEvent(first);
            reject(first.payload);
          };
        }),
    );
    eventTarget.dispatchEvent(other);
    await vi.runAllTimersAsync();
    expect(reload).toHaveBeenCalledOnce();
    finish();
    await expect(pending).rejects.toBe(first.payload);
    await vi.runAllTimersAsync();
    expect(first.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
    stop();
  });
  it("reloads once when the current build loses a lazy chunk", () => {
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    const stop = installVitePreloadRecovery({
      buildId: "https://web.example/assets/index-build-a.js",
      eventTarget,
      reload,
      storage,
    });

    const firstFailure = createPreloadError(
      "Failed to fetch dynamically imported module: https://web.example/assets/wiki-build-a.js",
    );
    eventTarget.dispatchEvent(firstFailure);

    expect(firstFailure.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledOnce();

    const repeatedFailure = createPreloadError(
      "Failed to fetch dynamically imported module: https://web.example/assets/wiki-build-a.js",
    );
    eventTarget.dispatchEvent(repeatedFailure);

    expect(repeatedFailure.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
    stop();
  });

  it("allows a later build to recover in the same browser tab", () => {
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    storage.setItem(
      "linger.web.vite-preload-recovery.v1",
      "https://web.example/assets/index-build-a.js",
    );

    installVitePreloadRecovery({
      buildId: "https://web.example/assets/index-build-b.js",
      eventTarget,
      reload,
      storage,
    });
    const failure = createPreloadError(
      "Failed to fetch dynamically imported module: https://web.example/assets/wiki-build-b.js",
    );

    eventTarget.dispatchEvent(failure);

    expect(failure.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("only accesses session storage during recovery and retries after access is restored", () => {
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    const get = vi
      .fn(() => storage)
      .mockImplementationOnce(() => {
        throw new DOMException("Storage is disabled", "SecurityError");
      });
    defineGlobalProperty(globalThis, "sessionStorage", { get });
    const stop = installVitePreloadRecovery({
      buildId: "a",
      eventTarget,
      reload,
    });
    expect(get).not.toHaveBeenCalled();

    const blocked = createPreloadError("blocked");
    eventTarget.dispatchEvent(blocked);
    expect(blocked.defaultPrevented).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    eventTarget.dispatchEvent(createPreloadError("restored"));
    eventTarget.dispatchEvent(createPreloadError("repeated"));
    expect(reload).toHaveBeenCalledOnce();
    stop();
  });

  it("does not reload without saving the recovery marker", () => {
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    const stop = installVitePreloadRecovery({
      buildId: "a",
      eventTarget,
      reload,
      storage,
    });
    const failure = createPreloadError("failed");
    eventTarget.dispatchEvent(failure);
    expect(failure.defaultPrevented).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    stop();
  });

  it("leaves the error to the route boundary when session storage is unavailable", () => {
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    vi.spyOn(storage, "getItem").mockImplementation(() => {
      throw new DOMException("Storage is disabled", "SecurityError");
    });
    installVitePreloadRecovery({
      buildId: "https://web.example/assets/index-build-a.js",
      eventTarget,
      reload,
      storage,
    });
    const failure = createPreloadError(
      "Failed to fetch dynamically imported module: https://web.example/assets/wiki-build-a.js",
    );

    eventTarget.dispatchEvent(failure);

    expect(failure.defaultPrevented).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("skips reload when the browser is offline", () => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { onLine: false },
    });
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    const stop = installVitePreloadRecovery({
      buildId: "https://web.example/assets/index-build-a.js",
      eventTarget,
      reload,
      storage,
    });

    const failure = createPreloadError(
      "Failed to fetch dynamically imported module: https://web.example/assets/full-page-route-error-view.js",
    );
    eventTarget.dispatchEvent(failure);

    expect(failure.defaultPrevented).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(storage.getItem("linger.web.vite-preload-recovery.v1")).toBeNull();
    stop();
  });

  it("skips reload while error-surface chunk loads are suppressed and resumes afterward", async () => {
    const eventTarget = new EventTarget();
    const reload = vi.fn();
    const storage = createStorage();
    const stop = installVitePreloadRecovery({
      buildId: "https://web.example/assets/index-build-a.js",
      eventTarget,
      reload,
      storage,
    });

    await expect(
      withVitePreloadRecoverySuppressed(async () => {
        const suppressedFailure = createPreloadError(
          "Failed to fetch dynamically imported module: https://web.example/assets/full-page-route-error-view.js",
        );
        eventTarget.dispatchEvent(suppressedFailure);
        expect(suppressedFailure.defaultPrevented).toBe(false);
        expect(reload).not.toHaveBeenCalled();
        throw new Error("chunk offline");
      }),
    ).rejects.toThrow("chunk offline");

    expect(storage.getItem("linger.web.vite-preload-recovery.v1")).toBeNull();

    const regularFailure = createPreloadError(
      "Failed to fetch dynamically imported module: https://web.example/assets/wiki-build-a.js",
    );
    eventTarget.dispatchEvent(regularFailure);
    expect(regularFailure.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    stop();
  });
});

function createPreloadError(message: string) {
  return Object.assign(new Event("vite:preloadError", { cancelable: true }), {
    payload: new Error(message),
  });
}

function createStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}
