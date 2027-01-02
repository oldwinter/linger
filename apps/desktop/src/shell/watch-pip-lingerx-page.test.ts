// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import {
  localizePage,
  resolvePageMessages,
  type ResolvedPageMessages,
} from "../i18n/page.js";
import {
  DEFAULT_WATCH_PIP_PREFERENCES,
  type WatchPipItem,
  type WatchPipWindowSnapshot,
} from "../shared/watch-pip-api.js";
import { watchPipMessages } from "./watch-pip-lingerx.messages.js";

const shellFile = (name: string): string =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );

const rawPage = shellFile("watch-pip-lingerx.html");
const messagesRuntime = shellFile("messages.html");

const VALID_FRAME =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS";

function makeItem(overrides: Partial<WatchPipItem> = {}): WatchPipItem {
  return {
    sessionId: "ok-1",
    roomId: "room-1",
    state: "browsing",
    domain: "github.com",
    pageTitle: "GitHub",
    stepSummary: "Opening github.com",
    cursor: {
      x: 320,
      y: 200,
      viewportWidth: 1280,
      viewportHeight: 800,
      action: "click",
      seq: 1,
    },
    frameSeq: 1,
    frameDataUrl: VALID_FRAME,
    frameWidth: 1280,
    frameHeight: 800,
    canTakeOver: true,
    interactive: false,
    privacyVeil: false,
    completing: false,
    updatedAt: "2026-12-26T00:00:00Z",
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<WatchPipWindowSnapshot> = {},
): WatchPipWindowSnapshot {
  return {
    theme: "dark",
    items: [makeItem()],
    selectedSessionId: "ok-1",
    airgapPaused: false,
    locked: false,
    preferences: DEFAULT_WATCH_PIP_PREFERENCES,
    ...overrides,
  };
}

function mountWatchPipPage(options?: {
  readonly language?: "en" | "zh-CN";
  readonly initial?: WatchPipWindowSnapshot;
}) {
  const language = options?.language ?? "en";
  const initial = options?.initial ?? makeSnapshot();
  let stateListener: ((snap: WatchPipWindowSnapshot) => void) | undefined;
  let langListener: ((payload: ResolvedPageMessages) => void) | undefined;

  const focusRoom = vi.fn();
  const takeover = vi.fn();
  const stop = vi.fn();
  const select = vi.fn();
  const dismiss = vi.fn();
  const openMenu = vi.fn();

  Object.defineProperty(window, "lingerWatchPip", {
    configurable: true,
    value: {
      platform: "darwin",
      getSnapshot: vi.fn(async () => initial),
      onStateChanged: vi.fn((cb: (snap: WatchPipWindowSnapshot) => void) => {
        stateListener = cb;
        return () => {
          stateListener = undefined;
        };
      }),
      onLanguageChanged: vi.fn(
        (cb: (payload: ResolvedPageMessages) => void) => {
          langListener = cb;
          return () => {
            langListener = undefined;
          };
        },
      ),
      focusRoom,
      takeover,
      stop,
      select,
      dismiss,
      openMenu,
    },
  });

  const localized = localizePage(
    rawPage,
    messagesRuntime,
    watchPipMessages,
    language,
  );
  document.documentElement.innerHTML = localized;
  document.documentElement.lang = language;
  const scripts = [...document.querySelectorAll("script")].filter(
    (s) => !s.type || s.type === "text/javascript",
  );
  for (const script of scripts) {
    // Evaluate inline shell script inside jsdom.
    window.eval(script.textContent ?? "");
  }

  return {
    pushState: (snap: WatchPipWindowSnapshot) => stateListener?.(snap),
    pushLanguage: (lang: "en" | "zh-CN") =>
      langListener?.(resolvePageMessages(watchPipMessages, lang)),
    pushRawLanguage: (payload: unknown) =>
      langListener?.(payload as ResolvedPageMessages),
    focusRoom,
    takeover,
    stop,
    select,
    dismiss,
    openMenu,
  };
}

describe("watch-pip-lingerx.html", () => {
  afterEach(() => {
    document.documentElement.innerHTML = "";
    Reflect.deleteProperty(window, "lingerWatchPip");
  });

  it("renders single-session resting view without multi-stack bar and wires control actions", async () => {
    const page = mountWatchPipPage();
    await Promise.resolve();

    const img = document.getElementById("pip-frame") as HTMLImageElement;
    expect(img.hidden).toBe(false);
    expect(img.getAttribute("src")).toBe(VALID_FRAME);
    expect(document.getElementById("pip-stack-bar")?.hidden).toBe(true);
    expect(document.getElementById("pip-status-domain")?.textContent).toBe(
      "github.com",
    );

    document.getElementById("pip-btn-takeover")?.click();
    expect(page.takeover).toHaveBeenCalledWith("ok-1");

    document.getElementById("pip-btn-focus")?.click();
    expect(page.focusRoom).toHaveBeenCalledWith("ok-1");

    document.getElementById("pip-btn-stop")?.click();
    expect(page.stop).toHaveBeenCalledWith("ok-1");

    document.getElementById("pip-btn-close")?.click();
    expect(page.dismiss).toHaveBeenCalledWith("ok-1");

    window.dispatchEvent(new MouseEvent("contextmenu", { cancelable: true }));
    expect(page.openMenu).toHaveBeenCalledTimes(1);
  });

  it("renders multi-session chip bar and switches selection on click", async () => {
    const page = mountWatchPipPage({
      initial: makeSnapshot({
        items: [
          makeItem({
            sessionId: "ok-1",
            domain: "github.com",
            envColor: "#3b82f6",
          }),
          makeItem({
            sessionId: "ok-2",
            domain: "linear.app",
            envColor: "#10b981",
          }),
        ],
        selectedSessionId: "ok-1",
      }),
    });
    await Promise.resolve();

    const bar = document.getElementById("pip-stack-bar")!;
    expect(bar.hidden).toBe(false);
    const chips = [...bar.querySelectorAll("button")];
    expect(chips).toHaveLength(2);
    chips[1]!.click();
    expect(page.select).toHaveBeenCalledWith("ok-2");
  });

  it("renders frosted privacy veil with zero frame src on sensitive login/2FA and Flight Mode card", async () => {
    const page = mountWatchPipPage();
    await Promise.resolve();

    page.pushState(
      makeSnapshot({
        items: [
          makeItem({
            state: "needs_takeover",
            privacyVeil: true,
            privacyReason: "two_factor",
            frameDataUrl: undefined,
          }),
        ],
      }),
    );

    const img = document.getElementById("pip-frame") as HTMLImageElement;
    expect(img.hidden).toBe(true);
    expect(img.getAttribute("src")).toBeNull();
    expect(document.getElementById("pip-privacy-veil")?.hidden).toBe(false);

    document.getElementById("pip-veil-takeover")?.click();
    expect(page.takeover).toHaveBeenCalledWith("ok-1");

    // Flight Mode pause card
    page.pushState(
      makeSnapshot({
        items: [],
        airgapPaused: true,
      }),
    );
    expect(document.getElementById("pip-flight-card")?.hidden).toBe(false);
    document.getElementById("pip-flight-close")?.click();
    expect(page.dismiss).toHaveBeenCalled();

    // Completing exit animation class + live zh-CN language switch
    page.pushLanguage("zh-CN");
    page.pushState(
      makeSnapshot({
        theme: "light",
        items: [makeItem({ completing: true })],
      }),
    );
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(
      document.getElementById("pip-root")?.classList.contains("is-completing"),
    ).toBe(true);
  });

  it("marks emergency Stop, Take Over, and Close controls with explicit Voice Mode safety markers", async () => {
    mountWatchPipPage();
    await Promise.resolve();

    const hoverStop = document.getElementById("pip-btn-stop");
    const veilStop = document.getElementById("pip-veil-stop");
    const hoverTakeover = document.getElementById("pip-btn-takeover");
    const veilTakeover = document.getElementById("pip-veil-takeover");
    const hoverClose = document.getElementById("pip-btn-close");
    const flightClose = document.getElementById("pip-flight-close");

    expect(hoverStop?.getAttribute("data-voice-risk")).toBe("never");
    expect(veilStop?.getAttribute("data-voice-risk")).toBe("never");
    expect(hoverTakeover?.getAttribute("data-voice-risk")).toBe("never");
    expect(veilTakeover?.getAttribute("data-voice-risk")).toBe("never");
    expect(hoverClose?.hasAttribute("data-voice-close")).toBe(true);
    expect(flightClose?.hasAttribute("data-voice-close")).toBe(true);
  });

  it("renders cross-platform CUA badge, 1200ms input-yield notice, and 4s watchdog degraded banner", async () => {
    const page = mountWatchPipPage();
    await Promise.resolve();

    page.pushState(
      makeSnapshot({
        items: [
          makeItem({
            sessionId: "cua-watch:notes",
            sourceKind: "cua",
            appName: "Notes",
            bundleId: "com.apple.Notes",
            feedStatus: "input_yield",
            inputYieldActive: true,
            feedDegraded: false,
            stepSummary: "Typing in Notes",
          }),
        ],
        selectedSessionId: "cua-watch:notes",
      }),
    );

    const cuaBadge = document.getElementById("pip-source-badge");
    const yieldNotice = document.getElementById("pip-feed-notice");
    const watchdogBanner = document.getElementById("pip-watchdog-banner");
    expect(cuaBadge?.hidden).toBe(false);
    expect(cuaBadge?.textContent).toBe("Desktop");
    expect(document.getElementById("pip-status-domain")?.textContent).toBe(
      "Notes",
    );
    expect(yieldNotice?.hidden).toBe(false);
    expect(watchdogBanner?.hidden).toBe(true);

    // 4s watchdog timeout shows degraded banner while keeping Take Over & Stop interactive.
    page.pushState(
      makeSnapshot({
        items: [
          makeItem({
            sessionId: "cua-watch:notes",
            sourceKind: "cua",
            appName: "Notes",
            feedStatus: "watchdog_timeout",
            feedDegraded: true,
            inputYieldActive: false,
          }),
        ],
        selectedSessionId: "cua-watch:notes",
      }),
    );
    expect(yieldNotice?.hidden).toBe(true);
    expect(watchdogBanner?.hidden).toBe(false);
    document.getElementById("pip-btn-stop")?.click();
    expect(page.stop).toHaveBeenCalledWith("cua-watch:notes");
  });

  it("handles getSnapshot rejection and null/malformed items without unhandled rejection or crash", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let stateListener: ((snap: unknown) => void) | undefined;
      Object.defineProperty(window, "lingerWatchPip", {
        configurable: true,
        value: {
          platform: "darwin",
          getSnapshot: vi.fn(async () => {
            throw new Error("ipc failed");
          }),
          onStateChanged: vi.fn((cb: (snap: unknown) => void) => {
            stateListener = cb;
            return () => {
              stateListener = undefined;
            };
          }),
          onLanguageChanged: vi.fn(() => () => undefined),
          focusRoom: vi.fn(),
          takeover: vi.fn(),
          stop: vi.fn(),
          select: vi.fn(),
          dismiss: vi.fn(),
          openMenu: vi.fn(),
        },
      });

      const localized = localizePage(
        rawPage,
        messagesRuntime,
        watchPipMessages,
        "en",
      );
      document.documentElement.innerHTML = localized;
      const scripts = [...document.querySelectorAll("script")].filter(
        (s) => !s.type || s.type === "text/javascript",
      );
      for (const script of scripts) {
        window.eval(script.textContent ?? "");
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
      expect(document.getElementById("pip-empty")?.hidden).toBe(false);
      expect(
        document.getElementById("pip-stage")?.classList.contains("is-empty"),
      ).toBe(true);

      // Push null snapshot and items:[null] -> must degrade to empty state without TypeError.
      expect(() => stateListener?.(null)).not.toThrow();
      expect(document.getElementById("pip-empty")?.hidden).toBe(false);

      expect(() =>
        stateListener?.({
          selectedSessionId: "s1",
          items: [null],
        }),
      ).not.toThrow();
      expect(document.getElementById("pip-empty")?.hidden).toBe(false);
      expect(document.getElementById("pip-frame")?.hidden).toBe(true);

      // Mixed [null, validItem] skips null and renders the valid item cleanly.
      const valid = makeItem({ sessionId: "ok-valid", domain: "example.com" });
      expect(() =>
        stateListener?.({
          theme: "dark",
          selectedSessionId: "ok-valid",
          items: [null, valid],
        }),
      ).not.toThrow();
      expect(document.getElementById("pip-empty")?.hidden).toBe(true);
      expect(document.getElementById("pip-status-domain")?.textContent).toBe(
        "example.com",
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each(["en", "zh-CN"] as const)(
    "rejects POSIX zh_CN, empty, null-proto, and malformed catalogs without corrupting Watch PiP labels (#3710, %s)",
    async (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      const page = mountWatchPipPage({ language });
      await Promise.resolve();

      const expectedTakeOver =
        language === "zh-CN" ? zhCN.watchPip.takeOverAction : "Take Over";
      const validOther = resolvePageMessages(
        watchPipMessages,
        otherLanguage,
      ).messages;

      for (const bad of [
        null,
        { language: "zh_CN", messages: validOther },
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        {
          language: otherLanguage,
          messages: { takeOverAction: ["zh_CN", "Take Over"] },
        },
      ]) {
        expect(() => page.pushRawLanguage(bad)).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(
        document.getElementById("pip-btn-takeover")?.textContent?.trim(),
      ).toBe(expectedTakeOver);

      page.pushRawLanguage({
        language: otherLanguage === "zh-CN" ? "zh-cn" : "EN",
        messages: validOther,
      });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(
        document.getElementById("pip-btn-takeover")?.textContent?.trim(),
      ).toBe(
        otherLanguage === "zh-CN" ? zhCN.watchPip.takeOverAction : "Take Over",
      );
    },
  );
});
