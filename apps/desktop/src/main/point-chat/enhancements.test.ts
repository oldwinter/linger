import { writeFileSync } from "node:fs";
import path from "node:path";
import { screen } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  POINT_CHAT_IPC,
  POINT_CHAT_MAX_PRIVACY_EXCLUSIONS,
  POINT_CHAT_MAX_QUICK_ACTIONS,
  clampPointChatOpacity,
  normalizeAndValidatePointChatExclusionPattern,
  orderPointChatQuickActions,
  type PointChatQuickAction,
} from "../../shared/point-chat.js";
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost, type Module } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import {
  POINT_CHAT_BLOCKED_LABEL,
  POINT_CHAT_SECURE_LABEL,
  formatPointChatCaptureForPocketNote,
  matchCustomPrivacyExclusion,
  projectCaptureForCardState,
  sanitizePointChatCapture,
} from "./context-envelope.js";
import { resolveAgentOption } from "./service-helpers.js";
import {
  POINT_CHAT_BLUR_DISMISS_GRACE_MS,
  POINT_CHAT_CARD_EXPANDED_MAX_WIDTH,
  POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_MIN_WIDTH,
  POINT_CHAT_CARD_EXPANDED_RESIZE_MAX_HEIGHT,
  POINT_CHAT_SHADOW_INSET,
  buildPointCardWindowOptions,
  clampResizableChatCardSize,
  computeAnchoredCardBounds,
  computeStage2WindowSizeBounds,
  isPointChatOpacitySupported,
  resolveEffectivePointChatOpacity,
  shouldAutoClosePointChatOnBlur,
} from "./geometry.js";
import {
  pointChatSettingsPatchSchema,
  registerPointChatDesktopIpc,
} from "./ipc.js";
import {
  AppIconCache,
  captureScreenRegion,
  captureScreenRegionHidingWindows,
} from "./screen-crop.js";

const mockState = vi.hoisted(() => {
  class MiniEmitter {
    readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    on(event: string, fn: (...args: unknown[]) => void) {
      const set = this.#listeners.get(event) ?? new Set();
      set.add(fn);
      this.#listeners.set(event, set);
      return this;
    }
    once(event: string, fn: (...args: unknown[]) => void) {
      const wrap = (...args: unknown[]) => {
        this.off(event, wrap);
        fn(...args);
      };
      return this.on(event, wrap);
    }
    off(event: string, fn: (...args: unknown[]) => void) {
      this.#listeners.get(event)?.delete(fn);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(this.#listeners.get(event) ?? [])]) fn(...args);
      return true;
    }
  }

  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const createdWindows: FakeWindow[] = [];

  class FakeWebContents extends MiniEmitter {
    url = "";
    mainFrame = { url: "" };
    readonly sent: { channel: string; payload: unknown }[] = [];
    send = vi.fn((channel: string, payload: unknown) => {
      this.sent.push({ channel, payload });
    });
    getURL = vi.fn(() => this.url);
    setWindowOpenHandler = vi.fn();
  }

  class FakeWindow extends MiniEmitter {
    readonly options: Record<string, unknown>;
    readonly webContents = new FakeWebContents();
    bounds: { x: number; y: number; width: number; height: number };
    destroyed = false;
    visible = false;
    opacity = 1;
    resizable: boolean;
    alwaysOnTop: boolean;
    minSize: [number, number] | null = null;
    maxSize: [number, number] | null = null;

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      this.resizable = Boolean(options.resizable);
      this.alwaysOnTop = options.alwaysOnTop !== false;
      this.bounds = {
        x: Number(options.x ?? 0),
        y: Number(options.y ?? 0),
        width: Number(options.width ?? 424),
        height: Number(options.height ?? 148),
      };
      createdWindows.push(this);
    }

    loadURL = vi.fn(async (url: string) => {
      this.webContents.url = url;
      this.webContents.mainFrame = { url };
      this.emit("ready-to-show");
      this.webContents.emit("did-finish-load");
    });
    show = vi.fn(() => {
      this.visible = true;
    });
    showInactive = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    focus = vi.fn();
    isDestroyed = vi.fn(() => this.destroyed);
    destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit("closed");
    });
    getBounds = vi.fn(() => ({ ...this.bounds }));
    setBounds = vi.fn(
      (b: { x: number; y: number; width: number; height: number }) => {
        this.bounds = { ...b };
      },
    );
    setResizable = vi.fn((flag: boolean) => {
      this.resizable = flag;
    });
    setMinimumSize = vi.fn((w: number, h: number) => {
      this.minSize = [w, h];
    });
    setMaximumSize = vi.fn((w: number, h: number) => {
      this.maxSize = [w, h];
    });
    setOpacity = vi.fn((value: number) => {
      this.opacity = value;
    });
    setAlwaysOnTop = vi.fn((flag: boolean) => {
      this.alwaysOnTop = flag;
    });
    setVisibleOnAllWorkspaces = vi.fn();
    setMenuBarVisibility = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setBackgroundColor = vi.fn();
  }

  return { ipcHandlers, ipcListeners, createdWindows, FakeWindow };
});

vi.mock("electron", () => ({
  app: { commandLine: { getSwitchValue: () => "" }, getFileIcon: vi.fn() },
  BrowserWindow: Object.assign(mockState.FakeWindow, {
    getAllWindows: () => mockState.createdWindows.filter((w) => !w.destroyed),
  }),
  desktopCapturer: { getSources: vi.fn(async () => []) },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (...args: unknown[]) => unknown) => {
        mockState.ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      mockState.ipcHandlers.delete(channel);
    }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const set = mockState.ipcListeners.get(channel) ?? new Set();
      set.add(listener);
      mockState.ipcListeners.set(channel, set);
    }),
    removeListener: vi.fn(
      (channel: string, listener: (...args: unknown[]) => void) => {
        mockState.ipcListeners.get(channel)?.delete(listener);
      },
    ),
  },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn(), off: vi.fn() },
  screen: {
    getAllDisplays: vi.fn(() => [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 25, width: 1440, height: 875 },
        scaleFactor: 2,
      },
    ]),
    getCursorScreenPoint: vi.fn(() => ({ x: 400, y: 300 })),
    getDisplayNearestPoint: vi.fn(() => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    })),
    on: vi.fn(),
    off: vi.fn(),
  },
  session: {
    fromPartition: vi.fn(() => ({
      protocol: { handle: vi.fn(), unhandle: vi.fn() },
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
    })),
  },
  shell: { openExternal: vi.fn(async () => undefined) },
}));

vi.mock("../../shell/messages.html", () => ({
  default: "<script></script>",
}));
vi.mock("../../shell/point-chat-overlay.html", () => ({
  default: "<html><body>overlay</body></html>",
}));
vi.mock("../../shell/point-chat-card.html", () => ({
  default: "<html><body>card</body></html>",
}));

const { PointChatController } = await import("./controller.js");

const stubLog: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function stubLanguageModule(): Module {
  return {
    name: "Language",
    dependsOn: [],
    start: () => undefined,
    stop: () => undefined,
    current: () => "en",
  } as unknown as Module;
}

