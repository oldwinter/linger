import { writeFileSync } from "node:fs";
import path from "node:path";

import { requestBodyText } from "@linger/service-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { QUICK_NOTE_IPC } from "../shared/quick-note.js";

const fake = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */
  interface MockEvent {
    readonly sender?: unknown;
    readonly senderFrame?: { readonly url: string } | null;
  }
  type Handler = (event: MockEvent, ...args: unknown[]) => unknown;

  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler>();
  let protocolHandler: ((request: Request) => Response) | undefined;
  const pages = {
    protocol: {
      handle: (_scheme: string, fn: (request: Request) => Response) => {
        protocolHandler = fn;
      },
      unhandle: () => {
        protocolHandler = undefined;
      },
    },
  };
  const theme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
  });
  let cursorPoint = { x: 400, y: 300 };
  let primaryWorkArea = { x: 0, y: 0, width: 1440, height: 900 };
  let cursorWorkArea = { x: 0, y: 0, width: 1440, height: 900 };
  const windows: FakeWindow[] = [];
  const screenEvents = new EventEmitter();
  const displays: {
    id: number;
    label: string;
    bounds: typeof primaryWorkArea;
    workArea: typeof primaryWorkArea;
    scaleFactor: number;
  }[] = [];

  class FakeWindow {
    static getFocusedWindow = vi.fn<
      () => Pick<FakeWindow, "getBounds" | "isDestroyed"> | null
    >(() => null);
    readonly options: Record<string, unknown>;
    readonly webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: () => {},
      reload: vi.fn(),
      send: vi.fn(),
    });
    readonly events = new Map<string, () => void>();
    visible = true;
    bounds: { x: number; y: number; width: number; height: number };
    loadURL = vi.fn(async () => {});
    show = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    focus = vi.fn();
    close = vi.fn(() => {
      this.visible = false;
      this.events.get("closed")?.();
    });
    destroy = vi.fn();
    isDestroyed = vi.fn(() => false);
    isVisible = vi.fn(() => this.visible);
    setBackgroundColor = vi.fn();
    setTitle = vi.fn();
    setBounds = vi.fn(
      (next: { x: number; y: number; width: number; height: number }) => {
        this.bounds = { ...next };
      },
    );
    getBounds = vi.fn(() => ({ ...this.bounds }));
    setContentSize = vi.fn((width: number, height: number) => {
      this.bounds = { ...this.bounds, width, height };
    });
    setVisibleOnAllWorkspaces = vi.fn();
    setAlwaysOnTop = vi.fn();
    setMenuBarVisibility = vi.fn();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.bounds = {
        x: typeof options.x === "number" ? options.x : 0,
        y: typeof options.y === "number" ? options.y : 0,
        width: typeof options.width === "number" ? options.width : 640,
        height: typeof options.height === "number" ? options.height : 368,
      };
      windows.push(this);
    }

    once(name: string, listener: () => void): void {
      this.events.set(name, listener);
    }

    on(name: string, listener: () => void): void {
      this.events.set(name, listener);
    }
  }

  return {
    foreground:
      vi.fn<(signal: AbortSignal) => Promise<typeof primaryWorkArea | null>>(),
    prewarm: vi.fn(),
    dispose: vi.fn(),
    screenToDipRect: vi.fn(
      (_win: null, bounds: typeof primaryWorkArea) => bounds,
    ),
    handlers,
    listeners,
    pages,
    theme,
    windows,
    FakeWindow,
    displays,
    screenEvents,
    getProtocolHandler: () => protocolHandler,
    getCursorPoint: () => cursorPoint,
    setCursorPoint: (pt: { x: number; y: number }) => {
      cursorPoint = pt;
    },
    getPrimaryWorkArea: () => primaryWorkArea,
    setPrimaryWorkArea: (area: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) => {
      primaryWorkArea = area;
    },
    getCursorWorkArea: () => cursorWorkArea,
    setCursorWorkArea: (area: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) => {
      cursorWorkArea = area;
    },
  };
});

