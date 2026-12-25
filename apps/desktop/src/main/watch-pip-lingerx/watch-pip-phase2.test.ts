// Phase 2 unit tests for WatchPipModule: unified policy sync to macOS native
// FloatingPIP, bidirectional anti-overlap coordination with workArea clamping
// and restoration, and cross-platform throttled CUA PiP feed (3 fps ceiling,
// 1200ms input yield pause, 4s frame watchdog timeout, privacy veil, and
// bounded stop lease release).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  ipcMain: {
    handle: () => {},
    removeHandler: () => {},
    on: () => {},
    removeListener: () => {},
  },
  nativeTheme: {
    shouldUseDarkColors: true,
    on: () => {},
    off: () => {},
  },
  screen: {
    on: () => {},
    off: () => {},
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
    getDisplayMatching: () => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
  },
  session: {
    fromPartition: () => ({
      protocol: { handle: () => {}, unhandle: () => {} },
    }),
  },
}));

vi.mock("../../shell/watch-pip-lingerx.html", () => ({
  default: readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../shell/watch-pip-lingerx.html",
    ),
    "utf8",
  ),
}));
vi.mock("../../shell/messages.html", () => ({
  default: readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../shell/messages.html",
    ),
    "utf8",
  ),
}));

import type {
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  WatchPipDaemonPolicyPatch,
} from "../../shared/open-kitchen-api.js";
import type { WatchPipWindowSnapshot } from "../../shared/watch-pip-api.js";
import { EventBus, type ModuleContext } from "../modules.js";
import {
  CUA_PIP_INPUT_YIELD_MS,
  CUA_PIP_MIN_FRAME_INTERVAL_MS,
  CUA_PIP_WATCHDOG_TIMEOUT_MS,
  CuaPipFeedGovernor,
  isMacOSNativePipCapable,
} from "./cua-feed.js";
import {
  WatchPipModule,
  type WatchPipOpenKitchenLike,
  type WatchPipWindowHandle,
} from "./module.js";
import {
  resolveAntiOverlapWatchPipBounds,
  type WatchPipRect,
} from "./window-geometry.js";

const VALID_FRAME_A = "data:image/jpeg;base64,AAAAAAAAAAAAAAAAAAAAAAAAAA==";
const VALID_FRAME_B = "data:image/jpeg;base64,BBBBBBBBBBBBBBBBBBBBBBBBBB==";
const VALID_FRAME_C = "data:image/jpeg;base64,CCCCCCCCCCCCCCCCCCCCCCCCCC==";

