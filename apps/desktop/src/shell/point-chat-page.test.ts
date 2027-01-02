// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import regionLabels from "../i18n/locales/point-chat-card.json" with { type: "json" };
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import {
  localizePage,
  resolvePageMessages,
  type ResolvedPageMessages,
} from "../i18n/page.js";
import { pointChatMessages } from "./point-chat.messages.js";

const shellFile = (name: string): string =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );

const rawOverlay = shellFile("point-chat-overlay.html");
const rawCard = shellFile("point-chat-card.html");
const messagesRuntime = shellFile("messages.html");

const registeredListeners: {
  target: EventTarget;
  type: string;
  listener: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
}[] = [];

const origDocAdd = document.addEventListener.bind(document);
const origWinAdd = window.addEventListener.bind(window);

function mountShellHtml(rawHtml: string, language: "en" | "zh-CN" = "en") {
  const localized = localizePage(
    rawHtml,
    messagesRuntime,
    pointChatMessages,
    language,
  );
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/u.exec(localized);
  expect(bodyMatch).not.toBeNull();
  const body = bodyMatch![1]!;
  const jsonMatch =
    /<script type="application\/json" id="linger-messages">([\s\S]*?)<\/script>/u.exec(
      body,
    );
  expect(jsonMatch).not.toBeNull();
  const scriptMatches = [...body.matchAll(/<script>([\s\S]*?)<\/script>/gu)];
  expect(scriptMatches.length).toBeGreaterThanOrEqual(1);

  document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/gu, "");
  document.documentElement.lang = language;
  const json = document.createElement("script");
  json.type = "application/json";
  json.id = "linger-messages";
  json.textContent = jsonMatch![1]!;
  document.body.appendChild(json);

  for (const match of scriptMatches) {
    new Function(match[1]!)();
  }
}

beforeEach(() => {
  document.body.innerHTML = "";
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.surface;
  vi.spyOn(document, "addEventListener").mockImplementation(
    (type, listener, options) => {
      registeredListeners.push({ target: document, type, listener, options });
      origDocAdd(type, listener, options);
    },
  );
  vi.spyOn(window, "addEventListener").mockImplementation(
    (type, listener, options) => {
      registeredListeners.push({ target: window, type, listener, options });
      origWinAdd(type, listener, options);
    },
  );
});

afterEach(() => {
  for (const item of registeredListeners.splice(0)) {
    item.target.removeEventListener(item.type, item.listener, item.options);
  }
  delete (window as { lingerPointChatOverlay?: unknown })
    .lingerPointChatOverlay;
  delete (window as { lingerPointChatCard?: unknown }).lingerPointChatCard;
  vi.restoreAllMocks();
});

