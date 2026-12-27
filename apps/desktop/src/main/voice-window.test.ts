import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import {
  VOICE_ISLAND_EXPANDED_MIN,
  VOICE_ISLAND_MIN,
  acceptVoiceWindow,
  adoptVoiceWindow,
  clampVoiceWindowBounds,
  reboundVoiceWindowBounds,
  showVoiceWindowInactive,
  voiceIslandBounds,
  voiceIslandInset,
  voiceIslandMinSize,
  voiceIslandSupported,
  voiceWindowLevel,
  voiceWindowOptions,
  voiceWindowPosition,
  type VoiceWindowArea,
} from "./voice-window.js";

// Electron stand-ins: only what the module touches.
function fakes() {
  const childContents: EventEmitter & {
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    opener: unknown;
  } = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    isDestroyed: vi.fn(() => false),
    close: vi.fn(),
    opener: undefined,
  });
  const child = Object.assign(new EventEmitter(), {
    webContents: childContents,
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    setMenuBarVisibility: vi.fn(),
    setTitle: vi.fn(),
    isDestroyed: vi.fn(() => false),
    close: vi.fn(() => child.emit("closed")),
    destroy: vi.fn(() => {
      child.isDestroyed.mockReturnValue(true);
      child.emit("closed");
    }),
  });
  const mainFrame = {};
  const opener = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: vi.fn(() => false),
    setBackgroundThrottling: vi.fn(),
  });
  return { child, childContents, opener };
}

const adopt = (
  { child, opener }: ReturnType<typeof fakes>,
  platform: NodeJS.Platform = "linux",
) => adoptVoiceWindow(child as never, opener as never, platform);

