import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  BLOCKED_REASON_MESSAGES,
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  GLOBAL_DICTATION_BLOCKED_REASONS,
  GLOBAL_DICTATION_MAX_DURATION_MS,
  desktopGlobalDictation,
  type DesktopGlobalDictationBridge,
  type GlobalDictationActionResult,
  type GlobalDictationBlockedReason,
  type GlobalDictationCopyResult,
  type GlobalDictationPermissionActionResult,
  type GlobalDictationSettings,
  type GlobalDictationSettingsPatch,
  type GlobalDictationStateSnapshot,
} from "./desktop-bridges";
import {
  dictationCallCaptureMessages,
  dictationCallCaptureZh,
} from "./dictation-call-capture-copy";
import { DictationCallCaptureSection } from "./dictation-call-capture-section";
import { GlobalDictationSection } from "./global-dictation-section";
import {
  captureDictationShortcutEvent,
  formatDictationShortcutDisplay,
  validateDictationShortcut,
} from "./shortcut-format";

const BANNED_JARGON_PATTERNS: readonly RegExp[] = [
  /\bIPC\b/iu,
  /\bElectron\b/iu,
  /\bPreload\b/iu,
  /\bVAD\b/u,
  /\bASR\b/u,
  /\bshowInactive\b/iu,
  /\bZod\b/iu,
  /\bCoreAudio\b/iu,
  /\bPipeWire\b/iu,
  /\bPulseAudio\b/iu,
  /\bAXSecureTextField\b/iu,
  /\bRAM\b/u,
  /\bUint8Array\b/iu,
  /\bcountdownId\b/iu,
  /\bsessionId\b/iu,
  /\bbundleId\b/iu,
  /\bDND\b/u,
  /\u60a8/u,
  /\u667a\u80fd\u4f53/u,
  /\u623f\u95f4/u,
  /\.\.\./u,
  /\bLinger\b/u,
];

function collectMessageForms(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") {
    return Object.values(value).flatMap(collectMessageForms);
  }
  return [];
}