function makeFakeWindow(initial: WatchPipRect) {
  let bounds: WatchPipRect = { ...initial };
  let visible = false;
  let destroyed = false;
  const listeners = new Map<string, (() => void)[]>();
  const sent: { channel: string; payload: unknown }[] = [];

  const emit = (event: string) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn();
  };

  const handle: WatchPipWindowHandle = {
    loadURL: async () => undefined,
    showInactive: () => {
      visible = true;
    },
    hide: () => {
      visible = false;
    },
    destroy: () => {
      destroyed = true;
      visible = false;
      emit("closed");
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => false,
    getBounds: () => ({ ...bounds }),
    setBounds: (next) => {
      bounds = { ...next };
    },
    setTitle: () => undefined,
    setBackgroundColor: () => undefined,
    setAlwaysOnTop: () => undefined,
    setContentProtection: () => undefined,
    setVisibleOnAllWorkspaces: () => undefined,
    setMenuBarVisibility: () => undefined,
    once: (event, listener) => {
      const wrapped = () => {
        const list = listeners.get(event) ?? [];
        listeners.set(
          event,
          list.filter((fn) => fn !== wrapped),
        );
        listener();
      };
      listeners.set(event, [...(listeners.get(event) ?? []), wrapped]);
    },
    on: (event, listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    webContents: {
      send: (channel, payload) => {
        sent.push({ channel, payload });
      },
      on: () => undefined,
      setWindowOpenHandler: () => undefined,
    },
  };

  return {
    handle,
    emit,
    sent,
    triggerReady: () => emit("ready-to-show"),
    bounds: () => ({ ...bounds }),
  };
}

function makeHarness(options?: {
  readonly platform?: "darwin" | "win32" | "linux";
  readonly systemVersion?: string;
  readonly workArea?: WatchPipRect;
}) {
  let nowMs = 1_700_000_000_000;
  let configData: Record<string, unknown> = {
    tenantId: "t-1",
    appMode: "full",
  };
  const bus = new EventBus();
  const syncedPolicies: WatchPipDaemonPolicyPatch[] = [];
  const watchingCalls: { sessionId: string; watching: boolean }[] = [];
  const stopCalls: string[] = [];
  const takeoverCalls: string[] = [];
  let snapshotListener: ((s: OpenKitchenSnapshot) => void) | undefined;
  let lastWindow: ReturnType<typeof makeFakeWindow> | undefined;

  const openKitchen: WatchPipOpenKitchenLike = {
    getState: async () => ({
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [],
      updatedAt: new Date(nowMs).toISOString(),
    }),
    addSnapshotListener: (listener) => {
      snapshotListener = listener;
      return () => {
        snapshotListener = undefined;
      };
    },
    setWatching: async (sessionId, watching) => {
      watchingCalls.push({ sessionId, watching });
      return { ok: true };
    },
    startTakeover: async (sessionId) => {
      takeoverCalls.push(sessionId);
      return { ok: true };
    },
    stopSession: async (sessionId) => {
      stopCalls.push(sessionId);
      return { ok: true };
    },
    syncWatchPipPolicy: async (patch) => {
      syncedPolicies.push(patch);
      return true;
    },
  };

  const workArea = options?.workArea ?? {
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
  };

  const ctx = {
    bus,
    log: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    },
    config: {
      get: () => configData,
      update: (patch: Record<string, unknown>) => {
        configData = { ...configData, ...patch };
      },
    },
    get: (name: string) => {
      if (name === "Language") {
        return {
          current: () => "en",
          t: (msg: { source: string }) => msg.source,
        };
      }
      if (name === "PocketHandoff") {
        return { isScreenLocked: () => false };
      }
      throw new Error(`unexpected module lookup: ${name}`);
    },
  } as unknown as ModuleContext;

  const mod = new WatchPipModule({
    preload: "/tmp/watch-pip-preload.cjs",
    openKitchen,
    windows: {
      show: () => undefined,
      navigate: () => undefined,
      window: () => ({
        isDestroyed: () => false,
        isVisible: () => true,
        isFocused: () => false,
        isMinimized: () => false,
        getBounds: () => ({ x: 80, y: 60, width: 1200, height: 800 }),
      }),
    },
    platform: options?.platform ?? "darwin",
    systemVersion: () => options?.systemVersion ?? "14.6.1",
    headless: () => false,
    now: () => nowMs,
    isDarkTheme: () => true,
    getWorkArea: () => workArea,
    getSession: () => ({
      protocol: {
        handle: () => undefined,
        unhandle: () => undefined,
      },
    }),
    createWindow: (winOpts) => {
      lastWindow = makeFakeWindow({
        x: winOpts.x ?? 0,
        y: winOpts.y ?? 0,
        width: winOpts.width ?? 380,
        height: winOpts.height ?? 250,
      });
      return lastWindow.handle;
    },
    registerWindowIpc: false,
  });

  return {
    mod,
    ctx,
    bus,
    syncedPolicies,
    watchingCalls,
    stopCalls,
    takeoverCalls,
    pushSnapshot: (snap: OpenKitchenSnapshot) => snapshotListener?.(snap),
    advanceNow: (ms: number) => {
      nowMs += ms;
    },
    now: () => nowMs,
    window: () => lastWindow,
  };
}

function makeCuaSession(
  overrides: Partial<OpenKitchenSessionView> = {},
): OpenKitchenSessionView {
  return {
    sessionId: "cua-watch:task-notes",
    roomId: "room-1",
    sourceKind: "cua",
    appName: "Notes",
    bundleId: "com.apple.Notes",
    state: "browsing",
    domain: "Notes",
    pageTitle: "Notes",
    stepKind: "cua_control",
    stepSummary: "Working in Notes",
    frameSeq: 1,
    frameDataUrl: VALID_FRAME_A,
    frameWidth: 1280,
    frameHeight: 800,
    canTakeOver: true,
    interactive: false,
    isolated: false,
    updatedAt: "2026-12-26T12:00:00.000Z",
    ...overrides,
  };
}