describe("adoptVoiceWindow", () => {
  it("floats the window over other apps and keeps the page running", () => {
    const f = fakes();
    adopt(f);
    expect(f.child.setAlwaysOnTop).toHaveBeenCalledWith(true, "pop-up-menu");
    expect(f.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    expect(f.child.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
  });

  it.each([
    ["darwin", "floating"],
    // Up to "status", Electron puts a Windows window behind the taskbar each
    // time it is activated.
    ["win32", "pop-up-menu"],
    ["linux", "pop-up-menu"],
  ] as const)(
    "floats at a level above ordinary windows on %s",
    (platform, level) => {
      expect(voiceWindowLevel(platform)).toBe(level);
      const f = fakes();
      adopt(f, platform);
      expect(f.child.setAlwaysOnTop).toHaveBeenCalledWith(true, level);
    },
  );

  it("goes back on top when the main window returns or a screen changes, until it closes", () => {
    const f = fakes();
    const main = new EventEmitter();
    const screen = new EventEmitter();
    adoptVoiceWindow(f.child as never, f.opener as never, "win32", [
      [main, ["show", "restore", "focus"]],
      [screen, ["display-removed"]],
    ]);
    f.child.setAlwaysOnTop.mockClear();
    main.emit("focus");
    main.emit("restore");
    screen.emit("display-removed");
    f.child.emit("show");
    expect(f.child.setAlwaysOnTop).toHaveBeenCalledTimes(4);
    // Restacking only: never off and on again, which drops other apps'
    // always-on-top windows on Windows (electron#31536).
    expect(
      f.child.setAlwaysOnTop.mock.calls.every(
        ([flag, level]) => flag === true && level === "pop-up-menu",
      ),
    ).toBe(true);

    f.child.emit("closed");
    f.child.setAlwaysOnTop.mockClear();
    main.emit("focus");
    screen.emit("display-removed");
    expect(f.child.setAlwaysOnTop).not.toHaveBeenCalled();
    expect(main.listenerCount("focus")).toBe(0);
    expect(screen.listenerCount("display-removed")).toBe(0);
  });

  it("is a movable window apart from the main window, in the taskbar only where it must be", () => {
    for (const platform of ["darwin", "win32", "linux"] as const) {
      const options = voiceWindowOptions(platform);
      expect(options).toMatchObject({ movable: true, minimizable: false });
      // No parent and no modal: it neither minimizes with the main window nor
      // sits under it.
      expect(options).not.toHaveProperty("parent");
      expect(options).not.toHaveProperty("modal");
      expect(options.skipTaskbar).toBe(platform === "win32");
    }
  });

  it("follows the person across Spaces on macOS", () => {
    const f = fakes();
    adopt(f, "darwin");
    expect(f.child.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  });

  it("lets the page throttle again once the window closes", () => {
    const f = fakes();
    adopt(f);
    f.child.emit("closed");
    expect(f.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    expect(f.opener.listenerCount("did-start-navigation")).toBe(0);
  });

  it("does not re-enable throttling on close when the opener already disables it", () => {
    const f = fakes();
    Object.assign(f.opener, { getBackgroundThrottling: () => false });
    adopt(f);
    expect(f.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    f.child.emit("closed");
    expect(f.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    expect(f.opener.setBackgroundThrottling).not.toHaveBeenCalledWith(true);
  });

  it("keeps the page running when one window replaces another", () => {
    const first = fakes();
    adopt(first);
    const second = fakes();
    adoptVoiceWindow(second.child as never, first.opener as never, "linux");
    // The old window's close can land after the new one was adopted.
    first.child.emit("closed");
    expect(first.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(
      false,
    );
    second.child.emit("closed");
    expect(first.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
  });

  it("destroys the window without calling close when the page navigates to another document or crashes", () => {
    const navigated = fakes();
    const main = new EventEmitter();
    const screen = new EventEmitter();
    adoptVoiceWindow(
      navigated.child as never,
      navigated.opener as never,
      "linux",
      [
        [main, ["show", "restore", "focus"]],
        [screen, ["display-removed"]],
      ],
    );
    navigated.opener.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: true,
    });
    navigated.opener.emit("did-start-navigation", {
      isMainFrame: false,
      isSameDocument: false,
    });
    expect(navigated.child.destroy).not.toHaveBeenCalled();
    expect(navigated.child.close).not.toHaveBeenCalled();

    navigated.opener.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
    });
    expect(navigated.child.destroy).toHaveBeenCalledOnce();
    expect(navigated.child.close).not.toHaveBeenCalled();
    expect(navigated.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(
      true,
    );
    expect(navigated.opener.listenerCount("did-start-navigation")).toBe(0);
    expect(navigated.opener.listenerCount("render-process-gone")).toBe(0);
    expect(main.listenerCount("focus")).toBe(0);
    expect(screen.listenerCount("display-removed")).toBe(0);

    const crashed = fakes();
    const crashedMain = new EventEmitter();
    adoptVoiceWindow(crashed.child as never, crashed.opener as never, "linux", [
      [crashedMain, ["focus"]],
    ]);
    crashed.opener.emit("render-process-gone");
    expect(crashed.child.destroy).toHaveBeenCalledOnce();
    expect(crashed.child.close).not.toHaveBeenCalled();
    expect(crashed.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(
      true,
    );
    expect(crashed.opener.listenerCount("did-start-navigation")).toBe(0);
    expect(crashed.opener.listenerCount("render-process-gone")).toBe(0);
    expect(crashedMain.listenerCount("focus")).toBe(0);
  });

  it("returns a teardown function that destroys an open window and is safe after it is gone", () => {
    const open = fakes();
    const teardown = adopt(open);
    teardown();
    expect(open.child.destroy).toHaveBeenCalledOnce();
    expect(open.child.close).not.toHaveBeenCalled();
    expect(open.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(true);

    const gone = fakes();
    const closeGone = adopt(gone);
    gone.child.isDestroyed.mockReturnValue(true);
    closeGone();
    expect(gone.child.destroy).not.toHaveBeenCalled();
    expect(gone.child.close).not.toHaveBeenCalled();
  });

  it("keeps the window on its empty page", () => {
    const f = fakes();
    adopt(f);
    const handler = f.childContents.setWindowOpenHandler.mock.calls[0]![0] as (
      details: unknown,
    ) => unknown;
    expect(handler({})).toEqual({ action: "deny" });
    const event = { preventDefault: vi.fn() };
    f.childContents.emit("will-navigate", event);
    f.child.emit("page-title-updated", event, "about:blank");
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    expect(f.child.setTitle).not.toHaveBeenCalled();
  });

  it("takes the title the page gives it in the interface language", () => {
    const f = fakes();
    adopt(f);
    const event = { preventDefault: vi.fn() };
    // "Meeting" in Chinese.
    f.child.emit("page-title-updated", event, "\u4f1a\u8bae");
    expect(f.child.setTitle).toHaveBeenCalledWith("\u4f1a\u8bae");
    f.child.emit("page-title-updated", event, "  ");
    expect(f.child.setTitle).toHaveBeenCalledOnce();
  });

  it("intercepts WM/user close on Linux to destroy the window and notify opener once", () => {
    const wmClosed = fakes();
    const onUserClose = vi.fn();
    adoptVoiceWindow(
      wmClosed.child as never,
      wmClosed.opener as never,
      "linux",
      [],
      onUserClose,
    );
    const closeEvent = { preventDefault: vi.fn() };
    wmClosed.child.emit("close", closeEvent);

    expect(closeEvent.preventDefault).toHaveBeenCalledOnce();
    expect(wmClosed.child.destroy).toHaveBeenCalledOnce();
    expect(onUserClose).toHaveBeenCalledOnce();
    expect(wmClosed.childContents.close).not.toHaveBeenCalled();
    expect(wmClosed.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(
      true,
    );
  });

  it.each(["darwin", "win32"] as const)(
    "keeps default close and pagehide flow on %s while still notifying onUserClose on closed",
    (platform) => {
      const f = fakes();
      const onUserClose = vi.fn();
      adoptVoiceWindow(
        f.child as never,
        f.opener as never,
        platform,
        [],
        onUserClose,
      );
      expect(f.child.listenerCount("close")).toBe(0);

      const closeEvent = { preventDefault: vi.fn() };
      f.child.emit("close", closeEvent);
      expect(closeEvent.preventDefault).not.toHaveBeenCalled();
      expect(f.child.destroy).not.toHaveBeenCalled();
      expect(onUserClose).not.toHaveBeenCalled();

      f.child.emit("closed");
      expect(onUserClose).toHaveBeenCalledOnce();
      expect(f.childContents.close).not.toHaveBeenCalled();
      expect(f.opener.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    },
  );

  it("notifies onUserClose on direct closed, never on teardown", () => {
    const userClosed = fakes();
    const onUserClose = vi.fn();
    adoptVoiceWindow(
      userClosed.child as never,
      userClosed.opener as never,
      "linux",
      [],
      onUserClose,
    );
    userClosed.child.emit("closed");
    expect(onUserClose).toHaveBeenCalledOnce();
    expect(userClosed.childContents.close).not.toHaveBeenCalled();

    // Direct close after opener is already destroyed does not notify opener.
    const openerGone = fakes();
    const onOpenerGone = vi.fn();
    adoptVoiceWindow(
      openerGone.child as never,
      openerGone.opener as never,
      "linux",
      [],
      onOpenerGone,
    );
    openerGone.opener.isDestroyed.mockReturnValue(true);
    openerGone.childContents.isDestroyed.mockReturnValue(true);
    openerGone.child.emit("closed");
    expect(onOpenerGone).not.toHaveBeenCalled();
    expect(openerGone.childContents.close).not.toHaveBeenCalled();

    // Teardown (explicit close(), navigation, crash, replacement) never notifies.
    for (const trigger of ["teardown", "navigate", "crash"] as const) {
      const f = fakes();
      const onClose = vi.fn();
      const teardown = adoptVoiceWindow(
        f.child as never,
        f.opener as never,
        "linux",
        [],
        onClose,
      );
      if (trigger === "teardown") teardown();
      else if (trigger === "navigate")
        f.opener.emit("did-start-navigation", {
          isMainFrame: true,
          isSameDocument: false,
        });
      else f.opener.emit("render-process-gone");
      expect(onClose).not.toHaveBeenCalled();
      expect(f.childContents.close).not.toHaveBeenCalled();
    }
  });
});

describe("acceptVoiceWindow", () => {
  const accept = (
    f: ReturnType<typeof fakes>,
    previous?: () => void,
    onUserClose?: () => void,
  ) =>
    acceptVoiceWindow(
      f.child as never,
      f.opener as never,
      previous,
      "linux",
      [],
      onUserClose,
    );

  it("adopts a window the page's main frame opened and forwards onUserClose on direct close", () => {
    const f = fakes();
    f.childContents.opener = f.opener.mainFrame;
    const onUserClose = vi.fn();
    expect(accept(f, undefined, onUserClose)).toBeTypeOf("function");
    expect(f.child.destroy).not.toHaveBeenCalled();
    expect(f.child.setAlwaysOnTop).toHaveBeenCalled();

    f.child.emit("closed");
    expect(onUserClose).toHaveBeenCalledOnce();
  });

  it("destroys a window a frame of the page opened", () => {
    const f = fakes();
    f.childContents.opener = {};
    const previous = vi.fn();
    expect(accept(f, previous)).toBeUndefined();
    expect(f.child.destroy).toHaveBeenCalledOnce();
    expect(f.child.setAlwaysOnTop).not.toHaveBeenCalled();
    // The voice window already open stays.
    expect(previous).not.toHaveBeenCalled();
  });

  it("destroys a window with no known opener", () => {
    const f = fakes();
    f.childContents.opener = null;
    expect(accept(f)).toBeUndefined();
    expect(f.child.destroy).toHaveBeenCalledOnce();
  });

  it("closes the previous window when a second one opens without triggering its onUserClose", () => {
    const first = fakes();
    first.childContents.opener = first.opener.mainFrame;
    const firstClosed = vi.fn();
    const closeFirst = accept(first, undefined, firstClosed);
    expect(closeFirst).toBeTypeOf("function");

    const second = fakes();
    second.childContents.opener = first.opener.mainFrame;
    const secondClosed = vi.fn();
    const closeSecond = acceptVoiceWindow(
      second.child as never,
      first.opener as never,
      closeFirst,
      "linux",
      [],
      secondClosed,
    );
    expect(closeSecond).toBeTypeOf("function");
    expect(first.child.destroy).toHaveBeenCalledOnce();
    expect(firstClosed).not.toHaveBeenCalled();

    second.child.emit("closed");
    expect(secondClosed).toHaveBeenCalledOnce();
  });
});

describe("voiceWindowPosition", () => {
  const workArea = { x: 0, y: 25, width: 1470, height: 931 };

  it("opens at the bottom right of the screen", () => {
    expect(voiceWindowPosition({ width: 320, height: 240 }, workArea)).toEqual({
      x: 1126,
      y: 692,
    });
  });

  it("subtracts a transparent shadow inset from the edge margin so the visible pill stays 24px inside the screen", () => {
    expect(
      voiceWindowPosition({ width: 392, height: 80 }, workArea, 16),
    ).toEqual({
      x: 1470 - 392 - 8,
      y: 25 + 931 - 80 - 8,
    });
  });

  it("keeps a window larger than the screen at its top left", () => {
    expect(
      voiceWindowPosition({ width: 2000, height: 1200 }, workArea),
    ).toEqual({ x: 0, y: 25 });
  });

  it("follows a screen left of the main one", () => {
    expect(
      voiceWindowPosition(
        { width: 320, height: 240 },
        { x: -2560, y: -400, width: 2560, height: 1415 },
      ),
    ).toEqual({ x: -344, y: 751 });
  });
});

describe("voiceWindowOptions island and voiceIslandBounds", () => {
  const workArea = { x: 0, y: 25, width: 1470, height: 931 };

  it("opens the Voice Mode island frameless on macOS and Windows and keeps framed options on Linux", () => {
    expect(voiceIslandSupported("darwin")).toBe(true);
    expect(voiceIslandSupported("win32")).toBe(true);
    expect(voiceIslandSupported("linux")).toBe(false);
    expect(voiceIslandInset("darwin")).toBe(16);
    expect(voiceIslandInset("win32")).toBe(16);
    expect(voiceIslandInset("linux")).toBe(0);

    const macOptions = voiceWindowOptions("darwin", "island");
    expect(macOptions).toMatchObject({
      width: VOICE_ISLAND_MIN.width + 32,
      height: VOICE_ISLAND_MIN.height + 32,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      minWidth: VOICE_ISLAND_MIN.width + 32,
      minHeight: VOICE_ISLAND_MIN.height + 32,
      movable: true,
      minimizable: false,
      skipTaskbar: false,
    });

    const winOptions = voiceWindowOptions("win32", "island");
    expect(winOptions).toMatchObject({
      width: VOICE_ISLAND_MIN.width + 32,
      height: VOICE_ISLAND_MIN.height + 32,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      thickFrame: false,
      roundedCorners: false,
      resizable: false,
      minWidth: VOICE_ISLAND_MIN.width + 32,
      minHeight: VOICE_ISLAND_MIN.height + 32,
      movable: true,
      minimizable: false,
      skipTaskbar: true,
    });

    const legacyMacOptions = voiceWindowOptions("darwin", "island", 0);
    expect(legacyMacOptions).toMatchObject({
      width: VOICE_ISLAND_MIN.width,
      height: VOICE_ISLAND_MIN.height,
      minWidth: VOICE_ISLAND_MIN.width,
      minHeight: VOICE_ISLAND_MIN.height,
      frame: false,
      transparent: true,
    });

    const narrowWorkArea = { x: 0, y: 0, width: 375, height: 150 };
    const narrowOptions = voiceWindowOptions(
      "win32",
      "island",
      16,
      narrowWorkArea,
    );
    expect(narrowOptions).toMatchObject({
      width: 375,
      height: VOICE_ISLAND_MIN.height + 32,
      minWidth: 375,
      minHeight: VOICE_ISLAND_MIN.height + 32,
    });
    expect(voiceIslandMinSize(false, narrowWorkArea, 16)).toEqual({
      width: 375,
      height: 80,
    });
    expect(voiceIslandMinSize(true, narrowWorkArea, 16)).toEqual({
      width: 375,
      height: 150,
    });

    const linuxOptions = voiceWindowOptions("linux", "island");
    expect(linuxOptions).not.toHaveProperty("frame", false);
    expect(linuxOptions).not.toHaveProperty("transparent", true);
    expect(linuxOptions).toMatchObject({
      movable: true,
      minimizable: false,
      skipTaskbar: false,
    });
  });

  it("shifts an expanding bottom-right capsule upward so it stays inside the display work area", () => {
    const collapsed = { x: 1086, y: 884, width: 360, height: 48 };
    expect(
      voiceIslandBounds(
        collapsed,
        { expanded: true, width: 360, height: 480 },
        workArea,
      ),
    ).toEqual({
      x: 1086,
      y: 25 + 931 - 480,
      width: 360,
      height: 480,
    });
  });

  it("enforces collapsed 360px pill width and expanded minimum dimensions", () => {
    const current = { x: 100, y: 100, width: 640, height: 480 };
    expect(
      voiceIslandBounds(
        current,
        { expanded: false, width: 200, height: 20 },
        workArea,
      ),
    ).toEqual({
      x: 100,
      y: 100,
      width: VOICE_ISLAND_MIN.width,
      height: VOICE_ISLAND_MIN.height,
    });
    expect(
      voiceIslandBounds(
        current,
        { expanded: false, width: 640, height: 48 },
        workArea,
      ),
    ).toEqual({
      x: 100,
      y: 100,
      width: VOICE_ISLAND_MIN.width,
      height: VOICE_ISLAND_MIN.height,
    });
    expect(
      voiceIslandBounds(
        current,
        { expanded: true, width: 300, height: 100 },
        workArea,
      ),
    ).toEqual({
      x: 100,
      y: 100,
      width: VOICE_ISLAND_EXPANDED_MIN.width,
      height: VOICE_ISLAND_EXPANDED_MIN.height,
    });
    expect(
      voiceIslandBounds(
        current,
        { expanded: false, width: 640, height: 48 },
        workArea,
        16,
      ),
    ).toEqual({
      x: 100,
      y: 100,
      width: VOICE_ISLAND_MIN.width + 32,
      height: VOICE_ISLAND_MIN.height + 32,
    });
    expect(
      voiceIslandBounds(
        current,
        { expanded: true, width: 300, height: 100 },
        workArea,
        16,
      ),
    ).toEqual({
      x: 100,
      y: 100,
      width: VOICE_ISLAND_EXPANDED_MIN.width + 32,
      height: VOICE_ISLAND_EXPANDED_MIN.height + 32,
    });
  });
});

describe("floating voice window focus protection and multi-display workArea rebound", () => {
  it("creates floating windows hidden on macOS and Windows so reveal uses showInactive without stealing focus", () => {
    expect(voiceWindowOptions("darwin", "recording")).toMatchObject({
      show: false,
    });
    expect(voiceWindowOptions("win32", "recording")).toMatchObject({
      show: false,
    });
    expect(voiceWindowOptions("darwin", "island")).toMatchObject({
      show: false,
    });
    expect(voiceWindowOptions("win32", "island")).toMatchObject({
      show: false,
    });
    expect(voiceWindowOptions("linux", "recording")).not.toHaveProperty("show");
  });

  it.each(["darwin", "win32"] as const)(
    "uses showInactive() and never calls show() or focus() on %s",
    (platform) => {
      let bounds: VoiceWindowArea = {
        x: 2400,
        y: -40,
        width: 320,
        height: 120,
      };
      const child = Object.assign(new EventEmitter(), {
        isDestroyed: vi.fn(() => false),
        getBounds: vi.fn(() => ({ ...bounds })),
        setPosition: vi.fn((x: number, y: number) => {
          bounds = { ...bounds, x, y };
        }),
        setBounds: vi.fn((next: VoiceWindowArea) => {
          bounds = { ...next };
        }),
        setAlwaysOnTop: vi.fn(),
        showInactive: vi.fn(),
        show: vi.fn(),
        focus: vi.fn(),
      });

      const workArea: VoiceWindowArea = {
        x: 0,
        y: 25,
        width: 1440,
        height: 875,
      };
      const revealed = showVoiceWindowInactive(child as never, platform, {
        resolveWorkArea: () => workArea,
      });

      expect(revealed).toBe(true);
      expect(child.showInactive).toHaveBeenCalledOnce();
      expect(child.show).not.toHaveBeenCalled();
      expect(child.focus).not.toHaveBeenCalled();
      expect(child.setAlwaysOnTop).toHaveBeenCalledWith(
        true,
        voiceWindowLevel(platform),
      );
      // Rebounded inside workArea (clear of right edge and macOS menubar y=25).
      expect(bounds).toEqual({
        x: 1440 - 320,
        y: 25,
        width: 320,
        height: 120,
      });
    },
  );

  it("clamps off-screen coordinates across negative multi-monitor layouts and prevents menubar/taskbar overlap", () => {
    const leftMonitor: VoiceWindowArea = {
      x: -2560,
      y: 25,
      width: 2560,
      height: 1375,
    };
    // Too far left and overlapping menubar (y = 0 < 25).
    expect(
      clampVoiceWindowBounds(
        { x: -2900, y: 0, width: 320, height: 120 },
        leftMonitor,
      ),
    ).toEqual({
      x: -2560,
      y: 25,
      width: 320,
      height: 120,
    });

    // Overlapping bottom taskbar (y + height > 25 + 1375 = 1400).
    expect(
      clampVoiceWindowBounds(
        { x: -100, y: 1360, width: 320, height: 120 },
        leftMonitor,
      ),
    ).toEqual({
      x: -320,
      y: 1280,
      width: 320,
      height: 120,
    });

    // Oversized window moved onto a tiny display clamps width and height safely.
    expect(
      clampVoiceWindowBounds(
        { x: 500, y: 500, width: 800, height: 600 },
        { x: 0, y: 40, width: 400, height: 260 },
      ),
    ).toEqual({
      x: 0,
      y: 40,
      width: 400,
      height: 260,
    });
  });

  it("rebounds on display hotplug, resolution change, and post-drag moved events, and cleans up listeners on close", () => {
    const f = fakes();
    const screen = new EventEmitter();
    let currentBounds: VoiceWindowArea = {
      x: 2200,
      y: 400,
      width: 320,
      height: 120,
    };
    let activeWorkArea: VoiceWindowArea = {
      x: 1920,
      y: 0,
      width: 1920,
      height: 1040,
    };

    Object.assign(f.child, {
      getBounds: vi.fn(() => ({ ...currentBounds })),
      setPosition: vi.fn((x: number, y: number) => {
        currentBounds = { ...currentBounds, x, y };
      }),
      setBounds: vi.fn((next: VoiceWindowArea) => {
        currentBounds = { ...next };
      }),
      setMinimumSize: vi.fn(),
      showInactive: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    });

    adoptVoiceWindow(
      f.child as never,
      f.opener as never,
      "darwin",
      [[screen, ["display-removed", "display-metrics-changed"]]],
      undefined,
      {
        resolveWorkArea: () => activeWorkArea,
        reboundOn: [[screen, ["display-removed", "display-metrics-changed"]]],
        revealOnAdopt: true,
      },
    );

    const typedChild = f.child as unknown as {
      showInactive: ReturnType<typeof vi.fn>;
      show: ReturnType<typeof vi.fn>;
      focus: ReturnType<typeof vi.fn>;
      setPosition: ReturnType<typeof vi.fn>;
      setBounds: ReturnType<typeof vi.fn>;
    };

    // Revealed non-activatingly without mutating already-valid bounds.
    expect(typedChild.showInactive).toHaveBeenCalledOnce();
    expect(typedChild.show).not.toHaveBeenCalled();
    expect(typedChild.focus).not.toHaveBeenCalled();
    expect(typedChild.setPosition).not.toHaveBeenCalled();

    // External monitor unplugged -> active display falls back to built-in 1440x875 (y=25 menubar).
    activeWorkArea = { x: 0, y: 25, width: 1440, height: 875 };
    screen.emit("display-removed");
    expect(currentBounds).toEqual({
      x: 1440 - 320,
      y: 400,
      width: 320,
      height: 120,
    });

    // User drags window partially above menubar -> `moved` rebounds cleanly below y=25.
    currentBounds = { x: 500, y: 5, width: 320, height: 120 };
    f.child.emit("moved");
    expect(currentBounds).toEqual({
      x: 500,
      y: 25,
      width: 320,
      height: 120,
    });

    // Resolution shrinks narrower than window -> `display-metrics-changed` clamps size via setBounds.
    activeWorkArea = { x: 0, y: 25, width: 280, height: 100 };
    screen.emit("display-metrics-changed");
    expect(currentBounds).toEqual({
      x: 0,
      y: 25,
      width: 280,
      height: 100,
    });

    // Returns false with zero extra moves when already inside workArea.
    typedChild.setPosition.mockClear();
    typedChild.setBounds.mockClear();
    expect(
      reboundVoiceWindowBounds(f.child as never, () => activeWorkArea),
    ).toBe(false);
    expect(typedChild.setPosition).not.toHaveBeenCalled();
    expect(typedChild.setBounds).not.toHaveBeenCalled();

    // Closing removes every display and child rebound listener.
    f.child.emit("closed");
    expect(screen.listenerCount("display-removed")).toBe(0);
    expect(screen.listenerCount("display-metrics-changed")).toBe(0);
    expect(f.child.listenerCount("moved")).toBe(0);
  });
});
