// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import placementLabels from "../i18n/locales/quick-panel-display.json" with { type: "json" };
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import type { QuickPanelDisplayState } from "../shared/quick-note.js";
import {
  localizePage,
  resolvePageMessages,
  type ResolvedPageMessages,
} from "../i18n/page.js";
import { quickNoteMessages } from "./quick-note.messages.js";

const shellFile = (name: string): string =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );

const rawPage = shellFile("quick-note.html");
const messagesRuntime = shellFile("messages.html");

interface MountOptions {
  getPlacement?: () => Promise<QuickPanelDisplayState>;
  language?: "en" | "zh-CN";
  platform?: string;
  submitResult?: { ok: true } | { ok: false; message: string };
  apiOverrides?: Record<string, unknown>;
}

function mountQuickNote(options: MountOptions = {}) {
  const language = options.language ?? "en";
  const submit = vi.fn(
    async (_text: string) => options.submitResult ?? ({ ok: true } as const),
  );
  const cancel = vi.fn();
  const cancelAutoClose = vi.fn();
  const setAutoClosePaused = vi.fn();
  const setPlacement = vi.fn();
  const resize = vi.fn();
  let pushPlacement!: (state: QuickPanelDisplayState) => void;
  let langListener: ((payload: ResolvedPageMessages) => void) | undefined;

  Object.defineProperty(window, "lingerQuickNote", {
    configurable: true,
    value: {
      platform: options.platform ?? "darwin",
      placementLabels,
      getPlacement: options.getPlacement,
      onPlacementChanged: (cb: typeof pushPlacement) => {
        pushPlacement = cb;
      },
      setPlacement,
      resize,
      submit,
      cancel,
      cancelAutoClose,
      setAutoClosePaused,
      ...options.apiOverrides,
      onLanguageChanged: (cb: (payload: ResolvedPageMessages) => void) => {
        langListener = cb;
        return () => {
          langListener = undefined;
        };
      },
    },
  });

  const page = localizePage(
    rawPage,
    messagesRuntime,
    quickNoteMessages,
    language,
  );
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/u.exec(page);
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

  return {
    submit,
    cancel,
    cancelAutoClose,
    setAutoClosePaused,
    pushPlacement,
    setPlacement,
    resize,
    pushUnknownLanguage: () =>
      langListener?.({
        ...resolvePageMessages(quickNoteMessages, "en"),
        language: "unknown" as ResolvedPageMessages["language"],
      }),
    pushLanguage: (nextLang: "en" | "zh-CN") => {
      langListener?.(resolvePageMessages(quickNoteMessages, nextLang));
    },
    pushRawLanguage: (payload: unknown) => {
      langListener?.(payload as ResolvedPageMessages);
    },
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

let storage: Storage;
const registeredListeners: {
  target: EventTarget;
  type: string;
  listener: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
}[] = [];
const origDocAdd = document.addEventListener.bind(document);
const origWinAdd = window.addEventListener.bind(window);

beforeEach(() => {
  storage = createMemoryStorage();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: storage,
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  document.body.innerHTML = "";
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
  storage.clear();
  vi.restoreAllMocks();
});

describe("quick-note.html draft safety, UX controls, and live language update", () => {
  const placement = {
    choice: "cursor",
    displays: [
      { id: 42, label: "Studio", width: 1440, height: 900, primary: true },
    ],
  } as const;

  it("reveals display choices from the boot pull alone and collapses before each move", async () => {
    let frame!: FrameRequestCallback;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frame = cb;
      return 1;
    });
    const getPlacement = vi.fn(async () => placement);
    const f = mountQuickNote({ getPlacement });
    await vi.waitFor(() =>
      expect(document.getElementById("display-trigger")!.hidden).toBe(false),
    );
    expect(getPlacement).toHaveBeenCalledOnce();
    const trigger = document.getElementById("display-trigger")!;
    const menu = document.getElementById("display-menu")!;
    Object.defineProperty(menu, "scrollHeight", { value: 300 });
    for (const [index, choice] of ["cursor", "focused", 42].entries()) {
      trigger.click();
      frame(0);
      expect(menu.hidden).toBe(false);
      expect(f.resize).toHaveBeenLastCalledWith(404);
      const items = menu.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]',
      );
      expect(items).toHaveLength(3);
      expect(items[0]!.textContent).toContain(placementLabels.en.cursor);
      expect(items[1]!.textContent).toContain(placementLabels.en.focused);
      expect(items[2]!.textContent).toContain("Studio");
      expect(items[2]!.textContent).toContain("1440 × 900");
      items[index]!.click();
      expect(menu.hidden).toBe(true);
      expect(f.resize).toHaveBeenLastCalledWith(236);
      expect(f.setPlacement).toHaveBeenLastCalledWith(choice);
      expect(f.resize.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        f.setPlacement.mock.invocationCallOrder.at(-1)!,
      );
    }
  });

  it("hydrates from push alone and shows a disconnected pin even in an unknown locale", () => {
    const f = mountQuickNote({ language: "zh-CN" });
    const trigger = document.getElementById("display-trigger")!;
    expect(trigger.hidden).toBe(true);
    f.pushPlacement(placement);
    expect(trigger.hidden).toBe(false);
    expect(trigger.title).toContain(placementLabels["zh-CN"].cursor);
    f.pushUnknownLanguage();
    f.pushPlacement({
      ...placement,
      choice: 73,
      unavailable: { label: "Travel", index: 2 },
    });
    trigger.click();
    expect(trigger.dataset.fallback).toBe("true");
    const status = document.querySelector('#display-menu [role="status"]')!;
    expect(status.textContent).toContain("Travel");
    expect(status.textContent).toContain(placementLabels.en.fallback);
    f.pushPlacement(placement);
    expect(document.querySelector('#display-menu [role="status"]')).toBeNull();
  });

  it("keeps the latest push when the initial reply arrives late", async () => {
    const f = mountQuickNote({ getPlacement: async () => placement });
    f.pushPlacement({ ...placement, choice: "focused" });
    await Promise.resolve();
    expect(document.getElementById("display-trigger")!.title).toContain(
      placementLabels.en.focused,
    );
  });

  it("reserves 104px in #display-menu max-height so the footer actions stay clear", () => {
    const normalized = rawPage.replace(/\r\n/gu, "\n");
    const displayMenuRule = /#display-menu\s*\{[\s\S]*?\}/u.exec(
      normalized,
    )?.[0];
    expect(displayMenuRule).toBeDefined();
    expect(displayMenuRule).toContain("top: 46px;");
    expect(displayMenuRule).toContain("max-height: calc(100% - 104px);");
  });

  it("handles null or malformed displays without throwing and recovers on valid placement pushes", () => {
    const f = mountQuickNote();
    const trigger = document.getElementById("display-trigger")!;
    const menu = document.getElementById("display-menu")!;

    expect(() =>
      f.pushPlacement(null as unknown as QuickPanelDisplayState),
    ).not.toThrow();
    expect(trigger.hidden).toBe(true);

    expect(() =>
      f.pushPlacement({
        choice: "cursor",
        displays: null,
      } as unknown as QuickPanelDisplayState),
    ).not.toThrow();
    expect(trigger.hidden).toBe(false);
    expect(menu.querySelectorAll('[role="menuitemradio"]')).toHaveLength(2);

    expect(() =>
      f.pushPlacement({
        choice: "focused",
        displays: "invalid",
      } as unknown as QuickPanelDisplayState),
    ).not.toThrow();
    expect(menu.querySelectorAll('[role="menuitemradio"]')).toHaveLength(2);

    expect(() =>
      f.pushPlacement({
        choice: 42,
        displays: [
          null,
          { id: 42, label: "Studio", width: 1440, height: 900, primary: true },
        ],
      } as unknown as QuickPanelDisplayState),
    ).not.toThrow();
    const items = menu.querySelectorAll<HTMLButtonElement>(
      '[role="menuitemradio"]',
    );
    expect(items).toHaveLength(3);
    expect(items[2]!.textContent).toContain("Studio");
    expect(items[2]!.textContent).toContain("1440 × 900");
    expect(trigger.title).toContain(`${placementLabels.en.display} 1`);
  });

  it("sanitizes hostile, duplicate, and invalid display entries before storing and across locale switches", () => {
    const f = mountQuickNote({ language: "en" });
    const trigger = document.getElementById("display-trigger")!;
    const menu = document.getElementById("display-menu")!;
    const hostileLabel = { toString: null };

    expect(() =>
      f.pushPlacement({
        choice: "cursor",
        displays: [
          {},
          [],
          { id: "cursor", label: "Bogus" },
          { id: -1, label: "Neg" },
          { id: 5, label: hostileLabel },
          { id: 42, label: "Studio", index: 1, primary: true },
          { id: 42, label: "Dup", index: 2 },
        ],
        unavailable: { id: 99, label: hostileLabel },
      } as unknown as QuickPanelDisplayState),
    ).not.toThrow();

    expect(() => f.pushLanguage("zh-CN")).not.toThrow();
    expect(() => f.pushUnknownLanguage()).not.toThrow();
    expect(() => f.pushLanguage("en")).not.toThrow();

    trigger.click();
    const items = [
      ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ];
    expect(items).toHaveLength(4);
    expect(
      items.filter((item) => item.getAttribute("aria-checked") === "true"),
    ).toHaveLength(1);
    expect(menu.textContent).not.toContain("Bogus");
    expect(menu.textContent).not.toContain("Neg");
    expect(menu.textContent).not.toContain("Dup");
    expect(items[2]!.textContent).toBe(`${placementLabels.en.display} 1`);
    expect(items[3]!.textContent).toContain("Studio");
    expect(items[3]!.textContent).toContain(placementLabels.en.primary);

    items[3]!.click();
    expect(f.setPlacement).toHaveBeenLastCalledWith(42);

    // Subsequent valid placement push recovers cleanly.
    f.pushPlacement({
      choice: 42,
      displays: [
        { id: 42, label: "Studio", width: 1440, height: 900, primary: true },
      ],
    });
    expect(trigger.dataset.fallback).toBe("false");
    expect(document.querySelector('#display-menu [role="status"]')).toBeNull();
    const recovered = menu.querySelectorAll<HTMLButtonElement>(
      '[role="menuitemradio"]',
    );
    expect(recovered).toHaveLength(3);
    expect(recovered[2]!.textContent).toContain("1440 × 900");
  });

  it("requires strict boolean primary and drops stale unavailable unless a fixed choice is genuinely missing", () => {
    const f = mountQuickNote({ language: "en" });
    const trigger = document.getElementById("display-trigger")!;
    const menu = document.getElementById("display-menu")!;

    expect(() =>
      f.pushPlacement({
        choice: "cursor",
        displays: [
          { id: 2, label: "Left", primary: "false" },
          { id: 3, label: "Right", primary: true },
        ],
        unavailable: { label: { toString: null }, index: 0 },
      } as unknown as QuickPanelDisplayState),
    ).not.toThrow();

    trigger.click();
    const items = [
      ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ];
    expect(items).toHaveLength(4);
    const primaryItems = items.filter((item) =>
      item.textContent?.includes(placementLabels.en.primary),
    );
    expect(primaryItems).toHaveLength(1);
    expect(primaryItems[0]).toBe(items[3]);
    expect(items[2]!.textContent).not.toContain(placementLabels.en.primary);
    expect(trigger.dataset.fallback).toBe("false");
    expect(document.querySelector('#display-menu [role="status"]')).toBeNull();
    expect(trigger.title).toBe(
      `${placementLabels.en.title} · ${placementLabels.en.cursor}`,
    );
    const checked = items.filter(
      (item) => item.getAttribute("aria-checked") === "true",
    );
    expect(checked).toHaveLength(1);
    expect(checked[0]!.textContent).toBe(placementLabels.en.cursor);
    expect(trigger.title).toContain(checked[0]!.textContent);

    // Present fixed display also drops stale unavailable metadata.
    f.pushPlacement({
      choice: 3,
      displays: [
        { id: 2, label: "Left", width: 1440, height: 900, primary: false },
        { id: 3, label: "Right", width: 2560, height: 1440, primary: true },
      ],
      unavailable: { label: "Stale", index: 1 },
    });
    expect(trigger.dataset.fallback).toBe("false");
    expect(document.querySelector('#display-menu [role="status"]')).toBeNull();

    // Genuinely missing fixed choice with omitted label and index renders disconnected fallback cleanly.
    f.pushPlacement({
      choice: 99,
      displays: [
        { id: 2, label: "Left", width: 1440, height: 900, primary: false },
        { id: 3, label: "Right", width: 2560, height: 1440, primary: true },
      ],
      unavailable: {},
    });
    expect(trigger.dataset.fallback).toBe("true");
    const status = document.querySelector('#display-menu [role="status"]')!;
    expect(status).not.toBeNull();
    expect(status.textContent).toBe(
      `${placementLabels.en.fixed} · ${placementLabels.en.offline} · ${placementLabels.en.fallback}`,
    );
    expect(trigger.title).toBe(
      `${placementLabels.en.title} · ${placementLabels.en.fixed} · ${placementLabels.en.offline}`,
    );

    // Genuinely missing fixed choice with hostile unavailable fields sanitizes safely without throwing.
    expect(() =>
      f.pushPlacement({
        choice: 99,
        displays: [
          { id: 2, label: "Left", width: 1440, height: 900, primary: false },
          { id: 3, label: "Right", width: 2560, height: 1440, primary: true },
        ],
        unavailable: { label: { toString: null }, index: 0 },
      } as unknown as QuickPanelDisplayState),
    ).not.toThrow();
    expect(trigger.dataset.fallback).toBe("true");
    expect(
      document.querySelector('#display-menu [role="status"]')!.textContent,
    ).toBe(
      `${placementLabels.en.fixed} · ${placementLabels.en.offline} · ${placementLabels.en.fallback}`,
    );
  });

  it("shows OS-aware shortcut hints, persists drafts across Esc/Cancel, and allows clearing restored drafts", () => {
    const first = mountQuickNote({ platform: "darwin" });
    expect(document.getElementById("shortcut-hint")?.textContent).toBe(
      "⌘↵ to save · Esc to close",
    );

    const textarea = document.getElementById("note") as HTMLTextAreaElement;
    textarea.value = "Draft thought to keep";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    // Pressing Escape preserves the draft locally and requests window close.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(localStorage.getItem("linger.quick-note.draft:v1")).toBe(
      "Draft thought to keep",
    );

    // Reopening restores the draft, reveals the restored pill, and Clear wipes it.
    const second = mountQuickNote({ platform: "win32" });
    expect(document.getElementById("shortcut-hint")?.textContent).toBe(
      "Ctrl+Enter to save · Esc to close",
    );
    const restoredTextarea = document.getElementById(
      "note",
    ) as HTMLTextAreaElement;
    expect(restoredTextarea.value).toBe("Draft thought to keep");
    expect(document.getElementById("draft-pill")?.hidden).toBe(false);

    document.getElementById("clear-draft")!.click();
    expect(restoredTextarea.value).toBe("");
    expect(document.getElementById("draft-pill")?.hidden).toBe(true);
    expect(localStorage.getItem("linger.quick-note.draft:v1")).toBeNull();

    // Explicit Cancel button also closes cleanly.
    document.getElementById("cancel")!.click();
    expect(second.cancel).toHaveBeenCalledOnce();
  });

  it("cancels auto-close on new input after a successful save and updates language in place without wiping draft", async () => {
    const mounted = mountQuickNote({ platform: "darwin" });
    const textarea = document.getElementById("note") as HTMLTextAreaElement;
    const saveBtn = document.getElementById("save") as HTMLButtonElement;

    textarea.value = "First saved note";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    saveBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(mounted.submit).toHaveBeenCalledWith("First saved note");
    expect(textarea.value).toBe("");
    expect(localStorage.getItem("linger.quick-note.draft:v1")).toBeNull();

    // Typing a second note immediately cancels the auto-close timer.
    textarea.value = "Second note in progress";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(mounted.cancelAutoClose).toHaveBeenCalledOnce();

    // Switching language updates UI strings in place without losing textarea text.
    mounted.pushLanguage("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.querySelector('label[for="note"]')?.textContent).toBe(
      zhCN.quickNote.label,
    );
    expect(document.getElementById("cancel")?.textContent).toBe(
      zhCN.quickNote.cancel,
    );
    expect(textarea.value).toBe("Second note in progress");
  });

  it("shows the character counter near the 20,000-character limit and blocks oversized submits", () => {
    const mounted = mountQuickNote({ platform: "darwin" });
    const textarea = document.getElementById("note") as HTMLTextAreaElement;
    const counter = document.getElementById("char-count")!;
    const saveBtn = document.getElementById("save") as HTMLButtonElement;

    expect(counter.hidden).toBe(true);

    textarea.value = "a".repeat(16_000);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(counter.hidden).toBe(false);
    expect(counter.dataset.tone).toBeUndefined();
    expect(saveBtn.disabled).toBe(false);

    textarea.value = "a".repeat(20_005);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(counter.dataset.tone).toBe("error");
    expect(saveBtn.disabled).toBe(true);

    saveBtn.click();
    expect(mounted.submit).not.toHaveBeenCalled();
  });

  it("clarifies Save draft & close vs Clear button and pauses auto-close while hovering after save", async () => {
    const mounted = mountQuickNote({ platform: "darwin", language: "en" });
    const textarea = document.getElementById("note") as HTMLTextAreaElement;
    const cancelBtn = document.getElementById("cancel") as HTMLButtonElement;
    const clearBtn = document.getElementById("clear") as HTMLButtonElement;
    const saveBtn = document.getElementById("save") as HTMLButtonElement;
    const mainEl = document.querySelector("main")!;

    expect(cancelBtn.textContent).toBe("Save draft & close");
    expect(clearBtn.hidden).toBe(true);

    // Typing shows the lightweight Clear action; clicking it genuinely discards the draft.
    textarea.value = "Temporary scratch text";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(clearBtn.hidden).toBe(false);
    expect(clearBtn.textContent).toBe("Clear");
    expect(localStorage.getItem("linger.quick-note.draft:v1")).toBe(
      "Temporary scratch text",
    );

    clearBtn.click();
    expect(textarea.value).toBe("");
    expect(clearBtn.hidden).toBe(true);
    expect(localStorage.getItem("linger.quick-note.draft:v1")).toBeNull();

    // Saving succeeds -> hovering pauses auto-close, leaving resumes it.
    textarea.value = "Confirmed thought";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    saveBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(clearBtn.hidden).toBe(true);

    mainEl.dispatchEvent(new MouseEvent("mouseenter"));
    expect(mounted.setAutoClosePaused).toHaveBeenLastCalledWith(true);

    mainEl.dispatchEvent(new MouseEvent("mouseleave"));
    expect(mounted.setAutoClosePaused).toHaveBeenLastCalledWith(false);

    // zh-CN localizes Save draft & close and Clear cleanly.
    mounted.pushLanguage("zh-CN");
    expect(cancelBtn.textContent).toBe(zhCN.quickNote.cancel);
    expect(clearBtn.textContent).toBe(zhCN.quickNote.clearDraft);
  });

  it("supports Ask mode preview with safe Markdown rendering and Cmd+O promote to Side Chat", async () => {
    let modeListener: ((mode: "ask" | "dispatch" | "note") => void) | undefined;
    const askStart = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        sideChatId: "sc-preview-1",
        title: "Explain build error",
        reasoningEffortOverride: "low",
        runStatus: "idle" as const,
        messages: [
          {
            id: "m1",
            authorKind: "human" as const,
            authorName: "You",
            body: "Explain build error",
            createdAt: "2026-12-09T12:00:00Z",
          },
          {
            id: "m2",
            authorKind: "agent" as const,
            authorName: "Another Me",
            body: "Check `<img src=x onerror=alert(1)>` and **main.ts**.",
            createdAt: "2026-12-09T12:00:01Z",
          },
        ],
      },
    }));
    const askPromote = vi.fn(async () => ({ ok: true as const }));
    const getContext = vi.fn(async () => ({
      connected: true,
      signedIn: true,
      anotherMeAvailable: true,
      anotherMeName: "Another Me",
      anotherMeRoomId: "room-am",
      model: "claude-opus-4-6",
      allowedReasoningEfforts: ["low", "medium", "high"],
      askReasoningEffort: "low",
      recentQuickAsks: [],
    }));
    const resize = vi.fn();

    mountQuickNote({ platform: "darwin" });
    Object.assign(
      (
        window as unknown as {
          lingerQuickNote: Record<string, unknown>;
        }
      ).lingerQuickNote,
      {
        getContext,
        askStart,
        askPromote,
        resize,
        askStopPolling: vi.fn(),
        onModeChanged: (cb: (mode: "ask" | "dispatch" | "note") => void) => {
          modeListener = cb;
          return () => {
            modeListener = undefined;
          };
        },
      },
    );
    // Switch to Ask mode via tab click (triggers refreshContext & Ask UI).
    document.getElementById("tab-ask")!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(getContext).toHaveBeenCalled();

    const textarea = document.getElementById("note") as HTMLTextAreaElement;
    textarea.value = "Explain build error";
    textarea.focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(askStart).toHaveBeenCalledWith({
      prompt: "Explain build error",
      reasoningEffort: "low",
    });
    expect(document.getElementById("preview-pane")?.hidden).toBe(false);
    // Safe DOM rendering: no <img> injected from Markdown.
    expect(document.querySelectorAll("#preview-messages img")).toHaveLength(0);
    expect(document.getElementById("preview-messages")?.textContent).toContain(
      "main.ts",
    );

    // Cmd+O promotes the preview into Another Me Side Chat.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "o", metaKey: true, bubbles: true }),
    );
    await Promise.resolve();
    expect(askPromote).toHaveBeenCalledWith("sc-preview-1");
    expect(modeListener).toBeUndefined();
  });

  it("supports Raycast keyboard flow: arrow selection in recent asks, Cmd+K actions popover with Esc back-step, effort selection, and Cmd+1/2/3 mode jump", async () => {
    const askOpenRecent = vi.fn(async (sideChatId: string) => ({
      ok: true as const,
      snapshot: {
        sideChatId,
        title: "Explain vibrancy",
        runStatus: "idle" as const,
        messages: [
          {
            id: "m1",
            authorKind: "agent" as const,
            authorName: "Another Me",
            body: "Use `under-window`.",
            createdAt: "2026-12-12T10:00:00Z",
          },
        ],
      },
    }));
    const setAskEffort = vi.fn(async (effort: string) => ({
      askReasoningEffort: effort,
    }));
    const getContext = vi.fn(async () => ({
      connected: true,
      signedIn: true,
      anotherMeAvailable: true,
      anotherMeName: "Another Me",
      anotherMeRoomId: "room-am",
      model: "claude-opus-4-6",
      allowedReasoningEfforts: ["low", "medium", "high"],
      askReasoningEffort: "low",
      recentQuickAsks: [
        {
          id: "sc-r1",
          title: "First recent ask",
          updatedAt: "2026-12-12T10:00:00Z",
          runState: "idle" as const,
        },
        {
          id: "sc-r2",
          title: "Explain vibrancy",
          updatedAt: "2026-12-12T09:00:00Z",
          runState: "idle" as const,
        },
      ],
    }));

    const mounted = mountQuickNote({ platform: "darwin" });
    Object.assign(
      (
        window as unknown as {
          lingerQuickNote: Record<string, unknown>;
        }
      ).lingerQuickNote,
      {
        getContext,
        askOpenRecent,
        setAskEffort,
        askStopPolling: vi.fn(),
        resize: vi.fn(),
      },
    );

    // Cmd+1 jumps straight to Ask mode.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "1", metaKey: true, bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(
      document.getElementById("tab-ask")?.getAttribute("aria-selected"),
    ).toBe("true");

    // ArrowDown moves selection to second recent quick ask, Enter opens it.
    const textarea = document.getElementById("note") as HTMLTextAreaElement;
    textarea.focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    const rows = document.querySelectorAll('[data-role="list-item"]');
    expect(rows[1]?.getAttribute("aria-selected")).toBe("true");

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(askOpenRecent).toHaveBeenCalledWith("sc-r2");
    expect(document.getElementById("preview-pane")?.hidden).toBe(false);

    // Cmd+K opens Actions popover; first Escape closes popover without dismissing window.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
    );
    const popover = document.getElementById("actions-popover")!;
    expect(popover.hidden).toBe(false);

    // Selecting "High" effort inside the Actions popover persists via setAskEffort.
    const highBtn = [
      ...popover.querySelectorAll('[data-role="action-item"]'),
    ].find((el) => el.textContent?.includes("High")) as
      | HTMLButtonElement
      | undefined;
    expect(highBtn).toBeDefined();
    highBtn!.click();
    await Promise.resolve();
    expect(setAskEffort).toHaveBeenCalledWith("high");
    expect(popover.hidden).toBe(true);

    // Reopen Cmd+K, press Escape -> closes popover only (cancel NOT called yet).
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
    );
    expect(popover.hidden).toBe(false);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(popover.hidden).toBe(true);
    expect(mounted.cancel).not.toHaveBeenCalled();

    // Second Escape dismisses the window cleanly.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(mounted.cancel).toHaveBeenCalledOnce();
  });

  it("ignores IME keyCode 229 and composition Enter in Ask mode and tolerates null snapshots and messages", async () => {
    let snapshotListener: ((snap: unknown) => void) | undefined;
    const askStart = vi.fn(async () => ({
      ok: true as const,
      snapshot: {
        sideChatId: "sc-ime",
        title: "IME test",
        runStatus: "idle" as const,
        messages: [
          null,
          {
            id: "m1",
            authorKind: "agent" as const,
            authorName: "Another Me",
            body: "Safe reply",
          },
        ],
      },
    }));
    const getContext = vi.fn(async () => null);
    const onAskSnapshot = vi.fn((cb: (snap: unknown) => void) => {
      snapshotListener = cb;
      return () => {
        snapshotListener = undefined;
      };
    });

    Object.defineProperty(window, "lingerQuickNote", {
      configurable: true,
      value: {
        platform: "darwin",
        submit: vi.fn(async () => ({ ok: true as const })),
        cancel: vi.fn(),
        cancelAutoClose: vi.fn(),
        setAutoClosePaused: vi.fn(),
        onLanguageChanged: vi.fn(() => () => undefined),
        getContext,
        askStart,
        askStopPolling: vi.fn(),
        resize: vi.fn(),
        onAskSnapshot,
      },
    });
    const page = localizePage(
      rawPage,
      messagesRuntime,
      quickNoteMessages,
      "zh-CN",
    );
    const body = /<body[^>]*>([\s\S]*)<\/body>/u.exec(page)![1]!;
    const jsonText =
      /<script type="application\/json" id="linger-messages">([\s\S]*?)<\/script>/u.exec(
        body,
      )![1]!;
    const scripts = [...body.matchAll(/<script>([\s\S]*?)<\/script>/gu)];
    document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/gu, "");
    const jsonEl = document.createElement("script");
    jsonEl.type = "application/json";
    jsonEl.id = "linger-messages";
    jsonEl.textContent = jsonText;
    document.body.appendChild(jsonEl);
    for (const match of scripts) {
      new Function(match[1]!)();
    }

    // Switch to Ask mode and verify null context did not throw.
    document.getElementById("tab-ask")!.click();
    await Promise.resolve();
    await Promise.resolve();

    const textarea = document.getElementById("note") as HTMLTextAreaElement;
    textarea.focus();
    textarea.value = "nihao";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    // Dispatch Chromium/Electron macOS Chinese IME keyCode 229 Enter with isComposing: false.
    const imeEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeEvent, "keyCode", { value: 229 });
    document.dispatchEvent(imeEvent);
    await Promise.resolve();
    expect(askStart).not.toHaveBeenCalled();

    // Composition flag also guards Enter until compositionend fires.
    document.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(askStart).not.toHaveBeenCalled();

    document.dispatchEvent(new Event("compositionend", { bubbles: true }));
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(askStart).toHaveBeenCalledTimes(1);

    // Null snapshot and messages: null / [null] must not throw.
    expect(() => snapshotListener?.(null)).not.toThrow();
    expect(() =>
      snapshotListener?.({
        sideChatId: "sc-ime",
        title: "Recovered",
        runStatus: "idle",
        messages: null,
      }),
    ).not.toThrow();
    expect(() =>
      snapshotListener?.({
        sideChatId: "sc-ime",
        title: "Recovered",
        runStatus: "idle",
        messages: [
          null,
          {
            id: "m2",
            authorKind: "agent",
            authorName: "Another Me",
            body: "Rendered safely",
          },
        ],
      }),
    ).not.toThrow();
    expect(document.getElementById("preview-messages")?.textContent).toContain(
      "Rendered safely",
    );
  });
});