describe("Alma A9 Phase 2: geometry anti-overlap & platform gating", () => {
  it("shifts WatchPiP deterministically above an overlapping native CUA card and never oscillates once clear", () => {
    const workArea: WatchPipRect = { x: 0, y: 0, width: 1440, height: 900 };
    const nativeCard: WatchPipRect = {
      x: 1082,
      y: 656,
      width: 340,
      height: 226,
    };
    const desired: WatchPipRect = {
      x: 1040,
      y: 630,
      width: 380,
      height: 250,
    };

    const first = resolveAntiOverlapWatchPipBounds(desired, workArea, [
      nativeCard,
    ]);
    expect(first.shifted).toBe(true);
    expect(first.bounds.y + first.bounds.height + 14).toBeLessThanOrEqual(
      nativeCard.y,
    );
    expect(first.bounds.y).toBeGreaterThanOrEqual(workArea.y);

    // Re-evaluating from the already shifted position must NOT shift again.
    const second = resolveAntiOverlapWatchPipBounds(first.bounds, workArea, [
      nativeCard,
    ]);
    expect(second.shifted).toBe(false);
    expect(second.bounds).toEqual(first.bounds);
  });

  it("respects negative/offset multi-monitor workArea coordinates", () => {
    const secondaryWorkArea: WatchPipRect = {
      x: -1440,
      y: 0,
      width: 1440,
      height: 900,
    };
    const nativeCard: WatchPipRect = {
      x: -360,
      y: 650,
      width: 340,
      height: 226,
    };
    const desired: WatchPipRect = {
      x: -400,
      y: 630,
      width: 380,
      height: 250,
    };
    const res = resolveAntiOverlapWatchPipBounds(desired, secondaryWorkArea, [
      nativeCard,
    ]);
    expect(res.shifted).toBe(true);
    expect(res.bounds.x).toBeGreaterThanOrEqual(secondaryWorkArea.x);
    expect(res.bounds.x + res.bounds.width).toBeLessThanOrEqual(
      secondaryWorkArea.x + secondaryWorkArea.width,
    );
    expect(res.bounds.y + res.bounds.height + 14).toBeLessThanOrEqual(
      nativeCard.y,
    );
  });

  it("gates native macOS FloatingPIP strictly to darwin >= 14.0", () => {
    expect(isMacOSNativePipCapable("darwin", "14.0")).toBe(true);
    expect(isMacOSNativePipCapable("darwin", "15.3.1")).toBe(true);
    expect(isMacOSNativePipCapable("darwin", "13.6.7")).toBe(false);
    expect(isMacOSNativePipCapable("win32", "10.0.22631")).toBe(false);
    expect(isMacOSNativePipCapable("linux", "6.8.0")).toBe(false);
  });
});

