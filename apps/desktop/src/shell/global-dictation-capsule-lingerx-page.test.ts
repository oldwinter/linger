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
import type { GlobalDictationCapsulePayload } from "../main/global-dictation-lingerx/capsule-window.js";
import { globalDictationCapsuleMessages } from "./global-dictation-capsule-lingerx.messages.js";

const shellFile = (name: string): string =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );

const rawPage = shellFile("global-dictation-capsule-lingerx.html");
const messagesRuntime = shellFile("messages.html");

function samplePayload(
  overrides: Partial<GlobalDictationCapsulePayload> = {},
): GlobalDictationCapsulePayload {
  return {
    state: "fallback_memory_only",
    mode: "hold_to_talk",
    previewText: "Hello world dictation sample",
    expanded: false,
    transcriptionDestination: "cloud",
    providerLabel: "Cloud transcription",
    elapsedMs: 12_500,
    maxDurationMs: 300_000,
    blockedReason: "no_editable_target",
    noticeMessage:
      "No editable text field was detected. Copy your last dictation from memory.",
    hasLastDictation: true,
    testSession: false,
    ...overrides,
  };
}

function mountCapsulePage(options?: {
  readonly language?: "en" | "zh-CN";
  readonly standalone?: boolean;
}) {
  const language = options?.language ?? "en";
  let stateListener:
    | ((payload: GlobalDictationCapsulePayload) => void)
    | undefined;
  let langListener: ((payload: ResolvedPageMessages) => void) | undefined;

  const toggleExpand = vi.fn();
  const cancel = vi.fn();
  const copyLast = vi.fn();

  Object.defineProperty(window, "lingerDictationCapsule", {
    configurable: true,
    value: {
      onState: vi.fn((cb: (payload: GlobalDictationCapsulePayload) => void) => {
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
      toggleExpand,
      cancel,
      copyLast,
    },
  });

  const html = options?.standalone
    ? rawPage
    : localizePage(
        rawPage,
        messagesRuntime,
        globalDictationCapsuleMessages,
        language,
      );
  document.documentElement.innerHTML = html;
  document.documentElement.lang = language;
  const scripts = [...document.querySelectorAll("script")].filter(
    (s) => !s.type || s.type === "text/javascript",
  );
  for (const script of scripts) {
    window.eval(script.textContent ?? "");
  }

  return {
    pushState: (payload: unknown) =>
      stateListener?.(payload as GlobalDictationCapsulePayload),
    pushLanguage: (lang: "en" | "zh-CN") =>
      langListener?.(resolvePageMessages(globalDictationCapsuleMessages, lang)),
    toggleExpand,
    cancel,
    copyLast,
  };
}

describe("global-dictation-capsule-lingerx.html (#2929)", () => {
  afterEach(() => {
    document.documentElement.innerHTML = "";
    Reflect.deleteProperty(window, "lingerDictationCapsule");
  });

  it("guards formatMs against NaN, Infinity, -Infinity, negative values, strings, null, and undefined", () => {
    const page = mountCapsulePage();

    page.pushState(samplePayload({ elapsedMs: 0 }));
    expect(document.getElementById("timer")?.textContent).toBe("00:00");

    page.pushState(samplePayload({ elapsedMs: 12_500 }));
    expect(document.getElementById("timer")?.textContent).toBe("00:12");

    page.pushState(samplePayload({ elapsedMs: 65_000 }));
    expect(document.getElementById("timer")?.textContent).toBe("01:05");

    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -5_000,
      "abc",
      "12500",
      null,
      undefined,
      {},
    ]) {
      page.pushState({ ...samplePayload(), elapsedMs: invalid });
      const text = document.getElementById("timer")?.textContent;
      expect(text).toBe("00:00");
      expect(text).not.toContain("NaN");
      expect(text).not.toContain("Infinity");
    }
  });

  it("handles Escape keydown regardless of focused control and respects IME composition guards", () => {
    const page = mountCapsulePage();
    page.pushState(samplePayload({ expanded: false }));

    const expandBtn = document.getElementById(
      "expand-btn",
    ) as HTMLButtonElement;
    expandBtn.focus();
    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escEvent);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(page.cancel).toHaveBeenCalledTimes(1);

    // Focus on Copy button also cancels cleanly on Escape.
    const copyBtn = document.getElementById("copy-btn") as HTMLButtonElement;
    copyBtn.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(page.cancel).toHaveBeenCalledTimes(2);

    // IME composing (`isComposing: true`) must NEVER trigger cancel.
    const imeComposing = new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(imeComposing);
    expect(imeComposing.defaultPrevented).toBe(false);
    expect(page.cancel).toHaveBeenCalledTimes(2);

    // Legacy IME composition (`keyCode === 229`) must NEVER trigger cancel.
    const imeKeyCode229 = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(imeKeyCode229, "keyCode", { value: 229 });
    window.dispatchEvent(imeKeyCode229);
    expect(imeKeyCode229.defaultPrevented).toBe(false);
    expect(page.cancel).toHaveBeenCalledTimes(2);

    // Non-Escape keys must not trigger cancel.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(page.cancel).toHaveBeenCalledTimes(2);
  });

  it("places #preview on a dedicated row below .row and wires Expand, Copy, and Esc controls", () => {
    const page = mountCapsulePage();
    page.pushState(samplePayload({ expanded: true }));

    const pill = document.getElementById("pill")!;
    const row = pill.querySelector(".row")!;
    const preview = document.getElementById("preview")!;

    expect(preview.parentElement).toBe(pill);
    expect(row.contains(preview)).toBe(false);
    expect(preview.textContent).toBe("Hello world dictation sample");
    expect(preview.dataset.empty).toBe("false");
    expect(pill.dataset.expanded).toBe("true");
    expect(document.getElementById("expand-btn")?.textContent).toBe("Collapse");
    expect(document.getElementById("badge")?.textContent).toBe(
      "Cloud transcription",
    );

    // Empty preview renders localized waiting text with data-empty="true".
    page.pushState(samplePayload({ expanded: true, previewText: "" }));
    expect(preview.dataset.empty).toBe("true");
    expect(preview.textContent).toBe("Waiting for speech\u2026");

    document.getElementById("expand-btn")?.click();
    expect(page.toggleExpand).toHaveBeenCalledTimes(1);

    document.getElementById("copy-btn")?.click();
    expect(page.copyLast).toHaveBeenCalledTimes(1);

    document.getElementById("cancel-btn")?.click();
    expect(page.cancel).toHaveBeenCalledTimes(1);
  });

  it("localizes all labels, badges, buttons, and ARIA attributes for zh-CN on load and live language switches", () => {
    const zh = zhCN.globalDictationCapsule;
    const page = mountCapsulePage({ language: "zh-CN" });

    page.pushState(samplePayload({ expanded: false }));
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.title).toBe(zh.pageTitle);
    expect(document.getElementById("pill")?.getAttribute("aria-label")).toBe(
      zh.capsuleRegionLabel,
    );
    expect(document.getElementById("status")?.textContent).toBe(
      zh.statusFallbackMemoryOnly,
    );
    expect(document.getElementById("badge")?.textContent).toBe(
      zh.badgeCloudCompact,
    );
    expect(document.getElementById("expand-btn")?.textContent).toBe(
      zh.expandAction,
    );
    expect(document.getElementById("copy-btn")?.textContent).toBe(
      zh.copyAction,
    );
    expect(document.getElementById("cancel-btn")?.textContent).toBe(
      zh.cancelAction,
    );
    expect(
      document.getElementById("cancel-btn")?.getAttribute("aria-label"),
    ).toBe(zh.cancelAriaLabel);

    // Local ASR default label translates in zh-CN.
    page.pushState(
      samplePayload({
        state: "listening",
        transcriptionDestination: "local",
        providerLabel: "Local ASR",
        hasLastDictation: false,
      }),
    );
    expect(document.getElementById("status")?.textContent).toBe(
      zh.statusListening,
    );
    expect(document.getElementById("badge")?.textContent).toBe(zh.badgeLocal);
    expect(
      document.getElementById("copy-btn")?.classList.contains("hidden"),
    ).toBe(true);

    // Live switch back to English updates DOM immediately.
    page.pushLanguage("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.getElementById("status")?.textContent).toBe("Listening");
    expect(document.getElementById("badge")?.textContent).toBe("Local ASR");
    expect(document.getElementById("expand-btn")?.textContent).toBe("Expand");
    expect(document.getElementById("cancel-btn")?.textContent).toBe("Esc");
  });

  it("renders English fallback labels safely when loaded standalone without localizePage injection", () => {
    const page = mountCapsulePage({ standalone: true });
    page.pushState(samplePayload({ expanded: false }));
    expect(document.getElementById("status")?.textContent).toBe(
      "Saved in memory",
    );
    expect(document.getElementById("badge")?.textContent).toBe("Cloud");
    expect(document.getElementById("expand-btn")?.textContent).toBe("Expand");
    expect(document.getElementById("copy-btn")?.textContent).toBe("Copy");
    expect(document.getElementById("cancel-btn")?.textContent).toBe("Esc");
  });
});
