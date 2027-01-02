import { describe, expect, it, vi } from "vitest";

import { bootstrapBrowserApp } from "./browser-bootstrap";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

describe("bootstrapBrowserApp (C-23 parallel startup)", () => {
  it("starts router/session bootstrap before restoreLanguage settles and commits render only after language is ready", async () => {
    const languageGate = deferred<void>();
    const order: string[] = [];

    const onLanguageReady = vi.fn(() => {
      order.push("language-ready");
    });
    const prepareApp = vi.fn(() => {
      order.push("prepare-app");
      return { routerId: "router-1" };
    });
    const renderApp = vi.fn((app: { routerId: string }) => {
      order.push(`render-app:${app.routerId}`);
    });
    const onError = vi.fn();

    const boot = bootstrapBrowserApp({
      onError,
      onLanguageReady,
      prepareApp,
      renderApp,
      restoreLanguage: () => {
        order.push("restore-language-start");
        return languageGate.promise.then(() => {
          order.push("restore-language-done");
        });
      },
    });

    // Both language restoration and app/router bootstrap kick off immediately
    // on the same tick, without waiting for the locale chunk to settle.
    expect(order).toEqual(["restore-language-start", "prepare-app"]);
    expect(prepareApp).toHaveBeenCalledTimes(1);
    expect(onLanguageReady).not.toHaveBeenCalled();
    expect(renderApp).not.toHaveBeenCalled();

    // Flush microtasks while restoreLanguage is still pending: render must stay gated.
    await Promise.resolve();
    await Promise.resolve();
    expect(renderApp).not.toHaveBeenCalled();

    languageGate.resolve();
    await boot;

    expect(order).toEqual([
      "restore-language-start",
      "prepare-app",
      "restore-language-done",
      "language-ready",
      "render-app:router-1",
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("defers onError until restoreLanguage settles when prepareApp throws synchronously", async () => {
    const languageGate = deferred<void>();
    const order: string[] = [];
    const boom = new Error("bootstrap failed");
    const onError = vi.fn(() => {
      order.push("on-error");
    });
    const renderApp = vi.fn();

    const boot = bootstrapBrowserApp({
      onError,
      onLanguageReady: () => {
        order.push("language-ready");
      },
      prepareApp: () => {
        order.push("prepare-throw");
        throw boom;
      },
      renderApp,
      restoreLanguage: () => languageGate.promise,
    });

    expect(order).toEqual(["prepare-throw"]);
    expect(onError).not.toHaveBeenCalled();

    languageGate.resolve();
    await boot;

    expect(order).toEqual(["prepare-throw", "language-ready", "on-error"]);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(renderApp).not.toHaveBeenCalled();
  });

  it("still renders the app when onLanguageReady throws synchronously or returns a rejected promise", async () => {
    const onError = vi.fn();
    const renderApp = vi.fn();

    await expect(
      bootstrapBrowserApp({
        onError,
        onLanguageReady: () => {
          throw new Error("language.set sync boom");
        },
        prepareApp: () => ({ id: "app-sync" }),
        renderApp,
        restoreLanguage: async () => undefined,
      }),
    ).resolves.toBeUndefined();

    expect(renderApp).toHaveBeenCalledWith({ id: "app-sync" });
    expect(onError).not.toHaveBeenCalled();

    renderApp.mockClear();
    await expect(
      bootstrapBrowserApp({
        onError,
        onLanguageReady: () => Promise.reject(new Error("language.set async")),
        prepareApp: () => ({ id: "app-async" }),
        renderApp,
        restoreLanguage: async () => undefined,
      }),
    ).resolves.toBeUndefined();

    expect(renderApp).toHaveBeenCalledWith({ id: "app-async" });
    expect(onError).not.toHaveBeenCalled();
  });
});