describe("Alma A9 Phase 2: CuaPipFeedGovernor (3fps + 1200ms yield + 4s watchdog)", () => {
  it("caps frames at 3 fps, yields for 1200ms on input, and triggers 4s watchdog timeout", () => {
    const gov = new CuaPipFeedGovernor();
    const sid = "cua-watch:win-1";
    let t = 10_000;
    gov.onWatchStarted(sid, t);

    const r1 = gov.evaluate(
      {
        sessionId: sid,
        incomingFrameSeq: 1,
        incomingFrameDataUrl: VALID_FRAME_A,
        watching: true,
        privacySuppressed: false,
      },
      t,
    );
    expect(r1.frameAccepted).toBe(true);
    expect(r1.frameDataUrl).toBe(VALID_FRAME_A);
    expect(r1.feedStatus).toBe("live");
    expect(r1.feedDegraded).toBe(false);

    // Frame arriving after 120ms (< 334ms) is throttled.
    t += 120;
    const r2 = gov.evaluate(
      {
        sessionId: sid,
        incomingFrameSeq: 2,
        incomingFrameDataUrl: VALID_FRAME_B,
        watching: true,
        privacySuppressed: false,
      },
      t,
    );
    expect(r2.frameAccepted).toBe(false);
    expect(r2.throttled).toBe(true);
    expect(r2.frameDataUrl).toBe(VALID_FRAME_A);

    // Frame arriving after >= 334ms is accepted.
    t += CUA_PIP_MIN_FRAME_INTERVAL_MS;
    const r3 = gov.evaluate(
      {
        sessionId: sid,
        incomingFrameSeq: 3,
        incomingFrameDataUrl: VALID_FRAME_B,
        watching: true,
        privacySuppressed: false,
      },
      t,
    );
    expect(r3.frameAccepted).toBe(true);
    expect(r3.frameDataUrl).toBe(VALID_FRAME_B);

    // Keyboard/mouse input triggers 1200ms input yield pause.
    gov.noteInputActivity(sid, t);
    t += 500;
    const rYield = gov.evaluate(
      {
        sessionId: sid,
        incomingFrameSeq: 4,
        incomingFrameDataUrl: VALID_FRAME_C,
        watching: true,
        privacySuppressed: false,
      },
      t,
    );
    expect(rYield.inputYieldActive).toBe(true);
    expect(rYield.feedStatus).toBe("input_yield");
    expect(rYield.frameAccepted).toBe(false);
    expect(rYield.feedDegraded).toBe(false);

    // Advance past 1200ms yield AND 4000ms watchdog without new frame.
    t += CUA_PIP_INPUT_YIELD_MS + CUA_PIP_WATCHDOG_TIMEOUT_MS;
    const rWatchdog = gov.evaluate(
      {
        sessionId: sid,
        incomingFrameSeq: 3,
        watching: true,
        privacySuppressed: false,
      },
      t,
    );
    expect(rWatchdog.feedDegraded).toBe(true);
    expect(rWatchdog.feedStatus).toBe("watchdog_timeout");

    // Next fresh frame clears degradation immediately.
    const rRecovered = gov.evaluate(
      {
        sessionId: sid,
        incomingFrameSeq: 5,
        incomingFrameDataUrl: VALID_FRAME_C,
        watching: true,
        privacySuppressed: false,
      },
      t + 10,
    );
    expect(rRecovered.frameAccepted).toBe(true);
    expect(rRecovered.feedDegraded).toBe(false);
    expect(rRecovered.feedStatus).toBe("live");
  });
});

