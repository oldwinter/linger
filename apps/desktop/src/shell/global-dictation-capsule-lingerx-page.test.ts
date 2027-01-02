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
    noticeCode: "no_editable_target",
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
  const offStateSpies: Array<ReturnType<typeof vi.fn>> = [];
  const offLanguageSpies: Array<ReturnType<typeof vi.fn>> = [];

  Object.defineProperty(window, "lingerDictationCapsule", {
    configurable: true,
    value: {
      onState: vi.fn((cb: (payload: GlobalDictationCapsulePayload) => void) => {
        stateListener = cb;
        const off = vi.fn(() => {
          if (stateListener === cb) {
            stateListener = undefined;
          }
        });
        offStateSpies.push(off);
        return off;
      }),
      onLanguageChanged: vi.fn(
        (cb: (payload: ResolvedPageMessages) => void) => {
          langListener = cb;
          const off = vi.fn(() => {
            if (langListener === cb) {
              langListener = undefined;
            }
          });
          offLanguageSpies.push(off);
          return off;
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
  const runInlineScripts = (): void => {
    const scripts = [...document.querySelectorAll("script")].filter(
      (s) => !s.type || s.type === "text/javascript",
    );
    for (const script of scripts) {
      window.eval(script.textContent ?? "");
    }
  };
  runInlineScripts();

  return {
    pushState: (payload: unknown) =>
      stateListener?.(payload as GlobalDictationCapsulePayload),
    pushLanguage: (lang: "en" | "zh-CN") =>
      langListener?.(resolvePageMessages(globalDictationCapsuleMessages, lang)),
    pushRawLanguage: (payload: unknown) =>
      langListener?.(payload as ResolvedPageMessages),
    reinitScript: () => {
      // Re-run only the capsule controller IIFE without redeclaring messages.html top-level consts.
      const capsuleScript =
        [...rawPage.matchAll(/<script>([\s\S]*?)<\/script>/gu)][0]?.[1] ?? "";
      window.eval(capsuleScript);
    },
    offStateSpies,
    offLanguageSpies,
    toggleExpand,
    cancel,
    copyLast,
  };
}

describe("global-dictation-capsule-lingerx.html (#2929)", () => {
  afterEach(() => {
    const cleanup = (
      window as Window & { __lingerDictationCleanup?: () => void }
    ).__lingerDictationCleanup;
    cleanup?.();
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

    // Empty preview renders localized waiting text while listening and saved-in-memory guidance during fallback.
    page.pushState(
      samplePayload({ state: "listening", expanded: true, previewText: "" }),
    );
    expect(preview.dataset.empty).toBe("true");
    expect(preview.textContent).toBe("Waiting for speech\u2026");

    page.pushState(
      samplePayload({
        state: "fallback_memory_only",
        expanded: true,
        previewText: "",
      }),
    );
    expect(preview.dataset.empty).toBe("true");
    expect(preview.textContent).toBe("Saved in memory. Click Copy to paste.");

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

  it("localizes recovery notices, ASR provider engines, and waiting placeholders 100% in zh-CN while keeping custom notices safe via textContent (P2-3)", () => {
    const zh = zhCN.globalDictationCapsule;
    const page = mountCapsulePage({ language: "zh-CN" });

    // Fallback recovery notice + Local ASR (SenseVoice) in expanded zh-CN.
    page.pushState(
      samplePayload({
        state: "fallback_memory_only",
        expanded: true,
        previewText: "",
        transcriptionDestination: "local",
        providerLabel: "Local ASR (SenseVoice)",
        providerEngine: "SenseVoice",
        blockedReason: "no_editable_target",
        noticeCode: "no_editable_target",
        noticeMessage:
          "No editable text field was detected. Copy your last dictation from memory.",
        hasLastDictation: true,
      }),
    );
    expect(document.getElementById("status")?.textContent).toBe(
      zh.statusFallbackMemoryOnly,
    );
    expect(document.getElementById("badge")?.textContent).toBe(
      zh.badgeLocalWithEngine.replace("{engine}", "SenseVoice"),
    );
    expect(document.getElementById("preview")?.textContent).toBe(
      zh.previewFallbackMemoryOnly,
    );
    expect(document.getElementById("notice")?.textContent).toBe(
      zh.noticeNoEditableTarget,
    );
    expect(document.getElementById("status")?.title).toContain(
      zh.noticeNoEditableTarget,
    );

    // Compact zh-CN with legacy providerLabel (no providerEngine) still localizes Local ASR (SenseVoice).
    page.pushState(
      samplePayload({
        state: "listening",
        expanded: false,
        previewText: "",
        transcriptionDestination: "local",
        providerLabel: "Local ASR (SenseVoice)",
        providerEngine: null,
        blockedReason: null,
        noticeCode: null,
        noticeMessage: null,
        hasLastDictation: false,
      }),
    );
    expect(document.getElementById("badge")?.textContent).toBe(zh.badgeLocal);
    expect(document.getElementById("badge")?.title).toBe(
      zh.badgeLocalWithEngine.replace("{engine}", "SenseVoice"),
    );
    expect(document.getElementById("preview")?.textContent).toBe(
      zh.previewEmpty,
    );

    // Auto-insert disabled and no-audio-device structured notices render in zh-CN.
    page.pushState(
      samplePayload({
        state: "fallback_memory_only",
        expanded: true,
        noticeCode: "auto_inject_disabled",
        noticeMessage:
          "Auto-insert is off. Copy your last dictation when ready.",
      }),
    );
    expect(document.getElementById("notice")?.textContent).toBe(
      zh.noticeAutoInjectDisabled,
    );

    page.pushState(
      samplePayload({
        state: "blocked",
        expanded: true,
        previewText: "",
        blockedReason: "no_audio_input_device",
        noticeCode: "no_audio_input_device",
        noticeMessage: "No microphone detected.",
        hasLastDictation: false,
      }),
    );
    expect(document.getElementById("notice")?.textContent).toBe(
      zh.noticeNoAudioInputDevice,
    );
    expect(document.getElementById("preview")?.textContent).toBe(
      zh.previewBlocked,
    );

    // Custom unstructured notice (no noticeCode) renders safely via textContent without HTML execution.
    const unsafeNotice = '<img src="x" onerror="window.__xss = 1"> Custom hint';
    page.pushState(
      samplePayload({
        state: "blocked",
        expanded: true,
        blockedReason: null,
        noticeCode: null,
        noticeMessage: unsafeNotice,
        hasLastDictation: false,
      }),
    );
    const noticeEl = document.getElementById("notice")!;
    expect(noticeEl.textContent).toBe(zh.noticeAsrUnavailable);
    expect(noticeEl.textContent).not.toContain(unsafeNotice);
    expect(noticeEl.querySelector("img")).toBeNull();
  });

  it("disposes IPC subscriptions and key/click listeners cleanly on re-init so Escape fires cancel() exactly once (P3-1)", () => {
    const page = mountCapsulePage({ language: "en" });
    expect(page.offStateSpies).toHaveLength(1);
    expect(page.offLanguageSpies).toHaveLength(1);

    // Re-initialize the script on the same window/DOM.
    page.reinitScript();
    expect(page.offStateSpies[0]).toHaveBeenCalledTimes(1);
    expect(page.offLanguageSpies[0]).toHaveBeenCalledTimes(1);
    expect(page.offStateSpies).toHaveLength(2);
    expect(page.offLanguageSpies).toHaveLength(2);

    page.pushState(samplePayload({ expanded: false }));

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(page.cancel).toHaveBeenCalledTimes(1);

    document.getElementById("expand-btn")?.click();
    document.getElementById("copy-btn")?.click();
    document.getElementById("cancel-btn")?.click();
    expect(page.toggleExpand).toHaveBeenCalledTimes(1);
    expect(page.copyLast).toHaveBeenCalledTimes(1);
    expect(page.cancel).toHaveBeenCalledTimes(2);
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

describe("#3600 dictation notice sanitization", () => {
  it.each(["en", "zh-CN"] as const)(
    "ignores whitespace-only notice messages (%s)",
    (language) => {
      const page = mountCapsulePage({ language });
      page.pushState(
        samplePayload({
          noticeCode: "" as never,
          noticeMessage: "   ",
          blockedReason: null,
        }),
      );
      expect(document.getElementById("notice")?.textContent).toBe("");
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "keeps unknown notice details out of the capsule while preserving known copy (%s)",
    (language) => {
      const leak =
        "ENOENT /run/mock-host/daemon.sock Bearer sk_synthetic_placeholder at dictation/ipc.js:142";
      const page = mountCapsulePage({ language });
      page.pushState(
        samplePayload({
          expanded: true,
          noticeCode: "INTERNAL_ERROR" as never,
          noticeMessage: leak,
        }),
      );
      const notice = document.getElementById("notice")!;
      expect(notice.textContent).not.toMatch(
        /\/run\/mock-host|daemon\.sock|ENOENT|Bearer|sk_synthetic_placeholder|ipc\.js/,
      );
      page.pushState(
        samplePayload({
          expanded: true,
          noticeCode: "unknown_notice" as never,
          noticeMessage: leak,
        }),
      );
      expect(notice.textContent).not.toMatch(
        /\/run\/mock-host|daemon\.sock|ENOENT|Bearer|sk_synthetic_placeholder|ipc\.js/,
      );
      page.pushState(samplePayload({ noticeCode: "no_editable_target" }));
      expect(notice.textContent).toBe(
        language === "zh-CN"
          ? zhCN.globalDictationCapsule.noticeNoEditableTarget
          : "No editable text field was detected. Copy your last dictation from memory.",
      );
    },
  );
});

describe("#3710 global dictation capsule BCP-47 and non-empty catalog hardening", () => {
  it.each(["en", "zh-CN"] as const)(
    "rejects POSIX zh_CN, empty, null-proto, and malformed catalogs in localized mode (%s)",
    (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      const page = mountCapsulePage({ language });
      page.pushState(samplePayload({ expanded: false }));

      const expectedExpand =
        language === "zh-CN"
          ? zhCN.globalDictationCapsule.expandAction
          : "Expand";
      const validOther = resolvePageMessages(
        globalDictationCapsuleMessages,
        otherLanguage,
      ).messages;

      for (const bad of [
        null,
        { language: "zh_CN", messages: validOther },
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        {
          language: otherLanguage,
          messages: { expandAction: ["zh_CN", "Expand"] },
        },
      ]) {
        expect(() => page.pushRawLanguage(bad)).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(document.getElementById("expand-btn")?.textContent).toBe(
        expectedExpand,
      );

      page.pushRawLanguage({
        language: otherLanguage === "zh-CN" ? "zh-cn" : "EN",
        messages: validOther,
      });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(document.getElementById("expand-btn")?.textContent).toBe(
        otherLanguage === "zh-CN"
          ? zhCN.globalDictationCapsule.expandAction
          : "Expand",
      );
    },
  );

  it("enforces identical BCP-47 and non-empty catalog guards in standalone mode", () => {
    const page = mountCapsulePage({ standalone: true, language: "en" });
    page.pushState(samplePayload({ expanded: false }));

    const validZh = resolvePageMessages(
      globalDictationCapsuleMessages,
      "zh-CN",
    ).messages;
    for (const bad of [
      null,
      { language: "zh_CN", messages: validZh },
      { language: "zh-CN", messages: {} },
      { language: "zh-CN", messages: Object.create(null) },
      { language: "zh-CN", messages: { expandAction: ["zh_CN", "Expand"] } },
      { language: "zh-CN", messages: { expandAction: 42 } },
    ]) {
      expect(() => page.pushRawLanguage(bad)).not.toThrow();
    }

    expect(document.documentElement.lang).toBe("en");
    expect(document.getElementById("expand-btn")?.textContent).toBe("Expand");

    page.pushRawLanguage({ language: "zh-cn", messages: validZh });
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.getElementById("expand-btn")?.textContent).toBe(
      zhCN.globalDictationCapsule.expandAction,
    );
  });

  it.each(["en", "zh-CN"] as const)(
    "rejects sparse, partial, and prototype-key catalogs in localized mode and recovers cleanly (%s)",
    (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      const page = mountCapsulePage({ language });
      page.pushState(samplePayload({ expanded: false }));

      const expectedExpand =
        language === "zh-CN"
          ? zhCN.globalDictationCapsule.expandAction
          : "Expand";
      const validOther = resolvePageMessages(
        globalDictationCapsuleMessages,
        otherLanguage,
      ).messages;
      const partialMissingOne = { ...validOther } as Record<string, unknown>;
      delete partialMissingOne.expandAction;
      const protoOnly = JSON.parse(
        `{"__proto__":["${otherLanguage}","x"],"constructor":["${otherLanguage}","x"]}`,
      ) as Record<string, unknown>;
      const fullWithProto = JSON.parse(
        JSON.stringify(validOther).replace(
          /^\{/u,
          `{"__proto__":["${otherLanguage}","x"],`,
        ),
      ) as Record<string, unknown>;

      for (const badMessages of [
        { bogusKey: [otherLanguage, "x"] },
        protoOnly,
        fullWithProto,
        partialMissingOne,
      ]) {
        expect(() =>
          page.pushRawLanguage({
            language: otherLanguage,
            messages: badMessages,
          }),
        ).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(document.getElementById("expand-btn")?.textContent).toBe(
        expectedExpand,
      );

      page.pushRawLanguage({ language: otherLanguage, messages: validOther });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(document.getElementById("expand-btn")?.textContent).toBe(
        otherLanguage === "zh-CN"
          ? zhCN.globalDictationCapsule.expandAction
          : "Expand",
      );
    },
  );

  it("rejects sparse, partial, and prototype-key catalogs and hostile interpolation values in standalone mode", () => {
    const page = mountCapsulePage({ standalone: true, language: "en" });
    page.pushState(samplePayload({ expanded: false }));

    const validZh = resolvePageMessages(
      globalDictationCapsuleMessages,
      "zh-CN",
    ).messages;
    const validEn = resolvePageMessages(
      globalDictationCapsuleMessages,
      "en",
    ).messages;
    const partialMissingOne = { ...validZh } as Record<string, unknown>;
    delete partialMissingOne.expandAction;
    const protoOnly = JSON.parse(
      '{"__proto__":["zh-CN","x"],"constructor":["zh-CN","x"]}',
    ) as Record<string, unknown>;
    const fullWithProto = JSON.parse(
      JSON.stringify(validZh).replace(/^\{/u, '{"__proto__":["zh-CN","x"],'),
    ) as Record<string, unknown>;

    for (const badMessages of [
      { bogusKey: ["zh-CN", "x"] },
      protoOnly,
      fullWithProto,
      partialMissingOne,
    ]) {
      expect(() =>
        page.pushRawLanguage({ language: "zh-CN", messages: badMessages }),
      ).not.toThrow();
    }

    expect(document.documentElement.lang).toBe("en");
    expect(document.getElementById("expand-btn")?.textContent).toBe("Expand");

    // Hostile interpolation values in standalone mode never throw.
    for (const hostile of [
      { toString: null },
      { toString: null, valueOf: null },
      Object.create(null),
      Symbol("engine"),
    ]) {
      expect(() =>
        page.pushState(
          samplePayload({
            expanded: true,
            transcriptionDestination: "local",
            providerLabel: hostile as unknown as string,
          }),
        ),
      ).not.toThrow();
    }

    // Hostile TOCTOU getter on messages (passes validation read, throws on clone read)
    // leaves standalone language and DOM completely unchanged.
    page.pushState(samplePayload({ expanded: false }));
    let getterReads = 0;
    const throwingPayload: Record<string, unknown> = { language: "zh-CN" };
    Object.defineProperty(throwingPayload, "messages", {
      enumerable: true,
      get() {
        getterReads += 1;
        if (getterReads === 1) return validZh;
        throw new Error("boom");
      },
    });
    expect(() => page.pushRawLanguage(throwingPayload)).not.toThrow();
    expect(document.documentElement.lang).toBe("en");
    expect(document.getElementById("expand-btn")?.textContent).toBe("Expand");

    // Valid full catalogs switch cleanly in both directions.
    page.pushState(samplePayload({ expanded: false }));
    page.pushRawLanguage({ language: "zh-CN", messages: validZh });
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.getElementById("expand-btn")?.textContent).toBe(
      zhCN.globalDictationCapsule.expandAction,
    );

    page.pushRawLanguage({ language: "en", messages: validEn });
    expect(document.documentElement.lang).toBe("en");
    expect(document.getElementById("expand-btn")?.textContent).toBe("Expand");
  });
});
