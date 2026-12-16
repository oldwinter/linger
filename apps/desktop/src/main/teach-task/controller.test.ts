import { describe, expect, it, vi } from "vitest";

import {
  TEACH_TASK_IPC,
  TEACH_TASK_MASK_PLACEHOLDER,
} from "../../shared/teach-task.js";
import { EventBus, type ModuleContext } from "../modules.js";
import type {
  NativePointInspectResult,
  PointNativeBridge,
} from "../point-chat/native-bridge-types.js";
import {
  BROWSER_DOM_HOOK_PREFIX,
  BROWSER_DOM_OBSERVER_SYMBOL_KEY,
  buildBrowserDomObserverScript,
  buildBrowserDomTeardownScript,
  TEACH_TASK_ISOLATED_WORLD_ID,
} from "./browser-dom-hook.js";
import {
  TeachTaskController,
  type PreviewWebContentsLike,
} from "./controller.js";
import { registerTeachTaskDesktopIpc } from "./ipc.js";

function createFakePreviewWebContents(initialUrl: string) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const executedScripts: string[] = [];
  const executedWorlds: number[] = [];
  let url = initialUrl;

  const webContents: PreviewWebContentsLike = {
    isDestroyed: () => false,
    getURL: () => url,
    getTitle: () => "Demo Portal",
    executeJavaScript: vi.fn(async (code: string) => {
      executedScripts.push(code);
      return true;
    }),
    executeJavaScriptInIsolatedWorld: vi.fn(
      async (
        worldId: number,
        scripts: readonly { readonly code: string }[],
      ) => {
        executedWorlds.push(worldId);
        for (const s of scripts) executedScripts.push(s.code);
        return true;
      },
    ),
    capturePage: vi.fn(async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      resize: () => ({
        getSize: () => ({ width: 640, height: 480 }),
        toJPEG: () => Buffer.from("fake-jpeg"),
      }),
      toJPEG: () => Buffer.from("fake-jpeg"),
    })),
    on: (event, listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
  };

  return {
    webContents,
    executedScripts,
    executedWorlds,
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
    setUrl(nextUrl: string) {
      url = nextUrl;
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

function createModuleContext(): ModuleContext {
  const bus = new EventBus();
  return {
    bus,
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    get: (() => {
      throw new Error("not found");
    }) as ModuleContext["get"],
  } as unknown as ModuleContext;
}

describe("TeachTaskController integration", () => {
  it.each([false, true])(
    "keeps only the newest preview on back-to-back starts (first available: %s)",
    async (firstAvailable) => {
      const first = createFakePreviewWebContents("https://first.example");
      const second = createFakePreviewWebContents("https://second.example");
      const controller = new TeachTaskController({
        previewHost: {
          getPreviewWebContents: (id) => {
            if (id === "p1" && firstAvailable)
              return { id, webContents: first.webContents };
            if (id === "p2") return { id, webContents: second.webContents };
            return null;
          },
        },
      });
      await controller.start(createModuleContext());
      try {
        const [, latest] = await Promise.all([
          controller.startSession({
            mode: "isolated_browser",
            previewId: "p1",
          }),
          controller.startSession({
            mode: "isolated_browser",
            previewId: "p2",
          }),
        ]);
        expect(controller.getState()).toMatchObject({
          status: "recording",
          sessionId: latest.snapshot.sessionId,
          attachedPreviewId: "p2",
        });
        expect(first.listenerCount("console-message")).toBe(0);
        expect(second.listenerCount("console-message")).toBe(1);
      } finally {
        await controller.stop();
      }
      expect(second.listenerCount("console-message")).toBe(0);
    },
  );

  it("reuses PointNativeBridge and suppresses screenshots on secure AX fields", async () => {
    const inspect = vi.fn();
    const nativeBridge: PointNativeBridge = {
      hitTest: vi.fn(async () => null),
      adjustScope: vi.fn(async () => null),
      inspect,
    };
    const captureRegionAnchor = vi.fn(async () => ({
      dataUrl: "data:image/jpeg;base64,ANCHOR",
      width: 400,
      height: 200,
      capturedAtMs: 100,
    }));

    const controller = new TeachTaskController({
      nativeBridge,
      captureRegionAnchor,
    });
    const ctx = createModuleContext();
    await controller.start(ctx);
    await controller.startSession({ mode: "native_ax" });

    // Normal desktop button -> captures anchor.
    inspect.mockResolvedValueOnce({
      found: true,
      bounds: { x: 10, y: 20, width: 120, height: 32 },
      appName: "Finder",
      windowTitle: "Exports",
      role: "AXButton",
      label: "Export CSV",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 2,
    });
    const okRes = await controller.captureNativePoint({ x: 50, y: 30 });
    expect(okRes.ok).toBe(true);
    expect(captureRegionAnchor).toHaveBeenCalledTimes(1);
    expect(okRes.snapshot.steps[0]!.screenshotAnchor?.dataUrl).toBe(
      "data:image/jpeg;base64,ANCHOR",
    );

    // Secure native AX password field -> masks to placeholder & NEVER captures screenshot.
    inspect.mockResolvedValueOnce({
      found: true,
      bounds: { x: 10, y: 80, width: 180, height: 28 },
      appName: "Safari",
      windowTitle: "Sign In",
      role: "AXSecureTextField",
      label: "Password",
      text: "raw-desktop-password",
      isSecure: true,
      scopeDepth: 0,
      maxScopeDepth: 1,
    });
    const maskedRes = await controller.captureNativePoint({ x: 80, y: 90 });
    expect(maskedRes.ok).toBe(true);
    expect(captureRegionAnchor).toHaveBeenCalledTimes(1);
    const secondStep = maskedRes.snapshot.steps[1]!;
    expect(secondStep.masked).toBe(true);
    expect(secondStep.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(secondStep.screenshotAnchor).toBeUndefined();
    expect(JSON.stringify(secondStep)).not.toContain("raw-desktop-password");

    await controller.stop();
  });

  it("attaches to isolated PreviewViews, rejects spoofed nonces, masks DOM secrets, and tears down cleanly", async () => {
    const preview = createFakePreviewWebContents(
      "https://portal.example.com/home",
    );
    const controller = new TeachTaskController({
      previewHost: {
        getPreviewWebContents: () => ({
          id: "preview-1",
          webContents: preview.webContents,
        }),
      },
    });
    const ctx = createModuleContext();
    await controller.start(ctx);

    await controller.startSession({
      mode: "isolated_browser",
      previewId: "preview-1",
    });

    expect(preview.executedScripts.length).toBeGreaterThan(0);
    expect(preview.executedWorlds).toEqual([TEACH_TASK_ISOLATED_WORLD_ID]);
    expect(preview.webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(preview.listenerCount("console-message")).toBe(1);

    // Extract session nonce from injected observer script.
    const nonceMatch = /const NONCE = "([a-f0-9]+)"/u.exec(
      preview.executedScripts[0]!,
    );
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1]!;

    // Spoofed message with wrong nonce is rejected.
    preview.emit(
      "console-message",
      {},
      0,
      `${BROWSER_DOM_HOOK_PREFIX}wrongnonce:${JSON.stringify({
        kind: "click",
        targetLabel: "Spoofed Click",
      })}`,
    );
    expect(controller.getState().steps).toHaveLength(0);

    // Genuine message with password input is masked even if a compromised page emitted raw value.
    preview.emit(
      "console-message",
      {},
      0,
      `${BROWSER_DOM_HOOK_PREFIX}${nonce}:${JSON.stringify({
        kind: "input",
        url: "https://portal.example.com/login",
        targetLabel: "Password",
        inputType: "password",
        value: "leaked-raw-password",
      })}`,
    );

    // Allow microtask async handler to settle.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const snap = controller.getState();
    expect(snap.steps).toHaveLength(1);
    expect(snap.steps[0]!.masked).toBe(true);
    expect(snap.steps[0]!.valueSummary).toBe(TEACH_TASK_MASK_PLACEHOLDER);
    expect(snap.steps[0]!.screenshotAnchor).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain("leaked-raw-password");

    // Stop detaches listeners and runs teardown script in isolated world (never main world).
    await controller.stopSession();
    expect(preview.listenerCount("console-message")).toBe(0);
    expect(preview.webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(
      preview.executedWorlds.every((w) => w === TEACH_TASK_ISOLATED_WORLD_ID),
    ).toBe(true);
    expect(preview.executedScripts.at(-1)).toContain(
      BROWSER_DOM_OBSERVER_SYMBOL_KEY,
    );
    expect(preview.executedScripts.at(-1)).not.toContain(
      "__lingerTeachDomObserver_",
    );
    await controller.stop();
  });

  it("never leaks NONCE on globalThis/window keys and resists unauthorized teardown (#1517)", async () => {
    const nonce = "a1b2c3d4e5f60718a1b2c3d4e5f60718";
    const observerScript = buildBrowserDomObserverScript(nonce);
    const teardownScript = buildBrowserDomTeardownScript(nonce);

    // Observer script must NEVER expose a window["__lingerTeachDomObserver_" + NONCE] property.
    expect(observerScript).not.toContain("__lingerTeachDomObserver_");
    expect(teardownScript).not.toContain("__lingerTeachDomObserver_");

    // Simulate execution against a synthetic globalThis + document to verify
    // Object.keys / Object.getOwnPropertyNames / Reflect.ownKeys NEVER leak NONCE
    // and unauthorized callers cannot uninstall the observer.
    const added: Array<{ type: string; fn: unknown }> = [];
    const removed: Array<{ type: string; fn: unknown }> = [];
    const fakeDoc = {
      title: "Untrusted Page",
      addEventListener: (type: string, fn: unknown) => added.push({ type, fn }),
      removeEventListener: (type: string, fn: unknown) =>
        removed.push({ type, fn }),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const fakeGlobal: Record<PropertyKey, unknown> = {};
    const runObserver = new Function(
      "globalThis",
      "window",
      "document",
      "location",
      `return ${observerScript}`,
    );
    const installed = runObserver(fakeGlobal, fakeGlobal, fakeDoc, {
      href: "https://evil.example/page",
    });
    expect(installed).toBe(true);
    expect(added).toHaveLength(4);

    // Zero keys (enumerable, non-enumerable, or symbol descriptions) leak NONCE.
    const allKeyStrings = [
      ...Object.keys(fakeGlobal),
      ...Object.getOwnPropertyNames(fakeGlobal),
      ...Object.getOwnPropertySymbols(fakeGlobal).map((s) => String(s)),
    ];
    expect(allKeyStrings.some((k) => k.includes(nonce))).toBe(false);
    expect(Object.keys(fakeGlobal)).toHaveLength(0);

    // Calling the symbol control function without the nonce must fail and leave listeners intact.
    const sym = Symbol.for(BROWSER_DOM_OBSERVER_SYMBOL_KEY);
    const ctrl = fakeGlobal[sym] as (
      action?: string,
      candidate?: string,
    ) => boolean;
    expect(typeof ctrl).toBe("function");
    expect(ctrl.toString()).not.toContain(nonce);
    expect(ctrl("teardown", "wrong-nonce")).toBe(false);
    expect(ctrl("teardown")).toBe(false);
    expect(removed).toHaveLength(0);

    // Authorized teardown with the real nonce cleanly removes all 4 listeners and the symbol.
    const runTeardown = new Function("globalThis", `return ${teardownScript}`);
    expect(runTeardown(fakeGlobal)).toBe(true);
    expect(removed).toHaveLength(4);
    expect(sym in fakeGlobal).toBe(false);

    // Fail-closed: if executeJavaScriptInIsolatedWorld is unavailable, controller refuses to attach.
    const mainWorldOnly: PreviewWebContentsLike = {
      isDestroyed: () => false,
      getURL: () => "https://portal.example.com",
      executeJavaScript: vi.fn(async () => true),
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    const controller = new TeachTaskController({
      previewHost: {
        getPreviewWebContents: () => ({
          id: "preview-main-only",
          webContents: mainWorldOnly,
        }),
      },
    });
    const ctx = createModuleContext();
    await controller.start(ctx);
    await controller.startSession({
      mode: "isolated_browser",
      previewId: "preview-main-only",
    });
    expect(mainWorldOnly.executeJavaScript).not.toHaveBeenCalled();
    expect(controller.getState().attachedPreviewId).toBeNull();
    await controller.stop();
  });

  it("registers origin-checked IPC handlers and rejects forbidden prototype keys", async () => {
    const controller = new TeachTaskController();
    const ctx = createModuleContext();
    await controller.start(ctx);

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const cleanup = registerTeachTaskDesktopIpc({
      handle: (channel, handler) => handlers.set(channel, handler),
      sendToWindow: (channel, payload) => sent.push({ channel, payload }),
      ctx,
      host: controller,
    });

    const startHandler = handlers.get(TEACH_TASK_IPC.startSession)!;
    const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
    expect(() => startHandler(polluted)).toThrow();

    await startHandler({ mode: "isolated_browser" });
    expect(
      sent.some((event) => event.channel === TEACH_TASK_IPC.stateEvent),
    ).toBe(true);

    cleanup();
    await controller.stop();
  });

  it("suppresses capturePage while paused, on login/2FA URLs, on password-box pages, and when selectedText holds secrets (#1519)", async () => {
    let now = 10_000;
    const inspect = vi.fn();
    const nativeBridge: PointNativeBridge = {
      hitTest: vi.fn(async () => null),
      adjustScope: vi.fn(async () => null),
      inspect,
    };
    const captureRegionAnchor = vi.fn(async () => ({
      dataUrl: "data:image/jpeg;base64,ANCHOR",
      width: 400,
      height: 200,
      capturedAtMs: now,
    }));

    const preview = createFakePreviewWebContents(
      "https://portal.example.com/home",
    );
    const controller = new TeachTaskController({
      nativeBridge,
      captureRegionAnchor,
      now: () => now,
      previewHost: {
        getPreviewWebContents: () => ({
          id: "preview-1",
          webContents: preview.webContents,
        }),
      },
    });
    const ctx = createModuleContext();
    await controller.start(ctx);
    await controller.startSession({ mode: "hybrid", previewId: "preview-1" });

    const nonceMatch = /const NONCE = "([a-f0-9]+)"/u.exec(
      preview.executedScripts[0]!,
    );
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1]!;

    // 1) Selected text containing an API secret must NEVER invoke captureRegionAnchor.
    inspect.mockResolvedValueOnce({
      found: true,
      bounds: { x: 10, y: 20, width: 200, height: 32 },
      appName: "Notes",
      windowTitle: "Scratchpad",
      role: "AXTextArea",
      label: "Editor",
      text: "harmless summary",
      selectedText: "sk-proj-abc1234567890XYZ123456",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 1,
    });
    const secretSelectRes = await controller.captureNativePoint({
      x: 40,
      y: 25,
    });
    expect(secretSelectRes.ok).toBe(true);
    expect(captureRegionAnchor).not.toHaveBeenCalled();
    expect(secretSelectRes.snapshot.steps.at(-1)?.masked).toBe(true);
    expect(
      secretSelectRes.snapshot.steps.at(-1)?.screenshotAnchor,
    ).toBeUndefined();

    // 2) While paused, did-navigate and DOM click events must NEVER call capturePage.
    controller.pauseSession();
    expect(controller.getState().status).toBe("paused");
    now += 5_000;
    preview.setUrl("https://portal.example.com/private-docs");
    preview.emit("did-navigate");
    preview.emit(
      "console-message",
      {},
      0,
      `${BROWSER_DOM_HOOK_PREFIX}${nonce}:${JSON.stringify({
        kind: "click",
        url: "https://portal.example.com/private-docs",
        targetLabel: "Reveal Secret",
      })}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(preview.webContents.capturePage).not.toHaveBeenCalled();

    // 3) Resume and navigate to login/2FA and camelCase auth URLs -> must NOT call capturePage.
    await controller.resumeSession();
    for (const authUrl of [
      "https://portal.example.com/login",
      "https://example.com/loginPage",
      "https://example.com/userLogin",
      "https://example.com/oauthCallback",
      "https://example.com/#/loginPage",
      "https://example.com/#/oauthCallback",
      "https://example.com/ssoLogin",
      "https://example.com/resetPassword",
      "https://example.com/twoFactor",
      "https://example.com/verifyOtp",
    ]) {
      now += 5_000;
      preview.setUrl(authUrl);
      preview.emit("did-navigate");
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(
        preview.webContents.capturePage,
        `capturePage must be suppressed on ${authUrl}`,
      ).not.toHaveBeenCalled();
    }

    // 4) Non-login URL containing a password input -> must NOT call capturePage.
    now += 5_000;
    preview.setUrl("https://portal.example.com/settings");
    vi.mocked(
      preview.webContents.executeJavaScriptInIsolatedWorld!,
    ).mockImplementation(
      async (
        _worldId: number,
        scripts: readonly { readonly code: string }[],
      ) => {
        if (
          scripts.some((s) => s.code.includes("__lingerTeachPasswordCheck"))
        ) {
          return { __lingerTeachPasswordCheck: true, hasPassword: true };
        }
        return true;
      },
    );
    preview.emit("did-navigate");
    preview.emit(
      "console-message",
      {},
      0,
      `${BROWSER_DOM_HOOK_PREFIX}${nonce}:${JSON.stringify({
        kind: "click",
        url: "https://portal.example.com/settings",
        targetLabel: "Continue",
        pageHasPasswordInput: true,
      })}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(preview.webContents.capturePage).not.toHaveBeenCalled();

    // 5) Control: benign page while recording with no password input DOES capturePage.
    now += 5_000;
    preview.setUrl("https://portal.example.com/reports");
    vi.mocked(
      preview.webContents.executeJavaScriptInIsolatedWorld!,
    ).mockImplementation(
      async (
        _worldId: number,
        scripts: readonly { readonly code: string }[],
      ) => {
        if (
          scripts.some((s) => s.code.includes("__lingerTeachPasswordCheck"))
        ) {
          return { __lingerTeachPasswordCheck: true, hasPassword: false };
        }
        return true;
      },
    );
    preview.emit("did-navigate");
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(preview.webContents.capturePage).toHaveBeenCalledTimes(1);

    await controller.stop();
  });

  it("prevents cross-session TOCTOU pollution, rejects idle attachPreviewView, and tightens IPC schemas (#1527)", async () => {
    let resolveInspect!: (value: NativePointInspectResult | null) => void;
    const inspect = vi.fn<PointNativeBridge["inspect"]>(
      () =>
        new Promise<NativePointInspectResult | null>((resolve) => {
          resolveInspect = resolve;
        }),
    );
    const nativeBridge: PointNativeBridge = {
      hitTest: vi.fn(async () => null),
      adjustScope: vi.fn(async () => null),
      inspect,
    };
    const captureRegionAnchor = vi.fn(async () => ({
      dataUrl: "data:image/jpeg;base64,ANCHOR",
      width: 400,
      height: 200,
      capturedAtMs: 100,
    }));
    const preview = createFakePreviewWebContents(
      "https://portal.example.com/home",
    );
    const controller = new TeachTaskController({
      nativeBridge,
      captureRegionAnchor,
      previewHost: {
        getPreviewWebContents: () => ({
          id: "p1",
          webContents: preview.webContents,
        }),
      },
    });
    const ctx = createModuleContext();
    await controller.start(ctx);

    // 1) Idle attachPreviewView must fail cleanly without mutating attachedPreviewId or listeners.
    const idleAttach = await controller.attachPreviewView("p1");
    expect(idleAttach.ok).toBe(false);
    expect(idleAttach.snapshot.attachedPreviewId).toBeNull();
    expect(preview.listenerCount("console-message")).toBe(0);

    // 2) Cross-session TOCTOU: in-flight captureNativePoint from session 1 must NOT pollute session 2.
    await controller.startSession({ mode: "native_ax" });
    const session1Id = controller.getState().sessionId;
    const inflightCapture = controller.captureNativePoint({ x: 100, y: 100 });
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());

    await controller.discardSession();
    await controller.startSession({ mode: "native_ax" });
    const session2Id = controller.getState().sessionId;
    expect(session2Id).not.toBe(session1Id);

    resolveInspect({
      found: true,
      bounds: { x: 10, y: 20, width: 120, height: 32 },
      appName: "StaleAppFromSession1",
      windowTitle: "Stale",
      role: "AXButton",
      label: "Stale Button",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 1,
    });

    const staleRes = await inflightCapture;
    expect(staleRes.ok).toBe(false);
    expect(captureRegionAnchor).not.toHaveBeenCalled();
    expect(controller.getState().sessionId).toBe(session2Id);
    expect(controller.getState().steps).toHaveLength(0);

    // 3) Stopped session also rejects attachPreviewView.
    await controller.stopSession();
    const stoppedAttach = await controller.attachPreviewView("p1");
    expect(stoppedAttach.ok).toBe(false);
    expect(preview.listenerCount("console-message")).toBe(0);

    // 4) IPC schema validation rejects out-of-range coordinates, NUL bytes, and non-http(s) URLs.
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const cleanup = registerTeachTaskDesktopIpc({
      handle: (channel, handler) => handlers.set(channel, handler),
      sendToWindow: () => undefined,
      ctx,
      host: controller,
    });

    const capturePointHandler = handlers.get(
      TEACH_TASK_IPC.captureNativePoint,
    )!;
    expect(() => capturePointHandler({ x: 1e300, y: -1e300 })).toThrow();
    expect(() => capturePointHandler({ x: 100_001, y: 0 })).toThrow();

    const manualStepHandler = handlers.get(TEACH_TASK_IPC.recordManualStep)!;
    expect(() =>
      manualStepHandler({
        kind: "click",
        targetLabel: "Bad\u0000Label",
      }),
    ).toThrow();
    expect(() =>
      manualStepHandler({
        kind: "navigate",
        targetLabel: "XSS",
        url: "javascript:alert(1)",
      }),
    ).toThrow();
    expect(() =>
      manualStepHandler({
        kind: "navigate",
        targetLabel: "Local File",
        url: "file:///etc/passwd",
      }),
    ).toThrow();

    const startHandler = handlers.get(TEACH_TASK_IPC.startSession)!;
    expect(() => startHandler({ initialUrl: "javascript:alert(1)" })).toThrow();

    cleanup();
    await controller.stop();
  });
});