function makeSnapshot(
  overrides: Partial<GlobalDictationStateSnapshot> = {},
): GlobalDictationStateSnapshot {
  return {
    state: "idle",
    enabled: true,
    mode: "hold_to_talk",
    shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    defaultShortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    shortcutRegistered: true,
    shortcutConflict: false,
    livePreviewEnabled: true,
    autoInject: true,
    testSession: false,
    activeSessionId: null,
    previewText: "",
    previewExpanded: false,
    transcriptionDestination: "local",
    providerLabel: "SenseVoice Local",
    elapsedMs: 0,
    maxDurationMs: GLOBAL_DICTATION_MAX_DURATION_MS,
    hasLastDictation: false,
    lastDictationCharCount: 0,
    blockedReason: null,
    stopReason: null,
    noticeMessage: null,
    permissions: {
      platform: "darwin",
      accessibility: "granted",
      microphone: "granted",
      secureInputProbeSupported: true,
      textInjectionSupported: true,
      accessibilityGuidanceRequired: false,
    },
    capsuleVisible: false,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

interface MockDictationHarness {
  readonly bridge: DesktopGlobalDictationBridge;
  readonly emitState: (next: GlobalDictationStateSnapshot) => void;
  readonly spies: {
    readonly updateSettings: ReturnType<
      typeof vi.fn<
        (
          patch: GlobalDictationSettingsPatch,
        ) => Promise<GlobalDictationSettings>
      >
    >;
    readonly startTestSession: ReturnType<
      typeof vi.fn<() => Promise<GlobalDictationActionResult>>
    >;
    readonly stopTestSession: ReturnType<
      typeof vi.fn<() => Promise<GlobalDictationActionResult>>
    >;
    readonly cancelSession: ReturnType<
      typeof vi.fn<() => Promise<GlobalDictationActionResult>>
    >;
    readonly copyLastDictation: ReturnType<
      typeof vi.fn<() => Promise<GlobalDictationCopyResult>>
    >;
    readonly clearLastDictation: ReturnType<
      typeof vi.fn<() => Promise<GlobalDictationStateSnapshot>>
    >;
    readonly openAccessibilitySettings: ReturnType<
      typeof vi.fn<() => Promise<GlobalDictationPermissionActionResult>>
    >;
  };
  getSnapshot(): GlobalDictationStateSnapshot;
}

function createMockDictationBridge(
  initialOverrides: Partial<GlobalDictationStateSnapshot> = {},
): MockDictationHarness {
  let current = makeSnapshot(initialOverrides);
  const listeners = new Set<(state: GlobalDictationStateSnapshot) => void>();

  const emitState = (next: GlobalDictationStateSnapshot) => {
    current = next;
    for (const listener of listeners) listener(current);
  };

  const updateSettings = vi.fn(
    async (
      patch: GlobalDictationSettingsPatch,
    ): Promise<GlobalDictationSettings> => {
      const nextShortcut =
        patch.shortcut === null
          ? current.defaultShortcut
          : (patch.shortcut ?? current.shortcut);
      const nextEnabled = patch.enabled ?? current.enabled;
      const next: GlobalDictationStateSnapshot = {
        ...current,
        enabled: nextEnabled,
        mode: patch.mode ?? current.mode,
        shortcut: nextShortcut,
        livePreviewEnabled:
          patch.livePreviewEnabled ?? current.livePreviewEnabled,
        autoInject: patch.autoInject ?? current.autoInject,
        state: nextEnabled ? "idle" : "disabled",
        hasLastDictation: nextEnabled ? current.hasLastDictation : false,
        lastDictationCharCount: nextEnabled
          ? current.lastDictationCharCount
          : 0,
      };
      emitState(next);
      return {
        enabled: next.enabled,
        mode: next.mode,
        shortcut: next.shortcut,
        livePreviewEnabled: next.livePreviewEnabled,
        autoInject: next.autoInject,
      };
    },
  );

  const startTestSession = vi.fn(
    async (): Promise<GlobalDictationActionResult> => {
      const next = makeSnapshot({
        ...current,
        state: "listening",
        testSession: true,
        activeSessionId: "test-session-1",
        previewText: "Testing offline dictation",
        elapsedMs: 5_000,
      });
      emitState(next);
      return { ok: true, state: next };
    },
  );

  const stopTestSession = vi.fn(
    async (): Promise<GlobalDictationActionResult> => {
      const next = makeSnapshot({
        ...current,
        state: "idle",
        testSession: false,
        activeSessionId: null,
        previewText: "",
        elapsedMs: 0,
      });
      emitState(next);
      return {
        ok: true,
        state: next,
        testTranscript: "Confidential draft phrase never stored",
      };
    },
  );

  const cancelSession = vi.fn(
    async (): Promise<GlobalDictationActionResult> => {
      const next = makeSnapshot({
        ...current,
        state: "idle",
        testSession: false,
        activeSessionId: null,
        previewText: "",
        elapsedMs: 0,
      });
      emitState(next);
      return { ok: true, state: next };
    },
  );

  const copyLastDictation = vi.fn(
    async (): Promise<GlobalDictationCopyResult> => ({
      ok: true,
      copiedChars: current.lastDictationCharCount,
      hasLastDictation: current.hasLastDictation,
    }),
  );

  const clearLastDictation = vi.fn(
    async (): Promise<GlobalDictationStateSnapshot> => {
      const next = makeSnapshot({
        ...current,
        state: "idle",
        hasLastDictation: false,
        lastDictationCharCount: 0,
      });
      emitState(next);
      return next;
    },
  );

  const openAccessibilitySettings = vi.fn(
    async (): Promise<GlobalDictationPermissionActionResult> => ({
      ok: true,
      opened: true,
      permissions: current.permissions,
    }),
  );

  const bridge: DesktopGlobalDictationBridge = {
    getSettings: vi.fn(async () => ({
      enabled: current.enabled,
      mode: current.mode,
      shortcut: current.shortcut,
      livePreviewEnabled: current.livePreviewEnabled,
      autoInject: current.autoInject,
    })),
    updateSettings,
    getState: vi.fn(async () => current),
    subscribeState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    startTestSession,
    stopTestSession,
    cancelSession,
    copyLastDictation,
    clearLastDictation,
    openAccessibilitySettings,
  };

  return {
    bridge,
    emitState,
    spies: {
      updateSettings,
      startTestSession,
      stopTestSession,
      cancelSession,
      copyLastDictation,
      clearLastDictation,
      openAccessibilitySettings,
    },
    getSnapshot: () => current,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetLanguageForTest();
  window.localStorage.clear();
  Reflect.deleteProperty(window, "lingerDesktop");
});

describe("Zero-jargon copy invariants (en and zh-CN)", () => {
  it("keeps the same keys and placeholders in both local catalogs", () => {
    const source = dictationCallCaptureMessages;
    expect(Object.keys(dictationCallCaptureZh).sort()).toEqual(
      Object.keys(source).sort(),
    );
    for (const [key, entry] of Object.entries(dictationCallCaptureZh)) {
      const english = source[key as keyof typeof source].source;
      const placeholders = (text: string) =>
        (text.match(/\{\w+\}/gu) ?? []).sort();
      for (const form of collectMessageForms(entry)) {
        expect(form.trim(), key).not.toBe("");
        for (const reference of collectMessageForms(english)) {
          expect(placeholders(form), key).toEqual(placeholders(reference));
        }
      }
    }
  });

  it("contains zero banned engineering jargon in English and zh-CN", () => {
    const violations: string[] = [];

    for (const [key, msg] of Object.entries(dictationCallCaptureMessages)) {
      for (const form of collectMessageForms(msg.source)) {
        for (const pattern of BANNED_JARGON_PATTERNS) {
          if (pattern.test(form)) {
            violations.push(`en.${key} matched ${pattern}: ${form}`);
          }
        }
      }
    }

    for (const [key, entry] of Object.entries(dictationCallCaptureZh)) {
      for (const form of collectMessageForms(entry)) {
        for (const pattern of BANNED_JARGON_PATTERNS) {
          if (pattern.test(form)) {
            violations.push(`zh-CN.${key} matched ${pattern}: ${form}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("maps every single one of the 13 Section B2 blockedReason enum values", () => {
    expect(Object.keys(BLOCKED_REASON_MESSAGES).sort()).toEqual(
      [...GLOBAL_DICTATION_BLOCKED_REASONS].sort(),
    );
  });
});

describe("Shortcut format and local reserved policy parity", () => {
  it("formats accelerators cleanly for macOS vs Windows and Linux", () => {
    expect(
      formatDictationShortcutDisplay("CommandOrControl+Alt+Shift+D", "darwin")
        .text,
    ).toBe("\u2318 \u2325 \u21e7 D");
    expect(
      formatDictationShortcutDisplay("CommandOrControl+Alt+Shift+D", "win32")
        .text,
    ).toBe("Ctrl + Alt + Shift + D");
    expect(
      formatDictationShortcutDisplay("CommandOrControl+Alt+Shift+D", "linux")
        .text,
    ).toBe("Ctrl + Alt + Shift + D");
  });

  it("rejects reserved OS shortcuts, Shift-only shortcuts, and ignores IME composition", () => {
    for (const reserved of [
      "Command+Space",
      "CommandOrControl+Space",
      "Control+Space",
      "Alt+Space",
      "CommandOrControl+C",
      "CommandOrControl+V",
      "CommandOrControl+Q",
      "Alt+F4",
      "Command+Tab",
      "Control+Shift+Escape",
      "Super+L",
    ]) {
      expect(validateDictationShortcut(reserved)).toEqual({
        ok: false,
        code: "RESERVED_SHORTCUT",
      });
    }

    expect(validateDictationShortcut("Shift+D")).toEqual({
      ok: false,
      code: "INVALID_FORMAT",
    });
    expect(
      captureDictationShortcutEvent(
        { isComposing: true, key: "d", code: "KeyD", metaKey: true },
        "darwin",
      ),
    ).toEqual({ kind: "ignored" });
    expect(
      captureDictationShortcutEvent(
        { keyCode: 229, key: "Process", code: "KeyD", metaKey: true },
        "darwin",
      ),
    ).toEqual({ kind: "ignored" });
    expect(
      captureDictationShortcutEvent(
        { key: "Escape", code: "Escape" },
        "darwin",
      ),
    ).toEqual({ kind: "cancel" });
  });
});

describe("DictationCallCaptureSection fallback", () => {
  it("shows a calm single-line desktop-only notice in browsers and partial older preloads", () => {
    render(
      <StrictMode>
        <DictationCallCaptureSection />
      </StrictMode>,
    );
    expect(
      screen.getByTestId("dictation-call-capture-desktop-only"),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();

    // Partial preload missing required methods must fail closed to undefined.
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        globalDictation: { getSettings: async () => ({}) },
        meetingCallDetector: { getSettings: async () => ({}) },
      },
    });
    expect(desktopGlobalDictation()).toBeUndefined();
    render(
      <StrictMode>
        <DictationCallCaptureSection />
      </StrictMode>,
    );
    expect(
      screen.getByTestId("dictation-call-capture-desktop-only"),
    ).toBeVisible();
  });
});

describe("GlobalDictationSection under React.StrictMode", () => {
  it("toggles switches, mode radiogroup, and prevents double-click concurrency with sync useRef lock", async () => {
    let resolveToggle!: (value: GlobalDictationSettings) => void;
    const harness = createMockDictationBridge({ enabled: false });
    harness.spies.updateSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveToggle = resolve;
        }),
    );

    render(
      <StrictMode>
        <GlobalDictationSection bridge={harness.bridge} />
      </StrictMode>,
    );

    const enabledSwitch = await screen.findByTestId(
      "global-dictation-enabled-switch",
    );
    expect(enabledSwitch).toHaveAttribute("aria-checked", "false");

    // Rapid double click on the same tick only dispatches one IPC call.
    fireEvent.click(enabledSwitch);
    fireEvent.click(enabledSwitch);
    expect(harness.spies.updateSettings).toHaveBeenCalledTimes(1);
    expect(harness.spies.updateSettings).toHaveBeenCalledWith({
      enabled: true,
    });

    await act(async () => {
      resolveToggle({
        enabled: true,
        mode: "hold_to_talk",
        shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
        livePreviewEnabled: true,
        autoInject: true,
      });
    });

    await waitFor(() =>
      expect(enabledSwitch).toHaveAttribute("aria-checked", "true"),
    );

    // Mode toggle via keyboard arrow key.
    const holdRadio = screen.getByTestId("global-dictation-mode-hold_to_talk");
    fireEvent.keyDown(holdRadio, { key: "ArrowRight" });
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        mode: "hands_free",
      }),
    );

    fireEvent.click(screen.getByTestId("global-dictation-preview-switch"));
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        livePreviewEnabled: false,
      }),
    );

    fireEvent.click(screen.getByTestId("global-dictation-autoinject-switch"));
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        autoInject: false,
      }),
    );
  });

  it.each(["disabled", "same tick"])(
    "keeps a shortcut retryable during a pending settings write (%s)",
    async (race) => {
      const { bridge, spies, getSnapshot } = createMockDictationBridge();
      const chord = () =>
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "k",
            code: "KeyK",
            metaKey: true,
            altKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      let finish!: (settings: GlobalDictationSettings) => void;
      spies.updateSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
            if (race === "same tick") chord();
          }),
      );
      render(
        <StrictMode>
          <GlobalDictationSection bridge={bridge} />
        </StrictMode>,
      );
      const change = await screen.findByTestId(
        "global-dictation-shortcut-change",
      );
      fireEvent.click(change);
      fireEvent.click(screen.getByTestId("global-dictation-preview-switch"));
      expect(change).toBeDisabled();
      if (race === "disabled") {
        act(() => {
          expect(chord()).toBe(true);
        });
        expect(
          screen.getByTestId("global-dictation-shortcut-prompt"),
        ).toBeVisible();
      } else {
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "Could not save the shortcut. Try again.",
        );
      }
      expect(spies.updateSettings).toHaveBeenCalledTimes(1);
      await act(async () =>
        finish({ ...getSnapshot(), livePreviewEnabled: false }),
      );
      if (race === "same tick") fireEvent.click(change);
      await act(async () => {
        chord();
      });
      expect(spies.updateSettings).toHaveBeenLastCalledWith({
        shortcut: "CommandOrControl+Alt+Shift+K",
      });
      expect(
        screen.queryByTestId("global-dictation-shortcut-error"),
      ).toBeNull();
      expect(
        screen.getByTestId("global-dictation-shortcut-reset"),
      ).toBeVisible();
    },
  );

  it("handles shortcut recording, Escape-only cancel, IME safety, reserved rejection, and reset-to-default", async () => {
    const harness = createMockDictationBridge({
      enabled: true,
      shortcut: "CommandOrControl+Alt+Shift+D",
    });
    const parentEscapeSpy = vi.fn();
    const onParentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") parentEscapeSpy(event);
    };
    window.addEventListener("keydown", onParentKeyDown);

    try {
      render(
        <StrictMode>
          <GlobalDictationSection bridge={harness.bridge} />
        </StrictMode>,
      );

      const changeBtn = await screen.findByTestId(
        "global-dictation-shortcut-change",
      );
      fireEvent.click(changeBtn);
      expect(
        screen.getByTestId("global-dictation-shortcut-prompt"),
      ).toBeVisible();

      // IME composition keydown must be ignored without showing an error.
      fireEvent.keyDown(document.body, {
        key: "Process",
        code: "KeyK",
        keyCode: 229,
        metaKey: true,
      });
      expect(
        screen.queryByTestId("global-dictation-shortcut-error"),
      ).toBeNull();

      // Escape cancels recording ONLY without bubbling to parent listeners.
      fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
      expect(
        screen.queryByTestId("global-dictation-shortcut-prompt"),
      ).toBeNull();
      expect(parentEscapeSpy).not.toHaveBeenCalled();

      // Start recording again, reject Cmd+Space locally.
      fireEvent.click(changeBtn);
      fireEvent.keyDown(document.body, {
        key: " ",
        code: "Space",
        metaKey: true,
      });
      expect(
        screen.getByTestId("global-dictation-shortcut-error"),
      ).toHaveTextContent(/reserved by the operating system/i);
      expect(harness.spies.updateSettings).not.toHaveBeenCalled();

      // Valid shortcut saves and reveals Reset to default.
      fireEvent.keyDown(document.body, {
        key: "k",
        code: "KeyK",
        metaKey: true,
        altKey: true,
        shiftKey: true,
      });
      await waitFor(() =>
        expect(harness.spies.updateSettings).toHaveBeenCalledWith({
          shortcut: "CommandOrControl+Alt+Shift+K",
        }),
      );

      const resetBtn = await screen.findByTestId(
        "global-dictation-shortcut-reset",
      );
      fireEvent.click(resetBtn);
      await waitFor(() =>
        expect(harness.spies.updateSettings).toHaveBeenCalledWith({
          shortcut: null,
        }),
      );
    } finally {
      window.removeEventListener("keydown", onParentKeyDown);
    }
  });

  it("renders cloud role=alert warning, accessibility guidance with ref lock, and Linux copy-only notice", async () => {
    let resolvePerm!: (value: GlobalDictationPermissionActionResult) => void;
    const harness = createMockDictationBridge({
      enabled: true,
      transcriptionDestination: "cloud",
      providerLabel: "Soniox Cloud",
      permissions: {
        platform: "darwin",
        accessibility: "denied",
        microphone: "granted",
        secureInputProbeSupported: true,
        textInjectionSupported: false,
        accessibilityGuidanceRequired: true,
      },
    });
    harness.spies.openAccessibilitySettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePerm = resolve;
        }),
    );

    render(
      <StrictMode>
        <GlobalDictationSection bridge={harness.bridge} />
      </StrictMode>,
    );

    const cloudAlert = await screen.findByTestId(
      "global-dictation-cloud-alert",
    );
    expect(cloudAlert).toHaveAttribute("role", "alert");
    expect(cloudAlert).toHaveTextContent("Soniox Cloud");

    expect(screen.getByTestId("global-dictation-copy-only-card")).toBeVisible();
    expect(
      screen.getByTestId("global-dictation-autoinject-switch"),
    ).toBeDisabled();

    const openPermBtn = screen.getByTestId(
      "global-dictation-open-accessibility",
    );
    fireEvent.click(openPermBtn);
    fireEvent.click(openPermBtn);
    expect(harness.spies.openAccessibilitySettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePerm({
        ok: true,
        opened: true,
        permissions: harness.getSnapshot().permissions,
      });
    });
    expect(await screen.findByText(/Opened System Settings/i)).toBeVisible();
  });

  it.each(GLOBAL_DICTATION_BLOCKED_REASONS)(
    "renders localized non-raw copy for blockedReason=%s in both en and zh-CN",
    async (reason: GlobalDictationBlockedReason) => {
      const harness = createMockDictationBridge({
        enabled: true,
        state: "blocked",
        blockedReason: reason,
      });

      const { unmount } = render(
        <StrictMode>
          <GlobalDictationSection bridge={harness.bridge} />
        </StrictMode>,
      );

      const noticeEn = await screen.findByTestId(
        "global-dictation-blocked-notice",
      );
      expect(noticeEn.textContent?.trim().length).toBeGreaterThan(8);
      expect(noticeEn).not.toHaveTextContent(reason);
      unmount();

      await setLanguage("zh-CN");
      render(
        <StrictMode>
          <GlobalDictationSection bridge={harness.bridge} />
        </StrictMode>,
      );
      const noticeZh = await screen.findByTestId(
        "global-dictation-blocked-notice",
      );
      expect(noticeZh.textContent?.trim().length).toBeGreaterThan(6);
      expect(noticeZh).not.toHaveTextContent(reason);
      expect(noticeZh.textContent).toMatch(/[\u4e00-\u9fff]/u);
    },
  );

  it("runs Try dictation with live preview, tabular timer, zero localStorage/console transcript leaks, and fallback copy/clear", async () => {
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const consoleInfoSpy = vi
      .spyOn(console, "info")
      .mockImplementation(() => {});
    const consoleWarnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    const harness = createMockDictationBridge({
      enabled: true,
      hasLastDictation: false,
      lastDictationCharCount: 0,
    });

    render(
      <StrictMode>
        <GlobalDictationSection bridge={harness.bridge} />
      </StrictMode>,
    );

    const copyBtn = await screen.findByTestId("global-dictation-copy-last");
    expect(copyBtn).toBeDisabled();
    expect(screen.queryByTestId("global-dictation-clear-last")).toBeNull();

    // Start test session
    fireEvent.click(screen.getByTestId("global-dictation-test-start"));
    expect(
      await screen.findByTestId("global-dictation-test-live-box"),
    ).toBeVisible();
    expect(
      screen.getByTestId("global-dictation-test-preview"),
    ).toHaveTextContent("Testing offline dictation");
    expect(screen.getByTestId("global-dictation-test-timer")).toHaveTextContent(
      "00:05 / 05:00",
    );

    // Stop test session -> displays transcript in-memory only
    fireEvent.click(screen.getByTestId("global-dictation-test-stop"));
    expect(
      await screen.findByTestId("global-dictation-test-result"),
    ).toHaveTextContent("Confidential draft phrase never stored");

    // Zero localStorage persistence and zero console logging of transcript
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    for (const spy of [
      consoleLogSpy,
      consoleInfoSpy,
      consoleWarnSpy,
      consoleErrorSpy,
    ]) {
      expect(spy).not.toHaveBeenCalled();
    }

    // Fallback row becomes enabled when main process signals hasLastDictation
    act(() => {
      harness.emitState(
        makeSnapshot({
          enabled: true,
          state: "fallback_memory_only",
          hasLastDictation: true,
          lastDictationCharCount: 37,
        }),
      );
    });

    await waitFor(() => expect(copyBtn).toBeEnabled());
    fireEvent.click(copyBtn);
    expect(
      await screen.findByTestId("global-dictation-copied-status"),
    ).toHaveTextContent("Copied 37 characters");

    const clearBtn = screen.getByTestId("global-dictation-clear-last");
    expect(clearBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(clearBtn);
    await waitFor(() =>
      expect(harness.spies.clearLastDictation).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("global-dictation-clear-last")).toBeNull(),
    );
  });

  it("cancels an active test session without retaining a transcript", async () => {
    const harness = createMockDictationBridge({ enabled: true });

    render(
      <StrictMode>
        <GlobalDictationSection bridge={harness.bridge} />
      </StrictMode>,
    );

    fireEvent.click(await screen.findByTestId("global-dictation-test-start"));
    const cancelBtn = await screen.findByTestId("global-dictation-test-cancel");
    fireEvent.click(cancelBtn);

    await waitFor(() =>
      expect(harness.spies.cancelSession).toHaveBeenCalledTimes(1),
    );
    expect(screen.queryByTestId("global-dictation-test-result")).toBeNull();
    expect(screen.queryByTestId("global-dictation-test-live-box")).toBeNull();
  });

  it("displays desktop shortcut conflict alert cleanly", async () => {
    const harness = createMockDictationBridge({
      enabled: true,
      shortcutConflict: true,
      blockedReason: null,
    });

    render(
      <StrictMode>
        <GlobalDictationSection bridge={harness.bridge} />
      </StrictMode>,
    );

    const conflict = await screen.findByTestId(
      "global-dictation-conflict-alert",
    );
    expect(conflict).toHaveAttribute("role", "alert");
    expect(
      within(conflict).getByText(/already used by another app/i),
    ).toBeVisible();
  });
});