describe("Point & Chat Phase 1 + Phase 2 config migration and IPC strictness", () => {
  it("hydrates legacy 5-field pointChat config with all Phase 1 & 2 defaults and recovers corrupted fields via .catch", () => {
    const dir = tempDirectory();
    const file = path.join(dir, "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:8080",
        computerId: "comp-1",
        pointChat: {
          enabled: true,
          shortcut: "CommandOrControl+Alt+P",
          includeScreenshot: false,
          includeSurroundingContext: true,
          defaultAgentActorId: "actor-custom",
        },
      }),
    );
    const store = new ConfigStore(file);
    expect(store.unreadable()).toBeUndefined();
    const pc = store.get().pointChat;
    expect(pc).toBeDefined();
    expect(pc?.shortcut).toBe("CommandOrControl+Alt+P");
    expect(pc?.compactMode).toBe(false);
    expect(pc?.rememberWindowSize).toBe(true);
    expect(pc?.autoPin).toBe(true);
    expect(pc?.autoCloseOnBlur).toBe("off");
    expect(pc?.opacity).toBe(1.0);
    expect(pc?.opaqueOnHover).toBe(true);
    expect(pc?.reasoningEffort).toBe("low");
    expect(pc?.smartActionOrdering).toBe(true);
    expect(pc?.quickActions).toHaveLength(
      DEFAULT_POINT_CHAT_QUICK_ACTIONS.length,
    );
    expect(pc?.privacyExclusions).toEqual([]);

    // Corrupted individual fields recover gracefully without dropping enrollment
    const badFile = path.join(dir, "config-bad.json");
    writeFileSync(
      badFile,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:8080",
        computerId: "comp-keep",
        pointChat: {
          enabled: true,
          opacity: 0.12,
          autoCloseOnBlur: "bogus-mode",
          reasoningEffort: "turbo-99",
          quickActions: "corrupted",
          privacyExclusions: 42,
        },
      }),
    );
    const recovered = new ConfigStore(badFile);
    expect(recovered.unreadable()).toBeUndefined();
    expect(recovered.get().computerId).toBe("comp-keep");
    expect(recovered.get().pointChat?.opacity).toBe(1.0);
    expect(recovered.get().pointChat?.autoCloseOnBlur).toBe("off");
    expect(recovered.get().pointChat?.reasoningEffort).toBe("low");
    expect(recovered.get().pointChat?.quickActions).toHaveLength(
      DEFAULT_POINT_CHAT_QUICK_ACTIONS.length,
    );
    expect(recovered.get().pointChat?.privacyExclusions).toEqual([]);
  });

  it("enforces strict Zod limits on quickActions, privacyExclusions, opacity, and forbidden keys", () => {
    expect(
      pointChatSettingsPatchSchema.safeParse({ opacity: 0.64 }).success,
    ).toBe(false);
    expect(
      pointChatSettingsPatchSchema.safeParse({ opacity: 0.65 }).success,
    ).toBe(true);
    expect(
      pointChatSettingsPatchSchema.safeParse({ unknownFlag: true }).success,
    ).toBe(false);

    // Custom action requires non-empty label and prompt
    expect(
      pointChatSettingsPatchSchema.safeParse({
        quickActions: [
          {
            id: "custom_1",
            kind: "prompt",
            label: "",
            icon: "sparkles",
            enabled: true,
            prompt: "Do something",
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      pointChatSettingsPatchSchema.safeParse({
        quickActions: [
          {
            id: "custom_1",
            kind: "prompt",
            label: "Deep dive",
            icon: "sparkles",
            enabled: true,
            prompt: "",
          },
        ],
      }).success,
    ).toBe(false);

    // Max 20 quick actions
    const tooManyActions = Array.from(
      { length: POINT_CHAT_MAX_QUICK_ACTIONS + 1 },
      (_, i) => ({
        id: `act_${i}`,
        kind: "prompt" as const,
        label: `Act ${i}`,
        icon: "sparkles" as const,
        enabled: true,
        prompt: "Inspect this",
      }),
    );
    expect(
      pointChatSettingsPatchSchema.safeParse({ quickActions: tooManyActions })
        .success,
    ).toBe(false);

    // Max 50 privacy exclusions
    const tooManyExclusions = Array.from(
      { length: POINT_CHAT_MAX_PRIVACY_EXCLUSIONS + 1 },
      (_, i) => ({
        id: `excl_${i}`,
        pattern: `app-${i}`,
        policy: "no_screenshot" as const,
      }),
    );
    expect(
      pointChatSettingsPatchSchema.safeParse({
        privacyExclusions: tooManyExclusions,
      }).success,
    ).toBe(false);

    // registerPointChatDesktopIpc broadcasts settingsChanged on bus event and rejects __proto__
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sendToWindow = vi.fn(() => true);
    const bus = new EventBus();
    const fakeHost = {
      getSettings: vi.fn(() => ({
        settings: {
          enabled: true,
          shortcut: "CommandOrControl+Alt+Shift+Space",
          includeScreenshot: true,
          includeSurroundingContext: true,
          defaultAgentActorId: "another-me",
          compactMode: false,
          rememberWindowSize: true,
          autoPin: true,
          autoCloseOnBlur: "off" as const,
          opacity: 1,
          opaqueOnHover: true,
          reasoningEffort: "low" as const,
          quickActions: DEFAULT_POINT_CHAT_QUICK_ACTIONS,
          smartActionOrdering: true,
          privacyExclusions: [],
        },
        shortcutRegistered: true,
        coreModuleSuspended: false,
      })),
      updateSettings: vi.fn(),
      startSession: vi.fn(async () => ({ ok: true })),
    };

    const off = registerPointChatDesktopIpc({
      handle: (ch, fn) => handlers.set(ch, fn),
      sendToWindow,
      ctx: { bus } as never,
      host: fakeHost,
    });

    const poisoned = JSON.parse('{"__proto__": {"polluted": true}}');
    expect(() =>
      handlers.get(POINT_CHAT_IPC.updateSettings)!(poisoned),
    ).toThrow();

    bus.emit("point-chat.state-changed");
    expect(sendToWindow).toHaveBeenCalledWith(
      POINT_CHAT_IPC.settingsChanged,
      expect.objectContaining({ shortcutRegistered: true }),
    );
    off();
  });
});

describe("Layer 1 custom privacy exclusions and Pocket Note formatting", () => {
  it("enforces no_screenshot and block_all fail-closed in Layer 1 with block_all precedence", () => {
    const rules = [
      { id: "r1", pattern: "Slack", policy: "no_screenshot" as const },
      {
        id: "r2",
        pattern: "com.bank.secure",
        policy: "block_all" as const,
      },
      {
        id: "r3",
        pattern: "com.bank.secure",
        policy: "no_screenshot" as const,
      },
    ];

    expect(
      matchCustomPrivacyExclusion(
        { appName: "Slack.app", bundleId: "com.tinyspeck.slackmacgap" },
        rules,
      ),
    ).toBe("no_screenshot");
    expect(
      matchCustomPrivacyExclusion(
        { appName: "My Bank", bundleId: "com.bank.secure.desktop" },
        rules,
      ),
    ).toBe("block_all");

    const noShot = sanitizePointChatCapture(
      {
        mode: "element",
        appName: "Slack",
        label: "Thread",
        text: "Deploy token sk-proj-abcdefghijklmnop1234",
      },
      { privacyExclusions: rules },
    );
    expect(noShot.isSecure).toBe(false);
    expect(noShot.privacyExclusionPolicy).toBe("no_screenshot");
    expect(noShot.text).toContain("[REDACTED]");

    const projected = projectCaptureForCardState({
      capture: {
        captureId: "c1",
        capturedAt: "2026-12-21T00:00:00Z",
        mode: "element",
        bounds: { x: 0, y: 0, width: 100, height: 40 },
        displayId: "1",
        displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
        appName: "Slack",
        label: "Thread",
        scopeDepth: 0,
        maxScopeDepth: 0,
        isSecure: false,
        privacyExclusionPolicy: "no_screenshot",
        redactedFieldCount: 0,
        secretPatternsRedacted: 1,
      },
      isTextOnly: false,
      includeScreenshot: true,
      screenshot: { dataUrl: "data:image/png;base64,AAAA", byteLength: 4 },
    });
    expect(projected?.screenshotDataUrl).toBeUndefined();
    expect(projected?.screenshotUnavailableReason).toBe("privacy_exclusion");

    const blocked = sanitizePointChatCapture(
      {
        mode: "element",
        appName: "My Bank",
        bundleId: "com.bank.secure",
        label: "Balance",
        text: "Account 123456",
        surrounding: "Vault",
      },
      { privacyExclusions: rules },
    );
    expect(blocked.isSecure).toBe(true);
    expect(blocked.privacyExclusionPolicy).toBe("block_all");
    expect(blocked.text).toBe("");
    expect(blocked.surrounding).toBeUndefined();

    // Pocket Note formatting fails closed on secure / block_all captures
    expect(
      formatPointChatCaptureForPocketNote({
        captureId: "c2",
        capturedAt: "2026-12-21T00:00:00Z",
        mode: "element",
        bounds: { x: 0, y: 0, width: 100, height: 40 },
        displayId: "1",
        displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
        appName: "My Bank",
        label: "Balance",
        text: "secret",
        scopeDepth: 0,
        maxScopeDepth: 0,
        isSecure: true,
        privacyExclusionPolicy: "block_all",
        redactedFieldCount: 1,
        secretPatternsRedacted: 0,
      }),
    ).toBeNull();
  });
});

describe("Geometry, opacity, blur guardrails, screenshot opacity restore, and smart action ordering", () => {
  it("clamps resizable Stage 2 bounds safely against display workArea and shadow inset", () => {
    const smallWorkArea = { x: 0, y: 0, width: 700, height: 500 };
    expect(
      clampResizableChatCardSize({ width: 200, height: 100 }, smallWorkArea),
    ).toEqual({
      width: POINT_CHAT_CARD_EXPANDED_MIN_WIDTH,
      height: POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT,
    });
    expect(
      clampResizableChatCardSize({ width: 1200, height: 900 }, smallWorkArea),
    ).toEqual({
      width: 676,
      height: 476,
    });

    const largeWorkArea = { x: 0, y: 0, width: 2560, height: 1440 };
    const limits = computeStage2WindowSizeBounds(
      largeWorkArea,
      POINT_CHAT_SHADOW_INSET,
    );
    expect(limits).toEqual({
      minWidth:
        POINT_CHAT_CARD_EXPANDED_MIN_WIDTH + POINT_CHAT_SHADOW_INSET * 2,
      minHeight:
        POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT + POINT_CHAT_SHADOW_INSET * 2,
      maxWidth:
        POINT_CHAT_CARD_EXPANDED_MAX_WIDTH + POINT_CHAT_SHADOW_INSET * 2,
      maxHeight:
        POINT_CHAT_CARD_EXPANDED_RESIZE_MAX_HEIGHT +
        POINT_CHAT_SHADOW_INSET * 2,
    });

    const resizableOpts = buildPointCardWindowOptions(
      "darwin",
      { x: 0, y: 0, width: 500, height: 520 },
      "#ffffff",
      { resizable: true, alwaysOnTop: false },
    );
    expect(resizableOpts.resizable).toBe(true);
    expect(resizableOpts.alwaysOnTop).toBe(false);
  });

  it("enforces all 5 anti-loss blur auto-close guardrails", () => {
    const base = {
      mode: "idle-all" as const,
      stage: "composer" as const,
      hasActiveRun: false,
      isRecording: false,
      hasDraft: false,
      popoverOpen: false,
      manuallyPinned: false,
      screenshotHideInFlight: false,
      nowMs: 10_000,
      shownAtMs: 9_000,
    };
    expect(shouldAutoClosePointChatOnBlur(base)).toBe(true);
    expect(shouldAutoClosePointChatOnBlur({ ...base, mode: "off" })).toBe(
      false,
    );
    expect(
      shouldAutoClosePointChatOnBlur({
        ...base,
        mode: "idle-stage1",
        stage: "chat",
      }),
    ).toBe(false);
    // 1. Streaming reply or voice recording
    expect(
      shouldAutoClosePointChatOnBlur({ ...base, hasActiveRun: true }),
    ).toBe(false);
    expect(shouldAutoClosePointChatOnBlur({ ...base, isRecording: true })).toBe(
      false,
    );
    // 2. Unsent draft
    expect(shouldAutoClosePointChatOnBlur({ ...base, hasDraft: true })).toBe(
      false,
    );
    // 3. Popover or context inspector open
    expect(shouldAutoClosePointChatOnBlur({ ...base, popoverOpen: true })).toBe(
      false,
    );
    // 4. Manually pinned
    expect(
      shouldAutoClosePointChatOnBlur({ ...base, manuallyPinned: true }),
    ).toBe(false);
    // 5. Within post-show grace window
    expect(
      shouldAutoClosePointChatOnBlur({
        ...base,
        nowMs: 9_000 + POINT_CHAT_BLUR_DISMISS_GRACE_MS - 1,
      }),
    ).toBe(false);
    // 6. Temporary screenshot hide
    expect(
      shouldAutoClosePointChatOnBlur({
        ...base,
        screenshotHideInFlight: true,
      }),
    ).toBe(false);
  });

  it("clamps opacity to [0.65, 1.0], handles hover-solid and Linux fallback, and preserves card opacity after screenshot hide", async () => {
    expect(clampPointChatOpacity(0.2)).toBe(0.65);
    expect(clampPointChatOpacity(1.5)).toBe(1.0);
    expect(clampPointChatOpacity(0.82)).toBe(0.82);

    expect(
      resolveEffectivePointChatOpacity({
        configuredOpacity: 0.75,
        opaqueOnHover: true,
        hovered: true,
        focused: false,
        opacitySupported: true,
      }),
    ).toBe(1.0);
    expect(
      resolveEffectivePointChatOpacity({
        configuredOpacity: 0.75,
        opaqueOnHover: true,
        hovered: false,
        focused: false,
        opacitySupported: true,
      }),
    ).toBe(0.75);
    expect(
      resolveEffectivePointChatOpacity({
        configuredOpacity: 0.75,
        opaqueOnHover: false,
        hovered: false,
        focused: false,
        opacitySupported: false,
      }),
    ).toBe(1.0);

    expect(isPointChatOpacitySupported("darwin", {})).toBe(true);
    expect(isPointChatOpacitySupported("linux", {})).toBe(false);
    expect(
      isPointChatOpacitySupported("linux", { WAYLAND_DISPLAY: "wayland-0" }),
    ).toBe(true);

    // Regression guard: captureScreenRegionHidingWindows restores card to its configured opacity (0.75), while overlay restores to 1
    let cardOpacity = 0.75;
    let overlayOpacity = 1;
    const fakeCard = {
      isDestroyed: () => false,
      hide: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      setOpacity: vi.fn((v: number) => {
        cardOpacity = v;
      }),
    };
    const fakeOverlay = {
      isDestroyed: () => false,
      hide: vi.fn(),
      showInactive: vi.fn(),
      setOpacity: vi.fn((v: number) => {
        overlayOpacity = v;
      }),
    };
    await captureScreenRegionHidingWindows({
      bounds: { x: 10, y: 10, width: 100, height: 60 },
      hideDelayMs: 0,
      overlays: [fakeOverlay],
      card: fakeCard,
      cardRestoreOpacity: 0.75,
      deps: { getSources: async () => [] },
      restoreAfter: true,
    });
    expect(cardOpacity).toBe(0.75);
    expect(overlayOpacity).toBe(1);
  });

  it("orders quick actions deterministically by target context and respects manual order when disabled", () => {
    const actions: readonly PointChatQuickAction[] =
      DEFAULT_POINT_CHAT_QUICK_ACTIONS;

    const terminalOrdered = orderPointChatQuickActions(
      actions,
      {
        mode: "element",
        appName: "Ghostty",
        bundleId: "com.mitchellh.ghostty",
      },
      true,
    );
    expect(terminalOrdered[0]?.id).toBe("fix");

    const regionOrdered = orderPointChatQuickActions(
      actions,
      {
        mode: "region",
        appName: "Preview",
        screenshotDataUrl: "data:image/png;base64,AA==",
      },
      true,
    );
    expect(regionOrdered.slice(0, 2).map((a) => a.id)).toEqual([
      "explain",
      "copy_capture",
    ]);

    const webOrdered = orderPointChatQuickActions(
      actions,
      {
        mode: "element",
        appName: "Safari",
        browserUrl: "https://example.com/rfc",
      },
      true,
    );
    expect(webOrdered.slice(0, 2).map((a) => a.id)).toEqual([
      "summarize",
      "translate",
    ]);

    // Manual order preserved strictly when smartOrdering is false
    const manualOrdered = orderPointChatQuickActions(
      actions,
      {
        mode: "element",
        appName: "Ghostty",
        bundleId: "com.mitchellh.ghostty",
      },
      false,
    );
    expect(manualOrdered.map((a) => a.id)).toEqual([
      "explain",
      "summarize",
      "translate",
      "fix",
      "copy_capture",
    ]);
  });
});

describe("PointChatController Phase 1 & 2 interactive runtime behaviors", () => {
  beforeEach(() => {
    mockState.ipcHandlers.clear();
    mockState.ipcListeners.clear();
    mockState.createdWindows.length = 0;
  });

  async function bootController(options?: {
    airgap?: boolean;
    savePocketNote?: (
      text: string,
    ) => Promise<{ ok: boolean; message?: string }>;
  }) {
    const dir = tempDirectory();
    const config = new ConfigStore(path.join(dir, "config.json"), {
      serverUrl: "http://127.0.0.1:8080",
      tenantId: "tenant-1",
    });
    const bus = new EventBus();
    let nowMs = 10_000;
    const clipboardText = vi.fn();
    const clipboardImage = vi.fn();
    const openSettingsInMainWindow = vi.fn();
    const startSideChatTurn = vi.fn(async () => ({
      ok: true as const,
      sideChatId: "side-chat-1",
      parentRoomId: "room-1",
      resolvedActorId: "actor-local",
      messageId: "msg-1",
    }));
    const appendPocketNote = vi.fn(async () => ({
      ok: false as const,
      error: "Offline",
    }));

    const controller = new PointChatController({
      overlayPreload: "/preload/overlay.cjs",
      cardPreload: "/preload/card.cjs",
      sessionCookie: async () => "cookie=1",
      platform: "darwin",
      captureHideDelayMs: 0,
      blurDismissGraceMs: 350,
      resizePersistDebounceMs: 0,
      isAirgapEnabled: () => Boolean(options?.airgap),
      now: () => nowMs,
      clipboard: {
        writeText: clipboardText,
        writeImageBuffer: clipboardImage,
      },
      openSettingsInMainWindow,
      nativeBridge: {
        hitTest: async () => null,
        adjustScope: async () => null,
        inspect: async () => ({
          found: true,
          mode: "element",
          bounds: { x: 200, y: 200, width: 300, height: 80 },
          appName: "Ghostty",
          bundleId: "com.mitchellh.ghostty",
          label: "Build error",
          text: "Error: token=sk-proj-secret1234567890",
          isSecure: false,
          scopeDepth: 0,
          maxScopeDepth: 2,
        }),
      },
      service: {
        invalidateCache: vi.fn(),
        resolveAgents: async () => ({
          connected: true,
          signedIn: true,
          airgapEnabled: Boolean(options?.airgap),
          anotherMeActorId: "actor-local",
          agents: [
            {
              actorId: "actor-local",
              displayName: "Another Me",
              isAnotherMe: true,
              modelLabel: "Qwen3-VL",
              isLocal: true,
              supportsVision: true,
              blockedByAirgap: false,
            },
            {
              actorId: "actor-cloud",
              displayName: "Cloud Pro",
              isAnotherMe: false,
              modelLabel: "GPT-5",
              isLocal: false,
              supportsVision: true,
              blockedByAirgap: Boolean(options?.airgap),
            },
          ],
        }),
        startSideChatTurn,
        sendFollowUpTurn: vi.fn(async () => ({ ok: true as const })),
        cancelRun: vi.fn(async () => true),
        promoteSideChat: vi.fn(async () => ({ ok: true as const })),
        watchSideChat: vi.fn(async () => undefined),
        transcribeWav: vi.fn(async () => ({ ok: false as const, error: "no" })),
        appendPocketNote,
      } as never,
    });

    const modules: Module[] = [
      {
        name: "Config",
        dependsOn: [],
        start: async () => {},
        stop: async () => {},
      },
      stubLanguageModule(),
      ...(options?.savePocketNote
        ? [
            {
              name: "QuickNote",
              dependsOn: [],
              start: () => undefined,
              stop: () => undefined,
              savePocketNote: options.savePocketNote,
            } as unknown as Module,
          ]
        : []),
      controller,
    ];
    const host = new ModuleHost(modules, { config, log: stubLog, bus });
    await host.start();

    return {
      host,
      config,
      bus,
      controller,
      clipboardText,
      clipboardImage,
      openSettingsInMainWindow,
      startSideChatTurn,
      appendPocketNote,
      advanceMs: (delta: number) => {
        nowMs += delta;
      },
    };
  }

  it("handles pin sync, Stage 2 resize persistence, reasoning_effort_override, zero-token local actions, blur guardrails, and openSettings", async () => {
    const savePocketNote = vi.fn<
      (text: string) => Promise<{ ok: boolean; message?: string }>
    >(async () => ({ ok: true }));
    const h = await bootController({ savePocketNote });

    h.controller.updateSettings({
      autoCloseOnBlur: "idle-stage1",
      opacity: 0.8,
      opaqueOnHover: true,
      reasoningEffort: "low",
    });

    await h.controller.startSession();
    const overlayWin = mockState.createdWindows[0]!;
    const commitElement = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayCommitElement,
    )!;
    await commitElement(
      {
        sender: overlayWin.webContents,
        senderFrame: overlayWin.webContents.mainFrame,
      },
      {
        x: 240,
        y: 240,
        bounds: { x: 200, y: 200, width: 300, height: 80 },
        mode: "element",
      },
    );

    const cardWin = mockState.createdWindows[1]!;
    const cardEvent = {
      sender: cardWin.webContents,
      senderFrame: cardWin.webContents.mainFrame,
    };

    // Smart ordering puts "fix" first for Ghostty
    expect(h.controller.getCardState().quickActions[0]?.id).toBe("fix");

    // Zero-token local_copy copies redacted sanitized text (never raw secret)
    const runLocal = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!;
    const copyRes = await runLocal(cardEvent, { kind: "local_copy" });
    expect(copyRes).toEqual({ ok: true, copiedKind: "text" });
    expect(h.clipboardText).toHaveBeenCalledOnce();
    expect(String(h.clipboardText.mock.calls[0]?.[0])).not.toContain(
      "sk-proj-secret1234567890",
    );

    // Zero-token local_note delegates to QuickNoteModule.savePocketNote
    const noteRes = await runLocal(cardEvent, { kind: "local_note" });
    expect(noteRes).toEqual({ ok: true });
    expect(savePocketNote).toHaveBeenCalledOnce();
    expect(String(savePocketNote.mock.calls[0]?.[0])).toContain("Ghostty");

    // Open settings navigates main window
    for (const fn of mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardOpenSettings,
    ) ?? []) {
      fn(cardEvent);
    }
    expect(h.openSettingsInMainWindow).toHaveBeenCalledOnce();

    // Blur while holding draft text MUST NOT close the card
    for (const fn of mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardSetInteractionState,
    ) ?? []) {
      fn(cardEvent, { hasDraft: true, hovered: false, focused: false });
    }
    h.advanceMs(1000);
    cardWin.emit("blur");
    expect(cardWin.destroyed).toBe(false);
    // Opacity drops to configured 0.80 when unfocused & unhovered
    expect(cardWin.opacity).toBe(0.8);
    // Hovering snaps opacity back to 1.0
    for (const fn of mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardSetInteractionState,
    ) ?? []) {
      fn(cardEvent, { hovered: true });
    }
    expect(cardWin.opacity).toBe(1.0);

    // Pin toggle updates alwaysOnTop and persists autoPin
    const setPinned = mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSetPinned)!;
    await setPinned(cardEvent, false);
    expect(cardWin.alwaysOnTop).toBe(false);
    expect(h.controller.getSettings().settings.autoPin).toBe(false);
    await setPinned(cardEvent, true);
    expect(cardWin.alwaysOnTop).toBe(true);

    // Submitting custom action forwards reasoningEffort override and makes Stage 2 resizable
    const submit = mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!;
    const submitRes = await submit(cardEvent, {
      prompt: "Analyze stack trace",
      reasoningEffort: "high",
    });
    expect(submitRes).toEqual({ ok: true });
    expect(h.startSideChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        reasoningEffort: "high",
      }),
    );
    expect(cardWin.resizable).toBe(true);

    // User drag-resize in Stage 2 persists clamped cardSize
    cardWin.bounds = { x: 100, y: 100, width: 620, height: 540 };
    cardWin.emit("resize");
    expect(h.controller.getSettings().settings.cardSize).toEqual({
      width: 620,
      height: 540,
    });

    // Turning off rememberWindowSize clears persisted cardSize
    h.controller.updateSettings({ rememberWindowSize: false });
    expect(h.controller.getSettings().settings.cardSize).toBeUndefined();

    await h.host.stop("quit");
  });

  it("blocks custom action targeting cloud agent under Air-Gap and never fakes Pocket Note success when offline", async () => {
    const h = await bootController({ airgap: true });
    await h.controller.startSession();
    const overlayWin = mockState.createdWindows[0]!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: overlayWin.webContents,
        senderFrame: overlayWin.webContents.mainFrame,
      },
      {
        x: 240,
        y: 240,
        bounds: { x: 200, y: 200, width: 300, height: 80 },
        mode: "element",
      },
    );
    const cardWin = mockState.createdWindows[1]!;
    const cardEvent = {
      sender: cardWin.webContents,
      senderFrame: cardWin.webContents.mainFrame,
    };

    // Custom action targeting cloud agent is blocked by Air-Gap
    const blocked = await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(
      cardEvent,
      { prompt: "Summarize", targetAgentActorId: "actor-cloud" },
    );
    expect(blocked).toMatchObject({ ok: false });
    expect(h.startSideChatTurn).not.toHaveBeenCalled();

    // Zero-token local_copy still succeeds under Air-Gap
    const copyRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(cardEvent, { kind: "local_copy" });
    expect(copyRes).toEqual({ ok: true, copiedKind: "text" });

    // Zero-token local_note returns real failure when backend is offline
    const noteRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(cardEvent, { kind: "local_note" });
    expect(noteRes).toEqual({
      ok: false,
      errorCode: "NOTE_SAVE_FAILED",
      error: "Offline",
    });

    await h.host.stop("quit");
  });

  it("Round 1 P1-1..P1-5 + P2-11..P2-19: blocks block_all metadata & submit, enforces multi-point region & on-demand privacy, preserves hover appPath policy on inspect timeout, live-invalidates active captures on rule updates, preserves session overrides, flushes debounced resize, and guards blur/IPC", async () => {
    const dir = tempDirectory();
    const config = new ConfigStore(path.join(dir, "config.json"), {
      serverUrl: "http://127.0.0.1:8080",
      tenantId: "tenant-1",
    });
    const bus = new EventBus();
    let nowMs = 20_000;
    const startSideChatTurn = vi.fn(async () => ({
      ok: true as const,
      sideChatId: "side-r1",
      parentRoomId: "room-1",
      resolvedActorId: "actor-local",
      messageId: "msg-r1",
    }));
    const noteGate: {
      resolve?: (val: { ok: boolean; message?: string }) => void;
    } = {};
    const savePocketNote = vi.fn(
      () =>
        new Promise<{ ok: boolean; message?: string }>((resolve) => {
          noteGate.resolve = resolve;
        }),
    );

    const hitTest = vi.fn();
    const inspect = vi.fn();
    const windowAt = vi.fn();
    const listVisibleWindows = vi.fn();
    const fakeImg = {
      getSize: () => ({ width: 300, height: 100 }),
      isEmpty: () => false,
      crop: () => fakeImg,
      resize: () => fakeImg,
      toPNG: () => Buffer.from([137, 80, 78, 71, 1, 2, 3]),
      toJPEG: () => Buffer.from([255, 216, 255]),
    };
    const getSources = vi.fn(async () => [
      {
        id: "screen:1",
        display_id: "1",
        thumbnail: fakeImg,
      },
    ]);

    const controller = new PointChatController({
      overlayPreload: "/preload/overlay.cjs",
      cardPreload: "/preload/card.cjs",
      sessionCookie: async () => "cookie=1",
      platform: "darwin",
      captureHideDelayMs: 0,
      blurDismissGraceMs: 350,
      resizePersistDebounceMs: 5000,
      now: () => nowMs,
      clipboard: {
        writeText: vi.fn(),
        writeImageBuffer: vi.fn(),
      },
      screenCropDeps: {
        getAllDisplays: () => [
          {
            id: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 1,
          },
        ],
        getDisplayMatching: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getPrimaryDisplay: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getSources,
      },
      permissions: {
        permissions: {
          status: () => [
            {
              id: "accessibility",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
            {
              id: "screen_recording",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
          ],
          prompt: vi.fn(),
          openSettings: vi.fn(),
        },
      } as never,
      nativeBridge: {
        hitTest,
        adjustScope: async () => null,
        inspect,
        windowAt,
        listVisibleWindows,
        captureWindow: vi.fn(async () => {
          const bytes = fakeImg.toPNG();
          return {
            bytes,
            byteLength: bytes.byteLength,
            mediaType: "image/png" as const,
            filename: "point-chat-capture.png",
            dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
            width: 300,
            height: 100,
          };
        }),
        captureApprovedRegion: vi.fn(async () => {
          const bytes = fakeImg.toPNG();
          return {
            bytes,
            byteLength: bytes.byteLength,
            mediaType: "image/png" as const,
            filename: "point-chat-capture.png",
            dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
            width: 300,
            height: 100,
          };
        }),
      },
      service: {
        invalidateCache: vi.fn(),
        resolveAgents: async () => ({
          connected: true,
          signedIn: true,
          airgapEnabled: false,
          anotherMeActorId: "actor-local",
          agents: [
            {
              actorId: "actor-local",
              displayName: "Another Me",
              isAnotherMe: true,
              modelLabel: "Qwen3-VL",
              isLocal: true,
              supportsVision: true,
              blockedByAirgap: false,
            },
          ],
        }),
        startSideChatTurn,
        sendFollowUpTurn: vi.fn(async () => ({ ok: true as const })),
        cancelRun: vi.fn(async () => true),
        promoteSideChat: vi.fn(async () => ({ ok: true as const })),
        watchSideChat: vi.fn(async () => undefined),
        transcribeWav: vi.fn(async () => ({ ok: false as const, error: "no" })),
        appendPocketNote: vi.fn(async () => ({
          ok: false as const,
          error: "no",
        })),
      } as never,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        stubLanguageModule(),
        {
          name: "QuickNote",
          dependsOn: [],
          start: () => undefined,
          stop: () => undefined,
          savePocketNote,
        } as unknown as Module,
        controller,
      ],
      { config, log: stubLog, bus },
    );
    await host.start();

    // P1-1: block_all strips hover & capture label/windowTitle/browserUrl/text and hard-rejects cardSubmit
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex_bank", pattern: "SecureBank", policy: "block_all" },
        { id: "ex_vault", pattern: "vault-helper", policy: "no_screenshot" },
      ],
    });
    hitTest.mockResolvedValue({
      found: true,
      mode: "element",
      token: "tok-bank",
      bounds: { x: 100, y: 100, width: 200, height: 50 },
      appName: "SecureBank",
      windowTitle: "Account #998877 Balance $42,000",
      label: "Transfer $5000",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 1,
    });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      token: "tok-bank",
      bounds: { x: 100, y: 100, width: 200, height: 50 },
      appName: "SecureBank",
      windowTitle: "Account #998877 Balance $42,000",
      browserUrl: "https://bank.example/accounts/998877/transfer",
      label: "Transfer $5000",
      text: "Account 998877 secret balance",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 1,
    });

    await controller.startSession();
    const overlay1 = mockState.createdWindows.at(-1)!;
    const ovEv1 = {
      sender: overlay1.webContents,
      senderFrame: overlay1.webContents.mainFrame,
    };
    const hoverRes = (await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayHover,
    )!(ovEv1, { x: 120, y: 120 })) as {
      label: string;
      windowTitle?: string;
      isSecure: boolean;
    };
    expect(hoverRes.isSecure).toBe(true);
    expect(hoverRes.label).toBe(POINT_CHAT_BLOCKED_LABEL);
    expect(hoverRes.windowTitle).toBeUndefined();

    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      ovEv1,
      {
        token: "tok-bank",
        x: 120,
        y: 120,
        bounds: { x: 100, y: 100, width: 200, height: 50 },
        mode: "element",
      },
    );
    const bankCard = mockState.createdWindows.at(-1)!;
    const bankCardEv = {
      sender: bankCard.webContents,
      senderFrame: bankCard.webContents.mainFrame,
    };
    const bankCap = controller.getCardState().capture!;
    expect(bankCap.label).toBe(POINT_CHAT_BLOCKED_LABEL);
    expect(bankCap.windowTitle).toBeUndefined();
    expect(bankCap.browserUrl).toBeUndefined();
    expect(bankCap.text).toBe("");
    const bankSubmit = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(bankCardEv, { prompt: "Summarize this" });
    expect(bankSubmit).toMatchObject({ ok: false });
    expect(startSideChatTurn).not.toHaveBeenCalled();

    // P1-3: hover hits no_screenshot solely by appPath, inspect times out (null) in window mode -> NO screenshot
    controller.cancelSession();
    getSources.mockClear();
    hitTest.mockResolvedValue({
      found: true,
      mode: "window",
      token: "tok-vault",
      bounds: { x: 100, y: 100, width: 300, height: 200 },
      appName: "GenericApp",
      appPath: "/opt/tools/vault-helper.exe",
      label: "Window",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    inspect.mockResolvedValueOnce(null);
    await controller.startSession();
    const ov2 = mockState.createdWindows.at(-1)!;
    const ovEv2 = {
      sender: ov2.webContents,
      senderFrame: ov2.webContents.mainFrame,
    };
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayHover)!(ovEv2, {
      x: 150,
      y: 150,
    });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      ovEv2,
      {
        token: "tok-vault",
        x: 150,
        y: 150,
        bounds: { x: 100, y: 100, width: 300, height: 200 },
        mode: "window",
      },
    );
    expect(controller.getCardState().capture?.privacyExclusionPolicy).toBe(
      "no_screenshot",
    );
    expect(getSources).not.toHaveBeenCalled();

    // P1-2: region straddling allowed Safari at center + excluded SecureBank at corner -> blocks screenshot & marks block_all
    controller.cancelSession();
    hitTest.mockResolvedValue(null);
    getSources.mockClear();
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 11,
          pid: 1001,
          appName: "SecureBank",
          bounds: { x: 0, y: 0, width: 150, height: 300 },
          isSecure: false,
        },
        {
          windowId: 12,
          pid: 1002,
          appName: "Safari",
          bounds: { x: 150, y: 0, width: 500, height: 300 },
          isSecure: false,
        },
      ],
    });
    await controller.startSession();
    const ov3 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ov3.webContents, senderFrame: ov3.webContents.mainFrame },
      { bounds: { x: 100, y: 100, width: 300, height: 150 } },
    );
    expect(controller.getCardState().capture?.privacyExclusionPolicy).toBe(
      "block_all",
    );
    expect(getSources).not.toHaveBeenCalled();

    // P1-2: region with empty/unverified listVisibleWindows -> Fail-Closed blocks desktop crop
    controller.cancelSession();
    listVisibleWindows.mockResolvedValue(null);
    windowAt.mockImplementation(async () => null);
    await controller.startSession();
    const ov4 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ov4.webContents, senderFrame: ov4.webContents.mainFrame },
      { bounds: { x: 100, y: 100, width: 200, height: 120 } },
    );
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();
    expect(getSources).not.toHaveBeenCalled();

    // P1-2 on-demand recheck: region committed with includeScreenshot=false, then an excluded window moves into the region before enabling screenshot
    controller.cancelSession();
    controller.updateSettings({ includeScreenshot: false });
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 20,
          pid: 2001,
          appName: "Ghostty",
          bundleId: "com.mitchellh.ghostty",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isSecure: false,
        },
      ],
    });
    await controller.startSession();
    const ovOnDemand = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      {
        sender: ovOnDemand.webContents,
        senderFrame: ovOnDemand.webContents.mainFrame,
      },
      {
        bounds: { x: 200, y: 200, width: 300, height: 80 },
      },
    );
    const odCard = mockState.createdWindows.at(-1)!;
    const odEv = {
      sender: odCard.webContents,
      senderFrame: odCard.webContents.mainFrame,
    };
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();
    getSources.mockClear();
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 21,
          pid: 2002,
          appName: "SecureBank",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isSecure: false,
        },
      ],
    });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardToggleOption)!(odEv, {
      includeScreenshot: true,
    });
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();
    expect(getSources).not.toHaveBeenCalled();

    // P1-4 + P1-5 + P2-11 + P2-12 + P2-13 + P2-15 + P2-19 on active normal Ghostty capture
    controller.cancelSession();
    controller.updateSettings({ includeScreenshot: true });
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 20,
          pid: 2001,
          appName: "Ghostty",
          bundleId: "com.mitchellh.ghostty",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isSecure: false,
        },
      ],
    });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      windowId: 505,
      pid: 5050,
      bounds: { x: 200, y: 200, width: 300, height: 80 },
      appName: "Ghostty",
      bundleId: "com.mitchellh.ghostty",
      label: "Build log",
      text: "pnpm test passed",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 1,
    });
    await controller.startSession();
    const ov5 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      { sender: ov5.webContents, senderFrame: ov5.webContents.mainFrame },
      {
        x: 220,
        y: 220,
        bounds: { x: 200, y: 200, width: 300, height: 80 },
        mode: "element",
      },
    );
    const ghosttyCard = mockState.createdWindows.at(-1)!;
    const gEv = {
      sender: ghosttyCard.webContents,
      senderFrame: ghosttyCard.webContents.mainFrame,
    };
    expect(controller.getCardState().capture?.screenshotDataUrl).toBeDefined();

    // P1-5: user disables screenshot & surrounding in card; unrelated opacity change MUST NOT re-enable them
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardToggleOption)!(gEv, {
      includeScreenshot: false,
      includeSurrounding: false,
    });
    controller.updateSettings({ opacity: 0.85, compactMode: true });
    expect(controller.getCardState().includeScreenshot).toBe(false);
    expect(controller.getCardState().includeSurrounding).toBe(false);

    // P2-19: forbidden prototype keys rejected cleanly on cardSubmit and cardRunLocalAction
    const forgedSubmit = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(gEv, JSON.parse('{"prompt":"hi","__proto__":{"polluted":true}}'));
    expect(forgedSubmit).toMatchObject({ ok: false });
    const forgedLocal = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(gEv, JSON.parse('{"kind":"local_copy","constructor":{}}'));
    expect(forgedLocal).toMatchObject({ ok: false });

    // P2-15: concurrent local_note double-click is serialized (second call returns NOTE_IN_FLIGHT)
    const noteP1 = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(gEv, { kind: "local_note" });
    const noteP2 = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(gEv, { kind: "local_note" });
    expect(noteP2).toMatchObject({ ok: false, errorCode: "NOTE_IN_FLIGHT" });
    noteGate.resolve?.({ ok: true });
    expect(await noteP1).toEqual({ ok: true });
    expect(savePocketNote).toHaveBeenCalledTimes(1);

    // P2-11: armDictation protects card from auto-closing on blur while microphone is starting
    controller.updateSettings({
      autoCloseOnBlur: "idle-stage1",
      autoPin: false,
    });
    expect(
      mockState.ipcHandlers.get(POINT_CHAT_IPC.cardArmDictation)!(gEv),
    ).toBe(true);
    nowMs += 1000; // past 350ms blur grace, within 4000ms dictation startup guard
    ghosttyCard.emit("blur");
    expect(ghosttyCard.destroyed).toBe(false);

    // P2-12: manually pin, then disable autoPin via settings -> clears manuallyPinned so idle blur closes
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSetPinned)!(gEv, true);
    controller.updateSettings({ autoPin: false });
    for (const fn of mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardSetInteractionState,
    ) ?? []) {
      fn(gEv, { recording: false, hasDraft: false, popoverOpen: false });
    }
    nowMs += 5000;

    // P1-4: dynamically adding Ghostty to block_all while card is open immediately strips capture & bumps privacyRulesVersion
    const versionBefore = controller.getCardState().privacyRulesVersion ?? 0;
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex_g", pattern: "Ghostty", policy: "block_all" },
      ],
    });
    const afterLiveRule = controller.getCardState();
    expect(afterLiveRule.privacyRulesVersion).toBeGreaterThan(versionBefore);
    expect(afterLiveRule.capture?.privacyExclusionPolicy).toBe("block_all");
    expect(afterLiveRule.capture?.screenshotDataUrl).toBeUndefined();
    expect(afterLiveRule.capture?.text).toBe("");
    const blockedCopy = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(gEv, { kind: "local_copy" });
    expect(blockedCopy).toMatchObject({
      ok: false,
      errorCode: "PRIVACY_BLOCKED",
    });

    // Trigger blur now that manuallyPinned was cleared by autoPin: false -> reply idle from renderer -> closes cleanly
    ghosttyCard.emit("blur");
    const blurQuery = [...ghosttyCard.webContents.sent]
      .reverse()
      .find((msg) => msg.channel === POINT_CHAT_IPC.cardQueryInteractionState);
    expect(blurQuery).toBeDefined();
    for (const fn of mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardInteractionStateReply,
    ) ?? []) {
      fn(gEv, {
        requestId: (blurQuery!.payload as { requestId: string }).requestId,
        state: {
          hasDraft: false,
          popoverOpen: false,
          recording: false,
          focused: false,
        },
      });
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(ghosttyCard.destroyed).toBe(true);

    // P2-13: debounced resize flushes immediately on cancelSession (even with 5000ms debounce)
    controller.updateSettings({
      privacyExclusions: [],
      rememberWindowSize: true,
    });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      windowId: 505,
      pid: 5050,
      bounds: { x: 200, y: 200, width: 300, height: 80 },
      appName: "Ghostty",
      label: "Log",
      text: "ok",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ov6 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      { sender: ov6.webContents, senderFrame: ov6.webContents.mainFrame },
      {
        x: 220,
        y: 220,
        bounds: { x: 200, y: 200, width: 300, height: 80 },
        mode: "element",
      },
    );
    const resizeCard = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(
      {
        sender: resizeCard.webContents,
        senderFrame: resizeCard.webContents.mainFrame,
      },
      { prompt: "Enter stage 2" },
    );
    resizeCard.bounds = { x: 100, y: 100, width: 610, height: 530 };
    resizeCard.emit("resize");
    // Before 5000ms timer fires, cancelSession flushes the pending resize immediately!
    controller.cancelSession();
    expect(controller.getSettings().settings.cardSize).toEqual({
      width: 610,
      height: 530,
    });

    await host.stop("quit");
  });

  it("Round 1 P1-7 + P2-9 + P2-10 + P2-13: blocks BYOK same-name Air-Gap bypass, recovers valid config exclusions on sibling corruption, validates exclusion patterns, and clamps tiny 320x220 workArea", () => {
    // P1-7: local qwen3-8b installed, remote BYOK localmodels-byok/qwen3-8b MUST remain cloud & Air-Gap blocked
    const modelsByComputer = new Map([
      [
        "comp-1",
        [
          {
            model: { id: "qwen3-8b", name: "Qwen3 8B", vision: false },
            used_by: [],
          },
        ],
      ],
    ]);
    const byokAgent = resolveAgentOption(
      {
        actor: { id: "actor-byok", display_name: "Remote BYOK", kind: "agent" },
        agent_management_id: "mgmt-byok",
        runtime: {
          model: "localmodels-byok/qwen3-8b",
          placement: { computer_id: "comp-1", runtime_type: "pi" },
        },
      } as never,
      undefined,
      [],
      modelsByComputer as never,
      true,
    );
    expect(byokAgent.isLocal).toBe(false);
    expect(byokAgent.blockedByAirgap).toBe(true);

    const localLibAgent = resolveAgentOption(
      {
        actor: { id: "actor-lib", display_name: "Local Lib", kind: "agent" },
        agent_management_id: "mgmt-lib",
        runtime: {
          model: "localmodels-lib-qwen/qwen3-8b",
          placement: { computer_id: "comp-1", runtime_type: "pi" },
        },
      } as never,
      undefined,
      [],
      modelsByComputer as never,
      true,
    );
    expect(localLibAgent.isLocal).toBe(true);
    expect(localLibAgent.blockedByAirgap).toBe(false);

    // P2-9: single corrupted exclusion entry preserves sibling valid block_all rule and flags corruption
    const dir = tempDirectory();
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:8080",
        pointChat: {
          privacyExclusions: [
            { id: "valid-1", pattern: "com.bank.secure", policy: "block_all" },
            { id: "broken-2", pattern: ".app", policy: "not_a_policy" },
          ],
        },
      }),
    );
    const store = new ConfigStore(cfgPath);
    expect(store.pointChatPrivacyExclusionsCorrupted()).toBe(true);
    expect(store.get().pointChat?.privacyExclusions).toEqual([
      { id: "valid-1", pattern: "com.bank.secure", policy: "block_all" },
    ]);

    // P2-10: exclusion pattern validator rejects .app / .exe / 1-char and uses exact match for <=3-char tokens
    expect(normalizeAndValidatePointChatExclusionPattern(".app").ok).toBe(
      false,
    );
    expect(normalizeAndValidatePointChatExclusionPattern(".exe").ok).toBe(
      false,
    );
    expect(normalizeAndValidatePointChatExclusionPattern("a").ok).toBe(false);
    expect(normalizeAndValidatePointChatExclusionPattern("Arc").ok).toBe(true);
    const shortExcl = [
      { id: "arc", pattern: "arc", policy: "no_screenshot" as const },
    ];
    expect(
      matchCustomPrivacyExclusion({ appName: "Search" }, shortExcl),
    ).toBeNull();
    expect(
      matchCustomPrivacyExclusion({ appName: "Archive Utility" }, shortExcl),
    ).toBeNull();
    expect(matchCustomPrivacyExclusion({ appName: "Arc" }, shortExcl)).toBe(
      "no_screenshot",
    );

    // P1-1: secure field sanitization clears windowTitle & browserUrl and sets safe label
    const sec = sanitizePointChatCapture({
      mode: "element",
      appName: "Safari",
      role: "AXSecureTextField",
      windowTitle: "Secret Vault Title",
      browserUrl: "https://vault.example/secret-path",
      label: "My Secret Input",
      text: "pw123",
    });
    expect(sec.isSecure).toBe(true);
    expect(sec.label).toBe(POINT_CHAT_SECURE_LABEL);
    expect(sec.windowTitle).toBeUndefined();
    expect(sec.browserUrl).toBeUndefined();

    // P2-13: tiny 320x220 workArea converges min/max without exceeding workArea
    const tinyWork = { x: 0, y: 0, width: 320, height: 220 };
    const tinyLimits = computeStage2WindowSizeBounds(tinyWork, 0);
    expect(tinyLimits.minWidth).toBeLessThanOrEqual(tinyLimits.maxWidth);
    expect(tinyLimits.maxWidth).toBeLessThanOrEqual(tinyWork.width);
    expect(tinyLimits.minHeight).toBeLessThanOrEqual(tinyLimits.maxHeight);
    expect(tinyLimits.maxHeight).toBeLessThanOrEqual(tinyWork.height);
    const tinyClamped = clampResizableChatCardSize(
      { width: 900, height: 900 },
      tinyWork,
    );
    expect(tinyClamped.width).toBeLessThanOrEqual(tinyWork.width);
    expect(tinyClamped.height).toBeLessThanOrEqual(tinyWork.height);
  });

  it("Round 2 P1-1/P1-2/P1-4/P1-6 + P2-9/P2-10/P2-11/P2-13/P2-15/P2-19: blocks switch-agent block_all, verifies full visible-window coverage & occlusion drift, live-invalidates multi-window/icon-await/watch/in-flight submits, preserves corruption across unrelated writes, rejects symbol patterns & short bundle prefixes, verifies async blur probe, flushes resize on stop(), clamps move & shadow inset, scopes local_note lock token, and rejects cardTranscribeWav __proto__", async () => {
    // ── P2-9: unrelated updateSettings({ opacity }) preserves corruption flag & raw damaged disk entry across restarts ──
    const dir = tempDirectory();
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:8080",
        pointChat: {
          privacyExclusions: [
            { id: "valid-1", pattern: "SecureBank", policy: "block_all" },
            { id: "broken-2", pattern: "**", policy: "invalid_policy" },
          ],
        },
      }),
    );
    const config = new ConfigStore(cfgPath);
    expect(config.pointChatPrivacyExclusionsCorrupted()).toBe(true);

    // ── P2-10: reject symbol-only patterns & prevent short token "com" from matching com.apple.Safari ──
    expect(normalizeAndValidatePointChatExclusionPattern("**").ok).toBe(false);
    expect(normalizeAndValidatePointChatExclusionPattern("!!").ok).toBe(false);
    expect(normalizeAndValidatePointChatExclusionPattern("a!").ok).toBe(false);
    expect(
      matchCustomPrivacyExclusion(
        { appName: "Safari", bundleId: "com.apple.Safari" },
        [{ id: "short-com", pattern: "com", policy: "block_all" }],
      ),
    ).toBeNull();
    expect(
      matchCustomPrivacyExclusion(
        { appName: "BankApp", bundleId: "com.bank.secure" },
        [{ id: "long-com", pattern: "com.bank", policy: "block_all" }],
      ),
    ).toBe("block_all");

    // ── P2-13: 320x220 workArea with 16 DIP Win32 shadow inset keeps outer window inside workArea ──
    const tinyWork = { x: 0, y: 0, width: 320, height: 220 };
    const win32TinyBounds = computeStage2WindowSizeBounds(tinyWork, 16);
    expect(win32TinyBounds.maxWidth).toBeLessThanOrEqual(tinyWork.width);
    expect(win32TinyBounds.maxHeight).toBeLessThanOrEqual(tinyWork.height);
    expect(win32TinyBounds.minWidth).toBeLessThanOrEqual(
      win32TinyBounds.maxWidth,
    );
    expect(win32TinyBounds.minHeight).toBeLessThanOrEqual(
      win32TinyBounds.maxHeight,
    );

    // ── Full controller Round 2 runtime scenarios ──
    let nowMs = 50_000;
    const bus = new EventBus();
    const startSideChatTurn = vi.fn(
      async (input: {
        actorId: string;
        reasoningEffort?: string;
        beforeStep?: (
          step: "create_side_chat" | "upload_attachment" | "post_message",
        ) =>
          | { readonly allow: true }
          | {
              readonly allow: false;
              readonly code: string;
              readonly error: string;
            };
      }) => {
        const pre = input.beforeStep?.("create_side_chat");
        if (pre && !pre.allow) {
          return { ok: false as const, code: pre.code, error: pre.error };
        }
        return {
          ok: true as const,
          sideChatId: `sc-${input.actorId}-${input.reasoningEffort ?? "default"}`,
          parentRoomId: `room-${input.actorId}`,
          resolvedActorId: input.actorId,
          messageId: "msg-r2",
        };
      },
    );
    let watchOnUpdate:
      | ((snap: {
          messages: Array<{
            id: string;
            role: "human" | "agent";
            body: string;
            createdAt: string;
            captureSummary?: {
              mode: "element";
              appName: string;
              label?: string;
              text?: string;
              screenshotAttached?: boolean;
              screenshotDataUrl?: string;
            };
          }>;
          activeRun: null;
          error: null;
        }) => void)
      | undefined;
    const noteGate: {
      resolve?: (val: { ok: boolean; message?: string }) => void;
    } = {};
    const savePocketNote = vi.fn(
      () =>
        new Promise<{ ok: boolean; message?: string }>((resolve) => {
          noteGate.resolve = resolve;
        }),
    );

    const iconGate: { resolve?: (img: unknown) => void } = {};
    let holdNextIcon = false;
    const fakeImg = {
      getSize: () => ({ width: 300, height: 100 }),
      isEmpty: () => false,
      crop: () => fakeImg,
      resize: () => fakeImg,
      toPNG: () => Buffer.from([137, 80, 78, 71, 9, 9]),
      toJPEG: () => Buffer.from([255, 216, 255]),
    };
    const iconCache = new AppIconCache({
      getFileIcon: async () => {
        if (holdNextIcon) {
          holdNextIcon = false;
          await new Promise((r) => {
            iconGate.resolve = r;
          });
        }
        return fakeImg;
      },
    });
    const getSources = vi.fn(async () => [
      { id: "screen:1", display_id: "1", thumbnail: fakeImg },
    ]);
    const listVisibleWindows = vi.fn();
    const inspect = vi.fn();
    const transcribeWav = vi.fn(async () => ({
      ok: true as const,
      transcript: "hi",
    }));

    const controller = new PointChatController({
      overlayPreload: "/preload/overlay.cjs",
      cardPreload: "/preload/card.cjs",
      sessionCookie: async () => "cookie=1",
      platform: "darwin",
      captureHideDelayMs: 0,
      blurDismissGraceMs: 350,
      blurProbeTimeoutMs: 40,
      resizePersistDebounceMs: 5000,
      iconCache,
      now: () => nowMs,
      clipboard: { writeText: vi.fn(), writeImageBuffer: vi.fn() },
      screenCropDeps: {
        getAllDisplays: () => [
          {
            id: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 1,
          },
        ],
        getDisplayMatching: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getPrimaryDisplay: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getSources,
      },
      permissions: {
        permissions: {
          status: () => [
            {
              id: "accessibility",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
            {
              id: "screen_recording",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
          ],
          prompt: vi.fn(),
          openSettings: vi.fn(),
        },
      } as never,
      nativeBridge: {
        hitTest: vi.fn(async () => null),
        adjustScope: async () => null,
        inspect,
        listVisibleWindows,
        captureWindow: vi.fn(async () => {
          const bytes = fakeImg.toPNG();
          return {
            bytes,
            byteLength: bytes.byteLength,
            mediaType: "image/png" as const,
            filename: "point-chat-capture.png",
            dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
            width: 300,
            height: 100,
          };
        }),
        captureApprovedRegion: vi.fn(async () => {
          const bytes = fakeImg.toPNG();
          return {
            bytes,
            byteLength: bytes.byteLength,
            mediaType: "image/png" as const,
            filename: "point-chat-capture.png",
            dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
            width: 300,
            height: 100,
          };
        }),
      },
      service: {
        invalidateCache: vi.fn(),
        resolveAgents: async () => ({
          connected: true,
          signedIn: true,
          airgapEnabled: false,
          anotherMeActorId: "agent-a",
          agents: [
            {
              actorId: "agent-a",
              displayName: "Agent A",
              isAnotherMe: true,
              modelLabel: "Qwen3-VL",
              isLocal: true,
              supportsVision: true,
              blockedByAirgap: false,
            },
            {
              actorId: "agent-b",
              displayName: "Agent B",
              isAnotherMe: false,
              modelLabel: "Qwen3-8B",
              isLocal: true,
              supportsVision: true,
              blockedByAirgap: false,
            },
          ],
        }),
        startSideChatTurn,
        sendFollowUpTurn: vi.fn(async () => ({ ok: true as const })),
        cancelRun: vi.fn(async () => true),
        promoteSideChat: vi.fn(async () => ({ ok: true as const })),
        watchSideChat: vi.fn(
          async (opts: { onUpdate: typeof watchOnUpdate }) => {
            watchOnUpdate = opts.onUpdate;
          },
        ),
        transcribeWav,
        appendPocketNote: vi.fn(async () => ({
          ok: false as const,
          error: "no",
        })),
      } as never,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        stubLanguageModule(),
        {
          name: "QuickNote",
          dependsOn: [],
          start: () => undefined,
          stop: () => undefined,
          savePocketNote,
        } as unknown as Module,
        controller,
      ],
      { config, log: stubLog, bus },
    );
    await host.start();

    // P2-9 continued: unrelated opacity update MUST NOT clear corruption flag OR erase damaged config on disk!
    controller.updateSettings({ opacity: 0.88 });
    expect(config.pointChatPrivacyExclusionsCorrupted()).toBe(true);
    const reloadedAfterOpacity = new ConfigStore(cfgPath);
    expect(reloadedAfterOpacity.pointChatPrivacyExclusionsCorrupted()).toBe(
      true,
    );
    // Explicitly saving a clean exclusion list clears corruption
    controller.updateSettings({
      privacyExclusions: [
        { id: "clean-1", pattern: "SecureBank", policy: "block_all" },
      ],
    });
    expect(config.pointChatPrivacyExclusionsCorrupted()).toBe(false);

    // ── P1-2: 600x400 marquee containing small restricted window (60,60)-(180,180) that 9-point sampling would miss ──
    getSources.mockClear();
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 50,
          pid: 5001,
          appName: "SecureBank",
          bounds: { x: 60, y: 60, width: 120, height: 120 },
          isSecure: false,
        },
        {
          windowId: 51,
          pid: 5002,
          appName: "Safari",
          bounds: { x: 0, y: 0, width: 700, height: 500 },
          isSecure: false,
        },
      ],
    });
    await controller.startSession();
    const ovSmall = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      {
        sender: ovSmall.webContents,
        senderFrame: ovSmall.webContents.mainFrame,
      },
      { bounds: { x: 0, y: 0, width: 600, height: 400 } },
    );
    expect(controller.getCardState().capture?.privacyExclusionPolicy).toBe(
      "block_all",
    );
    expect(getSources).not.toHaveBeenCalled();

    // ── P1-2: Zero custom rules + incomplete visible window list -> STILL Fail-Closed on element fallback! ──
    controller.cancelSession();
    controller.updateSettings({ privacyExclusions: [] });
    getSources.mockClear();
    listVisibleWindows.mockResolvedValue({ complete: false, windows: [] });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      bounds: { x: 100, y: 100, width: 200, height: 80 },
      appName: "Safari",
      label: "Page",
      text: "Hello",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ovIncomp = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: ovIncomp.webContents,
        senderFrame: ovIncomp.webContents.mainFrame,
      },
      {
        x: 120,
        y: 120,
        bounds: { x: 100, y: 100, width: 200, height: 80 },
        mode: "element",
      },
    );
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();
    expect(getSources).not.toHaveBeenCalled();

    // ── P1-2: Pre-vs-post occlusion drift discards desktop crop ──
    controller.cancelSession();
    getSources.mockClear();
    let listCall = 0;
    listVisibleWindows.mockImplementation(async () => {
      listCall += 1;
      if (listCall === 1) {
        return {
          complete: true,
          windows: [
            {
              windowId: 70,
              pid: 7001,
              appName: "Safari",
              bounds: { x: 0, y: 0, width: 800, height: 600 },
              isSecure: false,
            },
          ],
        };
      }
      // Occluding window appeared during screenshot capture!
      return {
        complete: true,
        windows: [
          {
            windowId: 71,
            pid: 7002,
            appName: "1Password",
            bounds: { x: 100, y: 100, width: 300, height: 200 },
            isSecure: true,
          },
          {
            windowId: 70,
            pid: 7001,
            appName: "Safari",
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            isSecure: false,
          },
        ],
      };
    });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      bounds: { x: 100, y: 100, width: 200, height: 80 },
      appName: "Safari",
      label: "Page",
      text: "Hello",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ovDrift = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: ovDrift.webContents,
        senderFrame: ovDrift.webContents.mainFrame,
      },
      {
        x: 120,
        y: 120,
        bounds: { x: 100, y: 100, width: 200, height: 80 },
        mode: "element",
      },
    );
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();

    // ── P1-4: Multi-window marquee caches BOTH Safari (center) & Notes (corner); hot-adding block_all on Notes scrubs capture & blocks copy! ──
    controller.cancelSession();
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 80,
          pid: 8001,
          appName: "Safari",
          bounds: { x: 100, y: 100, width: 400, height: 300 },
          isSecure: false,
        },
        {
          windowId: 81,
          pid: 8002,
          appName: "CornerSecret",
          bounds: { x: 40, y: 40, width: 100, height: 100 },
          isSecure: false,
        },
      ],
    });
    await controller.startSession();
    const ovMulti = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      {
        sender: ovMulti.webContents,
        senderFrame: ovMulti.webContents.mainFrame,
      },
      { bounds: { x: 50, y: 50, width: 400, height: 300 } },
    );
    expect(controller.getCardState().capture?.screenshotDataUrl).toBeDefined();
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex-corner", pattern: "CornerSecret", policy: "block_all" },
      ],
    });
    expect(controller.getCardState().capture?.privacyExclusionPolicy).toBe(
      "block_all",
    );
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();

    // ── P1-4: Hot-adding exclusion while awaiting app icon during commit prevents first-paint screenshot leak ──
    controller.cancelSession();
    controller.updateSettings({ privacyExclusions: [] });
    holdNextIcon = true;
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 90,
          pid: 9001,
          appName: "IconApp",
          appPath: "/Applications/IconApp.app",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isSecure: false,
        },
      ],
    });
    await controller.startSession();
    const ovIcon = mockState.createdWindows.at(-1)!;
    const commitIconPromise = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayCommitRegion,
    )!(
      { sender: ovIcon.webContents, senderFrame: ovIcon.webContents.mainFrame },
      { bounds: { x: 50, y: 50, width: 200, height: 150 } },
    );
    await Promise.resolve();
    await Promise.resolve();
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex-icon", pattern: "IconApp", policy: "no_screenshot" },
      ],
    });
    iconGate.resolve?.(fakeImg);
    await commitIconPromise;
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();

    // ── P1-1 + P1-4 + P1-6 + P2-11 + P2-13 + P2-15 + P2-19 on active Side Chat session ──
    controller.cancelSession();
    controller.updateSettings({
      privacyExclusions: [],
      autoCloseOnBlur: "off",
    });
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 95,
          pid: 9501,
          appName: "FixtureApp",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isSecure: false,
        },
      ],
    });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      appName: "FixtureApp",
      label: "Fixture label",
      text: "Sensitive fixture text",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ovSess = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      { sender: ovSess.webContents, senderFrame: ovSess.webContents.mainFrame },
      {
        x: 120,
        y: 120,
        bounds: { x: 100, y: 100, width: 200, height: 60 },
        mode: "element",
      },
    );
    const sessCard = mockState.createdWindows.at(-1)!;
    const sessEv = {
      sender: sessCard.webContents,
      senderFrame: sessCard.webContents.mainFrame,
    };

    // Start Side Chat on Agent A with low effort
    startSideChatTurn.mockClear();
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(sessEv, {
        prompt: "Turn 1 on A",
        targetAgentActorId: "agent-a",
        reasoningEffort: "low",
      }),
    ).toEqual({ ok: true });
    expect(startSideChatTurn).toHaveBeenCalledTimes(1);

    // P1-6: Same-agent follow-up with DIFFERENT reasoningEffort ("high") opens new Side Chat with high effort (not dropped!)
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(sessEv, {
        prompt: "Deep follow-up on A",
        targetAgentActorId: "agent-a",
        reasoningEffort: "high",
      }),
    ).toEqual({ ok: true });
    expect(startSideChatTurn).toHaveBeenCalledTimes(2);
    expect(startSideChatTurn.mock.calls[1]![0]).toMatchObject({
      actorId: "agent-a",
      reasoningEffort: "high",
    });

    // P1-6: Explicit missing targetAgentActorId is hard-rejected (never falls back silently)
    const missingAgentRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(sessEv, {
      prompt: "Missing agent",
      targetAgentActorId: "agent-deleted",
    });
    expect(missingAgentRes).toMatchObject({ ok: false });
    expect(startSideChatTurn).toHaveBeenCalledTimes(2);

    // P1-1: Hot-add block_all on FixtureApp -> switching to Agent B MUST be rejected BEFORE unbinding Agent A!
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex-fix", pattern: "FixtureApp", policy: "block_all" },
      ],
    });
    const sideChatBeforeBlockedSwitch = controller.getCardState().sideChatId;
    const switchBlockedRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(sessEv, {
      prompt: "Switch to B with blocked capture",
      targetAgentActorId: "agent-b",
    });
    expect(switchBlockedRes).toMatchObject({ ok: false });
    expect(startSideChatTurn).toHaveBeenCalledTimes(2);
    expect(controller.getCardState().sideChatId).toBe(
      sideChatBeforeBlockedSwitch,
    );

    // P1-4: Subsequent watch callback MUST NOT restore scrubbed captureSummary or screenshot!
    watchOnUpdate?.({
      messages: [
        {
          id: "m-srv-1",
          role: "human",
          body: "Turn 1 on A",
          createdAt: "2026-12-21T00:00:00Z",
          captureSummary: {
            mode: "element",
            appName: "FixtureApp",
            label: "Leaked label",
            text: "Leaked text",
            screenshotAttached: true,
            screenshotDataUrl: "data:image/png;base64,AAAA",
          },
        },
      ],
      activeRun: null,
      error: null,
    });
    const watchedSummary =
      controller.getCardState().messages[0]?.captureSummary;
    expect(watchedSummary?.label).toBe(POINT_CHAT_BLOCKED_LABEL);
    expect(watchedSummary?.text).toBeUndefined();
    expect(watchedSummary?.screenshotAttached).toBe(false);
    expect(watchedSummary?.screenshotDataUrl).toBeUndefined();

    // P2-19: cardTranscribeWav rejects own __proto__ payload
    const forgedWav = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardTranscribeWav,
    )!(
      sessEv,
      JSON.parse('{"audioWavBase64":"QUFB","__proto__":{"evil":true}}'),
    );
    expect(forgedWav).toMatchObject({ ok: false });
    expect(transcribeWav).not.toHaveBeenCalled();

    // P2-11: blur queries renderer async — timeout keeps card open (Fail-Safe), reply hasDraft:true keeps open!
    nowMs += 7000;
    watchOnUpdate?.({
      messages: [
        {
          id: "m-srv-1",
          role: "human",
          body: "Turn 1 on A",
          createdAt: "2026-12-21T00:00:00Z",
        },
        {
          id: "m-srv-2",
          role: "agent",
          body: "Done.",
          createdAt: "2026-12-21T00:00:01Z",
        },
      ],
      activeRun: null,
      error: null,
    });
    controller.updateSettings({
      privacyExclusions: [],
      autoCloseOnBlur: "idle-all",
      autoPin: false,
    });
    // Case A: renderer replies hasDraft: true -> stays open
    sessCard.emit("blur");
    const qDraft = [...sessCard.webContents.sent]
      .reverse()
      .find((m) => m.channel === POINT_CHAT_IPC.cardQueryInteractionState);
    expect(qDraft).toBeDefined();
    for (const fn of mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardInteractionStateReply,
    ) ?? []) {
      fn(sessEv, {
        requestId: (qDraft!.payload as { requestId: string }).requestId,
        state: { hasDraft: true, focused: false },
      });
    }
    await Promise.resolve();
    expect(sessCard.destroyed).toBe(false);

    // Case B: clear draft, trigger blur without replying (timeout 40ms) -> Fail-Safe stays open!
    for (const fn of mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardSetInteractionState,
    ) ?? []) {
      fn(sessEv, { hasDraft: false, popoverOpen: false, recording: false });
    }
    sessCard.emit("blur");
    await new Promise((r) => setTimeout(r, 70));
    expect(sessCard.destroyed).toBe(false);

    // P2-13: move event clamps card size even when rememberWindowSize is false!
    controller.updateSettings({ rememberWindowSize: false });
    sessCard.bounds = { x: 100, y: 100, width: 1200, height: 1100 };
    sessCard.emit("move");
    expect(sessCard.bounds.width).toBeLessThanOrEqual(
      POINT_CHAT_CARD_EXPANDED_MAX_WIDTH,
    );

    // P2-15: local_note lock token survives card close & reopen (prevents concurrent duplicate save!)
    controller.cancelSession();
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      appName: "FixtureApp",
      label: "Note source",
      text: "Save me once",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ovN1 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      { sender: ovN1.webContents, senderFrame: ovN1.webContents.mainFrame },
      {
        x: 120,
        y: 120,
        bounds: { x: 100, y: 100, width: 200, height: 60 },
        mode: "element",
      },
    );
    const nCard1 = mockState.createdWindows.at(-1)!;
    const notePromise1 = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(
      { sender: nCard1.webContents, senderFrame: nCard1.webContents.mainFrame },
      { kind: "local_note" },
    );
    // Close card & reopen new card while notePromise1 is STILL pending
    controller.cancelSession();
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      appName: "FixtureApp",
      label: "Note source 2",
      text: "Save me again",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ovN2 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      { sender: ovN2.webContents, senderFrame: ovN2.webContents.mainFrame },
      {
        x: 120,
        y: 120,
        bounds: { x: 100, y: 100, width: 200, height: 60 },
        mode: "element",
      },
    );
    const nCard2 = mockState.createdWindows.at(-1)!;
    const noteBusyAcrossRestart = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(
      { sender: nCard2.webContents, senderFrame: nCard2.webContents.mainFrame },
      { kind: "local_note" },
    );
    expect(noteBusyAcrossRestart).toMatchObject({
      ok: false,
      errorCode: "NOTE_IN_FLIGHT",
    });
    expect(savePocketNote).toHaveBeenCalledTimes(1);
    noteGate.resolve?.({ ok: true });
    expect(await notePromise1).toEqual({ ok: true });

    // P2-13: stop() flushes pending debounced resize BEFORE setting #stopping = true!
    controller.updateSettings({ rememberWindowSize: true });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(
      { sender: nCard2.webContents, senderFrame: nCard2.webContents.mainFrame },
      { prompt: "Stage 2 for stop flush" },
    );
    nCard2.bounds = { x: 100, y: 100, width: 580, height: 510 };
    nCard2.emit("resize");
    await host.stop("quit");
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 580,
      height: 510,
    });
  });

  it("Round 3 P1-2/P1-4/P1-6/P1-7 + P2-13: enforces strict display_id match, same-frame window isolation, hover icon-await re-evaluation, on-demand multi-window identity tracking, historical bundleId scrub after repoint, pocket-note beforeWrite abort, non-Air-Gap missing target rejection, lossless effort switch preserving screenshot, and tiny-screen cardSize preservation without negative shadow anchor", async () => {
    // ── P1-2: strict display_id matching in captureScreenRegion (display 1 requested, only display_id 3 returned -> null!) ──
    const fakeImg = {
      getSize: () => ({ width: 300, height: 100 }),
      isEmpty: () => false,
      crop: () => fakeImg,
      resize: () => fakeImg,
      toPNG: () => Buffer.from([137, 80, 78, 71, 1, 2, 3]),
      toJPEG: () => Buffer.from([255, 216, 255]),
    };
    const mismatchedShot = await captureScreenRegion(
      { x: 10, y: 10, width: 100, height: 80 },
      {
        getDisplayMatching: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getAllDisplays: () => [
          {
            id: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 1,
          },
        ],
        getSources: async () => [
          { id: "screen:3:0", display_id: "3", thumbnail: fakeImg },
        ],
      },
    );
    expect(mismatchedShot).toBeNull();

    // ── P2-13: anchoring near left/top edge with shadowInset=16 MUST keep outer bounds >= workArea origin (never x = -4!) ──
    const anchoredLeft = computeAnchoredCardBounds({
      target: { x: 2, y: 20, width: 40, height: 30 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      stage: "composer",
      shadowInset: 16,
    });
    expect(anchoredLeft.bounds.x).toBeGreaterThanOrEqual(0);
    expect(anchoredLeft.bounds.y).toBeGreaterThanOrEqual(0);

    // ── Controller Round 3 harness ──
    const dir = tempDirectory();
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t1",
        pointChat: {
          rememberWindowSize: true,
          cardSize: { width: 524, height: 410 },
        },
      }),
    );
    const config = new ConfigStore(cfgPath, {
      serverUrl: "http://127.0.0.1:4100",
      tenantId: "t1",
    });
    const bus = new EventBus();
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const nowMs = 50_000;
    const pngBytes = Buffer.from([137, 80, 78, 71, 9, 8, 7]);
    const makeShot = () => ({
      bytes: pngBytes,
      byteLength: pngBytes.byteLength,
      mediaType: "image/png" as const,
      filename: "point-chat-capture.png",
      dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
      width: 300,
      height: 100,
    });

    const iconGate: { resolve?: () => void } = {};
    let holdIcon = false;
    const iconCache = new AppIconCache({
      getFileIcon: async () => {
        if (holdIcon) {
          holdIcon = false;
          await new Promise<void>((r) => {
            iconGate.resolve = r;
          });
        }
        return fakeImg;
      },
    });

    const getSources = vi.fn(async () => [
      { id: "screen:1", display_id: "1", thumbnail: fakeImg },
    ]);
    const hitTest = vi.fn();
    const inspect = vi.fn();
    const listVisibleWindows = vi.fn();
    const captureWindow = vi.fn(
      async (): Promise<ReturnType<typeof makeShot> | null> => makeShot(),
    );
    const captureApprovedRegion = vi.fn(async () => makeShot());
    const startSideChatTurn = vi.fn();
    const sendFollowUpTurn = vi.fn(async () => ({
      ok: true as const,
      messageId: "m-follow",
    }));
    let watchOnUpdate: ((snap: unknown) => void) | undefined;

    let notePutCalled = false;
    const savePocketNote = vi.fn(
      async (
        _text: string,
        opts?: {
          beforeWrite?: () =>
            | { allow: true }
            | { allow: false; message?: string };
        },
      ) => {
        // Simulate GET completing, then rule hot-added BEFORE PUT!
        controller.updateSettings({
          privacyExclusions: [
            { id: "ex-note", pattern: "NoteTarget", policy: "block_all" },
          ],
        });
        const check = opts?.beforeWrite?.();
        if (check && !check.allow) {
          return { ok: false, message: check.message };
        }
        notePutCalled = true;
        return { ok: true };
      },
    );

    let agentsList = [
      {
        actorId: "agent-a",
        displayName: "Agent A",
        isAnotherMe: true,
        modelLabel: "Qwen3-VL",
        isLocal: true,
        supportsVision: true,
        blockedByAirgap: false,
      },
    ];

    const controller = new PointChatController({
      overlayPreload: "/preload/overlay.cjs",
      cardPreload: "/preload/card.cjs",
      sessionCookie: async () => "cookie=1",
      platform: "win32",
      captureHideDelayMs: 0,
      resizePersistDebounceMs: 0,
      iconCache,
      now: () => nowMs,
      clipboard: { writeText: vi.fn(), writeImageBuffer: vi.fn() },
      screenCropDeps: {
        getAllDisplays: () => [
          {
            id: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 1,
          },
        ],
        getDisplayMatching: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getPrimaryDisplay: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getSources,
      },
      permissions: {
        permissions: {
          status: () => [
            {
              id: "accessibility",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
            {
              id: "screen_recording",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
          ],
          prompt: vi.fn(),
          openSettings: vi.fn(),
        },
      } as never,
      nativeBridge: {
        hitTest,
        adjustScope: async () => null,
        inspect,
        listVisibleWindows,
        captureWindow,
        captureApprovedRegion,
      },
      service: {
        invalidateCache: vi.fn(),
        resolveAgents: async () => ({
          connected: true,
          signedIn: true,
          airgapEnabled: false,
          anotherMeActorId: "agent-a",
          agents: agentsList,
        }),
        startSideChatTurn,
        sendFollowUpTurn,
        watchSideChat: vi.fn(
          async (opts: { onUpdate: (s: unknown) => void }) => {
            watchOnUpdate = opts.onUpdate;
          },
        ),
        cancelRun: vi.fn(async () => true),
        promoteSideChat: vi.fn(async () => ({ ok: true as const })),
        transcribeWav: vi.fn(async () => ({
          ok: true as const,
          transcript: "",
        })),
        appendPocketNote: vi.fn(async () => ({
          ok: true as const,
          tenantId: "t1",
          date: "2026-12-21",
        })),
      } as never,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => undefined,
          stop: async () => undefined,
        },
        {
          name: "Language",
          dependsOn: [],
          start: async () => undefined,
          stop: async () => undefined,
          current: () => "en",
        } as never,
        {
          name: "QuickNote",
          dependsOn: [],
          start: async () => undefined,
          stop: async () => undefined,
          savePocketNote,
        } as never,
        controller,
      ],
      { config, bus, log },
    );
    await host.start();

    // ── P1-2: Unisolated desktopCapturer fallback MUST remain disabled (Fail-Closed) when captureWindow returns null ──
    captureWindow.mockResolvedValueOnce(null);
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      windowId: 10,
      pid: 1000,
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      appName: "PublicApp",
      label: "Button",
      text: "Hello",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ovIso = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      { sender: ovIso.webContents, senderFrame: ovIso.webContents.mainFrame },
      {
        x: 150,
        y: 130,
        bounds: { x: 100, y: 100, width: 200, height: 60 },
        mode: "element",
      },
    );
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();
    expect(getSources).not.toHaveBeenCalled();

    // ── P1-4: Hover icon-await race -> hot-adding block_all during icon load redacts hover payload! ──
    controller.cancelSession();
    hitTest.mockResolvedValue(null);
    await controller.startSession();
    await Promise.resolve();
    holdIcon = true;
    hitTest.mockResolvedValueOnce({
      found: true,
      mode: "element",
      token: "tok-icon-race",
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      appName: "VaultHoverApp",
      appPath: "/Applications/VaultHoverApp.app",
      windowTitle: "Secret Account #99",
      label: "Balance $999,999",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    const ovHover = mockState.createdWindows.at(-1)!;
    const hoverPromise = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayHover,
    )!(
      {
        sender: ovHover.webContents,
        senderFrame: ovHover.webContents.mainFrame,
      },
      { x: 150, y: 130 },
    );
    await vi.waitFor(() => expect(iconGate.resolve).toBeDefined());
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex-hover", pattern: "VaultHoverApp", policy: "block_all" },
      ],
    });
    iconGate.resolve?.();
    const hoverRes = (await hoverPromise) as {
      label?: string;
      windowTitle?: string;
      isSecure?: boolean;
    };
    expect(hoverRes.isSecure).toBe(true);
    expect(hoverRes.label).toBe("Protected content");
    expect(hoverRes.windowTitle).toBeUndefined();

    // ── P1-4: On-demand multi-window re-capture tracks newly moved-in window B; hot-excluding B scrubs screenshot! ──
    controller.cancelSession();
    controller.updateSettings({
      privacyExclusions: [],
      includeScreenshot: false,
    });
    listVisibleWindows.mockResolvedValueOnce({
      complete: true,
      windows: [
        {
          windowId: 100,
          pid: 1001,
          appName: "WindowA",
          bundleId: "com.acme.windowA",
          bounds: { x: 0, y: 0, width: 600, height: 400 },
          isSecure: false,
        },
      ],
    });
    await controller.startSession();
    const ovOd = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ovOd.webContents, senderFrame: ovOd.webContents.mainFrame },
      { bounds: { x: 50, y: 50, width: 400, height: 250 } },
    );
    const odCard = mockState.createdWindows.at(-1)!;
    const odEv = {
      sender: odCard.webContents,
      senderFrame: odCard.webContents.mainFrame,
    };
    // WindowB moves into the region before user toggles screenshot ON
    listVisibleWindows.mockResolvedValueOnce({
      complete: true,
      windows: [
        {
          windowId: 100,
          pid: 1001,
          appName: "WindowA",
          bundleId: "com.acme.windowA",
          bounds: { x: 0, y: 0, width: 600, height: 400 },
          isSecure: false,
        },
        {
          windowId: 101,
          pid: 1002,
          appName: "WindowB",
          bundleId: "com.acme.windowB",
          bounds: { x: 200, y: 100, width: 300, height: 200 },
          isSecure: false,
        },
      ],
    });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardToggleOption)!(odEv, {
      includeScreenshot: true,
    });
    expect(captureApprovedRegion).toHaveBeenCalledWith(
      expect.objectContaining({
        approvedWindows: [
          { windowId: 100, pid: 1001 },
          { windowId: 101, pid: 1002 },
        ],
      }),
    );
    expect(controller.getCardState().capture?.screenshotDataUrl).toBeDefined();
    // Now hot-add block_all on WindowB by bundleId -> MUST scrub screenshot & block copy!
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex-b", pattern: "com.acme.windowB", policy: "block_all" },
      ],
    });
    expect(
      controller.getCardState().capture?.screenshotDataUrl,
    ).toBeUndefined();
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRunLocalAction)!(
        odEv,
        {
          kind: "local_copy",
        },
      ),
    ).toMatchObject({ ok: false, errorCode: "PRIVACY_BLOCKED" });

    // ── P1-4: Historical bundleId scrub after re-pointing from App A to App B + watch safety ──
    controller.cancelSession();
    controller.updateSettings({
      privacyExclusions: [],
      includeScreenshot: true,
    });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      windowId: 201,
      pid: 2001,
      bounds: { x: 50, y: 50, width: 200, height: 60 },
      appName: "AppAlpha",
      bundleId: "com.acme.secretAlpha",
      windowTitle: "Confidential Alpha",
      label: "Alpha Secret Label",
      text: "Alpha body",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    startSideChatTurn.mockResolvedValueOnce({
      ok: true,
      sideChatId: "sc-hist-1",
      parentRoomId: "room-a",
      resolvedActorId: "agent-a",
      messageId: "msg-alpha-1",
    });
    await controller.startSession();
    const ovAlpha = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: ovAlpha.webContents,
        senderFrame: ovAlpha.webContents.mainFrame,
      },
      {
        x: 100,
        y: 80,
        bounds: { x: 50, y: 50, width: 200, height: 60 },
        mode: "element",
      },
    );
    const histCard = mockState.createdWindows.at(-1)!;
    const histEv = {
      sender: histCard.webContents,
      senderFrame: histCard.webContents.mainFrame,
    };
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(histEv, {
        prompt: "Inspect Alpha",
      }),
    ).toEqual({ ok: true });
    // Re-point to AppBeta while staying on sc-hist-1
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRepoint)!(histEv);
    const ovBeta = mockState.createdWindows.at(-1)!;
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      windowId: 202,
      pid: 2002,
      bounds: { x: 80, y: 80, width: 200, height: 60 },
      appName: "AppBeta",
      bundleId: "com.acme.publicBeta",
      label: "Beta Label",
      text: "Beta body",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: ovBeta.webContents,
        senderFrame: ovBeta.webContents.mainFrame,
      },
      {
        x: 120,
        y: 100,
        bounds: { x: 80, y: 80, width: 200, height: 60 },
        mode: "element",
      },
    );
    // Hot-add block_all ONLY by AppAlpha's bundleId (NOT AppAlpha's appName!)
    controller.updateSettings({
      privacyExclusions: [
        {
          id: "ex-alpha-bundle",
          pattern: "com.acme.secretAlpha",
          policy: "block_all",
        },
      ],
    });
    const afterBundleScrub =
      controller.getCardState().messages[0]?.captureSummary;
    expect(afterBundleScrub?.label).toBe("Protected content");
    expect(afterBundleScrub?.privacyExclusionPolicy).toBe("block_all");
    expect(afterBundleScrub?.screenshotDataUrl).toBeUndefined();
    expect(afterBundleScrub?.windowTitle).toBeUndefined();
    // Watch replay of msg-alpha-1 MUST stay scrubbed!
    watchOnUpdate?.({
      messages: [
        {
          id: "msg-alpha-1",
          role: "human",
          body: "Inspect Alpha",
          createdAt: "2026-12-21T00:00:00Z",
          captureSummary: {
            mode: "element",
            appName: "AppAlpha",
            label: "Alpha Secret Label",
            windowTitle: "Confidential Alpha",
            screenshotAttached: true,
          },
        },
      ],
      activeRun: null,
      error: null,
    });
    const afterWatchScrub =
      controller.getCardState().messages[0]?.captureSummary;
    expect(afterWatchScrub?.label).toBe("Protected content");
    expect(afterWatchScrub?.screenshotDataUrl).toBeUndefined();
    expect(afterWatchScrub?.windowTitle).toBeUndefined();

    // ── P1-4: Pocket Note save aborts before PUT when block_all added after GET ──
    controller.cancelSession();
    controller.updateSettings({ privacyExclusions: [] });
    inspect.mockResolvedValueOnce({
      found: true,
      mode: "element",
      windowId: 203,
      pid: 2003,
      bounds: { x: 50, y: 50, width: 200, height: 60 },
      appName: "NoteTarget",
      label: "Private Note",
      text: "Do not persist",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    await controller.startSession();
    const ovNote = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      { sender: ovNote.webContents, senderFrame: ovNote.webContents.mainFrame },
      {
        x: 100,
        y: 80,
        bounds: { x: 50, y: 50, width: 200, height: 60 },
        mode: "element",
      },
    );
    const noteCard = mockState.createdWindows.at(-1)!;
    const noteRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(
      {
        sender: noteCard.webContents,
        senderFrame: noteCard.webContents.mainFrame,
      },
      { kind: "local_note" },
    );
    expect(noteRes).toMatchObject({ ok: false, errorCode: "PRIVACY_BLOCKED" });
    expect(notePutCalled).toBe(false);

    // ── P1-6: Lossless same-agent effort switch preserves old session on failure AND keeps region screenshot on retry! ──
    controller.cancelSession();
    controller.updateSettings({
      privacyExclusions: [],
      includeScreenshot: true,
      reasoningEffort: "low",
    });
    listVisibleWindows.mockResolvedValue({
      complete: true,
      windows: [
        {
          windowId: 301,
          pid: 3001,
          appName: "ChartApp",
          bundleId: "com.acme.chart",
          bounds: { x: 0, y: 0, width: 900, height: 700 },
          isSecure: false,
        },
      ],
    });
    startSideChatTurn.mockResolvedValueOnce({
      ok: true,
      sideChatId: "sc-effort-low",
      parentRoomId: "room-a",
      resolvedActorId: "agent-a",
      messageId: "m-low-1",
    });
    await controller.startSession();
    const ovEff = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ovEff.webContents, senderFrame: ovEff.webContents.mainFrame },
      { bounds: { x: 100, y: 100, width: 320, height: 220 } },
    );
    const effCard = mockState.createdWindows.at(-1)!;
    const effEv = {
      sender: effCard.webContents,
      senderFrame: effCard.webContents.mainFrame,
    };
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(effEv, {
        prompt: "First low turn",
      }),
    ).toEqual({ ok: true });
    expect(controller.getCardState().sideChatId).toBe("sc-effort-low");
    const initialMsgCount = controller.getCardState().messages.length;
    expect(initialMsgCount).toBe(1);

    // Switch effort to "high", simulate failure -> old sideChatId + messages + screenshot MUST be preserved!
    startSideChatTurn.mockResolvedValueOnce({
      ok: false,
      code: "SIDE_CHAT_CREATE_FAILED",
      error: "Temporary 503",
    });
    const failedEffortSwitch = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(effEv, { prompt: "Deep dive", reasoningEffort: "high" });
    expect(failedEffortSwitch).toMatchObject({ ok: false });
    expect(controller.getCardState().sideChatId).toBe("sc-effort-low");
    expect(controller.getCardState().messages.length).toBe(initialMsgCount);
    expect(controller.getCardState().capture?.screenshotDataUrl).toBeDefined();

    // Retry effort switch to "high" -> succeeds AND still attaches the region screenshot!
    startSideChatTurn.mockResolvedValueOnce({
      ok: true,
      sideChatId: "sc-effort-high",
      parentRoomId: "room-a",
      resolvedActorId: "agent-a",
      messageId: "m-high-1",
    });
    const retriedEffortSwitch = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(effEv, { prompt: "Deep dive", reasoningEffort: "high" });
    expect(retriedEffortSwitch).toEqual({ ok: true });
    expect(controller.getCardState().sideChatId).toBe("sc-effort-high");
    expect(startSideChatTurn.mock.calls.at(-1)?.[0]).toMatchObject({
      reasoningEffort: "high",
      attachment: expect.objectContaining({ mediaType: "image/png" }),
    });

    // ── P1-6: Explicit missing targetAgentActorId rejected even when non-Air-Gap & empty catalog ──
    agentsList = [];
    await controller.startSession();
    const ovEmpty = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      {
        sender: ovEmpty.webContents,
        senderFrame: ovEmpty.webContents.mainFrame,
      },
      { bounds: { x: 100, y: 100, width: 320, height: 220 } },
    );
    const emptyCard = mockState.createdWindows.at(-1)!;
    const prevStartCalls = startSideChatTurn.mock.calls.length;
    const missingTargetRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(
      {
        sender: emptyCard.webContents,
        senderFrame: emptyCard.webContents.mainFrame,
      },
      { prompt: "Run with missing", targetAgentActorId: "actor-gone" },
    );
    expect(missingTargetRes).toMatchObject({ ok: false });
    expect(controller.getCardState().error?.code).toBe("AGENT_UNAVAILABLE");
    expect(startSideChatTurn.mock.calls.length).toBe(prevStartCalls);

    // ── P2-13: Tiny 320x220 workArea clamp MUST NOT overwrite saved 524x410 cardSize preference! ──
    agentsList = [
      {
        actorId: "agent-a",
        displayName: "Agent A",
        isAnotherMe: true,
        modelLabel: "Qwen3-VL",
        isLocal: true,
        supportsVision: true,
        blockedByAirgap: false,
      },
    ];
    startSideChatTurn.mockResolvedValueOnce({
      ok: true,
      sideChatId: "sc-tiny",
      parentRoomId: "room-a",
      resolvedActorId: "agent-a",
      messageId: "m-tiny-1",
    });
    await controller.startSession();
    const ovTiny = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ovTiny.webContents, senderFrame: ovTiny.webContents.mainFrame },
      { bounds: { x: 50, y: 50, width: 200, height: 120 } },
    );
    const tinyCard = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(
      {
        sender: tinyCard.webContents,
        senderFrame: tinyCard.webContents.mainFrame,
      },
      { prompt: "Tiny screen" },
    );
    // Simulate tiny 320x220 workArea display + resize event (with 16 DIP win32 shadow -> 288x188 visible)
    const tinyDisplay = {
      id: 2,
      bounds: { x: 0, y: 0, width: 320, height: 220 },
      workArea: { x: 0, y: 0, width: 320, height: 220 },
      scaleFactor: 1,
    };
    vi.mocked(screen.getDisplayNearestPoint).mockReturnValueOnce(
      tinyDisplay as never,
    );
    tinyCard.bounds = { x: 0, y: 0, width: 320, height: 220 };
    tinyCard.emit("resize");
    // Saved legitimate preference 524x410 MUST remain untouched (NOT wiped to undefined!)
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 524,
      height: 410,
    });

    await host.stop("quit");
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 524,
      height: 410,
    });
  });

  it("Round 4 closure: optimistic local-* isolation, post-import electron clipboard guard, submit rejection rollback, another-me lock across airgap refresh, and async move-clamp resize guard", async () => {
    const dir = tempDirectory();
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "tenant-r4",
        pointChat: {
          rememberWindowSize: true,
          cardSize: { width: 524, height: 410 },
        },
      }),
    );
    const config = new ConfigStore(cfgPath, {
      serverUrl: "http://127.0.0.1:4100",
      tenantId: "tenant-r4",
    });
    const bus = new EventBus();
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    let nowMs = 50_000;
    let airgap = false;
    const watchHolder: { cb?: (snap: unknown) => void } = {};

    let agentsList = [
      {
        actorId: "agent-a",
        displayName: "Agent A",
        isAnotherMe: true,
        modelLabel: "Qwen3-VL",
        isLocal: true,
        supportsVision: true as const,
        blockedByAirgap: false,
      },
      {
        actorId: "agent-b",
        displayName: "Agent B",
        isAnotherMe: false,
        modelLabel: "Qwen3-VL",
        isLocal: true,
        supportsVision: true as const,
        blockedByAirgap: false,
      },
    ];

    const startSideChatTurn = vi.fn();
    const sendFollowUpTurn = vi.fn();
    const watchSideChat = vi.fn(
      async (opts: { onUpdate: (snap: unknown) => void }) => {
        watchHolder.cb = opts.onUpdate;
      },
    );

    const visibleWindowsQueue: Array<
      Array<{
        windowId: number;
        pid: number;
        appName: string;
        bundleId?: string;
        bounds: { x: number; y: number; width: number; height: number };
        layer: number;
        isSecure: boolean;
      }>
    > = [];
    const listVisibleWindows = vi.fn(async () => ({
      complete: true,
      windows: visibleWindowsQueue.shift() ?? [
        {
          windowId: 101,
          pid: 1001,
          appName: "AppA",
          bundleId: "com.acme.appA",
          bounds: { x: 0, y: 0, width: 600, height: 400 },
          layer: 0,
          isSecure: false,
        },
      ],
    }));

    const inspect = vi.fn(async () => ({
      found: true,
      mode: "element" as const,
      windowId: 101,
      pid: 1001,
      bounds: { x: 40, y: 40, width: 200, height: 60 },
      appName: "AppA",
      bundleId: "com.acme.clipApp",
      label: "Secret Snippet",
      text: "Sensitive clipboard text",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    }));

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const makeShot = () => ({
      bytes: pngBytes,
      byteLength: pngBytes.byteLength,
      mediaType: "image/png" as const,
      filename: "point-chat-capture.png",
      dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
      width: 120,
      height: 80,
    });
    const captureWindow = vi.fn(async () => makeShot());
    const captureApprovedRegion = vi.fn(async () => makeShot());

    const electronGate: { resolve?: () => void } = {};
    const electronWriteText = vi.fn();
    const electronWrite = vi.fn(async () => undefined);
    class FakeClipboardItem {
      readonly data: Record<string, Blob>;
      constructor(data: Record<string, Blob>) {
        this.data = data;
      }
    }
    const loadElectron = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        electronGate.resolve = resolve;
      });
      return {
        clipboard: {
          writeText: electronWriteText,
          write: electronWrite,
        } as unknown as typeof import("electron").clipboard,
        ClipboardItem:
          FakeClipboardItem as unknown as typeof import("electron").ClipboardItem,
      };
    });

    const resolveAgentsFn = vi.fn(async () => ({
      connected: true,
      signedIn: true,
      airgapEnabled: airgap,
      anotherMeActorId: agentsList.find((a) => a.isAnotherMe)?.actorId,
      anotherMeRoomId: "room-am",
      agents: agentsList,
    }));

    const controller = new PointChatController({
      overlayPreload: "/preload/overlay.cjs",
      cardPreload: "/preload/card.cjs",
      sessionCookie: async () => "cookie=r4",
      platform: "win32",
      captureHideDelayMs: 0,
      resizePersistDebounceMs: 0,
      isAirgapEnabled: () => airgap,
      now: () => nowMs,
      loadElectron,
      service: {
        invalidateCache: vi.fn(),
        resolveAgents: resolveAgentsFn,
        startSideChatTurn,
        sendFollowUpTurn,
        cancelRun: vi.fn(async () => true),
        promoteSideChat: vi.fn(async () => ({ ok: true as const })),
        transcribeWav: vi.fn(async () => ({
          ok: true as const,
          transcript: "",
        })),
        appendPocketNote: vi.fn(async () => ({
          ok: true as const,
          tenantId: "tenant-r4",
          date: "2026-12-21",
        })),
        watchSideChat,
      } as never,
      nativeBridge: {
        hitTest: vi.fn(async () => null),
        adjustScope: vi.fn(async () => null),
        inspect,
        listVisibleWindows,
        captureWindow,
        captureApprovedRegion,
      },
      permissions: {
        permissions: {
          status: () => [
            {
              id: "accessibility",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
            {
              id: "screen_recording",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
          ],
          prompt: vi.fn(),
          openSettings: vi.fn(),
        },
      } as never,
    });

    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => undefined,
          stop: async () => undefined,
        },
        {
          name: "Language",
          dependsOn: [],
          start: async () => undefined,
          stop: async () => undefined,
          current: () => "en",
        } as never,
        controller,
      ],
      { config, bus, log },
    );
    await host.start();

    // ── 1. P1-4: Optimistic local-* message isolation (same appName + same prompt) ──
    visibleWindowsQueue.push([
      {
        windowId: 101,
        pid: 1001,
        appName: "AppA",
        bundleId: "com.acme.appA",
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        layer: 0,
        isSecure: false,
      },
    ]);
    startSideChatTurn.mockResolvedValueOnce({
      ok: true,
      sideChatId: "sc-opt-1",
      parentRoomId: "room-a",
      resolvedActorId: "agent-a",
      messageId: "msg-srv-1",
    });
    await controller.startSession();
    const ov1 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ov1.webContents, senderFrame: ov1.webContents.mainFrame },
      { bounds: { x: 10, y: 10, width: 300, height: 200 } },
    );
    const cardWin = mockState.createdWindows.at(-1)!;
    const cardEv = {
      sender: cardWin.webContents,
      senderFrame: cardWin.webContents.mainFrame,
    };
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(cardEv, {
        prompt: "Check this",
      }),
    ).toEqual({ ok: true });
    // Watch confirms Turn 1 (msg-srv-1)
    watchHolder.cb?.({
      messages: [
        {
          id: "msg-srv-1",
          role: "human",
          body: "Check this",
          createdAt: "2026-12-21T00:00:00Z",
          captureSummary: {
            mode: "region",
            appName: "AppA",
            label: "Selected region",
            screenshotAttached: true,
          },
        },
      ],
      activeRun: null,
      error: null,
    });
    expect(
      controller.getCardState().messages[0]?.captureSummary?.screenshotDataUrl,
    ).toMatch(/^data:image\/png;base64,/);

    // Re-point to region that now includes small Window B (bundleId: com.acme.secretB)
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRepoint)!(cardEv);
    visibleWindowsQueue.push([
      {
        windowId: 101,
        pid: 1001,
        appName: "AppA",
        bundleId: "com.acme.appA",
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        layer: 0,
        isSecure: false,
      },
      {
        windowId: 102,
        pid: 1002,
        appName: "SmallB",
        bundleId: "com.acme.secretB",
        bounds: { x: 20, y: 20, width: 100, height: 100 },
        layer: 0,
        isSecure: false,
      },
    ]);
    const ov2 = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ov2.webContents, senderFrame: ov2.webContents.mainFrame },
      { bounds: { x: 10, y: 10, width: 300, height: 200 } },
    );
    // Submit SAME prompt ("Check this") -> optimistic local-* created BEFORE watch arrives
    sendFollowUpTurn.mockResolvedValueOnce({
      ok: true,
      messageId: "msg-srv-2",
    });
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(cardEv, {
        prompt: "Check this",
      }),
    ).toEqual({ ok: true });
    expect(controller.getCardState().messages).toHaveLength(2);
    expect(controller.getCardState().messages[1]?.id).toMatch(/^local-/);
    expect(
      controller.getCardState().messages[1]?.captureSummary?.screenshotDataUrl,
    ).toMatch(/^data:image\/png;base64,/);

    // Hot-add block_all on SmallB's bundleId BEFORE Turn 2 watch arrives!
    controller.updateSettings({
      privacyExclusions: [
        { id: "ex-b", pattern: "com.acme.secretB", policy: "block_all" },
      ],
    });
    // Turn 1 (msg-srv-1, only AppA) MUST remain intact; Turn 2 (local-*, AppA+SmallB) MUST be scrubbed!
    const afterHotRule = controller.getCardState().messages;
    expect(afterHotRule[0]?.captureSummary?.screenshotDataUrl).toMatch(
      /^data:image\/png;base64,/,
    );
    expect(afterHotRule[1]?.captureSummary?.screenshotAttached).toBe(false);
    expect(afterHotRule[1]?.captureSummary?.screenshotDataUrl).toBeUndefined();
    expect(afterHotRule[1]?.captureSummary?.isSecure).toBe(true);
    expect(afterHotRule[1]?.captureSummary?.privacyExclusionPolicy).toBe(
      "block_all",
    );

    // Watch delivers an unmapped historical message under active exclusions -> conservatively scrubbed (both image & text)
    watchHolder.cb?.({
      messages: [
        {
          id: "msg-unmapped",
          role: "human",
          body: "Check this",
          createdAt: "2026-12-21T00:00:01Z",
          captureSummary: {
            mode: "element",
            appName: "AppA",
            label: "Unverified label",
            windowTitle: "Secret Window",
            text: "Leaked text",
            screenshotAttached: true,
          },
        },
      ],
      activeRun: null,
      error: null,
    });
    const scrubbedUnmapped =
      controller.getCardState().messages[0]?.captureSummary;
    expect(scrubbedUnmapped?.screenshotAttached).toBe(false);
    expect(scrubbedUnmapped?.screenshotDataUrl).toBeUndefined();
    expect(scrubbedUnmapped?.isSecure).toBe(true);
    expect(scrubbedUnmapped?.windowTitle).toBeUndefined();
    expect(scrubbedUnmapped?.text).toBeUndefined();

    // Clear exclusions for subsequent checks
    controller.updateSettings({ privacyExclusions: [] });

    // ── 2. P1-4: Post-import("electron") clipboard guard (text AND image) ──
    await controller.startSession();
    const ovClipText = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: ovClipText.webContents,
        senderFrame: ovClipText.webContents.mainFrame,
      },
      {
        x: 60,
        y: 60,
        bounds: { x: 40, y: 40, width: 200, height: 60 },
        mode: "element",
      },
    );
    const clipCard = mockState.createdWindows.at(-1)!;
    const clipEv = {
      sender: clipCard.webContents,
      senderFrame: clipCard.webContents.mainFrame,
    };
    const copyTextPromise = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(clipEv, { kind: "local_copy" });
    await Promise.resolve();
    // Tighten rule to block_all while await import("electron") is suspended
    controller.updateSettings({
      privacyExclusions: [
        {
          id: "ex-clip-text",
          pattern: "com.acme.clipApp",
          policy: "block_all",
        },
      ],
    });
    electronGate.resolve?.();
    const copyTextRes = await copyTextPromise;
    expect(copyTextRes).toMatchObject({
      ok: false,
      errorCode: "PRIVACY_BLOCKED",
    });
    expect(electronWriteText).not.toHaveBeenCalled();

    // Image clipboard guard: tighten to no_screenshot while await import("electron") is suspended
    controller.updateSettings({ privacyExclusions: [] });
    visibleWindowsQueue.push([
      {
        windowId: 205,
        pid: 2005,
        appName: "Preview",
        bundleId: "com.acme.clipImg",
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        layer: 0,
        isSecure: false,
      },
    ]);
    await controller.startSession();
    const ovClipImg = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      {
        sender: ovClipImg.webContents,
        senderFrame: ovClipImg.webContents.mainFrame,
      },
      { bounds: { x: 10, y: 10, width: 200, height: 120 } },
    );
    const clipImgCard = mockState.createdWindows.at(-1)!;
    const copyImgPromise = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardRunLocalAction,
    )!(
      {
        sender: clipImgCard.webContents,
        senderFrame: clipImgCard.webContents.mainFrame,
      },
      { kind: "local_copy" },
    );
    await Promise.resolve();
    controller.updateSettings({
      privacyExclusions: [
        {
          id: "ex-clip-img",
          pattern: "com.acme.clipImg",
          policy: "no_screenshot",
        },
      ],
    });
    electronGate.resolve?.();
    const copyImgRes = await copyImgPromise;
    expect(copyImgRes).toMatchObject({
      ok: false,
      errorCode: "PRIVACY_BLOCKED",
    });
    expect(electronWrite).not.toHaveBeenCalled();
    controller.updateSettings({ privacyExclusions: [] });

    // ── 3. P1-6: Async Promise rejection during high-effort switch calls rollbackSubmit ──
    startSideChatTurn.mockResolvedValueOnce({
      ok: true,
      sideChatId: "sc-rb-1",
      parentRoomId: "room-a",
      resolvedActorId: "agent-a",
      messageId: "m-rb-1",
    });
    visibleWindowsQueue.push([
      {
        windowId: 101,
        pid: 1001,
        appName: "AppA",
        bundleId: "com.acme.appA",
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        layer: 0,
        isSecure: false,
      },
    ]);
    await controller.startSession();
    const ovRb = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ovRb.webContents, senderFrame: ovRb.webContents.mainFrame },
      { bounds: { x: 20, y: 20, width: 220, height: 140 } },
    );
    const rbCard = mockState.createdWindows.at(-1)!;
    const rbEv = {
      sender: rbCard.webContents,
      senderFrame: rbCard.webContents.mainFrame,
    };
    watchSideChat.mockClear();
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(rbEv, {
        prompt: "Initial low effort",
        reasoningEffort: "low",
      }),
    ).toEqual({ ok: true });
    expect(watchSideChat).toHaveBeenCalledTimes(1);
    watchHolder.cb?.({
      messages: [
        {
          id: "m-rb-1",
          role: "human",
          body: "Initial low effort",
          createdAt: "2026-12-21T00:00:00Z",
        },
        {
          id: "m-rb-2",
          role: "agent",
          body: "First answer",
          createdAt: "2026-12-21T00:00:02Z",
        },
      ],
      activeRun: null,
      error: null,
    });
    // Now switch to high effort and force an unexpected rejection from startSideChatTurn
    startSideChatTurn.mockRejectedValueOnce(new Error("cookie read exploded"));
    const rejRes = await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(
      rbEv,
      {
        prompt: "Retry with high",
        reasoningEffort: "high",
      },
    );
    expect(rejRes).toMatchObject({ ok: false });
    const afterRollback = controller.getCardState();
    expect(afterRollback.sideChatId).toBe("sc-rb-1");
    expect(afterRollback.messages).toHaveLength(2);
    expect(afterRollback.messages[1]?.body).toBe("First answer");
    expect(afterRollback.activeRun).toBeNull();
    expect(watchSideChat).toHaveBeenCalledTimes(2);

    // ── 4. P1-7: Explicit another-me Turn 1 locks actor A across alias reassignment + airgap.changed ──
    startSideChatTurn.mockClear();
    sendFollowUpTurn.mockClear();
    startSideChatTurn.mockResolvedValueOnce({
      ok: true,
      sideChatId: "sc-am-lock",
      parentRoomId: "room-a",
      resolvedActorId: "agent-a",
      messageId: "m-am-1",
    });
    visibleWindowsQueue.push([
      {
        windowId: 101,
        pid: 1001,
        appName: "AppA",
        bundleId: "com.acme.appA",
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        layer: 0,
        isSecure: false,
      },
    ]);
    await controller.startSession();
    const ovAm = mockState.createdWindows.at(-1)!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender: ovAm.webContents, senderFrame: ovAm.webContents.mainFrame },
      { bounds: { x: 20, y: 20, width: 220, height: 140 } },
    );
    const amCard = mockState.createdWindows.at(-1)!;
    const amEv = {
      sender: amCard.webContents,
      senderFrame: amCard.webContents.mainFrame,
    };
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(amEv, {
        prompt: "First turn via another-me",
        targetAgentActorId: "another-me",
      }),
    ).toEqual({ ok: true });
    expect(controller.getCardState().selectedAgentActorId).toBe("agent-a");

    // Reassign another-me alias to Agent B and trigger airgap.changed refresh!
    agentsList = [
      {
        actorId: "agent-a",
        displayName: "Agent A",
        isAnotherMe: false,
        modelLabel: "Qwen3-VL",
        isLocal: true,
        supportsVision: true,
        blockedByAirgap: false,
      },
      {
        actorId: "agent-b",
        displayName: "Agent B",
        isAnotherMe: true,
        modelLabel: "Qwen3-VL",
        isLocal: true,
        supportsVision: true,
        blockedByAirgap: false,
      },
    ];
    airgap = true;
    bus.emit("airgap.changed");
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getCardState().selectedAgentActorId).toBe("agent-a");

    // Ordinary follow-up MUST stay on sc-am-lock / agent-a (0 new startSideChatTurn!)
    sendFollowUpTurn.mockResolvedValueOnce({
      ok: true,
      messageId: "m-am-2",
    });
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(amEv, {
        prompt: "Follow up on A",
      }),
    ).toEqual({ ok: true });
    expect(startSideChatTurn).toHaveBeenCalledTimes(1);
    expect(sendFollowUpTurn).toHaveBeenCalledTimes(1);
    expect(sendFollowUpTurn.mock.calls[0]?.[0]).toMatchObject({
      sideChatId: "sc-am-lock",
      actorId: "agent-a",
    });

    // ── 5. P2-13: Programmatic move-clamp async resize MUST preserve 524x410 preference ──
    const smallDisplay = {
      id: 7,
      bounds: { x: 0, y: 0, width: 480, height: 360 },
      workArea: { x: 0, y: 0, width: 480, height: 360 },
      scaleFactor: 1,
    };
    const origGetDisplayNearest = vi.mocked(screen.getDisplayNearestPoint);
    origGetDisplayNearest.mockReturnValue(smallDisplay as never);
    amCard.bounds = { x: 0, y: 0, width: 556, height: 442 };
    // Programmatic move triggers synchronous setBounds clamp to 480x360 (448x328 visible)
    amCard.emit("move");
    expect(amCard.bounds.width).toBe(480);
    expect(amCard.bounds.height).toBe(360);
    // Next tick (16ms later), Electron fires async resize with the clamped 480x360 bounds
    nowMs += 16;
    amCard.emit("resize");
    // Saved 524x410 preference MUST be preserved (NOT overwritten with 448x328)!
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 524,
      height: 410,
    });

    // Real user drag to a different size on large display DOES persist
    origGetDisplayNearest.mockReturnValue({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 1,
    } as never);
    amCard.bounds = { x: 100, y: 100, width: 532, height: 392 };
    amCard.emit("resize");
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 500,
      height: 360,
    });

    // ── Round 5 P2-13: 401ms+ delayed async resize from programmatic move-clamp MUST NOT overwrite saved size ──
    controller.updateSettings({
      rememberWindowSize: true,
      cardSize: { width: 524, height: 410 },
    });
    origGetDisplayNearest.mockReturnValue(smallDisplay as never);
    amCard.bounds = { x: 0, y: 0, width: 556, height: 442 };
    amCard.emit("move");
    expect(amCard.bounds.width).toBe(480);
    expect(amCard.bounds.height).toBe(360);
    // Advance clock past the former 400ms TTL (401ms and 2000ms) -> still matches programmatic outer bounds!
    nowMs += 401;
    amCard.emit("resize");
    nowMs += 2000;
    amCard.emit("resize");
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 524,
      height: 410,
    });
    // Real user drag to a distinct size persists immediately
    origGetDisplayNearest.mockReturnValue({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 1,
    } as never);
    amCard.bounds = { x: 80, y: 80, width: 510, height: 370 };
    amCard.emit("resize");
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 478,
      height: 338,
    });

    // ── Round 5 P1-6 Repro 1: Failed effort switch while run_live is active MUST restore run_live & history ──
    watchHolder.cb?.({
      messages: [
        {
          id: "m-am-1",
          role: "human",
          body: "First turn via another-me",
          createdAt: "2026-12-21T00:00:00Z",
        },
      ],
      activeRun: {
        runId: "run_live",
        status: "running",
        activityKind: "thinking",
        activityLabel: "Thinking…",
      },
      error: null,
    });
    expect(controller.getCardState().activeRun?.runId).toBe("run_live");
    startSideChatTurn.mockResolvedValueOnce({
      ok: false,
      code: "SIDE_CHAT_CREATE_FAILED",
      error: "Failed to switch effort",
    });
    const switchFailRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(amEv, {
      prompt: "Switch effort during live run",
      reasoningEffort: "high",
    });
    expect(switchFailRes).toMatchObject({ ok: false });
    expect(controller.getCardState().sideChatId).toBe("sc-am-lock");
    expect(controller.getCardState().activeRun?.runId).toBe("run_live");
    expect(controller.getCardState().messages).toHaveLength(1);

    // ── Round 5 P1-6 Repro 2: Same-session follow-up receives watch answer mid-flight then fails AUTH_FAILED ──
    const followGate: {
      resolve?: (res: { ok: false; code: string; error: string }) => void;
    } = {};
    sendFollowUpTurn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          followGate.resolve = resolve;
        }),
    );
    const followPromise = mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(
      amEv,
      { prompt: "Follow-up that will fail auth" },
    );
    await Promise.resolve();
    // Mid-flight, watch delivers Turn 1's final agent reply and clears activeRun!
    watchHolder.cb?.({
      messages: [
        {
          id: "m-am-1",
          role: "human",
          body: "First turn via another-me",
          createdAt: "2026-12-21T00:00:00Z",
        },
        {
          id: "m-am-reply-final",
          role: "agent",
          body: "Final answer from Turn 1",
          createdAt: "2026-12-21T00:00:05Z",
        },
      ],
      activeRun: null,
      error: null,
    });
    followGate.resolve?.({
      ok: false,
      code: "AUTH_FAILED",
      error: "Could not read credentials.",
    });
    const followFailRes = await followPromise;
    expect(followFailRes).toMatchObject({ ok: false });
    const afterFollowRollback = controller.getCardState();
    // Newly arrived Turn 1 final answer MUST be preserved (NOT overwritten by stale prev.messages!)
    expect(afterFollowRollback.messages).toHaveLength(2);
    expect(afterFollowRollback.messages[1]?.id).toBe("m-am-reply-final");
    expect(afterFollowRollback.messages[1]?.body).toBe(
      "Final answer from Turn 1",
    );
    expect(
      afterFollowRollback.messages.some((m) => m.id.startsWith("local-")),
    ).toBe(false);
    expect(afterFollowRollback.activeRun).toBeNull();

    // ── Round 5 New P2: Signed-in empty agents catalog emits agentsLoaded: true with agents: [] ──
    agentsList = [];
    bus.emit("airgap.changed");
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getCardState().agentsLoaded).toBe(true);
    expect(controller.getCardState().agents).toEqual([]);

    // ── Round 6 P1-6: /run-statuses HTTP 503 (activeRunKnown: false) MUST NOT clear run_live on follow-up AUTH_FAILED ──
    watchHolder.cb?.({
      messages: [
        {
          id: "m-am-1",
          role: "human",
          body: "First turn via another-me",
          createdAt: "2026-12-21T00:00:00Z",
        },
      ],
      activeRun: {
        runId: "run_live",
        status: "running",
        activityKind: "thinking",
        activityLabel: "Thinking…",
      },
      activeRunKnown: true,
      error: null,
    });
    expect(controller.getCardState().activeRun?.runId).toBe("run_live");
    const r6FollowGate: {
      resolve?: (res: { ok: false; code: string; error: string }) => void;
    } = {};
    sendFollowUpTurn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          r6FollowGate.resolve = resolve;
        }),
    );
    // Restore local agent for Air-Gap submit eligibility
    agentsList = [
      {
        actorId: "agent-a",
        displayName: "Agent A",
        isAnotherMe: true,
        modelLabel: "Qwen3-VL",
        isLocal: true,
        supportsVision: true,
        blockedByAirgap: false,
      },
    ];
    bus.emit("airgap.changed");
    await Promise.resolve();
    await Promise.resolve();

    const r6FollowPromise = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(amEv, { prompt: "Follow-up during 503 status outage" });
    await Promise.resolve();
    // Simulate /run-statuses returning HTTP 503 (activeRun: null, activeRunKnown: false) while /messages returns partial update
    watchHolder.cb?.({
      messages: [
        {
          id: "m-am-1",
          role: "human",
          body: "First turn via another-me",
          createdAt: "2026-12-21T00:00:00Z",
        },
        {
          id: "m-am-partial",
          role: "agent",
          body: "Streaming chunk",
          createdAt: "2026-12-21T00:00:03Z",
        },
      ],
      activeRun: null,
      activeRunKnown: false,
      error: null,
    });
    r6FollowGate.resolve?.({
      ok: false,
      code: "AUTH_FAILED",
      error: "Auth failed during 503",
    });
    expect(await r6FollowPromise).toMatchObject({ ok: false });
    const after503Rollback = controller.getCardState();
    expect(after503Rollback.activeRun?.runId).toBe("run_live");
    expect(after503Rollback.messages).toHaveLength(2);
    expect(after503Rollback.messages[1]?.id).toBe("m-am-partial");

    // ── Round 6 P2-13: 15s delayed programmatic resize still preserves 524x410, while will-resize + 2px drag (480x360 -> 478x360) persists 446x328 ──
    controller.updateSettings({
      rememberWindowSize: true,
      cardSize: { width: 524, height: 410 },
    });
    origGetDisplayNearest.mockReturnValue(smallDisplay as never);
    amCard.bounds = { x: 0, y: 0, width: 556, height: 442 };
    amCard.emit("move");
    expect(amCard.bounds.width).toBe(480);
    expect(amCard.bounds.height).toBe(360);
    // Even 15 seconds later, programmatic resize at 480x360 does NOT overwrite 524x410
    nowMs += 15_000;
    amCard.emit("resize");
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 524,
      height: 410,
    });
    // Interactive user drag of just 2px (480x360 -> 478x360) fires will-resize then resize -> MUST persist 446x328!
    amCard.emit("will-resize");
    amCard.bounds = { x: 0, y: 0, width: 478, height: 360 };
    amCard.emit("resize");
    expect(config.get().pointChat?.cardSize).toEqual({
      width: 446,
      height: 328,
    });

    // ── Round 6 New P2: server.changed clears stale catalog, pushes agentsLoaded=false across opacity tweak, and discards stale epoch refresh ──
    const staleGate: { resolve?: (val: unknown) => void } = {};
    const freshGate: { resolve?: (val: unknown) => void } = {};
    let resolveCall = 0;
    resolveAgentsFn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCall += 1;
          staleGate.resolve = resolve as (val: unknown) => void;
        }),
    );
    resolveAgentsFn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCall += 1;
          freshGate.resolve = resolve as (val: unknown) => void;
        }),
    );
    // Start an old-server refresh (epoch N)
    bus.emit("airgap.changed");
    await Promise.resolve();
    expect(resolveCall).toBe(1);
    // Switch server (epoch N+1): MUST immediately clear agents, set agentsLoaded=false, push card state, and trigger new fetch!
    bus.emit("server.changed", "http://127.0.0.1:4200");
    expect(controller.getCardState().agentsLoaded).toBe(false);
    expect(controller.getCardState().agents).toEqual([]);
    // Adjusting opacity while loading MUST keep agentsLoaded=false and agents=[]
    controller.updateSettings({ opacity: 0.85 });
    expect(controller.getCardState().agentsLoaded).toBe(false);
    expect(controller.getCardState().agents).toEqual([]);
    // Stale old-server refresh resolves AFTER server.changed -> MUST be discarded by epoch guard!
    staleGate.resolve?.({
      connected: true,
      signedIn: true,
      airgapEnabled: airgap,
      anotherMeActorId: "stale-old-actor",
      agents: [
        {
          actorId: "stale-old-actor",
          displayName: "Stale Old Server Agent",
          isAnotherMe: true,
          modelLabel: "Old",
          isLocal: true,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getCardState().agentsLoaded).toBe(false);
    expect(controller.getCardState().agents).toEqual([]);
    // Fresh new-server refresh resolves -> populates new catalog cleanly!
    freshGate.resolve?.({
      connected: true,
      signedIn: true,
      airgapEnabled: airgap,
      anotherMeActorId: "fresh-new-actor",
      agents: [
        {
          actorId: "fresh-new-actor",
          displayName: "Fresh New Server Agent",
          isAnotherMe: true,
          modelLabel: "Qwen3-VL",
          isLocal: true,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getCardState().agentsLoaded).toBe(true);
    expect(controller.getCardState().agents[0]?.displayName).toBe(
      "Fresh New Server Agent",
    );

    await host.stop("quit");
  });
});
