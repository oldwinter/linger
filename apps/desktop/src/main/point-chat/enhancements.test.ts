import { writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  POINT_CHAT_IPC,
  POINT_CHAT_MAX_PRIVACY_EXCLUSIONS,
  POINT_CHAT_MAX_QUICK_ACTIONS,
  clampPointChatOpacity,
  orderPointChatQuickActions,
  type PointChatQuickAction,
} from "../../shared/point-chat.js";
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost, type Module } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import {
  formatPointChatCaptureForPocketNote,
  matchCustomPrivacyExclusion,
  projectCaptureForCardState,
  sanitizePointChatCapture,
} from "./context-envelope.js";
import {
  POINT_CHAT_BLUR_DISMISS_GRACE_MS,
  POINT_CHAT_CARD_EXPANDED_MAX_WIDTH,
  POINT_CHAT_CARD_EXPANDED_MIN_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_MIN_WIDTH,
  POINT_CHAT_CARD_EXPANDED_RESIZE_MAX_HEIGHT,
  POINT_CHAT_SHADOW_INSET,
  buildPointCardWindowOptions,
  clampResizableChatCardSize,
  computeStage2WindowSizeBounds,
  isPointChatOpacitySupported,
  resolveEffectivePointChatOpacity,
  shouldAutoClosePointChatOnBlur,
} from "./geometry.js";
import {
  pointChatSettingsPatchSchema,
  registerPointChatDesktopIpc,
} from "./ipc.js";
import { captureScreenRegionHidingWindows } from "./screen-crop.js";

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
    expect(noteRes).toEqual({ ok: false, error: "Offline" });

    await h.host.stop("quit");
  });
});