describe("Alma A9 Phase 2: WatchPipModule sync, anti-overlap, and cross-platform CUA stack", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("syncs preferences, screen lock, vault veil, and Flight Mode to daemon policy", async () => {
    const h = makeHarness({ platform: "darwin", systemVersion: "14.6.1" });
    await h.mod.start(h.ctx);
    expect(h.syncedPolicies.at(-1)).toMatchObject({
      autoShow: true,
      alwaysOnTop: true,
      hideInFullscreen: false,
      contentProtection: true,
      locked: false,
      nativePipCapable: true,
    });

    h.mod.updatePreferences({
      autoShow: false,
      hideInFullscreen: true,
      contentProtection: false,
    });
    expect(h.syncedPolicies.at(-1)).toMatchObject({
      autoShow: false,
      hideInFullscreen: true,
      contentProtection: false,
    });

    // Lock screen pushes locked=true immediately so native FloatingPIP flushes & hides.
    h.bus.emit("pocket-handoff.lock-changed", { locked: true });
    expect(h.syncedPolicies.at(-1)).toMatchObject({
      locked: true,
      privacyVeil: true,
      privacyReason: "locked",
    });

    h.bus.emit("pocket-handoff.lock-changed", { locked: false });
    expect(h.syncedPolicies.at(-1)).toMatchObject({
      locked: false,
    });

    // Vault fill session propagates privacyVeil="vault_fill" to daemon policy.
    h.pushSnapshot({
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [
        {
          sessionId: "browser-1",
          roomId: "r-1",
          state: "browsing",
          domain: "bank.example",
          frameSeq: 2,
          frameDataUrl: VALID_FRAME_A,
          canTakeOver: true,
          interactive: false,
          isolated: true,
          vaultFillActive: true,
          updatedAt: "2026-12-26T12:00:00.000Z",
        },
      ],
      updatedAt: "2026-12-26T12:00:00.000Z",
    });
    expect(h.syncedPolicies.at(-1)).toMatchObject({
      privacyVeil: true,
      privacyReason: "vault_fill",
    });

    await h.mod.stop();
  });

  it("avoids overlapping macOS native FloatingPIP and restores position once native card closes", async () => {
    const h = makeHarness({ platform: "darwin", systemVersion: "14.6.1" });
    await h.mod.start(h.ctx);

    // Open Kitchen browser session floats in default bottom-right area.
    h.pushSnapshot({
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [
        {
          sessionId: "browser-ok",
          roomId: "r-1",
          state: "browsing",
          domain: "docs.example",
          frameSeq: 1,
          frameDataUrl: VALID_FRAME_A,
          canTakeOver: true,
          interactive: false,
          isolated: true,
          updatedAt: "2026-12-26T12:00:00.000Z",
        },
      ],
      updatedAt: "2026-12-26T12:00:00.000Z",
    });
    h.window()?.triggerReady();
    const homeBounds = h.window()!.bounds();

    // Native CUA FloatingPIP appears overlapping the same bottom-right corner.
    h.pushSnapshot({
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      nativeCuaPip: {
        supported: true,
        active: true,
        visible: true,
        taskCount: 1,
        corner: 3,
        bounds: {
          x: homeBounds.x + 20,
          y: homeBounds.y + 10,
          width: 340,
          height: 226,
        },
      },
      sessions: [
        {
          sessionId: "browser-ok",
          roomId: "r-1",
          state: "browsing",
          domain: "docs.example",
          frameSeq: 2,
          frameDataUrl: VALID_FRAME_B,
          canTakeOver: true,
          interactive: false,
          isolated: true,
          updatedAt: "2026-12-26T12:00:01.000Z",
        },
      ],
      updatedAt: "2026-12-26T12:00:01.000Z",
    });

    const shiftedBounds = h.window()!.bounds();
    expect(shiftedBounds.y + shiftedBounds.height).toBeLessThanOrEqual(
      homeBounds.y + 10 - 14,
    );
    expect(h.mod.desktopState().avoidanceActive).toBe(true);
    expect(h.mod.hasCustomBounds()).toBe(false);

    // Native CUA FloatingPIP closes -> WatchPiP smoothly restores homeBounds.
    h.pushSnapshot({
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      nativeCuaPip: {
        supported: true,
        active: false,
        visible: false,
        taskCount: 0,
      },
      sessions: [
        {
          sessionId: "browser-ok",
          roomId: "r-1",
          state: "browsing",
          domain: "docs.example",
          frameSeq: 3,
          frameDataUrl: VALID_FRAME_C,
          canTakeOver: true,
          interactive: false,
          isolated: true,
          updatedAt: "2026-12-26T12:00:02.000Z",
        },
      ],
      updatedAt: "2026-12-26T12:00:02.000Z",
    });

    expect(h.window()!.bounds()).toEqual(homeBounds);
    expect(h.mod.desktopState().avoidanceActive).toBe(false);

    await h.mod.stop();
  });

  it("integrates throttled CUA sessions on Windows/Linux/macOS<14 with watchdog, cooldown, and stop lease release", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ platform: "win32", systemVersion: "10.0.22631" });
    await h.mod.start(h.ctx);
    expect(h.syncedPolicies.at(-1)?.nativePipCapable).toBe(false);

    h.pushSnapshot({
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [makeCuaSession()],
      updatedAt: "2026-12-26T12:00:00.000Z",
    });
    h.window()?.triggerReady();

    expect(h.watchingCalls).toContainEqual({
      sessionId: "cua-watch:task-notes",
      watching: true,
    });
    expect(h.mod.desktopState().cuaFeedCount).toBe(1);

    // Advance 4.1s with no new frames -> watchdog triggers degraded status.
    h.advanceNow(4_100);
    vi.advanceTimersByTime(4_100);

    const lastSent = h.window()!.sent.at(-1)?.payload as
      | WatchPipWindowSnapshot
      | undefined;
    expect(lastSent?.items[0]?.feedDegraded).toBe(true);
    expect(lastSent?.items[0]?.feedStatus).toBe("watchdog_timeout");

    // Manual dismiss enforces 10-minute cooldown and releases watch lease.
    h.mod.dismissSession("cua-watch:task-notes", { manual: true });
    expect(h.watchingCalls).toContainEqual({
      sessionId: "cua-watch:task-notes",
      watching: false,
    });
    h.pushSnapshot({
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [makeCuaSession({ frameSeq: 2, frameDataUrl: VALID_FRAME_B })],
      updatedAt: "2026-12-26T12:00:10.000Z",
    });
    expect(h.mod.isWindowAlive()).toBe(false);

    await h.mod.stop();
  });
});