describe("#3600 quick-note error surface sanitization", () => {
  it.each(["en", "zh-CN"] as const)(
    "sanitizes submit, context, ask snapshot, and dispatch failures (%s)",
    async (language) => {
      const leak =
        "127.0.0.1:18789 [::1]:18789 ws://127.0.0.1 http://0.0.0.0 http://10.0.0.5:8080 file:///home/demo/x /opt/secret/bin sk_live_synthetic token=secret_val api_key=secret_val ENOENT /run/mock-host/daemon.sock Bearer sk_synthetic_placeholder at quick/ipc.js:142";
      let snapshotListener: ((snapshot: unknown) => void) | undefined;
      const getContext = vi.fn(async () => {
        throw new Error(leak);
      });
      const askStart = vi.fn(async () => {
        throw new Error(leak);
      });
      const dispatch = vi.fn(async () => {
        throw new Error(leak);
      });
      const mounted = mountQuickNote({
        language,
        apiOverrides: {
          getContext,
          askStart,
          dispatch,
          onAskSnapshot: (cb: (snapshot: unknown) => void) => {
            snapshotListener = cb;
            return () => undefined;
          },
        },
      });
      const note = document.getElementById("note") as HTMLTextAreaElement;
      note.value = "Save this";
      note.dispatchEvent(new Event("input", { bubbles: true }));
      mounted.submit.mockRejectedValueOnce(new Error(leak));
      document.getElementById("save")!.click();
      await Promise.resolve();
      await Promise.resolve();
      const clean = () => {
        const text = `${document.getElementById("status")?.textContent ?? ""} ${document.getElementById("preview-status-text")?.textContent ?? ""}`;
        expect(text).not.toMatch(
          /\/run\/mock-host|daemon\.sock|ENOENT|Bearer|sk_synthetic_placeholder|ipc\.js/,
        );
      };
      clean();

      document.getElementById("tab-ask")!.click();
      await Promise.resolve();
      await Promise.resolve();
      clean();
      note.value = "Ask this";
      note.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("save")!.click();
      await Promise.resolve();
      await Promise.resolve();
      clean();
      snapshotListener?.({
        sideChatId: "sc-leak",
        title: "Leaked response",
        runStatus: "failed",
        error: leak,
        messages: [],
      });
      clean();

      document.getElementById("tab-dispatch")!.click();
      note.value = "Dispatch this";
      note.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("save")!.click();
      await Promise.resolve();
      await Promise.resolve();
      clean();
      expect(getContext).toHaveBeenCalled();
      expect(askStart).toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalled();
    },
  );
});

describe("#3710 quick-note BCP-47 and non-empty catalog hardening", () => {
  it.each(["en", "zh-CN"] as const)(
    "rejects POSIX zh_CN, empty, null-proto, and malformed catalogs without corrupting labels (%s)",
    (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      const mounted = mountQuickNote({ language });
      const expectedTabAsk =
        language === "zh-CN" ? zhCN.quickNote.modeAsk : "Ask";
      const validOther = resolvePageMessages(
        quickNoteMessages,
        otherLanguage,
      ).messages;

      for (const bad of [
        null,
        { language: "zh_CN", messages: validOther },
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        { language: otherLanguage, messages: { modeAsk: ["zh_CN", "Ask"] } },
      ]) {
        expect(() => mounted.pushRawLanguage(bad)).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(document.getElementById("tab-ask")?.textContent).toBe(
        expectedTabAsk,
      );

      mounted.pushRawLanguage({
        language: otherLanguage === "zh-CN" ? "zh-cn" : "EN",
        messages: validOther,
      });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(document.getElementById("tab-ask")?.textContent).toBe(
        otherLanguage === "zh-CN" ? zhCN.quickNote.modeAsk : "Ask",
      );
    },
  );
});
