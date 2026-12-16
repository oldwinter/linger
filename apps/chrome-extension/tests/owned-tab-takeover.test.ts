import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ChromeApi,
  ChromeDebuggee,
  ChromeEvent,
  ChromeTab,
} from "../src/chrome-types.js";
import { TAKEOVER_BLOCKED_ERROR } from "../src/constants.js";
import { OwnedTab, type OwnedTabSession } from "../src/owned-tab.js";

function noopEvent<TArgs extends unknown[]>(): ChromeEvent<TArgs> {
  return {
    addListener: () => {},
    removeListener: () => {},
  };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RecordedCommand {
  readonly target: ChromeDebuggee;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function createOwnedTabFixture(
  customSend?: (
    target: ChromeDebuggee,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown> | undefined,
) {
  const tab: ChromeTab = {
    id: 77,
    windowId: 1,
    url: "https://app.example.com/login",
    active: true,
  };
  const sentCommands: RecordedCommand[] = [];
  let detachedCount = 0;

  const api: ChromeApi = {
    runtime: {
      id: "dlcekmdooeiimphejbclfcgfcgdamaee",
      getURL: (p) => `chrome-extension://dlcekmdooeiimphejbclfcgfcgdamaee/${p}`,
      getManifest: () => ({ version: "0.1.1", name: "Linger" }),
      getPlatformInfo: async () => ({ os: "mac" }),
      sendMessage: async () => ({}),
      sendNativeMessage: (_host, _msg, cb) => cb({ ok: true }),
      connectNative: () => {
        throw new Error("not used");
      },
      onInstalled: noopEvent(),
      onStartup: noopEvent(),
      onMessage: noopEvent(),
    },
    extension: {
      isAllowedFileSchemeAccess: async () => true,
    },
    action: {
      setIcon: async () => {},
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
      onClicked: noopEvent(),
    },
    tabs: {
      create: async () => tab,
      get: async () => tab,
      query: async () => [tab],
      update: async () => tab,
      remove: async () => {},
      group: async () => 1,
      ungroup: async () => {},
      onCreated: noopEvent(),
      onRemoved: noopEvent(),
      onUpdated: noopEvent(),
      onActivated: noopEvent(),
    },
    tabGroups: {
      query: async () => [],
      update: async (id) => ({ id, windowId: 1, color: "purple" }),
      onRemoved: noopEvent(),
    },
    windows: {
      get: async (id) => ({ id, type: "normal", state: "normal" }),
      getCurrent: async () => ({ id: 1, type: "normal", state: "normal" }),
      getLastFocused: async () => ({ id: 1, type: "normal", state: "normal" }),
      getAll: async () => [{ id: 1, type: "normal", state: "normal" }],
      update: async (id) => ({ id, type: "normal", state: "normal" }),
      onFocusChanged: noopEvent(),
    },
    debugger: {
      attach: async () => {},
      detach: async () => {
        detachedCount += 1;
      },
      sendCommand: async (target, method, params) => {
        sentCommands.push({ target, method, params });
        const overridden = customSend?.(target, method, params);
        if (overridden !== undefined) {
          return await overridden;
        }
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return { identifier: "overlay-script-1" };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "main-frame" } } };
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 42 };
        }
        if (method === "Runtime.evaluate" && params?.["returnByValue"]) {
          return {
            result: {
              value: { x: 0, y: 0, width: 1280, height: 720, scale: 1, dpr: 2 },
            },
          };
        }
        return {};
      },
      getTargets: async () => [],
      onEvent: noopEvent(),
      onDetach: noopEvent(),
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      session: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
    },
    alarms: {
      create: async () => {},
      clear: async () => true,
      onAlarm: noopEvent(),
    },
  };

  const session: OwnedTabSession = {
    closed: false,
    pausedForTakeover: false,
    tabClaimed: () => {},
    tabReleased: () => {},
    tabClosed: () => {},
    debuggerDetached: () => {},
    cdpEvent: () => {},
    userRequestedStop: () => {},
  };

  const owned = new OwnedTab(api, tab, session, false, true, true);
  return {
    api,
    session,
    tab,
    owned,
    sentCommands,
    getDetachedCount: () => detachedCount,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OwnedTab human takeover screenshot and command privacy barrier (#1208)", () => {
  it("blocks fallback Page.captureScreenshot and skips Page.stopScreencast when pauseForTakeover() cancels screencast while overlay.uninstall() is pending", async () => {
    const startScreencastCalled = createDeferred();
    const uninstallGate = createDeferred();

    const fixture = createOwnedTabFixture((_target, method) => {
      if (method === "Page.startScreencast") {
        startScreencastCalled.resolve();
        return Promise.resolve({});
      }
      if (method === "Page.removeScriptToEvaluateOnNewDocument") {
        return uninstallGate.promise.then(() => ({}));
      }
      if (method === "Page.captureScreenshot") {
        return Promise.resolve({ data: "SYNTHETIC_TAKEOVER_SCREEN_BASE64" });
      }
      return undefined;
    });

    await fixture.owned.attach("1.3");
    const screenshotPromise = fixture.owned.sendCommand(
      undefined,
      "Page.captureScreenshot",
      { format: "jpeg", quality: 80 },
    );

    await startScreencastCalled.promise;

    // Trigger human takeover while overlay.uninstall() hangs on IPC round-trip.
    const pausePromise = fixture.owned.pauseForTakeover(10, "active");
    expect(fixture.owned.pausedForTakeover).toBe(true);

    await expect(screenshotPromise).rejects.toThrow(TAKEOVER_BLOCKED_ERROR);

    const methodsSent = fixture.sentCommands.map((c) => c.method);
    expect(methodsSent).not.toContain("Page.captureScreenshot");
    expect(methodsSent).not.toContain("Page.stopScreencast");

    uninstallGate.resolve();
    await pausePromise;
    expect(fixture.getDetachedCount()).toBe(1);
    expect(fixture.sentCommands.map((c) => c.method)).not.toContain(
      "Page.captureScreenshot",
    );
    expect(fixture.sentCommands.map((c) => c.method)).not.toContain(
      "Page.stopScreencast",
    );
  });

  it("rejects without leaking rescaled pixels or issuing native fallback when takeover starts during rescaleScreenshotResult()", async () => {
    for (const decodeShouldFail of [false, true]) {
      const bitmapEntered = createDeferred();
      const bitmapGate = createDeferred();
      const uninstallGate = createDeferred();
      let captureCount = 0;

      vi.stubGlobal(
        "OffscreenCanvas",
        class FakeOffscreenCanvas {
          getContext() {
            return { drawImage: () => {} };
          }
          async convertToBlob() {
            return {
              arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
            };
          }
        },
      );
      vi.stubGlobal("createImageBitmap", async () => {
        bitmapEntered.resolve();
        await bitmapGate.promise;
        if (decodeShouldFail) {
          throw new Error("simulated decode error");
        }
        return { width: 2560, height: 1440, close: () => {} };
      });

      const fixture = createOwnedTabFixture((_target, method) => {
        if (method === "Page.captureScreenshot") {
          captureCount += 1;
          return Promise.resolve({ data: btoa("raw-frame-pixels") });
        }
        if (method === "Page.removeScriptToEvaluateOnNewDocument") {
          return uninstallGate.promise.then(() => ({}));
        }
        return undefined;
      });

      await fixture.owned.attach("1.3");
      const screenshotPromise = fixture.owned.sendCommand(
        undefined,
        "Page.captureScreenshot",
        {
          format: "png",
          clip: { x: 20, y: 20, width: 300, height: 200, scale: 0.5 },
        },
      );

      await bitmapEntered.promise;
      const pausePromise = fixture.owned.pauseForTakeover(10, "active");
      bitmapGate.resolve();

      await expect(screenshotPromise).rejects.toThrow(TAKEOVER_BLOCKED_ERROR);
      // Never invokes a second native-clip Page.captureScreenshot after takeover.
      expect(captureCount).toBe(1);

      uninstallGate.resolve();
      await pausePromise;
      vi.unstubAllGlobals();
    }
  });

  it("drops in-flight Page.captureScreenshot frames (normal and JS-dialog paths) when takeover starts before CDP resolves", async () => {
    for (const withDialog of [false, true]) {
      const shotEntered = createDeferred();
      const shotGate = createDeferred<{ data: string }>();
      const uninstallGate = createDeferred();

      const fixture = createOwnedTabFixture((_target, method) => {
        if (method === "Page.captureScreenshot") {
          shotEntered.resolve();
          return shotGate.promise;
        }
        if (method === "Page.removeScriptToEvaluateOnNewDocument") {
          return uninstallGate.promise.then(() => ({}));
        }
        return undefined;
      });

      await fixture.owned.attach("1.3");
      if (withDialog) {
        fixture.owned.didReceiveDebuggerEvent(
          { tabId: 77 },
          "Page.javascriptDialogOpening",
          { type: "alert", message: "Enter code" },
        );
      }

      const screenshotPromise = fixture.owned.sendCommand(
        undefined,
        "Page.captureScreenshot",
        { format: "png" },
      );

      await shotEntered.promise;
      const pausePromise = fixture.owned.pauseForTakeover(10, "active");
      shotGate.resolve({ data: "SYNTHETIC_TAKEOVER_SCREEN_BASE64" });

      await expect(screenshotPromise).rejects.toThrow(TAKEOVER_BLOCKED_ERROR);

      uninstallGate.resolve();
      await pausePromise;
    }
  });

  it("fails closed on in-flight non-screenshot DOM/Runtime commands after takeover and preserves detached error on non-takeover dispose()", async () => {
    // 1. In-flight Runtime.evaluate must not return sensitive DOM values once takeover begins.
    const evalEntered = createDeferred();
    const evalGate = createDeferred<{ result: { value: string } }>();
    const uninstallGate = createDeferred();

    const takeoverFixture = createOwnedTabFixture((_target, method, params) => {
      if (method === "Runtime.evaluate" && params?.["expression"] === "otp") {
        evalEntered.resolve();
        return evalGate.promise;
      }
      if (method === "Page.removeScriptToEvaluateOnNewDocument") {
        return uninstallGate.promise.then(() => ({}));
      }
      return undefined;
    });

    await takeoverFixture.owned.attach("1.3");
    const evalPromise = takeoverFixture.owned.sendCommand(
      undefined,
      "Runtime.evaluate",
      { expression: "otp" },
    );

    await evalEntered.promise;
    const pausePromise = takeoverFixture.owned.pauseForTakeover(10, "active");
    evalGate.resolve({ result: { value: "123456" } });

    await expect(evalPromise).rejects.toThrow(TAKEOVER_BLOCKED_ERROR);
    uninstallGate.resolve();
    await pausePromise;

    // 2. Non-takeover dispose() during screencast aborts with detached error (not takeover error)
    //    and skips fallback captureScreenshot / stopScreencast.
    const scEntered = createDeferred();
    const disposeUninstallGate = createDeferred();
    const disposeFixture = createOwnedTabFixture((_target, method) => {
      if (method === "Page.startScreencast") {
        scEntered.resolve();
        return Promise.resolve({});
      }
      if (method === "Page.removeScriptToEvaluateOnNewDocument") {
        return disposeUninstallGate.promise.then(() => ({}));
      }
      return undefined;
    });

    await disposeFixture.owned.attach("1.3");
    const disposedShot = disposeFixture.owned.sendCommand(
      undefined,
      "Page.captureScreenshot",
      { format: "jpeg", quality: 80 },
    );

    await scEntered.promise;
    const disposePromise = disposeFixture.owned.dispose();

    await expect(disposedShot).rejects.toThrow(
      "Screenshot aborted: tab debugger detached",
    );
    expect(disposeFixture.sentCommands.map((c) => c.method)).not.toContain(
      "Page.captureScreenshot",
    );
    expect(disposeFixture.sentCommands.map((c) => c.method)).not.toContain(
      "Page.stopScreencast",
    );

    disposeUninstallGate.resolve();
    await disposePromise;
  });
});

