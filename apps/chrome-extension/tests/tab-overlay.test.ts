import { describe, expect, it } from "vitest";

import type { ChromeApi } from "../src/chrome-types.js";
import { TabOverlay } from "../src/tab-overlay.js";

interface SentEval {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function createOverlayApi(
  sendCommand: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>,
): ChromeApi {
  return {
    debugger: {
      sendCommand: async (
        _target: unknown,
        method: string,
        params?: Record<string, unknown>,
      ) => await sendCommand(method, params),
    },
  } as unknown as ChromeApi;
}

describe("TabOverlay", () => {
  it("preserves nested screenshot hide depth and install epoch when #startHeartbeat runs", async () => {
    const sent: SentEval[] = [];
    let releaseConcurrentFrameTree: (() => void) | undefined;
    let frameTreeCount = 0;

    const api = createOverlayApi(async (method, params) => {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return { identifier: "script-1" };
      }
      if (method === "Page.getFrameTree") {
        frameTreeCount += 1;
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 40 + frameTreeCount };
      }
      return { ok: true };
    });

    const overlay = new TabOverlay(api, 10, true);
    try {
      // Initial mount via hideForScreenshot (depth = 1), plus a nested second hide (depth = 2).
      await overlay.hideForScreenshot();
      await overlay.hideForScreenshot();

      // Re-install starts the heartbeat via #startHeartbeat(); it must NOT zero #screenshotHideDepth.
      await overlay.install();

      const evalsBeforeFirstShow = sent.length;
      overlay.showAfterScreenshot();
      // Depth dropped from 2 -> 1; overlay must stay hidden.
      expect(sent.slice(evalsBeforeFirstShow)).toEqual([]);

      const evalsBeforeSecondShow = sent.length;
      overlay.showAfterScreenshot();
      // Depth dropped from 1 -> 0; overlay must now be restored.
      expect(
        sent
          .slice(evalsBeforeSecondShow)
          .some(
            (cmd) =>
              cmd.method === "Runtime.evaluate" &&
              typeof cmd.params?.["expression"] === "string" &&
              cmd.params["expression"].includes('el.style.display = ""'),
          ),
      ).toBe(true);

      // Start an install() that launches a concurrent ensureMounted() while
      // install() is still in progress, then finish install() (which calls
      // #startHeartbeat()). If #startHeartbeat() bumped #installEpoch, the
      // concurrent ensureMounted() would abort before mounting!
      frameTreeCount = 0;
      let concurrentEnsure: Promise<boolean> | undefined;
      const api2 = createOverlayApi(async (method, params) => {
        sent.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") {
          return { identifier: "script-2" };
        }
        if (method === "Page.getFrameTree") {
          frameTreeCount += 1;
          if (frameTreeCount === 2) {
            await new Promise<void>((resolve) => {
              releaseConcurrentFrameTree = resolve;
            });
          }
          return { frameTree: { frame: { id: "main-frame" } } };
        }
        if (method === "Page.createIsolatedWorld") {
          if (frameTreeCount === 1) {
            // Kick off a concurrent ensureMounted() under the active install epoch.
            concurrentEnsure = overlay2.ensureMounted();
          }
          return { executionContextId: 90 + frameTreeCount };
        }
        return { ok: true };
      });
      const overlay2 = new TabOverlay(api2, 11, true);
      try {
        await overlay2.install();
        expect(concurrentEnsure).toBeDefined();
        expect(releaseConcurrentFrameTree).toBeDefined();
        releaseConcurrentFrameTree!();
        const mounted = await concurrentEnsure!;
        expect(mounted).toBe(true);
      } finally {
        overlay2.stopHeartbeat();
      }
    } finally {
      overlay.stopHeartbeat();
    }
  });

  it("clears stale execution contexts on stopHeartbeat while letting uninstall unmount cleanly", async () => {
    const sent: SentEval[] = [];
    const api = createOverlayApi(async (method, params) => {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return { identifier: "script-stale" };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 55 };
      }
      return { ok: true };
    });

    const overlay = new TabOverlay(api, 12, true);
    await overlay.install();
    overlay.stopHeartbeat();

    // After stopHeartbeat(), stale contextId must not receive Runtime.evaluate calls.
    const countAfterStop = sent.length;
    overlay.setAction("click", 300);
    overlay.notifyKeyboardActivity();
    expect(sent.slice(countAfterStop)).toEqual([]);

    // Re-install and uninstall: uninstall must remove the script and unmount before clearing context.
    await overlay.install();
    const beforeUninstall = sent.length;
    await overlay.uninstall();
    const uninstallCmds = sent.slice(beforeUninstall);
    expect(
      uninstallCmds.some(
        (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument",
      ),
    ).toBe(true);
    expect(
      uninstallCmds.some(
        (c) =>
          c.method === "Runtime.evaluate" && c.params?.["contextId"] === 55,
      ),
    ).toBe(true);
  });

  it("isolates overlay executionContextIds per CDP session and clears them on executionContextsCleared and Target.detachedFromTarget", async () => {
    const sent: SentEval[] = [];
    const api = createOverlayApi(async (method, params) => {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return { identifier: "script-oopif" };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "main-frame" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 2 };
      }
      return { ok: true };
    });

    const overlay = new TabOverlay(api, 13, true);
    try {
      await overlay.install();

      // An OOPIF destroying its own context id 2 (same small integer as the
      // primary session's overlay context) must NOT be swallowed and must NOT
      // clear the primary session's active overlay context.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 2 },
          "oopif-session-1",
        ),
      ).toBe(false);

      const beforeAction = sent.length;
      overlay.setAction("click", 300);
      expect(
        sent
          .slice(beforeAction)
          .some(
            (cmd) =>
              cmd.method === "Runtime.evaluate" &&
              cmd.params?.["contextId"] === 2,
          ),
      ).toBe(true);

      // A flattened CDP session reporting our overlay world is tracked and
      // swallowed only for that session, without touching primary context or
      // other OOPIF sessions.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextCreated",
          { context: { id: 2, name: "linger-control-overlay" } },
          "pw-flat-1",
        ),
      ).toBe(true);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 2 },
          "oopif-session-2",
        ),
      ).toBe(false);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 2 },
          "pw-flat-1",
        ),
      ).toBe(true);

      // Target.detachedFromTarget clears tracked contexts for that session and
      // passes through to Playwright.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextCreated",
          { context: { id: 9, name: "linger-control-overlay" } },
          "pw-flat-2",
        ),
      ).toBe(true);
      expect(
        overlay.interceptEvent("Target.detachedFromTarget", {
          sessionId: "pw-flat-2",
        }),
      ).toBe(false);
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextDestroyed",
          { executionContextId: 9 },
          "pw-flat-2",
        ),
      ).toBe(false);

      // executionContextsCleared on an OOPIF passes through and does NOT clear
      // the primary session's active overlay context.
      expect(
        overlay.interceptEvent(
          "Runtime.executionContextsCleared",
          {},
          "oopif-session-1",
        ),
      ).toBe(false);
      const beforeActionAfterOopifClear = sent.length;
      overlay.setAction("key", 300);
      expect(
        sent
          .slice(beforeActionAfterOopifClear)
          .some(
            (cmd) =>
              cmd.method === "Runtime.evaluate" &&
              cmd.params?.["contextId"] === 2,
          ),
      ).toBe(true);

      // executionContextsCleared on the primary session passes through to
      // Playwright, clears the active context, and purges stale world IDs so
      // reused IDs on the next document are never swallowed.
      expect(
        overlay.interceptEvent("Runtime.executionContextsCleared", {}),
      ).toBe(false);
      const beforeActionAfterMainClear = sent.length;
      overlay.setAction("key", 300);
      expect(sent.slice(beforeActionAfterMainClear)).toEqual([]);
      expect(
        overlay.interceptEvent("Runtime.executionContextDestroyed", {
          executionContextId: 2,
        }),
      ).toBe(false);
    } finally {
      overlay.stopHeartbeat();
    }
  });
});