vi.mock("./quick-panel-foreground.js", () => ({
  QuickPanelForeground: class {
    foregroundWindowBounds = fake.foreground;
    prewarm = fake.prewarm;
    dispose = fake.dispose;
  },
}));
vi.mock("electron", () => ({
  BrowserWindow: fake.FakeWindow,
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => fake.handlers.set(channel, handler),
    removeHandler: (channel: string) => fake.handlers.delete(channel),
    on: (
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => void,
    ) => fake.listeners.set(channel, listener),
    removeListener: (
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => unknown,
    ) => {
      if (fake.listeners.get(channel) === listener)
        fake.listeners.delete(channel);
    },
  },
  nativeTheme: fake.theme,
  screen: {
    screenToDipRect: fake.screenToDipRect,
    on: fake.screenEvents.on.bind(fake.screenEvents),
    off: fake.screenEvents.off.bind(fake.screenEvents),
    getAllDisplays: () => fake.displays,
    getCursorScreenPoint: () => fake.getCursorPoint(),
    getDisplayNearestPoint: () =>
      fake.displays.at(-1) ?? { workArea: fake.getCursorWorkArea() },
    getPrimaryDisplay: () =>
      fake.displays[0] ?? { workArea: fake.getPrimaryWorkArea() },
    getDisplayMatching: ({ x }: { x: number }) =>
      fake.displays.find(
        (d) => x >= d.bounds.x && x < d.bounds.x + d.bounds.width,
      ) ?? { workArea: fake.getCursorWorkArea() },
  },
  session: { fromPartition: () => fake.pages },
}));
vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({ default: new Uint8Array([0x77, 0x4f, 0x46, 0x32]) }),
);
vi.mock("../shell/quick-note.html", () => ({
  default: '<html lang="en"><script>/* quick-note */</script></html>',
}));
vi.mock("../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };

const { ConfigStore, desktopConfig, strictDesktopConfig } =
  await import("./config.js");
const {
  resolveQuickPanelDisplay,
  quickPanelPlacedBounds,
  FALLBACK_QUICK_PANEL_WORK_AREA,
} = await import("./quick-panel-window.js");
const { EventBus, ModuleHost } = await import("./modules.js");
const { LanguageModule } = await import("./language.js");
const {
  AUTO_CLOSE_MS,
  BLUR_DISMISS_GRACE_MS,
  QUICK_NOTE_URL,
  QUICK_PANEL_SHADOW_INSET,
  QUICK_PANEL_WIDTH,
  QuickNoteModule,
  quickPanelPosition,
  quickPanelResizedBounds,
  quickPanelWindowOptions,
} = await import("./quick-note.js");
const { silentLog, stubModule, tempDirectory, testHost } =
  await import("./test-support.js");

const SERVER = "http://localhost:3000";
const TENANT = "tenant-1";
const COOKIE = "session=abc";

const pageResponse = (text: string): Response =>
  new Response(
    JSON.stringify({
      today: "2026-11-15",
      items: text
        ? [{ date: "2026-11-15", text, updated_at: "2026-11-15T08:00:00Z" }]
        : [],
      page: { has_more: false },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const fixture = async (
  options: {
    cookie?: string | undefined;
    tenantId?: string | undefined;
    systemLanguages?: string[];
    platform?: NodeJS.Platform;
    now?: () => number;
    focused?: boolean;
  } = {},
) => {
  const sessionCookie = vi.fn(async () =>
    "cookie" in options ? options.cookie : COOKIE,
  );
  const language = new LanguageModule({
    systemLanguages: () => options.systemLanguages ?? ["en-US"],
  });
  const module = new QuickNoteModule({
    preload: "/preload/quick-note.cjs",
    sessionCookie,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const bus = new EventBus();
  const host = testHost(
    [stubModule("Config"), language, module],
    {
      serverUrl: SERVER,
      tenantId: "tenantId" in options ? options.tenantId : TENANT,
      computerId: "computer-1",
      ...(options.focused
        ? { quickPanelPlacement: { mode: "focused" as const } }
        : {}),
    },
    bus,
  );
  await host.start();
  module.show();
  const window = fake.windows[fake.windows.length - 1]!;
  const invoke = (text?: unknown, sender: unknown = window.webContents) =>
    fake.handlers.get(QUICK_NOTE_IPC.submit)!(
      {
        sender,
        senderFrame: { url: QUICK_NOTE_URL },
      },
      text,
    );
  return { bus, host, language, module, sessionCookie, window, invoke };
};

const respond = (given: readonly Response[]) => {
  const responses = [...given];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchMock = vi.fn(
    async (input: unknown, init: RequestInit = {}): Promise<Response> => {
      calls.push({ url: String(input), init });
      const response = responses.shift();
      if (!response) throw new Error("unexpected request");
      return response;
    },
  );
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
};

beforeEach(() => {
  fake.foreground.mockReset().mockResolvedValue(null);
  fake.prewarm.mockClear();
  fake.dispose.mockClear();
  fake.screenToDipRect.mockClear();
  fake.screenEvents.removeAllListeners();
  fake.displays.length = 0;
  fake.FakeWindow.getFocusedWindow.mockReturnValue(null);
  fake.handlers.clear();
  fake.listeners.clear();
  fake.windows.length = 0;
  fake.theme.shouldUseDarkColors = false;
  fake.theme.removeAllListeners("updated");
  fake.setCursorPoint({ x: 400, y: 300 });
  fake.setPrimaryWorkArea({ x: 0, y: 0, width: 1440, height: 900 });
  fake.setCursorWorkArea({ x: 0, y: 0, width: 1440, height: 900 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Quick Panel display placement", () => {
  const first = {
    id: 10,
    label: "Studio",
    bounds: { x: -1440, y: -120, width: 1440, height: 900 },
    workArea: { x: -1400, y: -90, width: 1400, height: 850 },
    scaleFactor: 2,
  };
  const second = {
    id: 20,
    label: "Wide",
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 24, width: 1920, height: 1056 },
    scaleFactor: 1,
  };
  const inside = (
    win: InstanceType<typeof fake.FakeWindow>,
    area: typeof first.workArea,
  ) => {
    const { x, y, width, height } = win.bounds;
    expect(x).toBeGreaterThanOrEqual(area.x);
    expect(y).toBeGreaterThanOrEqual(area.y);
    expect(x + width).toBeLessThanOrEqual(area.x + area.width);
    expect(y + height).toBeLessThanOrEqual(area.y + area.height);
  };
  const open = async () => {
    fake.displays.push(first, second);
    fake.FakeWindow.getFocusedWindow.mockReturnValue({
      getBounds: vi.fn(() => ({ ...first.workArea })),
      isDestroyed: vi.fn(() => false),
    });
    const f = await fixture({ platform: "win32" });
    f.window.events.get("ready-to-show")?.();
    fake.FakeWindow.getFocusedWindow.mockReturnValue(f.window);
    const event = {
      sender: f.window.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    };
    const choose = (choice: unknown) =>
      fake.handlers.get(QUICK_NOTE_IPC.setPlacement)!(event, choice);
    return { ...f, choose, event };
  };

  it("hydrates on load and permits placement reads only from the panel", async () => {
    const f = await open();
    const get = fake.handlers.get(QUICK_NOTE_IPC.getPlacement)!;
    expect(() => get({ ...f.event, sender: {} })).toThrow("Not allowed");
    expect(() =>
      get({ ...f.event, senderFrame: { url: "app://other/" } }),
    ).toThrow("Not allowed");
    const state = get(f.event);
    expect(state).toMatchObject({
      choice: "cursor",
      displays: [{ id: 10 }, { id: 20 }],
    });
    f.window.webContents.send.mockClear();
    f.window.webContents.emit("did-finish-load");
    expect(f.window.webContents.send).toHaveBeenCalledWith(
      QUICK_NOTE_IPC.placementChanged,
      state,
    );
    await f.host.stop("quit");
  });

  it("refreshes a disconnected selection and ignores cross-display blur without changing the pin", async () => {
    const f = await open();
    const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    f.window.setBounds.mockImplementationOnce((bounds) => {
      f.window.bounds = bounds;
      f.window.events.get("blur")?.();
    });
    f.choose(first.id);
    expect(f.window.hide).not.toHaveBeenCalled();
    fake.displays.pop();
    f.window.webContents.send.mockClear();
    f.choose(second.id);
    expect(f.window.webContents.send).toHaveBeenCalledWith(
      QUICK_NOTE_IPC.placementChanged,
      expect.objectContaining({
        choice: first.id,
        displays: [expect.objectContaining({ id: first.id })],
      }),
    );
    expect(f.host.ctx.config.get().quickPanelPlacement).toMatchObject({
      fixedDisplayId: first.id,
    });
    time.mockRestore();
    await f.host.stop("quit");
  });

  it.each(["darwin", "win32"] as const)(
    "resolves external foreground before showing the panel on %s",
    async (platform) => {
      fake.displays.push(first, second);
      const f = await fixture({ platform });
      f.window.events.get("ready-to-show")?.();
      inside(f.window, second.workArea);
      expect(fake.foreground).not.toHaveBeenCalled();
      f.window.hide();
      f.host.ctx.config.update({ quickPanelPlacement: { mode: "focused" } });
      const physical = { x: -2800, y: -180, width: 2800, height: 1700 };
      fake.foreground.mockResolvedValueOnce(
        platform === "win32" ? physical : first.workArea,
      );
      if (platform === "win32")
        fake.screenToDipRect.mockReturnValueOnce(first.workArea);
      f.module.show();
      expect(f.window.isVisible()).toBe(false);
      await vi.waitFor(() => expect(f.window.isVisible()).toBe(true));
      expect(fake.foreground).toHaveBeenCalledWith(expect.any(AbortSignal));
      expect(fake.screenToDipRect).toHaveBeenCalledTimes(
        platform === "win32" ? 1 : 0,
      );
      if (platform === "win32")
        expect(fake.screenToDipRect).toHaveBeenCalledWith(null, physical);
      inside(f.window, first.workArea);
      f.host.ctx.config.update({ quickPanelPlacement: { mode: "cursor" } });
      f.module.show();
      inside(f.window, second.workArea);
      expect(fake.foreground).toHaveBeenCalledOnce();
      await f.host.stop("quit");
    },
  );

  it("prewarms a saved focused preference and places a focused Electron window synchronously without probing", async () => {
    fake.displays.push(first, second);
    fake.FakeWindow.getFocusedWindow.mockReturnValue({
      getBounds: vi.fn(() => first.workArea),
      isDestroyed: vi.fn(() => false),
    });
    const f = await fixture({ platform: "win32", focused: true });
    expect(fake.prewarm).toHaveBeenCalledOnce();
    f.window.events.get("ready-to-show")?.();
    inside(f.window, first.workArea);
    f.window.hide();
    // Keep the cursor (last display in the mock) away from the focused window.
    fake.displays.reverse();
    fake.FakeWindow.getFocusedWindow.mockReturnValue({
      getBounds: vi.fn(() => second.workArea),
      isDestroyed: vi.fn(() => false),
    });
    fake.foreground.mockResolvedValueOnce(first.workArea);
    f.module.show();
    expect(f.window.isVisible()).toBe(true);
    inside(f.window, second.workArea);
    expect(fake.foreground).not.toHaveBeenCalled();
    expect(fake.screenToDipRect).not.toHaveBeenCalled();
    await f.host.stop("quit");
    expect(fake.dispose).toHaveBeenCalledOnce();
  });

  it("lets Point & Chat hide a pending first show before a panel exists", async () => {
    fake.displays.push(first, second);
    let respond!: (bounds: typeof first.workArea) => void;
    const late = new Promise<typeof first.workArea>((resolve) => {
      respond = resolve;
    });
    fake.foreground.mockReturnValueOnce(late);
    const f = await fixture({ platform: "win32", focused: true });
    expect(fake.windows).toHaveLength(0);
    const [signal] = fake.foreground.mock.calls[0]!;
    f.module.hide();
    expect(signal.aborted).toBe(true);
    respond(first.workArea);
    await late;
    expect(fake.windows).toHaveLength(0);
    expect(fake.screenToDipRect).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("keeps a hidden panel hidden when ready-to-show arrives late", async () => {
    const f = await fixture();
    f.module.hide();
    f.window.events.get("ready-to-show")?.();
    expect(f.window.isVisible()).toBe(false);
    expect(f.window.focus).not.toHaveBeenCalled();
    f.module.show();
    expect(f.window.isVisible()).toBe(true);
    await f.host.stop("quit");
  });

  it("uses the cursor when no Electron window is focused and the external probe throws or has no result", async () => {
    const f = await open();
    f.choose("focused");
    expect(fake.prewarm).toHaveBeenCalledOnce();
    fake.FakeWindow.getFocusedWindow.mockReturnValue(null);
    fake.foreground
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(null);
    for (let i = 0; i < 2; i++) {
      f.window.hide();
      f.module.show();
      await vi.waitFor(() => expect(f.window.isVisible()).toBe(true));
      inside(f.window, second.workArea);
    }
    expect(fake.foreground).toHaveBeenCalledTimes(2);
    await f.host.stop("quit");
  });

  it.each(["hotkey", "placement", "hide", "suspend", "stop"] as const)(
    "aborts a pending foreground request on %s and ignores late results",
    async (action) => {
      const f = await open();
      f.choose("focused");
      fake.dispose.mockClear();
      f.window.hide();
      fake.FakeWindow.getFocusedWindow.mockReturnValue(null);
      let respond!: (bounds: typeof first.workArea) => void;
      const late = new Promise<typeof first.workArea>((resolve) => {
        respond = resolve;
      });
      fake.foreground.mockReturnValueOnce(late);
      f.module.toggle();
      const [signal] = fake.foreground.mock.calls[0]!;
      expect(signal.aborted).toBe(false);
      if (action === "hotkey") f.module.toggle();
      if (action === "placement") f.choose("cursor");
      if (action === "hide") f.window.events.get("hide")?.();
      if (action === "suspend") f.module.setModuleSuspended(true);
      if (action === "stop") await f.host.stop("quit");
      expect(signal.aborted).toBe(true);
      respond(first.workArea);
      await late;
      expect(fake.screenToDipRect).not.toHaveBeenCalled();
      expect(f.window.isVisible()).toBe(action === "hotkey");
      if (action === "hotkey") inside(f.window, second.workArea);
      if (action === "placement" || action === "suspend" || action === "stop")
        expect(fake.dispose).toHaveBeenCalledOnce();
      expect(fake.windows).toHaveLength(1);
      if (action !== "stop") await f.host.stop("quit");
    },
  );

  it.each([0, -1, Infinity, NaN])(
    "rejects invalid work areas of size %s even on cursor and primary",
    (size) => {
      const invalid = {
        ...first,
        workArea: { ...first.workArea, width: size, height: size },
      };
      const { workArea, state } = resolveQuickPanelDisplay(
        { mode: "cursor" },
        [invalid],
        invalid,
        invalid,
      );
      expect(workArea).toBe(FALLBACK_QUICK_PANEL_WORK_AREA);
      expect(state.displays).toEqual([]);
      const bounds = quickPanelPlacedBounds(300, workArea, 16);
      expect(bounds.width).toBeGreaterThan(0);
      expect(bounds.height).toBeGreaterThan(0);
      expect(
        resolveQuickPanelDisplay({ mode: "cursor" }, [], invalid, second)
          .workArea,
      ).toEqual(second.workArea);
    },
  );

  it("resolves focus and cursor independently, dropping stale candidates before falling back to primary", () => {
    const transient = resolveQuickPanelDisplay(
      { mode: "cursor" },
      [{ ...first, id: -1 }],
      undefined,
      undefined,
    );
    expect(transient.workArea).toEqual(first.workArea);
    expect(transient.state.displays).toEqual([]);
    expect(
      resolveQuickPanelDisplay(
        { mode: "focused" },
        [first, second],
        second,
        first,
        first.id,
      ).workArea,
    ).toEqual(first.workArea);
    expect(
      resolveQuickPanelDisplay(
        { mode: "focused" },
        [first, second],
        second,
        first,
      ).workArea,
    ).toEqual(second.workArea);
    expect(
      resolveQuickPanelDisplay(
        { mode: "fixed", fixedDisplayId: second.id },
        [first],
        second,
        first,
        second.id,
      ).workArea,
    ).toEqual(first.workArea);
    const tiny = { x: -280, y: 55, width: 260, height: 180 };
    expect(quickPanelPlacedBounds(368, tiny, 16)).toEqual(tiny);
  });

  it("captures focus before show, selects either pin and sanitizes stale or forged choices", async () => {
    const f = await open();
    inside(f.window, second.workArea);
    f.choose("focused");
    inside(f.window, first.workArea);
    f.choose("cursor");
    inside(f.window, second.workArea);
    f.choose(first.id);
    inside(f.window, first.workArea);
    f.choose(second.id);
    inside(f.window, second.workArea);
    for (const choice of [0, "10", { mode: "focused" }, null]) f.choose(choice);
    expect(f.host.ctx.config.get().quickPanelPlacement).toEqual({
      mode: "fixed",
      fixedDisplayId: second.id,
      fixedDisplayIndex: 2,
      fixedDisplayLabel: "Wide",
    });
    expect(() =>
      fake.handlers.get(QUICK_NOTE_IPC.setPlacement)!(
        { ...f.event, sender: {} },
        first.id,
      ),
    ).toThrow("Not allowed");
    f.choose("focused");
    f.window.hide();
    fake.FakeWindow.getFocusedWindow.mockReturnValue(null);
    f.module.show();
    await vi.waitFor(() => expect(f.window.isVisible()).toBe(true));
    inside(f.window, second.workArea);
    await f.host.stop("quit");
  });

  it("moves the existing window without stealing focus, preserves the pin and recovers on reconnect", async () => {
    const f = await open();
    f.choose(second.id);
    f.window.focus.mockClear();
    f.window.show.mockClear();
    f.window.webContents.send.mockClear();
    fake.displays.pop();
    fake.screenEvents.emit("display-removed", {}, second);
    inside(f.window, first.workArea);
    expect(f.window.webContents.send).toHaveBeenLastCalledWith(
      QUICK_NOTE_IPC.placementChanged,
      expect.objectContaining({
        choice: second.id,
        unavailable: { label: "Wide", index: 2 },
      }),
    );
    expect(f.host.ctx.config.get().quickPanelPlacement).toMatchObject({
      mode: "fixed",
      fixedDisplayId: second.id,
    });
    fake.displays.push(second);
    fake.screenEvents.emit("display-added", {}, second);
    inside(f.window, second.workArea);
    const small = { x: 96, y: 42, width: 380, height: 215 };
    fake.displays[1] = { ...second, workArea: small, scaleFactor: 2 };
    fake.screenEvents.emit("display-metrics-changed", {}, fake.displays[1], [
      "workArea",
      "scaleFactor",
    ]);
    expect(f.window.bounds).toEqual(small);
    fake.listeners.get(QUICK_NOTE_IPC.resize)!(f.event, 550);
    expect(f.window.bounds).toEqual(small);
    expect(f.window.focus).not.toHaveBeenCalled();
    expect(f.window.show).not.toHaveBeenCalled();
    expect(f.window.hide).not.toHaveBeenCalled();
    expect(f.window.webContents.reload).not.toHaveBeenCalled();
    expect(
      f.window.webContents.send.mock.calls.every(
        ([channel]) => channel === QUICK_NOTE_IPC.placementChanged,
      ),
    ).toBe(true);
    expect(fake.windows).toHaveLength(1);
    await f.host.stop("quit");
    expect(fake.screenEvents.eventNames()).toEqual([]);
  });

  it("resolves a disconnected pin on next open and does not wake a hidden panel", async () => {
    const f = await open();
    f.choose(first.id);
    f.window.hide();
    f.window.setBounds.mockClear();
    fake.displays.shift();
    fake.screenEvents.emit("display-removed", {}, first);
    expect(f.window.setBounds).not.toHaveBeenCalled();
    f.module.show();
    inside(f.window, second.workArea);
    expect(f.host.ctx.config.get().quickPanelPlacement).toMatchObject({
      fixedDisplayId: first.id,
    });
    await f.host.stop("quit");
  });

  it("round-trips the pin and defaults corrupt settings to cursor without losing other preferences", () => {
    const filename = path.join(tempDirectory(), "config.json");
    const pin = {
      mode: "fixed" as const,
      fixedDisplayId: 10,
      fixedDisplayLabel: "Studio",
      fixedDisplayIndex: 1,
    };
    new ConfigStore(filename).update({ quickPanelPlacement: pin });
    expect(
      strictDesktopConfig.safeParse({
        quickPanelPlacement: pin,
        displayName: "Desk",
      }).success,
    ).toBe(true);
    expect(new ConfigStore(filename).get().quickPanelPlacement).toEqual(pin);
    for (const invalid of [
      null,
      1,
      [],
      { mode: "pointer" },
      { mode: "fixed" },
      { mode: "fixed", fixedDisplayId: "10" },
      { mode: "fixed", fixedDisplayId: -1 },
      ...[NaN, Infinity, 1.5].map((fixedDisplayId) => ({
        ...pin,
        fixedDisplayId,
      })),
      { ...pin, fixedDisplayLabel: " " },
      { ...pin, fixedDisplayIndex: 0 },
      { ...pin, fixedDisplayIndex: -1 },
    ]) {
      const input = { quickPanelPlacement: invalid, displayName: "Desk" };
      expect(strictDesktopConfig.safeParse(input).success).toBe(false);
      expect(desktopConfig.parse(input)).toMatchObject({
        quickPanelPlacement: { mode: "cursor" },
        displayName: "Desk",
      });
      writeFileSync(
        filename,
        JSON.stringify({ quickPanelPlacement: invalid, displayName: "Desk" }),
      );
      expect(new ConfigStore(filename).get()).toMatchObject({
        quickPanelPlacement: { mode: "cursor" },
        displayName: "Desk",
      });
    }
  });
});

describe("QuickNoteModule", () => {
  it("appends to today's Pocket Note below a blank line", async () => {
    vi.useFakeTimers();
    const { calls } = respond([
      pageResponse("Morning thoughts"),
      pageResponse(""),
    ]);
    const f = await fixture();

    const result = await f.invoke("A new idea");

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(
      `${SERVER}/v0/tenants/${TENANT}/me/pocket-notes`,
    );
    expect(calls[0]!.init.headers).toMatchObject({ cookie: COOKIE });
    expect(calls[1]!.url).toBe(
      `${SERVER}/v0/tenants/${TENANT}/me/pocket-notes/today`,
    );
    expect(calls[1]!.init.method).toBe("PUT");
    expect(JSON.parse(requestBodyText(calls[1]!.init.body))).toEqual({
      text: "Morning thoughts\n\nA new idea",
      expected_updated_at: "2026-11-15T08:00:00Z",
    });
    expect(AUTO_CLOSE_MS).toBe(1_600);
    expect(f.window.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(AUTO_CLOSE_MS - 1);
    expect(f.window.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(f.window.close).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("writes the note as today's page when there is none yet", async () => {
    const { calls } = respond([pageResponse(""), pageResponse("")]);
    const f = await fixture();

    expect(await f.invoke("First note")).toEqual({ ok: true });
    expect(JSON.parse(requestBodyText(calls[1]!.init.body))).toEqual({
      text: "First note",
      expected_updated_at: "",
    });
    await f.host.stop("quit");
  });

  it("keeps the window open with a plain message when saving fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    const f = await fixture();

    expect(await f.invoke("A new idea")).toEqual({
      ok: false,
      message: "Couldn't save the note. Try again.",
    });
    expect(f.window.close).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("reports a failed Pocket Note read without writing", async () => {
    const { fetchMock } = respond([new Response(null, { status: 500 })]);
    const f = await fixture();

    expect(await f.invoke("A new idea")).toEqual({
      ok: false,
      message: "Couldn't read today's note. Try again.",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("asks the person to sign in when there is no session", async () => {
    const { fetchMock } = respond([]);
    const f = await fixture({ cookie: undefined });

    expect(await f.invoke("A new idea")).toEqual({
      ok: false,
      message: "Sign in to LingerX first.",
    });
    expect(f.sessionCookie).toHaveBeenCalledWith(SERVER);
    expect(fetchMock).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("asks to connect this computer when it is not enrolled", async () => {
    const { fetchMock } = respond([]);
    const f = await fixture({ tenantId: undefined });

    expect(await f.invoke("A new idea")).toEqual({
      ok: false,
      message: "Connect this computer in LingerX first.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("says the session ended when TeamHub answers 401", async () => {
    respond([new Response(null, { status: 401 })]);
    const f = await fixture();

    expect(await f.invoke("A new idea")).toEqual({
      ok: false,
      message: "Your LingerX session ended. Sign in again, then try once more.",
    });
    await f.host.stop("quit");
  });

  it("localizes the page, window title, and errors in zh-CN and follows OS dark mode on opaque fallback", async () => {
    fake.theme.shouldUseDarkColors = true;
    const f = await fixture({
      cookie: undefined,
      systemLanguages: ["zh-CN"],
      platform: "linux",
    });

    expect(f.window.options.title).toBe(zhCN.quickNote.pageTitle);
    expect(f.window.options.frame).toBe(false);
    expect(f.window.options.transparent).toBe(false);
    expect(f.window.options.backgroundColor).toBe("#07080a");
    expect(await f.invoke("A new idea")).toEqual({
      ok: false,
      message: zhCN.quickNote.notSignedIn,
    });

    const served = await fake.getProtocolHandler()!(
      new Request(QUICK_NOTE_URL),
    ).text();
    expect(served).toContain('<html lang="zh-CN"');
    expect(served).toContain(zhCN.quickNote.label);

    // Serves bundled Geist variable font and 404s unknown paths cleanly.
    const fontRes = fake.getProtocolHandler()!(
      new Request(`${QUICK_NOTE_URL}geist.woff2`),
    );
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
    expect(
      fake.getProtocolHandler()!(new Request(`${QUICK_NOTE_URL}missing`))
        .status,
    ).toBe(404);

    fake.theme.shouldUseDarkColors = false;
    fake.theme.emit("updated");
    expect(f.window.setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
    await f.host.stop("quit");
  });

  it("configures Raycast-style frameless window options per platform, positions on cursor display, and hides on blur after grace window", async () => {
    const darwinOpts = quickPanelWindowOptions(
      "darwin",
      368,
      "Quick Ask",
      "#07080a",
    );
    expect(darwinOpts).toMatchObject({
      width: QUICK_PANEL_WIDTH,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      vibrancy: "under-window",
      visualEffectState: "active",
      roundedCorners: true,
      hasShadow: true,
      skipTaskbar: true,
    });

    const winOpts = quickPanelWindowOptions(
      "win32",
      368,
      "Quick Ask",
      "#07080a",
    );
    expect(winOpts).toMatchObject({
      width: QUICK_PANEL_WIDTH + QUICK_PANEL_SHADOW_INSET * 2,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      roundedCorners: false,
      thickFrame: false,
    });

    const pos = quickPanelPosition(
      { width: 640, height: 368 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    );
    expect(pos).toEqual({ x: 1920 + 960, y: 176 });

    const resized = quickPanelResizedBounds(
      { x: 400, y: 160, width: 640, height: 300 },
      540,
      { x: 0, y: 0, width: 1440, height: 680 },
    );
    expect(resized).toEqual({ x: 400, y: 140, width: 640, height: 540 });

    let clock = 1_000;
    fake.setCursorWorkArea({ x: 100, y: 50, width: 1440, height: 900 });
    const f = await fixture({ platform: "darwin", now: () => clock });
    f.window.events.get("ready-to-show")?.();
    expect(f.window.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    expect(f.window.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");

    // Immediate blur within grace window does NOT hide the window.
    clock += BLUR_DISMISS_GRACE_MS - 20;
    f.window.events.get("blur")?.();
    expect(f.window.hide).not.toHaveBeenCalled();

    // Blur after grace window hides cleanly, and next show() repositions onto new monitor.
    clock += 40;
    f.window.events.get("blur")?.();
    expect(f.window.hide).toHaveBeenCalledOnce();

    fake.setCursorWorkArea({ x: 1600, y: 0, width: 1920, height: 1080 });
    f.module.show("ask");
    expect(f.window.setBounds).toHaveBeenCalledWith(
      expect.objectContaining({ x: 1600 + 640 }),
    );
    expect(f.window.show).toHaveBeenCalledTimes(2);
    await f.host.stop("quit");
  });

  it("refuses a sender that is not the capture window", async () => {
    const { fetchMock } = respond([]);
    const f = await fixture();

    expect(() => f.invoke("A new idea", {})).toThrow("Not allowed");
    expect(fetchMock).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("closes the window when the person cancels", async () => {
    const f = await fixture();

    fake.listeners.get(QUICK_NOTE_IPC.cancel)!({
      sender: f.window.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    });

    expect(f.window.close).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("cancels the delayed auto-close when reopened before 1600ms", async () => {
    vi.useFakeTimers();
    respond([pageResponse("Earlier"), pageResponse("")]);
    const f = await fixture();

    expect(await f.invoke("Follow-up")).toEqual({ ok: true });
    vi.advanceTimersByTime(800);
    f.module.show();
    vi.advanceTimersByTime(1_000);

    expect(f.window.close).not.toHaveBeenCalled();
    expect(f.window.show).toHaveBeenCalledOnce();
    expect(f.window.focus).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("serializes concurrent submissions so notes do not overwrite each other", async () => {
    let saved = "";
    const order: string[] = [];
    let releaseFirstGet!: () => void;
    const firstGetGate = new Promise<void>((resolve) => {
      releaseFirstGet = resolve;
    });
    let getCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: unknown, init: RequestInit = {}) => {
        if (!init.method || init.method === "GET") {
          getCount += 1;
          order.push(`GET#${getCount}`);
          if (getCount === 1) await firstGetGate;
          return pageResponse(saved);
        }
        const body = JSON.parse(requestBodyText(init.body)) as { text: string };
        saved = body.text;
        order.push(`PUT:${body.text}`);
        return pageResponse(saved);
      }),
    );
    const f = await fixture();

    const first = f.invoke("First");
    const second = f.invoke("Second");
    await vi.waitFor(() => expect(order).toEqual(["GET#1"]));
    releaseFirstGet();

    expect(await Promise.all([first, second])).toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(order).toEqual([
      "GET#1",
      "PUT:First",
      "GET#2",
      "PUT:First\n\nSecond",
    ]);
    await f.host.stop("quit");
  });

  it("hides shortcut hint in quick-note.html while status text is active so errors use full footer width", async () => {
    const { readFileSync } = await import("node:fs");
    const rawHtml = readFileSync(
      new URL("../shell/quick-note.html", import.meta.url),
      "utf8",
    );
    const normalizeEol = (html: string) => html.replace(/\r\n/gu, "\n");
    const normalized = normalizeEol(rawHtml);
    const crlfNormalized = normalizeEol(normalized.replace(/\n/gu, "\r\n"));
    for (const html of [normalized, crlfNormalized]) {
      expect(html).toContain(
        "#status:not(:empty) + .hint {\n        display: none;",
      );
      expect(html).toContain("overflow-wrap: anywhere;");
    }
  });

  it("does not arm a delayed close timer when an in-flight submit settles after stop", async () => {
    vi.useFakeTimers();
    let resolveGet!: (response: Response) => void;
    let callCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveGet = resolve;
          });
        }
        return pageResponse("");
      }),
    );
    const f = await fixture();

    const submitting = f.invoke("Late note");
    await f.host.stop("quit");
    resolveGet(pageResponse(""));
    await submitting;

    expect(vi.getTimerCount()).toBe(0);
    expect(f.window.close).not.toHaveBeenCalled();
  });

  it("retries on 409 conflict with fresh expected_updated_at and emits pocket-note.updated", async () => {
    const putResponse = (text: string, updatedAt: string) =>
      new Response(
        JSON.stringify({
          date: "2026-11-15",
          text,
          updated_at: updatedAt,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const listWith = (text: string, updatedAt: string) =>
      new Response(
        JSON.stringify({
          today: "2026-11-15",
          items: [{ date: "2026-11-15", text, updated_at: updatedAt }],
          page: { has_more: false },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const { calls } = respond([
      listWith("Morning", "2026-11-15T08:00:00Z"),
      new Response(JSON.stringify({ code: "POCKET_NOTE_CONFLICT" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
      listWith("Morning\n\nWeb edit", "2026-11-15T08:01:00Z"),
      putResponse(
        "Morning\n\nWeb edit\n\nQuick capture",
        "2026-11-15T08:02:00Z",
      ),
    ]);
    const f = await fixture();
    const updated = vi.fn();
    f.bus.on("pocket-note.updated", updated);

    expect(await f.invoke("Quick capture")).toEqual({ ok: true });
    expect(calls).toHaveLength(4);
    expect(JSON.parse(requestBodyText(calls[3]!.init.body))).toEqual({
      text: "Morning\n\nWeb edit\n\nQuick capture",
      expected_updated_at: "2026-11-15T08:01:00Z",
    });
    expect(updated).toHaveBeenCalledExactlyOnceWith({
      tenantId: TENANT,
      date: "2026-11-15",
      updatedAt: "2026-11-15T08:02:00Z",
    });
    await f.host.stop("quit");
  });

  it("cancels the 1600ms auto-close timer when cancelAutoClose arrives", async () => {
    vi.useFakeTimers();
    respond([pageResponse("Earlier"), pageResponse("")]);
    const f = await fixture();

    expect(await f.invoke("First capture")).toEqual({ ok: true });
    vi.advanceTimersByTime(800);
    fake.listeners.get(QUICK_NOTE_IPC.cancelAutoClose)!({
      sender: f.window.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    });
    vi.advanceTimersByTime(1_000);

    expect(f.window.close).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("pauses the 1600ms auto-close timer while hovered and resumes cleanly on mouse leave", async () => {
    vi.useFakeTimers();
    respond([pageResponse("Earlier"), pageResponse("")]);
    const f = await fixture();

    expect(await f.invoke("Hover-checked capture")).toEqual({ ok: true });
    vi.advanceTimersByTime(1_000);
    expect(f.window.close).not.toHaveBeenCalled();

    // Pausing on hover keeps the confirmation open indefinitely.
    fake.listeners.get(QUICK_NOTE_IPC.setAutoClosePaused)!(
      {
        sender: f.window.webContents,
        senderFrame: { url: QUICK_NOTE_URL },
      },
      true,
    );
    vi.advanceTimersByTime(5_000);
    expect(f.window.close).not.toHaveBeenCalled();

    // Leaving resumes the auto-close delay cleanly.
    fake.listeners.get(QUICK_NOTE_IPC.setAutoClosePaused)!(
      {
        sender: f.window.webContents,
        senderFrame: { url: QUICK_NOTE_URL },
      },
      false,
    );
    vi.advanceTimersByTime(AUTO_CLOSE_MS - 1);
    expect(f.window.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(f.window.close).toHaveBeenCalledOnce();
    expect(zhCN.quickNote.tooLongForToday).toBe(
      "\u4eca\u65e5\u968f\u624b\u8bb0\u5b57\u6570\u5df2\u8fbe\u4e0a\u9650\uff0c\u8bf7\u7cbe\u7b80\u540e\u518d\u4fdd\u5b58\u3002",
    );
    await f.host.stop("quit");
  });

  it("updates language in place via IPC instead of reloading the window", async () => {
    const f = await fixture();

    f.language.choose("zh-CN");

    expect(f.window.setTitle).toHaveBeenLastCalledWith(
      zhCN.quickNote.pageTitle,
    );
    expect(f.window.webContents.reload).not.toHaveBeenCalled();
    expect(f.window.webContents.send).toHaveBeenLastCalledWith(
      QUICK_NOTE_IPC.languageChanged,
      expect.objectContaining({
        language: "zh-CN",
        messages: expect.objectContaining({
          label: ["zh-CN", zhCN.quickNote.label],
        }),
      }),
    );
    await f.host.stop("quit");
  });

  it("supports unified Quick Ask ephemeral side chats, promote to Another Me Side Chat, and primary-config Dispatch", async () => {
    const openedRooms: string[] = [];
    const requests: { method: string; path: string; body?: unknown }[] = [];
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const rawBody = init?.body ? requestBodyText(init.body) : "";
      const parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;
      requests.push({
        method,
        path: url.pathname + url.search,
        body: parsedBody,
      });
      if (url.pathname === `/v0/tenants/${TENANT}/another-me`) {
        return new Response(
          JSON.stringify({
            agent_actor_id: "actor-am",
            room_id: "room-am",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === `/v0/tenants/${TENANT}/agents`) {
        return new Response(
          JSON.stringify({
            items: [
              {
                actor: { id: "actor-am", display_name: "Another Me" },
                runtime: {
                  model: "claude-opus-4-6",
                  reasoning_effort: "high",
                  placement: {
                    type: "local",
                    computer_id: "computer-1",
                    runtime_type: "claude",
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === `/v0/tenants/${TENANT}/local-computers`) {
        return new Response(
          JSON.stringify({
            items: [
              {
                computer_id: "computer-1",
                runtimes: [
                  {
                    type: "claude",
                    models: [
                      {
                        id: "claude-opus-4-6",
                        allowed_reasoning_effort: ["low", "medium", "high"],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        method === "GET" &&
        url.pathname === "/v0/rooms/room-am/side-chats" &&
        url.search === "?ephemeral=only"
      ) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "sc-recent-1",
                title: "Earlier quick check",
                updated_at: "2026-12-09T10:00:00Z",
                run_state: "idle",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        method === "POST" &&
        url.pathname === "/v0/rooms/room-am/side-chats"
      ) {
        const body = parsedBody as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: body.ephemeral ? "sc-ask-1" : "sc-task-1",
            title: body.ephemeral ? "Check build error" : "Refactor CI script",
            ephemeral: Boolean(body.ephemeral),
            ...(body.reasoning_effort_override
              ? { reasoning_effort_override: body.reasoning_effort_override }
              : {}),
            run_state: "running",
            updated_at: "2026-12-09T12:00:00Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/v0/rooms/sc-ask-1/messages" && method === "GET") {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "m1",
                message_kind: "conversation",
                raw_message: "Check build error",
                author: { id: "u1", kind: "human", display_name: "You" },
                created_at: "2026-12-09T12:00:00Z",
              },
              {
                id: "m2",
                message_kind: "conversation",
                raw_message: "Found a missing import in `main.ts`.",
                author: {
                  id: "actor-am",
                  kind: "agent",
                  display_name: "Another Me",
                },
                created_at: "2026-12-09T12:00:02Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/v0/rooms/sc-ask-1/run-statuses") {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        method === "PATCH" &&
        url.pathname === "/v0/rooms/room-am/side-chats/sc-ask-1"
      ) {
        return new Response(
          JSON.stringify({ id: "sc-ask-1", title: "Check build error" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new QuickNoteModule({
      preload: "/preload/quick-note.cjs",
      sessionCookie: vi.fn(async () => COOKIE),
      openInMainWindow: (roomId) => openedRooms.push(roomId),
      fetcher,
    });
    const bus = new EventBus();
    const host = testHost(
      [stubModule("Config"), language, module],
      { serverUrl: SERVER, tenantId: TENANT, computerId: "computer-1" },
      bus,
    );
    await host.start();
    module.show("ask");
    const win = fake.windows.at(-1)!;
    const event = {
      sender: win.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    };

    const ctxResult = (await fake.handlers.get(QUICK_NOTE_IPC.getContext)!(
      event,
    )) as {
      anotherMeRoomId?: string;
      model?: string;
      allowedReasoningEfforts: string[];
      askReasoningEffort: string;
      recentQuickAsks: { id: string }[];
    };
    expect(ctxResult.anotherMeRoomId).toBe("room-am");
    expect(ctxResult.model).toBe("claude-opus-4-6");
    expect(ctxResult.allowedReasoningEfforts).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(ctxResult.askReasoningEffort).toBe("low");
    expect(ctxResult.recentQuickAsks.map((r) => r.id)).toEqual(["sc-recent-1"]);

    // Start ephemeral Quick Ask with low reasoning effort.
    const askResult = (await fake.handlers.get(QUICK_NOTE_IPC.askStart)!(
      event,
      { prompt: "Check build error", reasoningEffort: "low" },
    )) as { ok: true; snapshot: { sideChatId: string; messages: unknown[] } };
    expect(askResult.ok).toBe(true);
    expect(askResult.snapshot.sideChatId).toBe("sc-ask-1");
    expect(askResult.snapshot.messages).toHaveLength(2);
    expect(
      requests.find(
        (r) => r.method === "POST" && r.path === "/v0/rooms/room-am/side-chats",
      )?.body,
    ).toEqual({
      initial_prompt: "Check build error",
      ephemeral: true,
      reasoning_effort_override: "low",
    });

    // Promote Quick Ask into Another Me Side Chat -> clears override and opens main window.
    const promoted = (await fake.handlers.get(QUICK_NOTE_IPC.askPromote)!(
      event,
      "sc-ask-1",
    )) as { ok: boolean };
    expect(promoted).toEqual({ ok: true });
    expect(
      requests.find(
        (r) =>
          r.method === "PATCH" &&
          r.path === "/v0/rooms/room-am/side-chats/sc-ask-1",
      )?.body,
    ).toEqual({ promote: true });
    expect(openedRooms).toEqual(["sc-ask-1"]);

    // Reopen and dispatch a task -> regular visible Side Chat with NO effort override.
    module.show("dispatch");
    const win2 = fake.windows.at(-1)!;
    const event2 = {
      sender: win2.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    };
    const dispatched = (await fake.handlers.get(QUICK_NOTE_IPC.dispatch)!(
      event2,
      "Refactor CI script",
    )) as { ok: true; sideChatId: string };
    expect(dispatched.ok).toBe(true);
    expect(dispatched.sideChatId).toBe("sc-task-1");
    const dispatchReq = requests
      .filter(
        (r) => r.method === "POST" && r.path === "/v0/rooms/room-am/side-chats",
      )
      .at(-1);
    expect(dispatchReq?.body).toEqual({
      initial_prompt: "Refactor CI script",
    });

    await host.stop("quit");
  });

  it("scopes Another Me room cache by (serverUrl, tenantId) across server.changed and direct scope switches", async () => {
    const SERVER_A = "https://server-a.example.test";
    const SERVER_B = "https://server-b.example.test";
    const requests: { origin: string; method: string; path: string }[] = [];
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push({ origin: url.origin, method, path: url.pathname });
      if (
        url.origin === SERVER_A &&
        url.pathname === "/v0/tenants/tenant-a/another-me"
      ) {
        return json({ agent_actor_id: "actor-a", room_id: "room_tenant_a" });
      }
      if (
        url.origin === SERVER_B &&
        url.pathname === "/v0/tenants/tenant-b/another-me"
      ) {
        return json({ agent_actor_id: "actor-b", room_id: "room_tenant_b" });
      }
      if (
        url.origin === SERVER_B &&
        url.pathname === "/v0/tenants/tenant-c/another-me"
      ) {
        return json({ agent_actor_id: "actor-c", room_id: "room_tenant_c" });
      }
      if (
        url.pathname.endsWith("/agents") ||
        url.pathname.endsWith("/local-computers")
      ) {
        return json({ items: [] });
      }
      if (method === "GET" && url.pathname.endsWith("/side-chats")) {
        return json({ items: [] });
      }
      if (method === "POST" && url.pathname.endsWith("/side-chats")) {
        return json(
          {
            id: `sc-${url.pathname.split("/")[3]}`,
            title: "Quick Ask",
            run_state: "running",
            updated_at: "2026-12-14T10:00:00Z",
          },
          201,
        );
      }
      if (method === "PATCH" && url.pathname.includes("/side-chats/")) {
        return json({ id: "sc-room_tenant_b", title: "Quick Ask" });
      }
      if (
        url.pathname.endsWith("/messages") ||
        url.pathname.endsWith("/run-statuses")
      ) {
        return json({ items: [] });
      }
      return new Response("not found", { status: 404 });
    });

    const config = new ConfigStore(path.join(tempDirectory(), "config.json"), {
      serverUrl: SERVER_A,
      tenantId: "tenant-a",
      computerId: "computer-1",
    });
    const bus = new EventBus();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new QuickNoteModule({
      preload: "/preload/quick-note.cjs",
      sessionCookie: vi.fn(async () => COOKIE),
      openInMainWindow: vi.fn(),
      fetcher,
    });
    const host = new ModuleHost([stubModule("Config"), language, module], {
      config,
      log: silentLog,
      bus,
    });
    await host.start();
    module.show("ask");
    const win = fake.windows.at(-1)!;
    const event = {
      sender: win.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    };

    // Prime cache on Server A / Tenant A.
    const askA = (await fake.handlers.get(QUICK_NOTE_IPC.askStart)!(event, {
      prompt: "Hello A",
    })) as { ok: boolean };
    expect(askA.ok).toBe(true);
    expect(requests).toContainEqual({
      origin: SERVER_A,
      method: "POST",
      path: "/v0/rooms/room_tenant_a/side-chats",
    });

    // Switch via server.changed to Server B / Tenant B.
    config.update({ serverUrl: SERVER_B, tenantId: "tenant-b" });
    bus.emit("server.changed", SERVER_B);

    const askB = (await fake.handlers.get(QUICK_NOTE_IPC.askStart)!(event, {
      prompt: "Hello B",
    })) as { ok: boolean };
    expect(askB.ok).toBe(true);
    expect(requests).toContainEqual({
      origin: SERVER_B,
      method: "GET",
      path: "/v0/tenants/tenant-b/another-me",
    });
    expect(requests).toContainEqual({
      origin: SERVER_B,
      method: "POST",
      path: "/v0/rooms/room_tenant_b/side-chats",
    });
    expect(
      requests.some(
        (r) => r.origin === SERVER_B && r.path.includes("room_tenant_a"),
      ),
    ).toBe(false);

    // Promote on Server B also targets room_tenant_b.
    const promoteB = (await fake.handlers.get(QUICK_NOTE_IPC.askPromote)!(
      event,
      "sc-room_tenant_b",
    )) as { ok: boolean };
    expect(promoteB.ok).toBe(true);
    expect(requests).toContainEqual({
      origin: SERVER_B,
      method: "PATCH",
      path: "/v0/rooms/room_tenant_b/side-chats/sc-room_tenant_b",
    });

    // Switch tenant directly WITHOUT emitting server.changed: scoped cache still misses.
    module.show("dispatch");
    const win2 = fake.windows.at(-1)!;
    const event2 = {
      sender: win2.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    };
    config.update({ serverUrl: SERVER_B, tenantId: "tenant-c" });
    const dispatchC = (await fake.handlers.get(QUICK_NOTE_IPC.dispatch)!(
      event2,
      "Run task on tenant C",
    )) as { ok: boolean };
    expect(dispatchC.ok).toBe(true);
    expect(requests).toContainEqual({
      origin: SERVER_B,
      method: "GET",
      path: "/v0/tenants/tenant-c/another-me",
    });
    expect(requests).toContainEqual({
      origin: SERVER_B,
      method: "POST",
      path: "/v0/rooms/room_tenant_c/side-chats",
    });
    expect(
      requests.some(
        (r) =>
          r.origin === SERVER_B &&
          r.method === "POST" &&
          r.path === "/v0/rooms/room_tenant_b/side-chats" &&
          requests.indexOf(r) >
            requests.findIndex(
              (x) => x.path === "/v0/tenants/tenant-c/another-me",
            ),
      ),
    ).toBe(false);

    // stop() clears cached roomId so restarting the module re-resolves /another-me.
    const resolveCountBeforeStop = requests.filter(
      (r) => r.path === "/v0/tenants/tenant-c/another-me",
    ).length;
    await host.stop("quit");
    const restartedHost = new ModuleHost(
      [stubModule("Config"), language, module],
      { config, log: silentLog, bus },
    );
    await restartedHost.start();
    module.show("dispatch");
    const win3 = fake.windows.at(-1)!;
    const event3 = {
      sender: win3.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    };
    const dispatchAfterRestart = (await fake.handlers.get(
      QUICK_NOTE_IPC.dispatch,
    )!(event3, "After restart")) as { ok: boolean };
    expect(dispatchAfterRestart.ok).toBe(true);
    expect(
      requests.filter((r) => r.path === "/v0/tenants/tenant-c/another-me")
        .length,
    ).toBe(resolveCountBeforeStop + 1);
    await restartedHost.stop("quit");
  });

  it("ignores late in-flight /another-me resolution and stops polling across server.changed", async () => {
    vi.useFakeTimers();
    const SERVER_A = "https://server-a.example.test";
    const SERVER_B = "https://server-b.example.test";
    const requests: string[] = [];
    let releaseServerAAnotherMe!: (res: Response) => void;
    const serverAAnotherMeDeferred = new Promise<Response>((resolve) => {
      releaseServerAAnotherMe = resolve;
    });
    let deferServerA = false;
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url.origin}${url.pathname}`);
      if (
        url.origin === SERVER_A &&
        url.pathname === "/v0/tenants/tenant-a/another-me"
      ) {
        if (deferServerA) return serverAAnotherMeDeferred;
        return json({ agent_actor_id: "actor-a", room_id: "room_a" });
      }
      if (
        url.origin === SERVER_B &&
        url.pathname === "/v0/tenants/tenant-b/another-me"
      ) {
        return json({ agent_actor_id: "actor-b", room_id: "room_b" });
      }
      if (
        url.pathname.endsWith("/agents") ||
        url.pathname.endsWith("/local-computers")
      ) {
        return json({ items: [] });
      }
      if (method === "GET" && url.pathname.endsWith("/side-chats")) {
        return json({ items: [] });
      }
      if (method === "POST" && url.pathname.endsWith("/side-chats")) {
        return json(
          {
            id: url.origin === SERVER_A ? "sc-a" : "sc-b",
            title: "Ask",
            run_state: "running",
            updated_at: "2026-12-14T10:00:00Z",
          },
          201,
        );
      }
      if (url.pathname.endsWith("/messages")) {
        return json({ items: [] });
      }
      if (url.pathname.endsWith("/run-statuses")) {
        return json({ items: [{ status: "active", replied: false }] });
      }
      return new Response("not found", { status: 404 });
    });

    const config = new ConfigStore(path.join(tempDirectory(), "config.json"), {
      serverUrl: SERVER_A,
      tenantId: "tenant-a",
      computerId: "computer-1",
    });
    const bus = new EventBus();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new QuickNoteModule({
      preload: "/preload/quick-note.cjs",
      sessionCookie: vi.fn(async () => COOKIE),
      fetcher,
    });
    const host = new ModuleHost([stubModule("Config"), language, module], {
      config,
      log: silentLog,
      bus,
    });
    await host.start();
    module.show("ask");
    const win = fake.windows.at(-1)!;
    const event = {
      sender: win.webContents,
      senderFrame: { url: QUICK_NOTE_URL },
    };

    // Start polling on Server A, then emit server.changed -> polling stops immediately.
    const startedA = (await fake.handlers.get(QUICK_NOTE_IPC.askStart)!(event, {
      prompt: "Watch me",
    })) as { ok: boolean };
    expect(startedA.ok).toBe(true);
    const reqCountBeforeSwitch = requests.length;
    config.update({ serverUrl: SERVER_B, tenantId: "tenant-b" });
    bus.emit("server.changed", SERVER_B);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(requests.length).toBe(reqCountBeforeSwitch);
    expect(win.webContents.send).not.toHaveBeenCalledWith(
      QUICK_NOTE_IPC.askSnapshot,
      expect.anything(),
    );

    // Switch back to Server A with a deferred /another-me, then switch to Server B before it resolves.
    config.update({ serverUrl: SERVER_A, tenantId: "tenant-a" });
    bus.emit("server.changed", SERVER_A);
    deferServerA = true;
    const staleAskPromise = fake.handlers.get(QUICK_NOTE_IPC.askStart)!(event, {
      prompt: "In-flight on A",
    }) as Promise<{ ok: boolean }>;
    await vi.waitFor(() =>
      expect(requests).toContain(
        `GET ${SERVER_A}/v0/tenants/tenant-a/another-me`,
      ),
    );

    // Switch to Server B and prime room_b while Server A's /another-me is still in-flight.
    config.update({ serverUrl: SERVER_B, tenantId: "tenant-b" });
    bus.emit("server.changed", SERVER_B);
    const freshDispatchB = (await fake.handlers.get(QUICK_NOTE_IPC.dispatch)!(
      event,
      "Fresh on B",
    )) as { ok: boolean };
    expect(freshDispatchB.ok).toBe(true);

    // Late resolution from Server A must abort without posting to room_a or clobbering Server B's cache.
    releaseServerAAnotherMe(
      json({ agent_actor_id: "actor-a", room_id: "room_a" }),
    );
    expect((await staleAskPromise).ok).toBe(false);
    expect(
      requests.filter(
        (r) => r === `POST ${SERVER_A}/v0/rooms/room_a/side-chats`,
      ),
    ).toHaveLength(1);

    const secondDispatchB = (await fake.handlers.get(QUICK_NOTE_IPC.dispatch)!(
      event,
      "Still on B",
    )) as { ok: boolean };
    expect(secondDispatchB.ok).toBe(true);
    expect(
      requests.filter(
        (r) => r === `POST ${SERVER_B}/v0/rooms/room_b/side-chats`,
      ),
    ).toHaveLength(2);
    expect(
      requests.some((r) => r.startsWith(`POST ${SERVER_B}/v0/rooms/room_a`)),
    ).toBe(false);
    await host.stop("quit");
  });

  it("guards stop(), setModuleSuspended(true), auto-close timer, and close/cancel when BrowserWindow is already destroyed", async () => {
    vi.useFakeTimers();
    const markDestroyed = (win: InstanceType<typeof fake.FakeWindow>) => {
      win.isDestroyed.mockReturnValue(true);
      const destroyedError = () => {
        throw new TypeError("Object has been destroyed");
      };
      win.destroy.mockImplementation(destroyedError);
      win.close.mockImplementation(destroyedError);
      win.hide.mockImplementation(destroyedError);
      win.show.mockImplementation(destroyedError);
      win.focus.mockImplementation(destroyedError);
      win.setTitle.mockImplementation(destroyedError);
      win.setBackgroundColor.mockImplementation(destroyedError);
    };

    // 1) stop() with externally destroyed window does not throw.
    const f1 = await fixture();
    markDestroyed(f1.window);
    await expect(f1.host.stop("quit")).resolves.toBeUndefined();
    expect(f1.window.destroy).not.toHaveBeenCalled();

    // 2) setModuleSuspended(true) with externally destroyed window does not throw.
    const f2 = await fixture();
    markDestroyed(f2.window);
    expect(() => f2.module.setModuleSuspended(true)).not.toThrow();
    expect(f2.window.destroy).not.toHaveBeenCalled();
    expect(f2.module.isWindowAlive()).toBe(false);
    await f2.host.stop("quit");

    // 3) #armCloseTimer() callback firing after external window destruction does not throw.
    respond([pageResponse("Earlier"), pageResponse("")]);
    const f3 = await fixture();
    expect(await f3.invoke("Auto-close safety")).toEqual({ ok: true });
    markDestroyed(f3.window);
    expect(() => vi.advanceTimersByTime(AUTO_CLOSE_MS)).not.toThrow();
    expect(f3.window.close).not.toHaveBeenCalled();
    await f3.host.stop("quit");

    // 4) cancel IPC listener and direct #close() path (via mid-flight askPromote) do not throw when destroyed.
    const f4 = await fixture();
    const destroyedContents = f4.window.webContents;
    markDestroyed(f4.window);
    expect(() =>
      fake.listeners.get(QUICK_NOTE_IPC.cancel)!({
        sender: destroyedContents,
        senderFrame: { url: QUICK_NOTE_URL },
      }),
    ).not.toThrow();
    expect(f4.window.close).not.toHaveBeenCalled();
    await f4.host.stop("quit");

    let releasePromote!: (res: Response) => void;
    const promoteDeferred = new Promise<Response>((resolve) => {
      releasePromote = resolve;
    });
    const promoteFetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === `/v0/tenants/${TENANT}/another-me`) {
        return new Response(
          JSON.stringify({ agent_actor_id: "actor-am", room_id: "room-am" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (init?.method === "PATCH") {
        return promoteDeferred;
      }
      return new Response("not found", { status: 404 });
    });
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module5 = new QuickNoteModule({
      preload: "/preload/quick-note.cjs",
      sessionCookie: vi.fn(async () => COOKIE),
      openInMainWindow: vi.fn(),
      fetcher: promoteFetcher,
    });
    const host5 = testHost(
      [stubModule("Config"), language, module5],
      { serverUrl: SERVER, tenantId: TENANT, computerId: "computer-1" },
      new EventBus(),
    );
    await host5.start();
    module5.show("ask");
    const win5 = fake.windows.at(-1)!;
    const promotePromise = fake.handlers.get(QUICK_NOTE_IPC.askPromote)!(
      { sender: win5.webContents, senderFrame: { url: QUICK_NOTE_URL } },
      "sc-promote-1",
    ) as Promise<{ ok: boolean }>;
    await vi.waitFor(() => expect(promoteFetcher).toHaveBeenCalledTimes(2));
    markDestroyed(win5);
    releasePromote(
      new Response(JSON.stringify({ id: "sc-promote-1", title: "Done" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(promotePromise).resolves.toEqual({ ok: true });
    expect(win5.close).not.toHaveBeenCalled();
    await host5.stop("quit");
  });

  it("Round 3 P1-4: savePocketNote aborts before PUT when beforeWrite rejects after GET", async () => {
    let putCount = 0;
    let blocked = false;
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (
        (!init?.method || init.method === "GET") &&
        url.pathname === `/v0/tenants/${TENANT}/me/pocket-notes`
      ) {
        // Flip privacy rule while GET is completing
        blocked = true;
        return new Response(
          JSON.stringify({ today: "2026-12-21", items: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (init?.method === "PUT") {
        putCount += 1;
        return new Response(
          JSON.stringify({ date: "2026-12-21", updated_at: "u1" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const mod = new QuickNoteModule({
      preload: "/preload/quick-note.cjs",
      sessionCookie: vi.fn(async () => COOKIE),
      openInMainWindow: vi.fn(),
      fetcher,
    });
    const host = testHost(
      [stubModule("Config"), language, mod],
      { serverUrl: SERVER, tenantId: TENANT, computerId: "computer-1" },
      new EventBus(),
    );
    await host.start();

    const res = await mod.savePocketNote("Secret capture body", {
      beforeWrite: () =>
        blocked
          ? { allow: false, message: "Blocked by privacy" }
          : { allow: true },
    });
    expect(res).toEqual({ ok: false, message: "Blocked by privacy" });
    expect(putCount).toBe(0);

    await host.stop("quit");
  });
});