it("refuses commands during the post-attach URL check and after disposal", async () => {
  const { owned, api, tab, sentCommands } = createOwnedTabFixture();
  const gate = createDeferred<ChromeTab>();
  const checking = createDeferred();
  vi.spyOn(api.tabs, "get")
    .mockResolvedValueOnce(tab)
    .mockImplementationOnce(() => {
      checking.resolve();
      return gate.promise;
    });
  const pending = owned.attach("1.3");
  await checking.promise;
  await expect(
    owned.sendCommand(undefined, "Runtime.evaluate"),
  ).rejects.toThrow(/not attached/u);
  gate.resolve({ ...tab, url: "chrome://settings" });
  await expect(pending).rejects.toThrow(/restricted/u);
  await owned.dispose();
  await expect(
    owned.sendCommand(undefined, "Runtime.evaluate"),
  ).rejects.toThrow(/not attached/u);
  expect(sentCommands).toEqual([]);
});

it("drops raw network metadata before forwarding debugger events", async () => {
  const { owned, session } = createOwnedTabFixture();
  const relay = vi.spyOn(session, "cdpEvent");
  await owned.attach("1.3");
  for (const method of [
    "Network.requestWillBeSentExtraInfo",
    "Network.responseReceivedExtraInfo",
    "Fetch.requestPaused",
  ]) {
    owned.didReceiveDebuggerEvent({ tabId: 77 }, method, {
      headers: { Cookie: "private" },
      headersText: "private",
    });
  }
  expect(relay).not.toHaveBeenCalled();
  owned.didReceiveDebuggerEvent({ tabId: 77 }, "Page.loadEventFired", {});
  expect(relay).toHaveBeenCalledTimes(1);
  await owned.dispose();
});