describe("Point & Chat shell CSP, fonts, and message completeness", () => {
  it("declares the exact frozen CSP and geist font-face on both pages", () => {
    expect(rawOverlay).toContain(
      "default-src 'none'; font-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    );
    expect(rawCard).toContain(
      "default-src 'none'; font-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    );
    expect(rawOverlay).toContain('url("/geist.woff2") format("woff2")');
    expect(rawCard).toContain('url("/geist.woff2") format("woff2")');
  });

  it("uses only declared pointChatMessages keys, has complete zh-CN translations, and never contains bare Linger", () => {
    for (const html of [rawOverlay, rawCard]) {
      const referenced = [
        ...html.matchAll(/\bdata-t(?:-[\w-]+)?="(\w+)"/gu),
        ...html.matchAll(/\b(?:t|tSpans)\(\s*"(\w+)"/gu),
      ].map((match) => match[1]!);
      expect(referenced.length).toBeGreaterThan(0);
      expect(referenced.filter((key) => !(key in pointChatMessages))).toEqual(
        [],
      );
    }

    const zhPointChat = (zhCN as { pointChat?: Record<string, unknown> })
      .pointChat;
    expect(zhPointChat).toBeDefined();
    for (const key of Object.keys(pointChatMessages)) {
      expect(zhPointChat).toHaveProperty(key);
    }

    const zhValues = Object.values(zhPointChat!).flatMap((val) =>
      typeof val === "string"
        ? [val]
        : Object.values(val as Record<string, string>),
    );
    expect(zhValues.filter((text) => /\bLinger\b/u.test(text))).toEqual([]);
  });
});

describe("point-chat-overlay.html pointer snapping, marquee drag, locked stage, and fallback", () => {
  it("tracks hover in global DIP coordinates, adjusts scope via ArrowUp/Down, commits click/drag, and respects locked stage", async () => {
    let stateCb: ((next: unknown) => void) | undefined;
    let langCb: ((payload: ResolvedPageMessages) => void) | undefined;
    const hoverAt = vi.fn(async () => ({
      token: "tok-1",
      bounds: { x: 1120, y: 260, width: 220, height: 48 },
      mode: "element",
      appName: "Calendar",
      label: "Weekly Sync",
      scopeIndex: 0,
      scopeCount: 4,
      isSecure: true,
    }));
    const adjustScope = vi.fn(async ({ delta }: { delta: number }) => ({
      token: "tok-2",
      bounds: { x: 1100, y: 200, width: 420, height: 180 },
      mode: "element",
      appName: "Calendar",
      label: delta > 0 ? "Event Popover" : "Weekly Sync",
      scopeIndex: delta > 0 ? 1 : 0,
      scopeCount: 4,
      isSecure: false,
    }));
    const commitElement = vi.fn();
    const commitRegion = vi.fn();
    const openPermission = vi.fn();
    const cancel = vi.fn();

    Object.defineProperty(window, "lingerPointChatOverlay", {
      configurable: true,
      value: {
        platform: "darwin",
        getState: vi.fn(async () => ({
          stage: "picking",
          theme: "dark",
          accessibilityGranted: false,
          screenRecordingGranted: true,
          displayBounds: { x: 1000, y: 100, width: 1440, height: 900 },
          lockedBounds: null,
        })),
        onState: (cb: (next: unknown) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: (cb: (payload: ResolvedPageMessages) => void) => {
          langCb = cb;
          return () => undefined;
        },
        hoverAt,
        adjustScope,
        commitElement,
        commitRegion,
        openPermission,
        cancel,
      },
    });

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawOverlay, "en");
    await Promise.resolve();
    await Promise.resolve();

    // Non-blocking accessibility fallback banner shows and triggers openPermission.
    const banner = document.getElementById("a11y-banner")!;
    expect(banner.hidden).toBe(false);
    document.getElementById("a11y-open-btn")!.click();
    expect(openPermission).toHaveBeenCalledWith("accessibility");

    // Hover translates local client coords to global DIP coords.
    const stage = document.getElementById("overlay-stage")!;
    stage.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: 150,
        clientY: 180,
        bubbles: true,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(hoverAt).toHaveBeenCalledWith({ x: 1150, y: 280 });
    expect(document.getElementById("context-pill")?.hidden).toBe(false);
    expect(document.getElementById("context-pill-app")?.textContent).toBe(
      "Calendar",
    );
    expect(document.getElementById("context-pill-depth")?.textContent).toBe(
      "1/4",
    );
    expect(document.getElementById("context-pill-secure")?.hidden).toBe(false);

    // ArrowUp expands AX scope and updates depth badge.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(adjustScope).toHaveBeenCalledWith({ token: "tok-1", delta: 1 });
    expect(document.getElementById("context-pill-depth")?.textContent).toBe(
      "2/4",
    );

    // Click commits the snapped element.
    stage.dispatchEvent(
      new MouseEvent("pointerdown", {
        button: 0,
        clientX: 150,
        clientY: 180,
        bubbles: true,
      }),
    );
    stage.dispatchEvent(
      new MouseEvent("pointerup", {
        button: 0,
        clientX: 152,
        clientY: 181,
        bubbles: true,
      }),
    );
    expect(commitElement).toHaveBeenCalledWith({
      token: "tok-2",
      x: 1152,
      y: 281,
      bounds: { x: 1100, y: 200, width: 420, height: 180 },
      mode: "element",
    });

    // Drag > 8px switches to marquee and commits global region bounds.
    stage.dispatchEvent(
      new MouseEvent("pointerdown", {
        button: 0,
        clientX: 100,
        clientY: 120,
        bubbles: true,
      }),
    );
    stage.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: 260,
        clientY: 220,
        bubbles: true,
      }),
    );
    expect(document.getElementById("marquee-box")?.hidden).toBe(false);
    expect(document.getElementById("marquee-size-badge")?.textContent).toBe(
      "160 × 100",
    );
    stage.dispatchEvent(
      new MouseEvent("pointerup", {
        button: 0,
        clientX: 260,
        clientY: 220,
        bubbles: true,
      }),
    );
    expect(commitRegion).toHaveBeenCalledWith({
      bounds: { x: 1100, y: 220, width: 160, height: 100 },
    });

    // Bare-desktop click when no target is hovered MUST NOT commit a 1x1 rect,
    // and tiny < 8x8 marquee drag MUST NOT commit a region.
    stateCb?.({ stage: "picking", hover: null });
    commitElement.mockClear();
    commitRegion.mockClear();
    stage.dispatchEvent(
      new MouseEvent("pointerdown", {
        button: 0,
        clientX: 40,
        clientY: 40,
        bubbles: true,
      }),
    );
    stage.dispatchEvent(
      new MouseEvent("pointerup", {
        button: 0,
        clientX: 40,
        clientY: 40,
        bubbles: true,
      }),
    );
    expect(commitElement).not.toHaveBeenCalled();

    // Secondary-display ArrowUp still adjusts scope when Display 1 has no local
    // intersecting hover but received Display 2's active hover token via state.
    adjustScope.mockClear();
    stateCb?.({
      stage: "picking",
      hover: {
        token: "tok-disp2",
        bounds: { x: 2600, y: 200, width: 200, height: 48 },
        mode: "element",
        appName: "VS Code",
        label: "Editor",
        scopeDepth: 0,
        maxScopeDepth: 2,
        isSecure: false,
      },
    });
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(adjustScope).toHaveBeenCalledWith({ token: "tok-disp2", delta: 1 });

    // Locked stage hides cursor pill, banner, and context pill while preserving locked highlight.
    stateCb?.({
      stage: "locked",
      lockedBounds: { x: 1100, y: 220, width: 160, height: 100 },
    });
    expect(document.getElementById("a11y-banner")?.hidden).toBe(true);
    expect(document.getElementById("cursor-pill")?.hidden).toBe(true);
    expect(document.getElementById("context-pill")?.hidden).toBe(true);
    expect(document.getElementById("highlight-box")?.hidden).toBe(false);
    expect(document.getElementById("highlight-box")?.dataset.locked).toBe(
      "true",
    );

    // Live language update updates text cleanly without throwing.
    langCb?.(resolvePageMessages(pointChatMessages, "zh-CN"));
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.getElementById("a11y-open-btn")?.textContent).toBe(
      zhCN.pointChat.overlayOpenSettings,
    );

    // Escape calls cancel.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("shows subtle Window mode badge for window_fallback/ambiguous hovers and recovers on commitElement window_changed", async () => {
    let stateCb: ((next: unknown) => void) | undefined;
    const hoverAt = vi.fn(async () => ({
      token: "tok-fallback",
      bounds: { x: 80, y: 90, width: 800, height: 600 },
      mode: "window",
      matchQuality: "window_fallback",
      appName: "Orca",
      label: "Workspace",
      scopeDepth: 0,
      maxScopeDepth: 0,
      isSecure: false,
    }));
    const commitElement = vi.fn(async () => ({
      ok: false,
      error: "Target window moved or closed. Please point again.",
    }));

    Object.defineProperty(window, "lingerPointChatOverlay", {
      configurable: true,
      value: {
        platform: "darwin",
        getState: vi.fn(async () => ({
          stage: "picking",
          theme: "light",
          accessibilityGranted: true,
          screenRecordingGranted: true,
          displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
          lockedBounds: null,
        })),
        onState: (cb: (next: unknown) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        hoverAt,
        adjustScope: vi.fn(),
        commitElement,
        commitRegion: vi.fn(),
        openPermission: vi.fn(),
        cancel: vi.fn(),
      },
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawOverlay, "en");
    await Promise.resolve();
    await Promise.resolve();

    // Window fallback shows subtle Window mode badge.
    stateCb?.({
      stage: "picking",
      hover: {
        token: "tok-ambig",
        bounds: { x: 80, y: 90, width: 800, height: 600 },
        mode: "element",
        matchQuality: "ambiguous",
        appName: "Orca",
        label: "Workspace",
        scopeDepth: 0,
        maxScopeDepth: 0,
        isSecure: false,
      },
    });
    expect(document.getElementById("context-pill-mode")?.hidden).toBe(false);
    expect(document.getElementById("context-pill-mode")?.textContent).toBe(
      "Window",
    );
    expect(document.getElementById("highlight-box")?.dataset.mode).toBe(
      "window",
    );

    // Exact element hover hides the Window badge.
    stateCb?.({
      stage: "picking",
      hover: {
        token: "tok-exact",
        bounds: { x: 120, y: 140, width: 120, height: 32 },
        mode: "element",
        matchQuality: "exact",
        appName: "Orca",
        label: "Send",
        scopeDepth: 1,
        maxScopeDepth: 3,
        isSecure: false,
      },
    });
    expect(document.getElementById("context-pill-mode")?.hidden).toBe(true);
    expect(document.getElementById("highlight-box")?.dataset.mode).toBe(
      "element",
    );

    // Clicking when commitElement returns ok: false clears stale highlight cleanly.
    const stage = document.getElementById("overlay-stage")!;
    stage.dispatchEvent(
      new MouseEvent("pointerdown", {
        button: 0,
        clientX: 150,
        clientY: 155,
        bubbles: true,
      }),
    );
    stage.dispatchEvent(
      new MouseEvent("pointerup", {
        button: 0,
        clientX: 150,
        clientY: 155,
        bubbles: true,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(commitElement).toHaveBeenCalledTimes(1);
    expect(hoverAt).toHaveBeenCalled();
  });

  it("#1132: resets marquee drag and restores hover on pointercancel, window blur, and Escape, and truncates long appName in .context-pill", async () => {
    // Verify CSS truncation guards on .context-pill and .context-pill-app.
    const pillBlock = /\.context-pill\s*\{[^}]*\}/u.exec(rawOverlay)?.[0] ?? "";
    const pillAppBlock =
      /\.context-pill-app\s*\{[^}]*\}/u.exec(rawOverlay)?.[0] ?? "";
    expect(pillBlock).toContain("overflow: hidden;");
    expect(pillAppBlock).toContain("overflow: hidden;");
    expect(pillAppBlock).toContain("text-overflow: ellipsis;");
    expect(pillAppBlock).toContain("max-width:");
    expect(pillAppBlock).toContain("min-width: 0;");

    const hoverAt = vi.fn(async () => ({
      token: "tok-hover",
      bounds: { x: 120, y: 120, width: 220, height: 48 },
      mode: "element",
      appName:
        "ExtremelyLongApplicationNameThatUsedToOverflowTheContextPillByHundredsOfPixels",
      label: "Primary Input Field",
      scopeIndex: 0,
      scopeCount: 3,
      isSecure: true,
    }));
    const commitRegion = vi.fn();
    const cancel = vi.fn();

    Object.defineProperty(window, "lingerPointChatOverlay", {
      configurable: true,
      value: {
        platform: "darwin",
        getState: vi.fn(async () => ({
          stage: "picking",
          theme: "dark",
          accessibilityGranted: true,
          screenRecordingGranted: true,
          displayBounds: { x: 0, y: 0, width: 1280, height: 800 },
          lockedBounds: null,
        })),
        onState: () => () => undefined,
        onLanguageChanged: () => () => undefined,
        hoverAt,
        adjustScope: vi.fn(),
        commitElement: vi.fn(),
        commitRegion,
        openPermission: vi.fn(),
        cancel,
      },
    });

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawOverlay, "zh-CN");
    await Promise.resolve();
    await Promise.resolve();

    const stage = document.getElementById("overlay-stage")!;
    const marquee = document.getElementById("marquee-box")!;
    const releasePointerCapture = vi.fn();
    Object.defineProperty(stage, "setPointerCapture", {
      configurable: true,
      value: vi.fn(),
    });
    Object.defineProperty(stage, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    });

    // 1. Start a marquee drag, then interrupt via pointercancel.
    stage.dispatchEvent(
      new MouseEvent("pointerdown", {
        button: 0,
        clientX: 100,
        clientY: 120,
        bubbles: true,
      }),
    );
    stage.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: 280,
        clientY: 260,
        bubbles: true,
      }),
    );
    expect(marquee.hidden).toBe(false);

    const callsBeforeCancel = hoverAt.mock.calls.length;
    stage.dispatchEvent(new Event("pointercancel", { bubbles: true }));
    expect(marquee.hidden).toBe(true);

    // Subsequent pointermove must NOT redraw marquee and MUST resume hoverAt.
    stage.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: 340,
        clientY: 300,
        bubbles: true,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(marquee.hidden).toBe(true);
    expect(hoverAt.mock.calls.length).toBeGreaterThan(callsBeforeCancel);
    expect(commitRegion).not.toHaveBeenCalled();

    // 2. Start another marquee drag, then interrupt via window blur.
    stage.dispatchEvent(
      new MouseEvent("pointerdown", {
        button: 0,
        clientX: 140,
        clientY: 140,
        bubbles: true,
      }),
    );
    stage.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: 300,
        clientY: 280,
        bubbles: true,
      }),
    );
    expect(marquee.hidden).toBe(false);

    const callsBeforeBlur = hoverAt.mock.calls.length;
    window.dispatchEvent(new Event("blur"));
    expect(marquee.hidden).toBe(true);

    stage.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: 360,
        clientY: 310,
        bubbles: true,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(marquee.hidden).toBe(true);
    expect(hoverAt.mock.calls.length).toBeGreaterThan(callsBeforeBlur);

    // 3. Start another marquee drag, then press Escape -> clears marquee & calls cancel.
    stage.dispatchEvent(
      new MouseEvent("pointerdown", {
        button: 0,
        clientX: 200,
        clientY: 200,
        bubbles: true,
      }),
    );
    stage.dispatchEvent(
      new MouseEvent("pointermove", {
        clientX: 360,
        clientY: 340,
        bubbles: true,
      }),
    );
    expect(marquee.hidden).toBe(false);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(marquee.hidden).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("point-chat-card.html composer, chat stage, privacy badges, safe Markdown, and WAV voice input", () => {
  it("keeps compact region actions clickable and clears both image sources on discard", () => {
    let update!: (state: object) => void;
    let localize!: (payload: object) => void;
    const recaptureRegion = vi.fn();
    const discardRecapture = vi.fn();
    const repoint = vi.fn();
    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        regionLabels,
        recaptureRegion,
        discardRecapture,
        repoint,
        onState: (cb: typeof update) => {
          update = cb;
        },
        onLanguageChanged: (cb: typeof localize) => {
          localize = cb;
        },
      },
    });
    mountShellHtml(rawCard);
    // The shell harness mounts the body only. Apply the actual compact rules.
    const style = document.createElement("style");
    style.textContent = rawCard.match(/<style>([\s\S]*?)<\/style>/u)![1]!;
    document.body.appendChild(style);
    const button =
      document.querySelector<HTMLButtonElement>("#region-recapture")!;
    const discard =
      document.querySelector<HTMLButtonElement>("#region-discard")!;
    const pair = document.getElementById("region-pair")!;
    const notice = document.getElementById("region-notice")!;
    const beforeDataUrl = "data:image/png;base64,QQ==";
    const screenshotDataUrl = "data:image/png;base64,Qg==";
    update({
      stage: "composer",
      compactMode: true,
      pendingTurnCapture: true,
      capture: { captureId: "cap", mode: "region", screenshotDataUrl },
      regionPreview: { busy: false },
    });
    localize({
      ...resolvePageMessages(pointChatMessages, "en"),
      language: "unknown",
    });
    expect(
      button.closest('main[data-stage="composer"][data-compact="true"]'),
    ).toBeTruthy();
    expect(
      getComputedStyle(document.querySelector(".context-strip .toggle-pill")!)
        .display,
    ).toBe("none");
    expect(button.closest("[hidden]")).toBeNull();
    expect(getComputedStyle(button).display).not.toBe("none");
    expect(button.textContent).toBe(regionLabels.en.recapture);
    expect(discard.hidden).toBe(true);
    button.click();
    expect(recaptureRegion).toHaveBeenCalledOnce();
    update({ regionPreview: { busy: true } });
    button.click();
    expect(recaptureRegion).toHaveBeenCalledOnce();
    update({ regionPreview: { busy: false, beforeDataUrl } });
    expect(pair.hidden).toBe(false);
    expect([...pair.querySelectorAll("img")].map((img) => img.src)).toEqual([
      beforeDataUrl,
      screenshotDataUrl,
    ]);
    expect(pair.textContent).toContain(regionLabels.en.before);
    expect(pair.textContent).toContain(regionLabels.en.pending);
    expect(discard.closest("[hidden]")).toBeNull();
    expect(getComputedStyle(discard).display).not.toBe("none");
    discard.click();
    expect(discardRecapture).toHaveBeenCalledOnce();
    update({ regionPreview: { busy: false, error: "permissionDenied" } });
    expect(pair.hidden).toBe(true);
    expect(pair.querySelector("img[src]")).toBeNull();
    expect(notice.textContent).toBe(regionLabels.en.permissionDenied);
    update({
      stage: "chat",
      regionPreview: { busy: false, error: "displayChanged" },
    });
    expect(notice.textContent).toBe(regionLabels.en.displayChanged);
    expect(button.textContent).toBe(regionLabels.en.reselect);
    button.click();
    expect(repoint).toHaveBeenCalledOnce();
    update({ regionPreview: null });
    expect(button.closest("[hidden]")).toBeTruthy();
  });

  it("deduplicates rapid recapture/discard double-clicks and cross-clicks before busy arrives and recovers cleanly", async () => {
    let update!: (state: object) => void;
    const deferred = () => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const recaptureQueue: ReturnType<typeof deferred>[] = [];
    const discardQueue: ReturnType<typeof deferred>[] = [];
    const repointQueue: ReturnType<typeof deferred>[] = [];
    const recaptureRegion = vi.fn(() => {
      const next = deferred();
      recaptureQueue.push(next);
      return next.promise;
    });
    const discardRecapture = vi.fn(() => {
      const next = deferred();
      discardQueue.push(next);
      return next.promise;
    });
    const repoint = vi.fn(() => {
      const next = deferred();
      repointQueue.push(next);
      return next.promise;
    });
    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        regionLabels,
        recaptureRegion,
        discardRecapture,
        repoint,
        onState: (cb: typeof update) => {
          update = cb;
        },
        onLanguageChanged: () => () => undefined,
      },
    });
    mountShellHtml(rawCard);

    const previewSection = document.getElementById("region-preview")!;
    const recaptureBtn =
      document.querySelector<HTMLButtonElement>("#region-recapture")!;
    const discardBtn =
      document.querySelector<HTMLButtonElement>("#region-discard")!;
    const guardBanner = document.getElementById("guard-banner")!;
    const beforeDataUrl = "data:image/png;base64,QQ==";
    const screenshotDataUrl = "data:image/png;base64,Qg==";
    const readyState = {
      stage: "composer",
      connected: true,
      signedIn: true,
      pendingTurnCapture: true,
      capture: { captureId: "cap-1", mode: "region", screenshotDataUrl },
      regionPreview: { busy: false, beforeDataUrl },
    };
    update(readyState);

    // Rapid double-click and cross-click on #region-recapture before main pushes busy: true.
    recaptureBtn.click();
    recaptureBtn.click();
    discardBtn.click();
    expect(recaptureRegion).toHaveBeenCalledTimes(1);
    expect(discardRecapture).not.toHaveBeenCalled();
    expect(recaptureBtn.disabled).toBe(true);
    expect(discardBtn.disabled).toBe(true);
    expect(previewSection.getAttribute("aria-busy")).toBe("true");

    // Unrelated streaming update with busy: false while IPC is still in flight must not unlock early.
    update({ messages: [], regionPreview: { busy: false, beforeDataUrl } });
    recaptureBtn.click();
    expect(recaptureRegion).toHaveBeenCalledTimes(1);
    expect(recaptureBtn.disabled).toBe(true);

    // Resolving without ever receiving busy: true unlocks cleanly.
    recaptureQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(recaptureBtn.disabled).toBe(false);
    expect(discardBtn.disabled).toBe(false);
    expect(previewSection.getAttribute("aria-busy")).toBe("false");

    // Rapid double-click and cross-click on #region-discard before busy arrives.
    discardBtn.click();
    discardBtn.click();
    recaptureBtn.click();
    expect(discardRecapture).toHaveBeenCalledTimes(1);
    expect(recaptureRegion).toHaveBeenCalledTimes(1);
    expect(discardBtn.disabled).toBe(true);
    expect(recaptureBtn.disabled).toBe(true);

    // Rejection surfaces the error banner and unlocks cleanly.
    discardQueue.shift()!.reject(new Error("ipc_failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(discardBtn.disabled).toBe(false);
    expect(recaptureBtn.disabled).toBe(false);
    expect(guardBanner.hidden).toBe(false);

    // Synchronous throw releases the lock immediately.
    recaptureRegion.mockImplementationOnce(() => {
      throw new Error("sync_ipc_throw");
    });
    recaptureBtn.click();
    expect(recaptureRegion).toHaveBeenCalledTimes(2);
    expect(recaptureBtn.disabled).toBe(false);
    expect(discardBtn.disabled).toBe(false);

    // Busy true -> false cycle unlocks even before an orphaned promise settles,
    // and the stale promise settling later cannot clear a subsequent lock.
    recaptureBtn.click();
    expect(recaptureRegion).toHaveBeenCalledTimes(3);
    const stalePending = recaptureQueue.shift()!;
    update({ regionPreview: { busy: true, beforeDataUrl } });
    update({ regionPreview: { busy: false, beforeDataUrl } });
    expect(recaptureBtn.disabled).toBe(false);

    discardBtn.click();
    expect(discardRecapture).toHaveBeenCalledTimes(2);
    expect(discardBtn.disabled).toBe(true);
    stalePending.reject(new Error("stale_failure"));
    await Promise.resolve();
    await Promise.resolve();
    expect(discardBtn.disabled).toBe(true);

    // Card reset / hide / reopen clears the lock cleanly.
    update({ stage: "idle", regionPreview: null });
    update({
      ...readyState,
      capture: { captureId: "cap-2", mode: "region", screenshotDataUrl },
      regionPreview: { busy: false, error: "displayChanged" },
    });
    expect(recaptureBtn.disabled).toBe(false);
    recaptureBtn.click();
    recaptureBtn.click();
    expect(repoint).toHaveBeenCalledTimes(1);
    expect(recaptureBtn.disabled).toBe(true);

    // pagehide itself releases the lock without changing captureId or pushing state.
    window.dispatchEvent(new Event("pagehide"));
    expect(recaptureBtn.disabled).toBe(false);
    expect(
      document.querySelector<HTMLButtonElement>("#btn-repoint")!.disabled,
    ).toBe(false);
    recaptureBtn.click();
    expect(repoint).toHaveBeenCalledTimes(2);
    discardQueue.shift()?.resolve();
    repointQueue.shift()?.resolve();
    repointQueue.shift()?.resolve();
  });

  it("refreshes quick-action submit buttons across region lock lifecycle, guards busy-first session handoff, and shares repoint lock across controls", async () => {
    let update!: (state: object) => void;
    const deferred = () => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const recaptureQueue: ReturnType<typeof deferred>[] = [];
    const discardQueue: ReturnType<typeof deferred>[] = [];
    const repointQueue: ReturnType<typeof deferred>[] = [];
    const recaptureRegion = vi.fn(() => {
      const next = deferred();
      recaptureQueue.push(next);
      return next.promise;
    });
    const discardRecapture = vi.fn(() => {
      const next = deferred();
      discardQueue.push(next);
      return next.promise;
    });
    const repoint = vi.fn(() => {
      const next = deferred();
      repointQueue.push(next);
      return next.promise;
    });
    const submit = vi.fn(async () => ({ ok: true as const }));

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        regionLabels,
        recaptureRegion,
        discardRecapture,
        repoint,
        submit,
        onState: (cb: typeof update) => {
          update = cb;
        },
        onLanguageChanged: () => () => undefined,
      },
    });
    mountShellHtml(rawCard);

    const recaptureBtn =
      document.querySelector<HTMLButtonElement>("#region-recapture")!;
    const discardBtn =
      document.querySelector<HTMLButtonElement>("#region-discard")!;
    const repointBtn =
      document.querySelector<HTMLButtonElement>("#btn-repoint")!;
    const sendBtn = document.querySelector<HTMLButtonElement>("#btn-send")!;
    const promptInput =
      document.querySelector<HTMLTextAreaElement>("#prompt-input")!;
    const guardBanner = document.getElementById("guard-banner")!;
    const beforeDataUrl = "data:image/png;base64,QQ==";
    const screenshotDataUrl = "data:image/png;base64,Qg==";
    const quickActionIds = ["explain", "summarize", "translate", "fix"];
    const getSubmitQuickActions = () =>
      quickActionIds.map(
        (id) =>
          document.querySelector<HTMLButtonElement>(
            `.quick-chip[data-action-id="${id}"]`,
          )!,
      );
    const readyComposerState = {
      stage: "composer",
      connected: true,
      signedIn: true,
      pendingTurnCapture: true,
      includeScreenshot: true,
      agents: [
        {
          actorId: "agent-vision",
          displayName: "Another Me",
          isAnotherMe: true,
          modelLabel: "Vision",
          isLocal: true,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-vision",
      capture: {
        captureId: "cap-qa-1",
        mode: "region",
        screenshotDataUrl,
        text: "Sample capture",
      },
      regionPreview: { busy: false, beforeDataUrl },
      quickActions: [
        ...quickActionIds.map((id) => ({
          id,
          kind: "prompt",
          label: "",
          icon: "sparkles",
          enabled: true,
          builtIn: true,
          submitMode: "send",
        })),
        {
          id: "fill_custom",
          kind: "prompt",
          label: "Insert note",
          icon: "sparkles",
          enabled: true,
          prompt: "Check this",
          submitMode: "fill",
        },
      ],
    };

    update(readyComposerState);
    promptInput.value = "Draft question";
    promptInput.dispatchEvent(new Event("input", { bubbles: true }));

    // Before lock: all 4 quick-action submit buttons and Send are enabled.
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(
      document.querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill_custom"]',
      )!.disabled,
    ).toBe(false);
    expect(sendBtn.disabled).toBe(false);

    // Recapture lock: immediately disables quick-action submit buttons while keeping fill enabled.
    recaptureBtn.click();
    expect(recaptureRegion).toHaveBeenCalledTimes(1);
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      document.querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill_custom"]',
      )!.disabled,
    ).toBe(false);
    expect(sendBtn.disabled).toBe(true);

    // Same-session busy: false state push while IPC is still unsettled keeps quick actions disabled.
    update({
      regionPreview: { busy: false, error: "permissionDenied", beforeDataUrl },
    });
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      true,
      true,
      true,
      true,
    ]);

    // Settling the recapture promise re-enables all 4 quick-action submit buttons without another state push.
    recaptureQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(recaptureBtn.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(false);
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);

    getSubmitQuickActions()[0]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(submit).toHaveBeenCalledTimes(1);

    // Repeat the same mid-flight busy: false verification starting from #region-discard.
    update(readyComposerState);
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    discardBtn.click();
    expect(discardRecapture).toHaveBeenCalledTimes(1);
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    update({ regionPreview: { busy: false, beforeDataUrl } });
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    discardQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    getSubmitQuickActions()[1]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(submit).toHaveBeenCalledTimes(2);

    // Synchronous throw during recapture releases lock and keeps quick actions enabled.
    update(readyComposerState);
    recaptureRegion.mockImplementationOnce(() => {
      throw new Error("sync_recapture_throw");
    });
    recaptureBtn.click();
    expect(recaptureBtn.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(false);
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);

    // Session handoff whose first frame already has busy: true must supersede prior-session rejection.
    update(readyComposerState);
    recaptureBtn.click();
    const priorSessionPending = recaptureQueue.shift()!;
    update({
      ...readyComposerState,
      capture: {
        captureId: "cap-qa-2",
        mode: "region",
        screenshotDataUrl,
        text: "Next session",
      },
      regionPreview: { busy: true, beforeDataUrl },
    });
    priorSessionPending.reject(new Error("stale_session_failure"));
    await Promise.resolve();
    await Promise.resolve();
    expect(guardBanner.hidden).toBe(true);
    expect(recaptureBtn.disabled).toBe(true);
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    update({ regionPreview: { busy: false, beforeDataUrl } });
    expect(recaptureBtn.disabled).toBe(false);
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);

    // Shared repoint lock across #region-recapture (displayChanged), #btn-repoint, and Cmd/Ctrl+Shift+P.
    const chatDisplayChanged = {
      ...readyComposerState,
      stage: "chat",
      sideChatId: "sc-repoint-1",
      regionPreview: { busy: false, error: "displayChanged" },
    };
    update(chatDisplayChanged);

    // #region-recapture then #btn-repoint -> strictly 1 repoint call.
    recaptureBtn.click();
    repointBtn.click();
    expect(repoint).toHaveBeenCalledTimes(1);
    expect(recaptureBtn.disabled).toBe(true);
    expect(repointBtn.disabled).toBe(true);
    repointQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(recaptureBtn.disabled).toBe(false);
    expect(repointBtn.disabled).toBe(false);

    // Reverse order: #btn-repoint then #region-recapture -> strictly 1 repoint call.
    repointBtn.click();
    recaptureBtn.click();
    expect(repoint).toHaveBeenCalledTimes(2);
    expect(recaptureBtn.disabled).toBe(true);
    expect(repointBtn.disabled).toBe(true);
    repointQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(repointBtn.disabled).toBe(false);

    // Shortcut race: #region-recapture then Cmd+Shift+P -> strictly 1 repoint call.
    recaptureBtn.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(repoint).toHaveBeenCalledTimes(3);
    repointQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Shortcut race: #btn-repoint then Ctrl+Shift+P and overflow menu repoint -> strictly 1 repoint call.
    repointBtn.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    document.getElementById("btn-more")!.click();
    const moreRepointItem = document.querySelector<HTMLButtonElement>(
      '#more-popover [role="menuitem"]',
    )!;
    expect(moreRepointItem.disabled).toBe(true);
    moreRepointItem.click();
    expect(repoint).toHaveBeenCalledTimes(4);
    repointQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(
      document.querySelector<HTMLButtonElement>(
        '#more-popover [role="menuitem"]',
      )!.disabled,
    ).toBe(false);
    document.getElementById("btn-more")!.click();

    // Standalone repoint with regionPreview: null -> double-click + shortcut fire strictly 1 call and recover on resolve/reject.
    update({
      ...chatDisplayChanged,
      capture: {
        captureId: "cap-standalone",
        mode: "element",
        text: "Button",
      },
      regionPreview: null,
    });
    expect(repointBtn.disabled).toBe(false);
    repointBtn.click();
    repointBtn.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(repoint).toHaveBeenCalledTimes(5);
    expect(repointBtn.disabled).toBe(true);

    // Same-session update with regionPreview: null must not prematurely unlock standalone repoint.
    update({ messages: [], regionPreview: null });
    repointBtn.click();
    expect(repoint).toHaveBeenCalledTimes(5);
    expect(repointBtn.disabled).toBe(true);

    repointQueue.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(repointBtn.disabled).toBe(false);

    // Standalone repoint rejection also unlocks cleanly and shows error banner.
    repointBtn.click();
    expect(repoint).toHaveBeenCalledTimes(6);
    expect(repointBtn.disabled).toBe(true);
    repointQueue.shift()!.reject(new Error("repoint_failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(repointBtn.disabled).toBe(false);
    expect(guardBanner.hidden).toBe(false);
  });

  it("synchronously disables region, repoint, send, quick-action submit, and overflow repoint controls while submit is pending", async () => {
    let update!: (state: object) => void;
    const submitQueue: {
      resolve: (value: { ok: boolean; error?: string }) => void;
    }[] = [];
    const submit = vi.fn(
      () =>
        new Promise<{ ok: boolean; error?: string }>((resolve) => {
          submitQueue.push({ resolve });
        }),
    );
    const recaptureRegion = vi.fn();
    const discardRecapture = vi.fn();
    const repoint = vi.fn();

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        regionLabels,
        recaptureRegion,
        discardRecapture,
        repoint,
        submit,
        onState: (cb: typeof update) => {
          update = cb;
        },
        onLanguageChanged: () => () => undefined,
      },
    });
    mountShellHtml(rawCard);

    const previewSection = document.getElementById("region-preview")!;
    const recaptureBtn =
      document.querySelector<HTMLButtonElement>("#region-recapture")!;
    const discardBtn =
      document.querySelector<HTMLButtonElement>("#region-discard")!;
    const repointBtn =
      document.querySelector<HTMLButtonElement>("#btn-repoint")!;
    const sendBtn = document.querySelector<HTMLButtonElement>("#btn-send")!;
    const promptInput =
      document.querySelector<HTMLTextAreaElement>("#prompt-input")!;
    const beforeDataUrl = "data:image/png;base64,QQ==";
    const screenshotDataUrl = "data:image/png;base64,Qg==";
    const submitActionIds = ["explain", "summarize", "translate", "fix"];
    const getSubmitQuickActions = () =>
      submitActionIds.map(
        (id) =>
          document.querySelector<HTMLButtonElement>(
            `.quick-chip[data-action-id="${id}"]`,
          )!,
      );
    const baseState = {
      stage: "composer",
      connected: true,
      signedIn: true,
      pendingTurnCapture: true,
      includeScreenshot: true,
      agents: [
        {
          actorId: "agent-vision",
          displayName: "Another Me",
          isAnotherMe: true,
          modelLabel: "Vision",
          isLocal: true,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-vision",
      capture: {
        captureId: "cap-sub-1",
        mode: "region",
        screenshotDataUrl,
        text: "Selected region text",
      },
      regionPreview: { busy: false, beforeDataUrl },
      quickActions: [
        ...submitActionIds.map((id) => ({
          id,
          kind: "prompt",
          label: "",
          icon: "sparkles",
          enabled: true,
          builtIn: true,
          submitMode: "send",
        })),
        {
          id: "fill_custom",
          kind: "prompt",
          label: "Insert note",
          icon: "sparkles",
          enabled: true,
          prompt: "Check this",
          submitMode: "fill",
        },
        {
          id: "copy_capture",
          kind: "local_copy",
          label: "",
          icon: "copy",
          enabled: true,
          builtIn: true,
        },
        {
          id: "save_note",
          kind: "local_note",
          label: "",
          icon: "note",
          enabled: true,
          builtIn: true,
        },
      ],
    };

    // Composer stage with active region preview: clicking Send immediately disables
    // region, repoint, send, quick-action submit, and overflow repoint before any state push.
    update(baseState);
    promptInput.value = "Check layout";
    promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    sendBtn.click();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(repointBtn.disabled).toBe(true);
    expect(recaptureBtn.disabled).toBe(true);
    expect(discardBtn.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);
    expect(previewSection.getAttribute("aria-busy")).toBe("true");
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    // Fill, local copy, and save-note still follow their own rules.
    expect(
      document.querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill_custom"]',
      )!.disabled,
    ).toBe(false);
    expect(
      document.querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="copy_capture"]',
      )!.disabled,
    ).toBe(false);
    expect(
      document.querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="save_note"]',
      )!.disabled,
    ).toBe(false);
    document.getElementById("btn-composer-more")!.click();
    const composerMoreRepoint = document.querySelector<HTMLButtonElement>(
      '#more-popover [role="menuitem"]',
    )!;
    expect(composerMoreRepoint.disabled).toBe(true);
    composerMoreRepoint.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(repoint).not.toHaveBeenCalled();

    // Settling restores every disabled control cleanly.
    submitQueue.shift()!.resolve({ ok: false, error: "Temporary failure" });
    await Promise.resolve();
    await Promise.resolve();
    expect(repointBtn.disabled).toBe(false);
    expect(recaptureBtn.disabled).toBe(false);
    expect(discardBtn.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(false);
    expect(previewSection.getAttribute("aria-busy")).toBe("false");
    expect(getSubmitQuickActions().map((b) => b.disabled)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(
      document.querySelector<HTMLButtonElement>(
        '#more-popover [role="menuitem"]',
      )!.disabled,
    ).toBe(false);
    document.getElementById("btn-composer-more")!.click();

    // Chat stage with active region preview: clicking Send disables controls immediately.
    update({
      ...baseState,
      stage: "chat",
      sideChatId: "sc-sub-1",
    });
    promptInput.value = "Follow-up with preview";
    promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    sendBtn.click();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(repointBtn.disabled).toBe(true);
    expect(recaptureBtn.disabled).toBe(true);
    expect(discardBtn.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);
    document.getElementById("btn-more")!.click();
    expect(
      document.querySelector<HTMLButtonElement>(
        '#more-popover [role="menuitem"]',
      )!.disabled,
    ).toBe(true);
    repointBtn.click();
    recaptureBtn.click();
    discardBtn.click();
    expect(repoint).not.toHaveBeenCalled();
    expect(recaptureRegion).not.toHaveBeenCalled();
    expect(discardRecapture).not.toHaveBeenCalled();

    submitQueue.shift()!.resolve({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(repointBtn.disabled).toBe(false);
    expect(recaptureBtn.disabled).toBe(false);
    expect(discardBtn.disabled).toBe(false);
    expect(
      document.querySelector<HTMLButtonElement>(
        '#more-popover [role="menuitem"]',
      )!.disabled,
    ).toBe(false);
    document.getElementById("btn-more")!.click();

    // Chat stage with regionPreview: null: clicking Send disables #btn-repoint and overflow repoint immediately.
    update({
      ...baseState,
      stage: "chat",
      sideChatId: "sc-sub-2",
      capture: {
        captureId: "cap-sub-2",
        mode: "element",
        text: "Button",
      },
      regionPreview: null,
    });
    promptInput.value = "Follow-up without preview";
    promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    sendBtn.click();
    expect(submit).toHaveBeenCalledTimes(3);
    expect(repointBtn.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);
    document.getElementById("btn-more")!.click();
    expect(
      document.querySelector<HTMLButtonElement>(
        '#more-popover [role="menuitem"]',
      )!.disabled,
    ).toBe(true);
    repointBtn.click();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(repoint).not.toHaveBeenCalled();

    submitQueue.shift()!.resolve({ ok: false, error: "Retry" });
    await Promise.resolve();
    await Promise.resolve();
    expect(repointBtn.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(false);
    expect(
      document.querySelector<HTMLButtonElement>(
        '#more-popover [role="menuitem"]',
      )!.disabled,
    ).toBe(false);
  });

  it("handles Stage 1 composer guards, Stage 2 safe Markdown + privacy badges, and 16kHz PCM16 WAV voice capture", async () => {
    let stateCb: ((next: unknown) => void) | undefined;
    const selectAgent = vi.fn();
    const toggleOption = vi.fn();
    const submit = vi.fn(async () => ({ ok: true }));
    const cancelRun = vi.fn();
    const repoint = vi.fn();
    const openInMain = vi.fn(
      async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true }),
    );
    const signIn = vi.fn();
    const openPermission = vi.fn();
    const armDictation = vi.fn(async () => true);
    const openExternalUrl = vi.fn(async () => true);
    const transcribeWav = vi.fn(
      async (_req: { audioWavBase64: string; language?: string }) => ({
        ok: true,
        text: "Check the error trace",
      }),
    );
    const resize = vi.fn();
    const close = vi.fn();

    const baseState = {
      stage: "composer",
      theme: "dark",
      platform: "darwin",
      surface: "vibrant",
      shadowInset: 0,
      connected: true,
      signedIn: true,
      airgapEnabled: true,
      accessibilityGranted: true,
      screenRecordingGranted: true,
      screenRecordingRelaunchRequired: false,
      voiceAvailable: true,
      capture: {
        captureId: "cap-1",
        mode: "element",
        bounds: { x: 100, y: 100, width: 200, height: 60 },
        appName: "VS Code",
        windowTitle: "index.ts — LingerX",
        role: "AXTextArea",
        label: "Editor",
        text: "const x = 1;",
        surrounding: "function main() {}",
        isSecure: false,
        redactedFieldCount: 1,
        secretPatternsRedacted: 2,
        screenshotDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      },
      includeScreenshot: true,
      includeSurrounding: true,
      agents: [
        {
          actorId: "agent-cloud",
          displayName: "Cloud Pro",
          isAnotherMe: true,
          modelLabel: "claude-opus-4-6",
          isLocal: false,
          supportsVision: true,
          blockedByAirgap: true,
        },
        {
          actorId: "agent-local",
          displayName: "Local Qwen",
          isAnotherMe: false,
          modelLabel: "qwen3-8b",
          isLocal: true,
          supportsVision: false,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-cloud",
      sideChatId: null,
      messages: [],
      activeRun: null,
      error: null,
    };

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        platform: "darwin",
        surface: "vibrant",
        shadowInset: 0,
        getState: vi.fn(async () => baseState),
        onState: (cb: (next: unknown) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        selectAgent,
        toggleOption,
        submit,
        cancelRun,
        repoint,
        openInMain,
        signIn,
        openPermission,
        armDictation,
        openExternalUrl,
        transcribeWav,
        resize,
        close,
      },
    });

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawCard, "en");
    await Promise.resolve();
    await Promise.resolve();

    // Air-Gap blocked banner offers 1-click switch to Local Qwen.
    const banner = document.getElementById("guard-banner")!;
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain("Air-Gap");
    const switchBtn = banner.querySelector("button")!;
    expect(switchBtn.textContent).toContain("Local Qwen");
    switchBtn.click();
    expect(selectAgent).toHaveBeenCalledWith("agent-local");

    // Switch to text-only local agent -> screenshot pill auto-locks off.
    stateCb?.({
      ...baseState,
      selectedAgentActorId: "agent-local",
    });
    const shotToggle = document.getElementById(
      "btn-toggle-screenshot",
    ) as HTMLButtonElement;
    expect(shotToggle.disabled).toBe(true);
    expect(shotToggle.getAttribute("aria-pressed")).toBe("false");

    // Context Inspector expands and shows redaction notice.
    document.getElementById("context-chip-btn")!.click();
    const inspector = document.getElementById("context-inspector")!;
    expect(inspector.hidden).toBe(false);
    expect(inspector.textContent).toContain("secret patterns redacted");

    // Voice capture records mock PCM frames and sends valid 16kHz RIFF WAV base64.
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: stopTrack }],
        })),
      },
    });
    let capturedHandler: ((ev: unknown) => void) | undefined;
    class FakeAudioContext {
      sampleRate = 48000;
      destination = {};
      createMediaStreamSource() {
        return { connect: vi.fn(), disconnect: vi.fn() };
      }
      createScriptProcessor() {
        const proc = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn: (ev: unknown) => void) {
            capturedHandler = fn;
          },
        };
        return proc;
      }
      close = vi.fn();
    }
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      value: FakeAudioContext,
    });

    const micBtn = document.getElementById("btn-mic") as HTMLButtonElement;
    micBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(armDictation).toHaveBeenCalledOnce();
    expect(micBtn.dataset.recording).toBe("true");
    capturedHandler?.({
      inputBuffer: {
        getChannelData: () => new Float32Array([0.1, -0.2, 0.3, -0.4, 0.2, 0]),
      },
    });
    micBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(stopTrack).toHaveBeenCalled();
    expect(transcribeWav).toHaveBeenCalledOnce();
    const wavCall = transcribeWav.mock.calls[0]![0];
    const decoded = atob(wavCall.audioWavBase64);
    expect(decoded.slice(0, 4)).toBe("RIFF");
    expect(decoded.slice(8, 12)).toBe("WAVE");
    expect(decoded.slice(36, 40)).toBe("data");
    const input = document.getElementById(
      "prompt-input",
    ) as HTMLTextAreaElement;
    expect(input.value).toBe("Check the error trace");

    // IME composing Enter MUST NOT submit.
    input.focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(submit).not.toHaveBeenCalled();

    // Plain Enter submits cleanly.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await Promise.resolve();
    expect(submit).toHaveBeenCalledWith({ prompt: "Check the error trace" });

    // Stage 2 chat renders safe Markdown (no injected <img> or javascript: link),
    // code block copy button, table, Air-Gap Local privacy badge, and Stop run button.
    stateCb?.({
      ...baseState,
      stage: "chat",
      selectedAgentActorId: "agent-local",
      sideChatId: "sc-1",
      activeRun: {
        runId: "run-1",
        status: "running",
        activityKind: "reading",
        activityLabel: "Reading context…",
      },
      messages: [
        {
          id: "m1",
          role: "human",
          body: "Check the error trace",
          createdAt: "2026-12-14T00:00:00Z",
          captureSummary: baseState.capture,
        },
        {
          id: "m2",
          role: "agent",
          body: [
            "### Diagnosis",
            "",
            "| Field | Value |",
            "| --- | --- |",
            "| Status | **OK** |",
            "",
            "Avoid `<img src=x onerror=alert(1)>` and [bad](javascript:alert(1)) or [docs](https://example.com).",
            "",
            "```ts",
            "const ok = true;",
            "```",
          ].join("\n"),
          createdAt: "2026-12-14T00:00:01Z",
        },
      ],
    });

    expect(document.getElementById("chat-privacy-badge")?.textContent).toBe(
      "Air-Gapped · 0 B outbound",
    );
    const stream = document.getElementById("chat-stream")!;
    expect(stream.querySelectorAll("img")).toHaveLength(0);
    expect(stream.querySelectorAll("table")).toHaveLength(1);
    expect(stream.querySelectorAll(".code-copy-btn")).toHaveLength(1);
    const links = [...stream.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe("https://example.com/");
    links[0]!.click();
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/");

    // P2-2: Polling identical messages MUST NOT rebuild #chat-stream DOM nodes.
    const firstMsgEl = stream.firstElementChild;
    stateCb?.({
      ...baseState,
      stage: "chat",
      selectedAgentActorId: "agent-local",
      sideChatId: "sc-1",
      activeRun: {
        runId: "run-1",
        status: "running",
        activityKind: "reading",
        activityLabel: "Reading context…",
      },
      messages: [
        {
          id: "m1",
          role: "human",
          body: "Check the error trace",
          createdAt: "2026-12-14T00:00:00Z",
          captureSummary: baseState.capture,
        },
        {
          id: "m2",
          role: "agent",
          body: [
            "### Diagnosis",
            "",
            "| Field | Value |",
            "| --- | --- |",
            "| Status | **OK** |",
            "",
            "Avoid `<img src=x onerror=alert(1)>` and [bad](javascript:alert(1)) or [docs](https://example.com).",
            "",
            "```ts",
            "const ok = true;",
            "```",
          ].join("\n"),
          createdAt: "2026-12-14T00:00:01Z",
        },
      ],
    });
    expect(stream.firstElementChild).toBe(firstMsgEl);

    // P2-2: Agent popover mouseenter updates data-selected without rebuilding DOM nodes.
    document.getElementById("btn-chat-agent")!.click();
    const popover = document.getElementById("agent-popover")!;
    const popItems = [...popover.querySelectorAll(".popover-item")];
    expect(popItems).toHaveLength(2);
    popItems[0]!.dispatchEvent(new MouseEvent("mouseenter"));
    expect(popover.querySelector(".popover-item")).toBe(popItems[0]);
    expect((popItems[0] as HTMLElement).dataset.selected).toBe("true");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );

    // P1-7 & P0-3: Air-Gap with empty agents list fails closed (cannot submit) & shows Air-Gap blocked badge.
    stateCb?.({
      ...baseState,
      stage: "chat",
      airgapEnabled: true,
      agents: [],
      selectedAgentActorId: null,
    });
    expect(document.getElementById("chat-privacy-badge")?.textContent).toBe(
      "Air-Gap blocked",
    );
    input.value = "Try empty agents";
    input.dispatchEvent(new Event("input"));
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);

    // Restore active run to verify Escape stops run before closing.
    stateCb?.({
      ...baseState,
      stage: "chat",
      selectedAgentActorId: "agent-local",
      sideChatId: "sc-1",
      activeRun: {
        runId: "run-1",
        status: "running",
        activityKind: "reading",
        activityLabel: "Reading context…",
      },
    });

    // Escape stops active run before closing window.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(cancelRun).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();

    // P1-7: Cmd+O surfaces sanitized promote failure in the guard banner instead of discarding it silently or leaking raw details.
    openInMain.mockResolvedValueOnce({
      ok: false,
      error: "Promote failed (503)",
    });
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "o", metaKey: true, bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(openInMain).toHaveBeenCalledOnce();
    expect(document.getElementById("guard-banner")?.hidden).toBe(false);
    expect(document.getElementById("guard-banner")?.textContent).toBe(
      "Couldn't open conversation in LingerX.",
    );
    expect(document.getElementById("guard-banner")?.textContent).not.toContain(
      "Promote failed (503)",
    );

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "p",
        metaKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(repoint).toHaveBeenCalledOnce();
  });

  it("#1130: isolates cachedSummaryMedia per sideChatId, clears on composer reset, and never leaks screenshots when screenshotAttached is false", async () => {
    let stateCb: ((next: unknown) => void) | undefined;
    const RED_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    const session1State = {
      stage: "chat",
      theme: "dark",
      platform: "darwin",
      surface: "vibrant",
      shadowInset: 0,
      connected: true,
      signedIn: true,
      airgapEnabled: false,
      accessibilityGranted: true,
      screenRecordingGranted: true,
      screenRecordingRelaunchRequired: false,
      voiceAvailable: true,
      capture: {
        captureId: "cap-s1",
        mode: "element",
        bounds: { x: 100, y: 100, width: 300, height: 200 },
        appName: "Chrome",
        label: "Billing Portal",
        windowTitle: "Secret Billing Portal",
        isSecure: false,
        redactedFieldCount: 0,
        secretPatternsRedacted: 0,
        screenshotDataUrl: RED_PNG,
      },
      includeScreenshot: true,
      includeSurrounding: true,
      agents: [
        {
          actorId: "agent-cloud",
          displayName: "Cloud Pro",
          isAnotherMe: true,
          modelLabel: "claude-opus-4-6",
          isLocal: false,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-cloud",
      sideChatId: "chat-session-1",
      messages: [
        {
          id: "msg-s1-1",
          role: "human",
          body: "Inspect invoice",
          createdAt: "2026-12-14T00:00:00Z",
          captureSummary: {
            mode: "element",
            appName: "Chrome",
            label: "Billing Portal",
            windowTitle: "Secret Billing Portal",
            screenshotAttached: true,
            screenshotDataUrl: RED_PNG,
          },
        },
      ],
      activeRun: null,
      error: null,
    };

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        platform: "darwin",
        surface: "vibrant",
        shadowInset: 0,
        getState: vi.fn(async () => session1State),
        onState: (cb: (next: unknown) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        selectAgent: vi.fn(),
        toggleOption: vi.fn(),
        submit: vi.fn(async () => ({ ok: true })),
        cancelRun: vi.fn(),
        repoint: vi.fn(),
        openInMain: vi.fn(async () => ({ ok: true })),
        signIn: vi.fn(),
        openPermission: vi.fn(),
        armDictation: vi.fn(async () => true),
        openExternalUrl: vi.fn(async () => true),
        transcribeWav: vi.fn(async () => ({ ok: true, text: "" })),
        resize: vi.fn(),
        close: vi.fn(),
      },
    });

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawCard, "en");
    await Promise.resolve();
    await Promise.resolve();

    // Session 1 renders RED_PNG inside its expanded context drawer.
    const chip1 =
      document.querySelector<HTMLButtonElement>(".msg-context-chip");
    expect(chip1).not.toBeNull();
    chip1!.click();
    expect(
      [...document.querySelectorAll<HTMLImageElement>("img")].some(
        (img) => img.src === RED_PNG,
      ),
    ).toBe(true);

    // Transition to Session 2 via stage: "composer" with screenshot disabled.
    stateCb?.({
      ...session1State,
      stage: "composer",
      sideChatId: null,
      includeScreenshot: false,
      capture: {
        ...session1State.capture,
        captureId: "cap-s2",
        windowTitle: "New Public Page",
        screenshotDataUrl: undefined,
      },
      messages: [],
    });

    // Enter Session 2 chat with matching appName/label and screenshotAttached: false.
    stateCb?.({
      ...session1State,
      stage: "chat",
      sideChatId: "chat-session-2",
      includeScreenshot: false,
      capture: {
        ...session1State.capture,
        captureId: "cap-s2",
        windowTitle: "New Public Page",
        screenshotDataUrl: undefined,
      },
      messages: [
        {
          id: "msg-s2-1",
          role: "human",
          body: "Summarize public page",
          createdAt: "2026-12-14T00:01:00Z",
          captureSummary: {
            mode: "element",
            appName: "Chrome",
            label: "Billing Portal",
            windowTitle: "New Public Page",
            screenshotAttached: false,
          },
        },
      ],
    });

    const chip2 =
      document.querySelector<HTMLButtonElement>(".msg-context-chip");
    expect(chip2).not.toBeNull();
    chip2!.click();
    expect(
      [...document.querySelectorAll<HTMLImageElement>("img")].some(
        (img) => img.src === RED_PNG,
      ),
    ).toBe(false);

    // Direct sideChatId switch WITHOUT intermediate composer stage also isolates screenshots.
    stateCb?.(session1State);
    stateCb?.({
      ...session1State,
      sideChatId: "chat-session-3",
      capture: {
        ...session1State.capture,
        captureId: "cap-s3",
        screenshotDataUrl: undefined,
      },
      messages: [
        {
          id: "msg-s3-1",
          role: "human",
          body: "Direct switch check",
          createdAt: "2026-12-14T00:02:00Z",
          captureSummary: {
            mode: "element",
            appName: "Chrome",
            label: "Billing Portal",
            windowTitle: "Session 3",
            screenshotAttached: false,
          },
        },
      ],
    });
    const chip3 =
      document.querySelector<HTMLButtonElement>(".msg-context-chip");
    expect(chip3).not.toBeNull();
    chip3!.click();
    expect(
      [...document.querySelectorAll<HTMLImageElement>("img")].some(
        (img) => img.src === RED_PNG,
      ),
    ).toBe(false);
  });

  it("#1132: preserves prompt on { ok: false } without error, clears stale localError on new session/error:null, closes inspector on Cmd+K, and constrains Stage 2 header privacy badge", async () => {
    // Verify Stage 2 topbar CSS prevents .privacy-badge overflow and #btn-chat-agent crushing.
    const privacyBadgeBlock =
      /\.privacy-badge\s*\{[^}]*\}/u.exec(rawCard)?.[0] ?? "";
    const chatHeaderLeftBlock =
      /\.chat-header-left\s*\{[^}]*\}/u.exec(rawCard)?.[0] ?? "";
    const chatHeaderTriggerBlock =
      /\.chat-header-left\s+\.agent-trigger\s*\{[^}]*\}/u.exec(rawCard)?.[0] ??
      "";
    expect(privacyBadgeBlock).toContain("min-width: 0;");
    expect(privacyBadgeBlock).toContain("max-width:");
    expect(privacyBadgeBlock).toContain("overflow: hidden;");
    expect(privacyBadgeBlock).toContain("text-overflow: ellipsis;");
    expect(chatHeaderLeftBlock).toContain("overflow: hidden;");
    expect(chatHeaderTriggerBlock).toContain("overflow: hidden;");

    let stateCb: ((next: unknown) => void) | undefined;
    const submit =
      vi.fn<
        (input: { prompt: string }) => Promise<{ ok: boolean; error?: string }>
      >();

    const composerState = {
      stage: "composer",
      theme: "dark",
      platform: "darwin",
      surface: "vibrant",
      shadowInset: 0,
      connected: true,
      signedIn: true,
      airgapEnabled: false,
      accessibilityGranted: true,
      screenRecordingGranted: true,
      screenRecordingRelaunchRequired: false,
      voiceAvailable: true,
      capture: {
        captureId: "cap-1132-a",
        mode: "element",
        bounds: { x: 100, y: 100, width: 220, height: 60 },
        appName: "VS Code",
        windowTitle: "app.ts",
        role: "AXTextArea",
        label: "Editor",
        text: "const answer = 42;",
        isSecure: false,
        redactedFieldCount: 0,
        secretPatternsRedacted: 0,
      },
      includeScreenshot: false,
      includeSurrounding: true,
      agents: [
        {
          actorId: "agent-cloud",
          displayName: "Cloud Pro",
          isAnotherMe: true,
          modelLabel: "anthropic/claude-sonnet-4-5-20250929-thinking",
          isLocal: false,
          supportsVision: true,
          blockedByAirgap: false,
        },
        {
          actorId: "agent-local",
          displayName: "Local Qwen",
          isAnotherMe: false,
          modelLabel: "qwen3-8b",
          isLocal: true,
          supportsVision: false,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-cloud",
      sideChatId: null,
      messages: [],
      activeRun: null,
      error: null,
    };

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        platform: "darwin",
        surface: "vibrant",
        shadowInset: 0,
        getState: vi.fn(async () => composerState),
        onState: (cb: (next: unknown) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        selectAgent: vi.fn(),
        toggleOption: vi.fn(),
        submit,
        cancelRun: vi.fn(),
        repoint: vi.fn(),
        openInMain: vi.fn(async () => ({ ok: true })),
        signIn: vi.fn(),
        openPermission: vi.fn(),
        armDictation: vi.fn(async () => true),
        openExternalUrl: vi.fn(async () => true),
        transcribeWav: vi.fn(async () => ({ ok: false })),
        resize: vi.fn(),
        close: vi.fn(),
      },
    });

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawCard, "en");
    await Promise.resolve();
    await Promise.resolve();

    const input = document.getElementById(
      "prompt-input",
    ) as HTMLTextAreaElement;
    const banner = document.getElementById("guard-banner")!;
    const inspector = document.getElementById("context-inspector")!;
    const popover = document.getElementById("agent-popover")!;

    // 1. { ok: false } WITHOUT .error must keep promptInput.value and show fallback error banner.
    submit.mockResolvedValueOnce({ ok: false });
    input.value = "Keep this carefully written prompt";
    input.dispatchEvent(new Event("input"));
    document.getElementById("btn-send")!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(input.value).toBe("Keep this carefully written prompt");
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain("Couldn't send message. Try again.");

    // 2a. Explicit error: null from main process clears stale localError.
    stateCb?.({
      ...composerState,
      error: null,
    });
    expect(banner.hidden).toBe(true);

    // 2b. Session switch after explicit submit error clears stale localError (and sanitizes unmapped raw errors).
    submit.mockResolvedValueOnce({
      ok: false,
      error: "BACKEND_500_GATEWAY_TIMEOUT",
    });
    document.getElementById("btn-send")!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toBe("Couldn't send message. Try again.");
    expect(banner.textContent).not.toContain("BACKEND_500_GATEWAY_TIMEOUT");

    stateCb?.({
      ...composerState,
      capture: {
        ...composerState.capture,
        captureId: "cap-1132-b",
      },
      error: null,
    });
    expect(banner.hidden).toBe(true);

    // 3. Expanding Stage 1 inspector and pressing Cmd+K collapses inspector and keeps popover inside 440px height.
    document.getElementById("context-chip-btn")!.click();
    expect(inspector.hidden).toBe(false);

    const panel = document.getElementById("panel")!;
    const composerAgentBtn = document.getElementById("btn-composer-agent")!;
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 440,
      left: 0,
      right: 448,
      width: 448,
      height: 440,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(composerAgentBtn, "getBoundingClientRect").mockImplementation(
      () => {
        const y = inspector.hidden ? 46 : 322;
        return {
          top: y,
          bottom: y + 28,
          left: 10,
          right: 54,
          width: 44,
          height: 28,
          x: 10,
          y,
          toJSON: () => ({}),
        };
      },
    );

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
    );
    expect(inspector.hidden).toBe(true);
    expect(popover.hidden).toBe(false);
    const popTop = Number.parseInt(popover.style.top, 10);
    const popMaxH = Number.parseInt(popover.style.maxHeight || "240", 10);
    expect(popTop).toBeLessThanOrEqual(90);
    expect(popTop + popMaxH).toBeLessThanOrEqual(440);
  });

  it("supports Stage 1 compact mode, pin toggles, configurable send/fill/zero-token quick actions, overflow settings entry, interaction state, and Stage 2 resize preservation", async () => {
    let stateCb: ((next: unknown) => void) | undefined;
    const submit = vi.fn(async () => ({ ok: true }));
    const setPinned = vi.fn(async () => ({ ok: true }));
    const setInteractionState = vi.fn();
    const runLocalAction = vi.fn<
      (req: { kind: "local_copy" | "local_note" }) => Promise<{
        ok: boolean;
        copiedKind?: "text" | "image";
        error?: string;
      }>
    >(async ({ kind }) => ({
      ok: true,
      copiedKind: kind === "local_copy" ? "text" : undefined,
    }));
    const openSettings = vi.fn(async () => ({ ok: true }));
    const resize = vi.fn();

    const baseState = {
      stage: "composer",
      theme: "dark",
      platform: "darwin",
      surface: "vibrant",
      shadowInset: 0,
      connected: true,
      signedIn: true,
      airgapEnabled: false,
      accessibilityGranted: true,
      screenRecordingGranted: true,
      screenRecordingRelaunchRequired: false,
      voiceAvailable: false,
      compactMode: true,
      pinned: true,
      opacity: 0.9,
      opaqueOnHover: true,
      opacitySupported: true,
      reasoningEffort: "low",
      smartActionOrdering: true,
      quickActions: [
        {
          id: "custom-sql",
          kind: "prompt",
          label: "Inspect SQL",
          icon: "code",
          enabled: true,
          builtIn: false,
          prompt: "Inspect the SQL query plan.",
          submitMode: "send",
          targetAgentActorId: "agent-local",
          reasoningEffort: "high",
        },
        {
          id: "custom-fill",
          kind: "prompt",
          label: "Draft follow-up",
          icon: "edit",
          enabled: true,
          builtIn: false,
          prompt: "Rewrite concisely: ",
          submitMode: "fill",
        },
        {
          id: "copy_capture",
          kind: "local_copy",
          label: "",
          icon: "copy",
          enabled: true,
          builtIn: true,
          prompt: "",
          submitMode: "send",
        },
        {
          id: "save_note",
          kind: "local_note",
          label: "",
          icon: "note",
          enabled: true,
          builtIn: true,
          prompt: "",
          submitMode: "send",
        },
      ],
      capture: {
        captureId: "cap-p2-1",
        mode: "element",
        bounds: { x: 100, y: 100, width: 220, height: 60 },
        appName: "Ghostty",
        windowTitle: "zsh",
        role: "AXTextArea",
        label: "Terminal",
        text: "SELECT * FROM events WHERE created_at > now() - interval '1 day';",
        isSecure: false,
        privacyExclusionPolicy: "no_screenshot",
        screenshotUnavailableReason: "privacy_exclusion",
        redactedFieldCount: 0,
        secretPatternsRedacted: 0,
      },
      includeScreenshot: true,
      includeSurrounding: true,
      agents: [
        {
          actorId: "agent-local",
          displayName: "Local Qwen",
          isAnotherMe: true,
          modelLabel: "qwen3-8b",
          isLocal: true,
          supportsVision: false,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-local",
      sideChatId: null,
      messages: [],
      activeRun: null,
      error: null,
    };

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        platform: "darwin",
        surface: "vibrant",
        shadowInset: 0,
        getState: vi.fn(async () => baseState),
        onState: (cb: (next: unknown) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        selectAgent: vi.fn(),
        toggleOption: vi.fn(),
        setPinned,
        setInteractionState,
        runLocalAction,
        openSettings,
        submit,
        cancelRun: vi.fn(),
        repoint: vi.fn(),
        openInMain: vi.fn(async () => ({ ok: true })),
        signIn: vi.fn(),
        openPermission: vi.fn(),
        armDictation: vi.fn(async () => true),
        openExternalUrl: vi.fn(async () => true),
        transcribeWav: vi.fn(async () => ({ ok: false })),
        resize,
        close: vi.fn(),
      },
    });

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawCard, "zh-CN");
    await Promise.resolve();
    await Promise.resolve();

    const panel = document.getElementById("panel")!;
    expect(panel.dataset.compact).toBe("true");
    expect(
      (document.getElementById("btn-toggle-screenshot") as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Stage 1 pin toggle calls setPinned(false) then setPinned(true)
    const composerPin = document.getElementById("btn-composer-pin")!;
    expect(composerPin.dataset.pinned).toBe("true");
    composerPin.click();
    expect(setPinned).toHaveBeenCalledWith(false);
    expect(composerPin.dataset.pinned).toBe("false");

    // Stage 1 overflow menu includes Point & Chat settings entry in zh-CN
    document.getElementById("btn-composer-more")!.click();
    expect(setInteractionState).toHaveBeenCalledWith(
      expect.objectContaining({ popoverOpen: true }),
    );
    const moreButtons = [
      ...document.querySelectorAll<HTMLButtonElement>(
        "#more-popover .popover-item",
      ),
    ];
    const settingsBtn = moreButtons.find((btn) =>
      btn.textContent?.includes(zhCN.pointChat.actionOpenSettings),
    );
    expect(settingsBtn).toBeDefined();
    settingsBtn!.click();
    expect(openSettings).toHaveBeenCalledOnce();

    // Custom "fill" action populates input without calling submit and reports hasDraft: true
    const fillChip = document.querySelector<HTMLButtonElement>(
      '.quick-chip[data-action-id="custom-fill"]',
    )!;
    fillChip.click();
    const input = document.getElementById(
      "prompt-input",
    ) as HTMLTextAreaElement;
    expect(input.value).toBe("Rewrite concisely:");
    expect(submit).not.toHaveBeenCalled();
    expect(setInteractionState).toHaveBeenCalledWith(
      expect.objectContaining({ hasDraft: true }),
    );

    // Custom "send" action passes targetAgentActorId and reasoningEffort
    const sendChip = document.querySelector<HTMLButtonElement>(
      '.quick-chip[data-action-id="custom-sql"]',
    )!;
    sendChip.click();
    await Promise.resolve();
    expect(submit).toHaveBeenCalledWith({
      prompt: "Inspect the SQL query plan.",
      targetAgentActorId: "agent-local",
      reasoningEffort: "high",
    });

    // Zero-token local_copy remains clickable offline and shows toast
    stateCb?.({
      ...baseState,
      connected: false,
      airgapEnabled: true,
    });
    const copyChip = document.querySelector<HTMLButtonElement>(
      '.quick-chip[data-action-id="copy_capture"]',
    )!;
    expect(copyChip.disabled).toBe(false);
    copyChip.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(runLocalAction).toHaveBeenCalledWith({ kind: "local_copy" });
    expect(document.getElementById("toast-pill")?.hidden).toBe(false);

    // Zero-token local_note surfaces sanitized localized error instead of faking success or leaking raw strings.
    stateCb?.({ ...baseState, connected: true, airgapEnabled: false });
    runLocalAction.mockResolvedValueOnce({
      ok: false,
      error: "Quick Note storage unavailable",
    });
    const noteChip = document.querySelector<HTMLButtonElement>(
      '.quick-chip[data-action-id="save_note"]',
    )!;
    expect(noteChip.disabled).toBe(false);
    noteChip.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(runLocalAction).toHaveBeenCalledWith({ kind: "local_note" });
    expect(document.getElementById("guard-banner")?.hidden).toBe(false);
    expect(document.getElementById("guard-banner")?.textContent).toBe(
      zhCN.pointChat.localActionFailed,
    );
    expect(document.getElementById("guard-banner")?.textContent).not.toContain(
      "Quick Note storage unavailable",
    );

    // Stage 2 switches off compact mode, exposes chat pin toggle, and never calls api.resize
    resize.mockClear();
    stateCb?.({
      ...baseState,
      stage: "chat",
      pinned: false,
      sideChatId: "chat-p2-1",
      messages: [
        {
          id: "m1",
          role: "human",
          body: "Inspect the SQL query plan.",
          createdAt: "2026-12-21T10:00:00Z",
        },
      ],
    });
    expect(panel.dataset.stage).toBe("chat");
    expect(panel.dataset.compact).toBe("false");
    expect(resize).not.toHaveBeenCalled();

    const chatPin = document.getElementById("btn-chat-pin")!;
    expect(chatPin.dataset.pinned).toBe("false");
    chatPin.click();
    expect(setPinned).toHaveBeenCalledWith(true);
  });

  it("Round 1 P1-1/P1-4/P1-6/P1-8/P2-11/P2-15: blocks block_all submit, binds & clears fill overrides, preserves drafts on send & fill with undo, guards local_note double-click, and syncs Escape inspector state", async () => {
    let stateCb: ((next: unknown) => void) | undefined;
    const submitGate: { resolve?: (v: { ok: boolean }) => void } = {};
    const submit = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          submitGate.resolve = resolve;
        }),
    );
    const noteGate: { resolve?: (v: { ok: boolean }) => void } = {};
    const runLocalAction = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          noteGate.resolve = resolve;
        }),
    );
    const setInteractionState = vi.fn();

    const baseState = {
      stage: "composer",
      theme: "light",
      platform: "darwin",
      surface: "solid",
      shadowInset: 0,
      connected: true,
      signedIn: true,
      airgapEnabled: false,
      accessibilityGranted: true,
      screenRecordingGranted: true,
      screenRecordingRelaunchRequired: false,
      voiceAvailable: true,
      compactMode: false,
      pinned: true,
      opacity: 1,
      opaqueOnHover: true,
      opacitySupported: true,
      reasoningEffort: "low",
      smartActionOrdering: false,
      privacyRulesVersion: 1,
      quickActions: [
        {
          id: "fill-local",
          kind: "prompt",
          label: "Deep local fill",
          icon: "code",
          enabled: true,
          builtIn: false,
          prompt: "Audit security:",
          submitMode: "fill",
          targetAgentActorId: "agent-local",
          reasoningEffort: "high",
        },
        {
          id: "send-fast",
          kind: "prompt",
          label: "Quick explain",
          icon: "sparkles",
          enabled: true,
          builtIn: false,
          prompt: "Explain quickly.",
          submitMode: "send",
        },
        {
          id: "save_note",
          kind: "local_note",
          label: "",
          icon: "note",
          enabled: true,
          builtIn: true,
        },
      ],
      capture: {
        captureId: "cap-r1-1",
        mode: "element",
        bounds: { x: 100, y: 100, width: 220, height: 60 },
        appName: "Ghostty",
        label: "Terminal",
        text: "npm run test",
        isSecure: false,
        redactedFieldCount: 0,
        secretPatternsRedacted: 0,
      },
      includeScreenshot: false,
      includeSurrounding: true,
      agents: [
        {
          actorId: "agent-cloud",
          displayName: "Cloud Pro",
          isAnotherMe: true,
          modelLabel: "gpt-5.4",
          isLocal: false,
          supportsVision: true,
          blockedByAirgap: false,
        },
        {
          actorId: "agent-local",
          displayName: "Local Qwen",
          isAnotherMe: false,
          modelLabel: "qwen3-8b",
          isLocal: true,
          supportsVision: false,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-cloud",
      sideChatId: null,
      messages: [],
      activeRun: null,
      error: null,
    };

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        platform: "darwin",
        surface: "solid",
        shadowInset: 0,
        getState: vi.fn(async () => baseState),
        onState: (cb: (next: unknown) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        selectAgent: vi.fn(),
        toggleOption: vi.fn(),
        setPinned: vi.fn(async () => undefined),
        setInteractionState,
        runLocalAction,
        openSettings: vi.fn(),
        submit,
        cancelRun: vi.fn(),
        repoint: vi.fn(),
        openInMain: vi.fn(async () => ({ ok: true })),
        signIn: vi.fn(),
        openPermission: vi.fn(),
        armDictation: vi.fn(async () => true),
        openExternalUrl: vi.fn(async () => true),
        transcribeWav: vi.fn(async () => ({ ok: false })),
        resize: vi.fn(),
        close: vi.fn(),
      },
    });

    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    mountShellHtml(rawCard, "en");
    await Promise.resolve();
    await Promise.resolve();

    const input = document.getElementById(
      "prompt-input",
    ) as HTMLTextAreaElement;

    // P1-8: user writes draft, clicks "fill" -> appends non-destructively & shows Undo + override pill
    input.value = "My unsent notes";
    input.dispatchEvent(new Event("input"));
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-local"]',
      )!
      .click();
    expect(input.value).toContain("My unsent notes");
    expect(input.value).toContain("Audit security:");
    expect(document.getElementById("draft-meta-bar")?.hidden).toBe(false);
    expect(document.getElementById("draft-meta-bar")?.textContent).toContain(
      "Local Qwen",
    );
    expect(document.getElementById("draft-meta-bar")?.textContent).toContain(
      "High effort",
    );

    // Clicking Undo restores original draft cleanly
    document.getElementById("btn-undo-draft-fill")!.click();
    expect(input.value).toBe("My unsent notes");

    // P1-8: clicking one-click "send" quick action preserves user's existing draft!
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="send-fast"]',
      )!
      .click();
    submitGate.resolve?.({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(submit).toHaveBeenCalledWith({ prompt: "Explain quickly." });
    expect(input.value).toBe("My unsent notes");

    // P1-6: fill on empty input binds override and normal Send forwards targetAgentActorId + reasoningEffort
    input.value = "";
    input.dispatchEvent(new Event("input"));
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-local"]',
      )!
      .click();
    document.getElementById("btn-send")!.click();
    expect(submit).toHaveBeenLastCalledWith({
      prompt: "Audit security:",
      targetAgentActorId: "agent-local",
      reasoningEffort: "high",
    });
    // Typing while submit is in flight is preserved after submit resolves
    input.value = "Edited while sending";
    input.dispatchEvent(new Event("input"));
    submitGate.resolve?.({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(input.value).toBe("Edited while sending");

    // P2-15: double-clicking save_note while pending only triggers one IPC call
    const noteChip = document.querySelector<HTMLButtonElement>(
      '.quick-chip[data-action-id="save_note"]',
    )!;
    noteChip.click();
    noteChip.click();
    expect(runLocalAction).toHaveBeenCalledTimes(1);
    noteGate.resolve?.({ ok: true });
    await Promise.resolve();
    await Promise.resolve();

    // P2-11: Escape closing context inspector pushes popoverOpen: false
    document.getElementById("context-chip-btn")!.click();
    setInteractionState.mockClear();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(setInteractionState).toHaveBeenCalledWith(
      expect.objectContaining({ popoverOpen: false }),
    );

    // P1-1 & P1-4: live upgrade to block_all disables send, shows banner, and preserves unsent draft
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 2,
      capture: {
        ...baseState.capture,
        isSecure: true,
        privacyExclusionPolicy: "block_all",
        text: "",
      },
    });
    expect(input.value).toBe("Edited while sending");
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(document.getElementById("guard-banner")?.hidden).toBe(false);
    expect(document.getElementById("guard-banner")?.textContent).toContain(
      "privacy exclusion list",
    );
  });

  it("Round 2 P1-1/P1-6/P1-8/P2-11/P2-17: disables switch-agent block_all, preserves draft override across re-point & Fill->Fill->Undo, syncs top privacy badge to override target, invalidates undo on typing, preserves voice transcript during in-flight submit, answers blur query, and localizes zh-CN placeholders/errors", async () => {
    const submitGate: { resolve?: (val: { ok: boolean }) => void } = {};
    const submit = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          submitGate.resolve = resolve;
        }),
    );
    const runLocalAction = vi.fn(async () => ({
      ok: false,
      errorCode: "COPY_FAILED",
      error: "Could not copy captured text.",
    }));
    let stateCb: ((s: Record<string, unknown>) => void) | undefined;
    let queryCb: (() => Record<string, unknown>) | undefined;

    const baseState: Record<string, unknown> = {
      stage: "composer",
      theme: "light",
      platform: "darwin",
      surface: "solid",
      shadowInset: 0,
      connected: true,
      signedIn: true,
      airgapEnabled: false,
      accessibilityGranted: true,
      screenRecordingGranted: true,
      screenRecordingRelaunchRequired: false,
      voiceAvailable: true,
      compactMode: false,
      pinned: true,
      opacity: 1,
      opaqueOnHover: true,
      opacitySupported: true,
      reasoningEffort: "low",
      smartActionOrdering: false,
      privacyRulesVersion: 1,
      quickActions: [
        {
          id: "fill-local",
          kind: "prompt",
          label: "Local Deep",
          icon: "code",
          enabled: true,
          prompt: "Inspect locally:",
          submitMode: "fill",
          targetAgentActorId: "agent-local",
          reasoningEffort: "high",
        },
        {
          id: "fill-cloud",
          kind: "prompt",
          label: "Cloud Quick",
          icon: "sparkles",
          enabled: true,
          prompt: "Cloud hint:",
          submitMode: "fill",
          targetAgentActorId: "agent-cloud",
          reasoningEffort: "low",
        },
        {
          id: "copy_capture",
          kind: "local_copy",
          label: "",
          icon: "copy",
          enabled: true,
          builtIn: true,
        },
      ],
      capture: {
        captureId: "cap-r2-1",
        capturedAt: "2026-12-21T00:00:00Z",
        mode: "element",
        bounds: { x: 0, y: 0, width: 200, height: 80 },
        displayId: "1",
        displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
        appName: "Ghostty",
        label: "Output",
        text: "some text",
        scopeDepth: 0,
        maxScopeDepth: 0,
        isSecure: false,
        redactedFieldCount: 0,
        secretPatternsRedacted: 0,
      },
      includeScreenshot: false,
      includeSurrounding: true,
      agents: [
        {
          actorId: "agent-cloud",
          displayName: "Cloud Pro",
          isAnotherMe: true,
          modelLabel: "GPT-5",
          isLocal: false,
          supportsVision: true,
          blockedByAirgap: false,
        },
        {
          actorId: "agent-local",
          displayName: "Local Qwen",
          isAnotherMe: false,
          modelLabel: "Qwen3-8B",
          isLocal: true,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "agent-cloud",
      sideChatId: null,
      sideChatAgentActorId: null,
      sideChatReasoningEffort: null,
      pendingTurnCapture: true,
      messages: [],
      activeRun: null,
      error: null,
    };

    Object.defineProperty(window, "lingerPointChatCard", {
      configurable: true,
      value: {
        platform: "darwin",
        surface: "solid",
        shadowInset: 0,
        getState: async () => baseState,
        onState: (cb: (s: Record<string, unknown>) => void) => {
          stateCb = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        onQueryInteractionState: (cb: () => Record<string, unknown>) => {
          queryCb = cb;
          return () => undefined;
        },
        selectAgent: vi.fn(),
        toggleOption: vi.fn(),
        setPinned: vi.fn(),
        setInteractionState: vi.fn(),
        submit,
        runLocalAction,
        cancelRun: vi.fn(),
        repoint: vi.fn(),
        openInMain: vi.fn(),
        openSettings: vi.fn(),
        signIn: vi.fn(),
        openPermission: vi.fn(),
        armDictation: vi.fn(async () => true),
        openExternalUrl: vi.fn(),
        transcribeWav: vi.fn(async () => ({
          ok: true,
          transcript: "voice tail",
        })),
        resize: vi.fn(),
        close: vi.fn(),
      },
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    mountShellHtml(rawCard, "zh-CN");
    await Promise.resolve();
    await Promise.resolve();

    const input = document.getElementById(
      "prompt-input",
    ) as HTMLTextAreaElement;

    // P1-6: Fill 1 (Local + high) -> privacy dot switches to Local (ok); Fill 2 (Cloud + low) -> privacy dot switches to Cloud (warn); Undo -> restores BOTH text AND Local + high!
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-local"]',
      )!
      .click();
    expect(document.getElementById("composer-privacy-dot")?.dataset.tone).toBe(
      "ok",
    );
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-cloud"]',
      )!
      .click();
    expect(document.getElementById("composer-privacy-dot")?.dataset.tone).toBe(
      "warn",
    );
    document.getElementById("btn-undo-draft-fill")!.click();
    expect(input.value).toBe("Inspect locally:");
    expect(document.getElementById("composer-privacy-dot")?.dataset.tone).toBe(
      "ok",
    );
    expect(document.getElementById("draft-meta-bar")?.textContent).toContain(
      "Local Qwen",
    );

    // P1-6: Re-point (new captureId) preserves BOTH draft text AND draftOverride!
    stateCb?.({
      ...baseState,
      capture: {
        ...(baseState.capture as Record<string, unknown>),
        captureId: "cap-r2-repointed",
      },
    });
    expect(input.value).toBe("Inspect locally:");
    expect(document.getElementById("draft-meta-bar")?.textContent).toContain(
      "Local Qwen",
    );

    // P2-11: onQueryInteractionState reports live hasDraft: true
    expect(queryCb?.()).toMatchObject({ hasDraft: true });

    // P1-8: Fill then type new words -> Undo button disappears so Undo cannot wipe typed words!
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-cloud"]',
      )!
      .click();
    expect(document.getElementById("btn-undo-draft-fill")).not.toBeNull();
    input.value = `${input.value} + user typed words`;
    input.dispatchEvent(new Event("input"));
    expect(document.getElementById("btn-undo-draft-fill")).toBeNull();

    // P1-1: Existing Side Chat on agent-cloud, draft override targets agent-local, hot-add block_all -> Send disabled & banner visible!
    stateCb?.({
      ...baseState,
      stage: "chat",
      sideChatId: "sc-cloud",
      sideChatAgentActorId: "agent-cloud",
      pendingTurnCapture: false,
      privacyRulesVersion: 2,
      capture: {
        ...(baseState.capture as Record<string, unknown>),
        label: "Protected content",
        isSecure: true,
        privacyExclusionPolicy: "block_all",
      },
    });
    // Re-bind draft override to agent-local on existing cloud Side Chat
    // (draft currently targets agent-cloud, switch via fill-local in composer first or verify switch check)
    stateCb?.({
      ...baseState,
      stage: "composer",
      sideChatId: "sc-cloud",
      sideChatAgentActorId: "agent-cloud",
      pendingTurnCapture: false,
      privacyRulesVersion: 3,
      capture: {
        ...(baseState.capture as Record<string, unknown>),
        label: "Protected content",
        isSecure: true,
        privacyExclusionPolicy: "block_all",
      },
    });
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-local"]',
      )!
      .click();
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(document.getElementById("guard-banner")?.hidden).toBe(false);

    // P2-17: zh-CN card localizes "Protected content" (never English!) and COPY_FAILED errorCode!
    expect(
      document.getElementById("strip-context-label")?.textContent,
    ).toContain("\u53d7\u4fdd\u62a4\u5185\u5bb9");
    expect(
      document.getElementById("strip-context-label")?.textContent,
    ).not.toContain("Protected content");

    // Reset to normal capture and trigger local_copy returning COPY_FAILED -> localized Chinese error
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 4,
    });
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="copy_capture"]',
      )!
      .click();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.getElementById("guard-banner")?.textContent).toContain(
      "\u590d\u5236\u6355\u83b7\u5185\u5bb9\u5931\u8d25",
    );
    expect(document.getElementById("guard-banner")?.textContent).not.toContain(
      "Could not copy",
    );

    // P1-8: submit in-flight, user edits text -> submit resolve MUST NOT clear newly added text
    input.value = "Draft A";
    input.dispatchEvent(new Event("input"));
    document.getElementById("btn-send")!.click();
    input.value = "Draft A + late transcript";
    input.dispatchEvent(new Event("input"));
    submitGate.resolve?.({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(input.value).toBe("Draft A + late transcript");

    // Round 3 P2-17: unprotected element literally labeled "Protected content" MUST NOT be mistranslated!
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 5,
      capture: {
        ...(baseState.capture as Record<string, unknown>),
        label: "Protected content",
        isSecure: false,
      },
    });
    expect(
      document.getElementById("strip-context-label")?.textContent,
    ).toContain("Protected content");
    expect(
      document.getElementById("strip-context-label")?.textContent,
    ).not.toContain("\u53d7\u4fdd\u62a4\u5185\u5bb9");

    // Round 3 P1-6: empty agents catalog with explicit fill target MUST disable submit & show unavailable banner!
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 6,
      agents: [],
      selectedAgentActorId: "agent-cloud",
    });
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-local"]',
      )!
      .click();
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(document.getElementById("guard-banner")?.hidden).toBe(false);

    // Round 4 P2: missing another-me alias MUST show unavailable (never fall back to list[0] displayName or Local badge!)
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 7,
      agents: [
        {
          actorId: "agent-only-other",
          displayName: "Only Other Local",
          isAnotherMe: false,
          modelLabel: "Qwen3-8B",
          isLocal: true,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
      selectedAgentActorId: "another-me",
      quickActions: [
        {
          id: "fill-am",
          kind: "prompt",
          label: "Fill Another Me",
          icon: "sparkles",
          enabled: true,
          builtIn: false,
          prompt: "Use another-me",
          submitMode: "fill",
          targetAgentActorId: "another-me",
        },
      ],
    });
    document
      .querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="fill-am"]',
      )!
      .click();
    const draftPill = document.querySelector<HTMLElement>(
      '[data-draft-override="true"]',
    );
    expect(draftPill?.dataset.tone).toBe("danger");
    expect(draftPill?.textContent).toContain(
      "\u76ee\u6807 Agent \u4e0d\u53ef\u7528",
    );
    expect(draftPill?.textContent).not.toContain("Only Other Local");
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);

    // Clearing draft override while selectedAgentActorId="another-me" is still missing MUST keep unavailable identity & disabled send
    document.getElementById("btn-clear-draft-override")!.click();
    expect(document.getElementById("chat-agent-name")?.textContent).toBe(
      "\u76ee\u6807 Agent \u4e0d\u53ef\u7528",
    );
    expect(document.getElementById("chat-privacy-badge")?.dataset.tone).toBe(
      "danger",
    );
    expect(
      document.getElementById("chat-privacy-badge")?.textContent,
    ).not.toContain("0 B");
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);

    // Round 5 New P2: distinguish loading (agentsLoaded=false) vs loaded empty catalog (agentsLoaded=true, agents=[])
    input.value = "Check empty loaded catalog";
    input.dispatchEvent(new Event("input"));

    stateCb?.({
      ...baseState,
      privacyRulesVersion: 8,
      airgapEnabled: false,
      agents: [],
      agentsLoaded: false,
      selectedAgentActorId: "another-me",
    });
    // Round 6 New P2: Still loading (or post-server.changed + opacity tweak):
    // MUST NOT flash unavailable error banner, MUST NOT display privacyCloud, and MUST disable submit!
    expect(document.getElementById("guard-banner")?.hidden).toBe(true);
    expect(document.getElementById("chat-privacy-badge")?.dataset.tone).toBe(
      "muted",
    );
    expect(document.getElementById("chat-privacy-badge")?.textContent).toBe(
      "\u6b63\u5728\u52a0\u8f7d Agent\u2026",
    );
    expect(document.getElementById("chat-agent-name")?.textContent).toBe(
      "\u6b63\u5728\u52a0\u8f7d Agent\u2026",
    );
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);

    // Tweaking opacity while agentsLoaded=false keeps submit disabled & muted loading badge (never privacyCloud)
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 8,
      airgapEnabled: false,
      opacity: 0.85,
      agents: [],
      agentsLoaded: false,
      selectedAgentActorId: "another-me",
    });
    expect(document.getElementById("chat-privacy-badge")?.dataset.tone).toBe(
      "muted",
    );
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);

    // Once loaded with agents = [] (another-me missing), MUST show unavailable (never privacyCloud!) & disable send
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 8,
      airgapEnabled: false,
      agents: [],
      agentsLoaded: true,
      selectedAgentActorId: "another-me",
    });
    expect(document.getElementById("chat-agent-name")?.textContent).toBe(
      "\u76ee\u6807 Agent \u4e0d\u53ef\u7528",
    );
    expect(document.getElementById("chat-privacy-badge")?.dataset.tone).toBe(
      "danger",
    );
    expect(document.getElementById("chat-privacy-badge")?.textContent).toBe(
      "\u76ee\u6807 Agent \u4e0d\u53ef\u7528",
    );
    expect(document.getElementById("guard-banner")?.hidden).toBe(false);
    expect(document.getElementById("guard-banner")?.textContent).toBe(
      "\u76ee\u6807 Agent \u4e0d\u53ef\u7528",
    );
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);

    // Same for a deleted explicit actor ID when agentsLoaded=true and agents=[]
    stateCb?.({
      ...baseState,
      privacyRulesVersion: 8,
      airgapEnabled: false,
      agents: [],
      agentsLoaded: true,
      selectedAgentActorId: "actor-deleted",
    });
    expect(document.getElementById("chat-privacy-badge")?.dataset.tone).toBe(
      "danger",
    );
    expect(
      (document.getElementById("btn-send") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("catches IPC rejections with optimistic pin rollback, locks double openInMain, and filters null messages/agents", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let stateCb: ((next: unknown) => void) | undefined;
      let resolveOpenMain: ((res: { ok: boolean }) => void) | undefined;
      const openInMain = vi.fn(
        () =>
          new Promise<{ ok: boolean }>((resolve) => {
            resolveOpenMain = resolve;
          }),
      );
      const setPinned = vi.fn(async () => {
        throw new Error("pin failed");
      });
      const cancelRun = vi.fn(async () => {
        throw new Error("cancel failed");
      });
      const toggleOption = vi.fn(async () => {
        throw new Error("toggle failed");
      });
      const repoint = vi.fn(async () => {
        throw new Error("repoint failed");
      });
      const selectAgent = vi.fn(async () => {
        throw new Error("select failed");
      });

      const initialState = {
        stage: "chat",
        theme: "dark",
        platform: "darwin",
        surface: "vibrant",
        connected: true,
        signedIn: true,
        airgapEnabled: false,
        pinned: true,
        includeScreenshot: true,
        includeSurrounding: true,
        agentsLoaded: true,
        agents: [
          null,
          {
            actorId: "actor-1",
            displayName: "Another Me",
            isAnotherMe: true,
            isLocal: true,
          },
          {
            actorId: "actor-2",
            displayName: "Reviewer",
            isAnotherMe: false,
            isLocal: false,
          },
        ],
        selectedAgentActorId: "actor-1",
        sideChatId: "sc-1",
        messages: [
          null,
          { id: "m1", role: "human", body: "Hello" },
          null,
          { id: "m2", role: "agent", body: "World" },
        ],
        activeRun: { status: "working", activityLabel: "Working..." },
        error: null,
      };

      Object.defineProperty(window, "lingerPointChatCard", {
        configurable: true,
        value: {
          platform: "darwin",
          surface: "vibrant",
          shadowInset: 0,
          getState: vi.fn(async () => initialState),
          onState: vi.fn((cb: (next: unknown) => void) => {
            stateCb = cb;
            return () => {
              stateCb = undefined;
            };
          }),
          onLanguageChanged: vi.fn(() => () => undefined),
          onQueryInteractionState: vi.fn(() => () => undefined),
          setInteractionState: vi.fn(),
          resize: vi.fn(),
          close: vi.fn(),
          setPinned,
          cancelRun,
          toggleOption,
          repoint,
          selectAgent,
          openInMain,
        },
      });

      mountShellHtml(rawCard, "en");
      await Promise.resolve();
      await Promise.resolve();

      // Null messages & null agents were filtered cleanly without throwing.
      expect(document.getElementById("chat-stream")?.textContent).toContain(
        "Hello",
      );
      expect(document.getElementById("chat-stream")?.textContent).toContain(
        "World",
      );

      // Pin toggle rolls back optimistic pinned state when setPinned rejects.
      const pinBtn = document.getElementById(
        "btn-chat-pin",
      ) as HTMLButtonElement;
      expect(pinBtn.getAttribute("aria-pressed")).toBe("true");
      pinBtn.click();
      expect(pinBtn.getAttribute("aria-pressed")).toBe("false");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(setPinned).toHaveBeenCalledWith(false);
      expect(pinBtn.getAttribute("aria-pressed")).toBe("true");
      expect(document.getElementById("guard-banner")?.hidden).toBe(false);

      // Double-clicking #btn-open-main invokes openInMain strictly once while in flight.
      const openMainBtn = document.getElementById(
        "btn-open-main",
      ) as HTMLButtonElement;
      openMainBtn.click();
      openMainBtn.click();
      expect(openInMain).toHaveBeenCalledTimes(1);
      expect(openMainBtn.disabled).toBe(true);
      resolveOpenMain?.({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(openMainBtn.disabled).toBe(false);

      // Rejecting cancelRun, repoint, toggleOption, and selectAgent leave zero unhandled rejections.
      document.getElementById("btn-stop")!.click();
      document.getElementById("btn-repoint")!.click();
      document.getElementById("btn-toggle-context")!.click();
      document.getElementById("btn-chat-agent")!.click();
      const agentItems = document.querySelectorAll(
        "#agent-popover .popover-item",
      );
      expect(agentItems.length).toBe(2);
      (agentItems[1] as HTMLButtonElement).click();

      // Pushing malformed messages:[null] via onState also does not throw.
      expect(() =>
        stateCb?.({
          ...initialState,
          messages: [null],
        }),
      ).not.toThrow();

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(cancelRun).toHaveBeenCalled();
      expect(repoint).toHaveBeenCalled();
      expect(toggleOption).toHaveBeenCalled();
      expect(selectAgent).toHaveBeenCalledWith("actor-2");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("catches overlay openPermission and commitRegion IPC rejections without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const openPermission = vi.fn(async () => {
        throw new Error("permission ipc failed");
      });
      const commitRegion = vi.fn(async () => {
        throw new Error("commit region failed");
      });
      Object.defineProperty(window, "lingerPointChatOverlay", {
        configurable: true,
        value: {
          platform: "darwin",
          getState: vi.fn(async () => ({
            stage: "picking",
            theme: "dark",
            accessibilityGranted: false,
            screenRecordingGranted: true,
            displayBounds: { x: 0, y: 0, width: 1280, height: 800 },
            lockedBounds: null,
          })),
          onState: vi.fn(() => () => undefined),
          onLanguageChanged: vi.fn(() => () => undefined),
          hoverAt: vi.fn(async () => null),
          adjustScope: vi.fn(async () => null),
          commitElement: vi.fn(async () => ({ ok: true })),
          commitRegion,
          openPermission,
          cancel: vi.fn(),
        },
      });

      mountShellHtml(rawOverlay, "en");
      await Promise.resolve();
      await Promise.resolve();

      document.getElementById("a11y-open-btn")!.click();
      const stage = document.getElementById("overlay-stage")!;
      stage.dispatchEvent(
        new MouseEvent("pointerdown", {
          button: 0,
          clientX: 20,
          clientY: 20,
          bubbles: true,
        }),
      );
      stage.dispatchEvent(
        new MouseEvent("pointermove", {
          button: 0,
          clientX: 120,
          clientY: 120,
          bubbles: true,
        }),
      );
      stage.dispatchEvent(
        new MouseEvent("pointerup", {
          button: 0,
          clientX: 120,
          clientY: 120,
          bubbles: true,
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(openPermission).toHaveBeenCalledWith("accessibility");
      expect(commitRegion).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each(["en", "zh-CN"] as const)(
    "#3544 (%s): sanitizes INTERNAL_ERROR, unmapped codes, and raw IPC/action errors while preserving known safe localized error codes",
    async (language) => {
      const SYNTHETIC_LEAK =
        "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)";
      const LEAK_TOKENS = [
        "/var/folders",
        "daemon.sock",
        "ENOENT",
        "/app/internal/",
        "connectLocalSocket",
        "ipc.js:142",
      ];
      const expected =
        language === "zh-CN"
          ? {
              submitFailed: zhCN.pointChat.submitFailed,
              localActionFailed: zhCN.pointChat.localActionFailed,
              openInMainFailed: zhCN.pointChat.openInMainFailed,
              privacyExclusionBlockedBanner:
                zhCN.pointChat.privacyExclusionBlockedBanner,
              airgapBlockedBanner: zhCN.pointChat.airgapBlockedBanner,
              draftTargetAgentUnavailable:
                zhCN.pointChat.draftTargetAgentUnavailable,
              localActionNoCapture: zhCN.pointChat.localActionNoCapture,
              localActionCopyFailed: zhCN.pointChat.localActionCopyFailed,
              localActionPrivacyBlocked:
                zhCN.pointChat.localActionPrivacyBlocked,
              localActionNoteUnavailable:
                zhCN.pointChat.localActionNoteUnavailable,
            }
          : {
              submitFailed: String(pointChatMessages.submitFailed.source),
              localActionFailed: String(
                pointChatMessages.localActionFailed.source,
              ),
              openInMainFailed: String(
                pointChatMessages.openInMainFailed.source,
              ),
              privacyExclusionBlockedBanner: String(
                pointChatMessages.privacyExclusionBlockedBanner.source,
              ),
              airgapBlockedBanner: String(
                pointChatMessages.airgapBlockedBanner.source,
              ),
              draftTargetAgentUnavailable: String(
                pointChatMessages.draftTargetAgentUnavailable.source,
              ),
              localActionNoCapture: String(
                pointChatMessages.localActionNoCapture.source,
              ),
              localActionCopyFailed: String(
                pointChatMessages.localActionCopyFailed.source,
              ),
              localActionPrivacyBlocked: String(
                pointChatMessages.localActionPrivacyBlocked.source,
              ),
              localActionNoteUnavailable: String(
                pointChatMessages.localActionNoteUnavailable.source,
              ),
            };

      const submit = vi.fn<
        (input: {
          prompt: string;
        }) => Promise<{ ok: boolean; code?: string; error?: unknown }>
      >(async () => ({ ok: true }));
      const runLocalAction = vi.fn<
        (input: { kind: string }) => Promise<{
          ok: boolean;
          errorCode?: string;
          error?: unknown;
        }>
      >(async () => ({ ok: true }));
      const openInMain = vi.fn<
        () => Promise<{ ok: boolean; code?: string; error?: unknown }>
      >(async () => ({ ok: true }));

      let stateCb: ((s: Record<string, unknown>) => void) | undefined;
      const baseState: Record<string, unknown> = {
        stage: "composer",
        theme: "light",
        platform: "darwin",
        surface: "solid",
        shadowInset: 0,
        connected: true,
        signedIn: true,
        airgapEnabled: false,
        accessibilityGranted: true,
        screenRecordingGranted: true,
        screenRecordingRelaunchRequired: false,
        voiceAvailable: false,
        compactMode: false,
        pinned: true,
        opacity: 1,
        opaqueOnHover: true,
        opacitySupported: true,
        reasoningEffort: "low",
        quickActions: [
          {
            id: "copy_capture",
            kind: "local_copy",
            label: "",
            icon: "copy",
            enabled: true,
            builtIn: true,
          },
          {
            id: "save_note",
            kind: "local_note",
            label: "",
            icon: "note",
            enabled: true,
            builtIn: true,
          },
        ],
        smartActionOrdering: false,
        capture: {
          captureId: "cap-3544",
          capturedAt: "2026-12-31T00:00:00Z",
          mode: "element",
          bounds: { x: 0, y: 0, width: 200, height: 80 },
          displayId: "d1",
          displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
          appName: "Sandbox Editor",
          windowTitle: "notes.md",
          role: "AXTextArea",
          label: "Document editor",
          text: "Sample",
          scopeDepth: 1,
          maxScopeDepth: 1,
          isSecure: false,
          redactedFieldCount: 0,
          secretPatternsRedacted: 0,
        },
        includeScreenshot: true,
        includeSurrounding: true,
        agents: [
          {
            actorId: "agent-local",
            displayName: "Another Me",
            isAnotherMe: true,
            modelLabel: "Local Model",
            isLocal: true,
            supportsVision: true,
            blockedByAirgap: false,
          },
        ],
        agentsLoaded: true,
        selectedAgentActorId: "agent-local",
        sideChatId: null,
        messages: [],
        activeRun: null,
        error: null,
      };

      const consoleErrorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      Object.defineProperty(window, "lingerPointChatCard", {
        configurable: true,
        value: {
          regionLabels,
          platform: "darwin",
          surface: "solid",
          shadowInset: 0,
          getState: vi.fn(async () => baseState),
          onState: vi.fn((cb: (s: Record<string, unknown>) => void) => {
            stateCb = cb;
            return () => undefined;
          }),
          onLanguageChanged: vi.fn(() => () => undefined),
          onQueryInteractionState: vi.fn(() => () => undefined),
          selectAgent: vi.fn(async () => undefined),
          toggleOption: vi.fn(async () => undefined),
          setPinned: vi.fn(async () => undefined),
          setInteractionState: vi.fn(),
          submit,
          runLocalAction,
          cancelRun: vi.fn(async () => undefined),
          recaptureRegion: vi.fn(async () => undefined),
          discardRecapture: vi.fn(async () => undefined),
          repoint: vi.fn(async () => undefined),
          openInMain,
          openSettings: vi.fn(),
          signIn: vi.fn(),
          openPermission: vi.fn(async () => undefined),
          armDictation: vi.fn(async () => false),
          openExternalUrl: vi.fn(async () => true),
          transcribeWav: vi.fn(async () => ({
            ok: false,
            error: SYNTHETIC_LEAK,
          })),
          resize: vi.fn(),
          close: vi.fn(),
        },
      });

      mountShellHtml(rawCard, language);
      await Promise.resolve();
      await Promise.resolve();

      const banner = document.getElementById("guard-banner")!;
      const assertNoLeak = () => {
        expect(banner.hidden).toBe(false);
        const text = banner.textContent ?? "";
        for (const token of LEAK_TOKENS) {
          expect(text).not.toContain(token);
        }
      };

      // Benign initial render stays clean with no banner.
      expect(banner.hidden).toBe(true);

      // 1. cardState.error with INTERNAL_ERROR, unmapped code, missing code, prototype key, and raw string.
      for (const badError of [
        { code: "INTERNAL_ERROR", message: SYNTHETIC_LEAK },
        { code: "UNKNOWN_IPC_FAULT", message: SYNTHETIC_LEAK },
        { message: SYNTHETIC_LEAK },
        { code: "__proto__", message: SYNTHETIC_LEAK },
        { code: "constructor", message: SYNTHETIC_LEAK },
        SYNTHETIC_LEAK,
      ]) {
        stateCb?.({ ...baseState, error: badError });
        assertNoLeak();
        expect(banner.textContent).toBe(expected.submitFailed);
      }

      // 2. Known safe cardState.error codes still map to their exact localized messages.
      for (const [code, expectedText] of [
        ["PRIVACY_EXCLUSION_BLOCKED", expected.privacyExclusionBlockedBanner],
        ["AIRGAP_CLOUD_BLOCKED", expected.airgapBlockedBanner],
        ["AGENT_UNAVAILABLE", expected.draftTargetAgentUnavailable],
        ["NO_CAPTURE", expected.localActionNoCapture],
      ] as const) {
        stateCb?.({
          ...baseState,
          error: { code, message: SYNTHETIC_LEAK },
        });
        assertNoLeak();
        expect(banner.textContent).toBe(expectedText);
      }

      // Clear state error before testing action results.
      stateCb?.({ ...baseState, error: null });
      expect(banner.hidden).toBe(true);

      // 3. submit() returning INTERNAL_ERROR / unmapped error object / raw string / throwing Error.
      const input = document.getElementById(
        "prompt-input",
      ) as HTMLTextAreaElement;
      const sendBtn = document.getElementById("btn-send") as HTMLButtonElement;
      input.value = "Inspect this";
      input.dispatchEvent(new Event("input"));

      for (const res of [
        { ok: false, code: "INTERNAL_ERROR", error: SYNTHETIC_LEAK },
        {
          ok: false,
          error: { code: "UNKNOWN_IPC_FAULT", message: SYNTHETIC_LEAK },
        },
        { ok: false, error: SYNTHETIC_LEAK },
      ]) {
        submit.mockResolvedValueOnce(res);
        sendBtn.click();
        await Promise.resolve();
        await Promise.resolve();
        assertNoLeak();
        expect(banner.textContent).toBe(expected.submitFailed);
      }

      submit.mockRejectedValueOnce(new Error(SYNTHETIC_LEAK));
      sendBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      assertNoLeak();
      expect(banner.textContent).toBe(expected.submitFailed);

      // Known safe submit() code still maps cleanly.
      submit.mockResolvedValueOnce({
        ok: false,
        code: "AIRGAP_CLOUD_BLOCKED",
        error: SYNTHETIC_LEAK,
      });
      sendBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      assertNoLeak();
      expect(banner.textContent).toBe(expected.airgapBlockedBanner);

      // 4. runLocalAction() unmapped / INTERNAL_ERROR vs known safe error codes.
      const copyChip = document.querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="copy_capture"]',
      )!;
      runLocalAction.mockResolvedValueOnce({
        ok: false,
        errorCode: "INTERNAL_ERROR",
        error: SYNTHETIC_LEAK,
      });
      copyChip.click();
      await Promise.resolve();
      await Promise.resolve();
      assertNoLeak();
      expect(banner.textContent).toBe(expected.localActionFailed);

      runLocalAction.mockResolvedValueOnce({
        ok: false,
        errorCode: "COPY_FAILED",
        error: SYNTHETIC_LEAK,
      });
      copyChip.click();
      await Promise.resolve();
      await Promise.resolve();
      assertNoLeak();
      expect(banner.textContent).toBe(expected.localActionCopyFailed);

      const noteChip = document.querySelector<HTMLButtonElement>(
        '.quick-chip[data-action-id="save_note"]',
      )!;
      runLocalAction.mockResolvedValueOnce({
        ok: false,
        errorCode: "NOTE_UNAVAILABLE",
        error: SYNTHETIC_LEAK,
      });
      noteChip.click();
      await Promise.resolve();
      await Promise.resolve();
      assertNoLeak();
      expect(banner.textContent).toBe(expected.localActionNoteUnavailable);

      runLocalAction.mockResolvedValueOnce({
        ok: false,
        errorCode: "PRIVACY_BLOCKED",
        error: SYNTHETIC_LEAK,
      });
      copyChip.click();
      await Promise.resolve();
      await Promise.resolve();
      assertNoLeak();
      expect(banner.textContent).toBe(expected.localActionPrivacyBlocked);

      // 5. openInMain() failure never leaks raw error string.
      openInMain.mockResolvedValueOnce({
        ok: false,
        code: "INTERNAL_ERROR",
        error: SYNTHETIC_LEAK,
      });
      document.getElementById("btn-open-main")!.click();
      await Promise.resolve();
      await Promise.resolve();
      assertNoLeak();
      expect(banner.textContent).toBe(expected.openInMainFailed);

      expect(consoleErrorSpy).not.toHaveBeenCalled();
    },
  );
});

describe("#3600 point-chat malformed payloads", () => {
  it.each(["en", "zh-CN"] as const)(
    "renders missing agent labels, non-string captures, and prototype error codes (%s)",
    async (language) => {
      let pushState!: (next: unknown) => void;
      const leaked =
        "ENOENT /run/mock-host/daemon.sock Bearer sk_synthetic_placeholder";
      const state = {
        stage: "composer",
        connected: true,
        signedIn: true,
        airgapEnabled: false,
        capture: { captureId: "c2", selectedText: 123 },
        agents: [{ actorId: "a1" }],
        selectedAgentActorId: "a1",
        messages: [],
        activeRun: null,
        error: { code: "toString", message: leaked },
      };
      const api = {
        platform: "darwin",
        getState: vi.fn(async () => state),
        onState: (cb: (next: unknown) => void) => {
          pushState = cb;
          return () => undefined;
        },
        onLanguageChanged: () => () => undefined,
        setInteractionState: vi.fn(),
        resize: vi.fn(),
      };
      Object.defineProperty(window, "lingerPointChatCard", {
        configurable: true,
        value: api,
      });
      expect(() => mountShellHtml(rawCard, language)).not.toThrow();
      await Promise.resolve();
      await Promise.resolve();
      expect(() => pushState(state)).not.toThrow();
      const bodyText = document.body.textContent ?? "";
      expect(bodyText).not.toContain(leaked);
      expect(bodyText).not.toContain("[object Object]");
    },
  );
});

describe("#3710 point-chat overlay & card BCP-47 and non-empty catalog hardening", () => {
  it.each(["en", "zh-CN"] as const)(
    "rejects POSIX zh_CN, empty, null-proto, and malformed catalogs in point-chat-card.html (%s)",
    (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      let pushLanguage: ((payload: unknown) => void) | undefined;
      Object.defineProperty(window, "lingerPointChatCard", {
        configurable: true,
        value: {
          platform: "darwin",
          regionLabels,
          getState: vi.fn(async () => null),
          onState: () => () => undefined,
          onLanguageChanged: (cb: (payload: unknown) => void) => {
            pushLanguage = cb;
            return () => undefined;
          },
          setInteractionState: vi.fn(),
          resize: vi.fn(),
        },
      });
      mountShellHtml(rawCard, language);

      const expectedClose =
        language === "zh-CN" ? zhCN.pointChat.close : "Close";
      const validOther = resolvePageMessages(
        pointChatMessages,
        otherLanguage,
      ).messages;
      for (const bad of [
        null,
        { language: "zh_CN", messages: validOther },
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        { language: otherLanguage, messages: { close: ["zh_CN", "Close"] } },
      ]) {
        expect(() => pushLanguage?.(bad)).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(
        document.querySelector('[data-t-title="close"]')?.getAttribute("title"),
      ).toBe(expectedClose);

      pushLanguage?.({
        language: otherLanguage === "zh-CN" ? "zh-cn" : "EN",
        messages: validOther,
      });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(
        document.querySelector('[data-t-title="close"]')?.getAttribute("title"),
      ).toBe(otherLanguage === "zh-CN" ? zhCN.pointChat.close : "Close");
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "rejects POSIX zh_CN, empty, null-proto, and malformed catalogs in point-chat-overlay.html (%s)",
    (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      let pushLanguage: ((payload: unknown) => void) | undefined;
      Object.defineProperty(window, "lingerPointChatOverlay", {
        configurable: true,
        value: {
          platform: "darwin",
          getState: vi.fn(async () => null),
          onState: () => () => undefined,
          onLanguageChanged: (cb: (payload: unknown) => void) => {
            pushLanguage = cb;
            return () => undefined;
          },
        },
      });
      mountShellHtml(rawOverlay, language);

      const expectedHint =
        language === "zh-CN"
          ? zhCN.pointChat.overlayBottomHint
          : "Click an element or drag a region · ↑↓ adjust scope · Esc cancel";
      const validOther = resolvePageMessages(
        pointChatMessages,
        otherLanguage,
      ).messages;
      for (const bad of [
        null,
        { language: "zh_CN", messages: validOther },
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        {
          language: otherLanguage,
          messages: { overlayBottomHint: ["zh_CN", "Hint"] },
        },
      ]) {
        expect(() => pushLanguage?.(bad)).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(
        document.querySelector('[data-t="overlayBottomHint"]')?.textContent,
      ).toBe(expectedHint);

      pushLanguage?.({
        language: otherLanguage === "zh-CN" ? "zh-cn" : "EN",
        messages: validOther,
      });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(
        document.querySelector('[data-t="overlayBottomHint"]')?.textContent,
      ).toBe(
        otherLanguage === "zh-CN"
          ? zhCN.pointChat.overlayBottomHint
          : "Click an element or drag a region · ↑↓ adjust scope · Esc cancel",
      );
    },
  );
});
