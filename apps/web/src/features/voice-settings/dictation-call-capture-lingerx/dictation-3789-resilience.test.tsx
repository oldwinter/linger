import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import {
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  GLOBAL_DICTATION_MAX_DURATION_MS,
  type DesktopGlobalDictationBridge,
  type GlobalDictationSettings,
  type GlobalDictationStateSnapshot,
} from "./desktop-bridges";
import { GlobalDictationSection } from "./global-dictation-section";
import { ShortcutRecorder } from "./shortcut-recorder";

function makeDictationSnapshot(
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

function makeDictationBridge(
  overrides: Partial<DesktopGlobalDictationBridge> = {},
  initial: Partial<GlobalDictationStateSnapshot> = {},
): DesktopGlobalDictationBridge {
  const snapshot = makeDictationSnapshot(initial);
  return {
    getSettings: vi.fn(async () => ({
      enabled: snapshot.enabled,
      mode: snapshot.mode,
      shortcut: snapshot.shortcut,
      livePreviewEnabled: snapshot.livePreviewEnabled,
      autoInject: snapshot.autoInject,
    })),
    updateSettings: vi.fn(async (patch) => ({
      enabled: patch.enabled ?? snapshot.enabled,
      mode: patch.mode ?? snapshot.mode,
      shortcut:
        patch.shortcut === null
          ? snapshot.defaultShortcut
          : (patch.shortcut ?? snapshot.shortcut),
      livePreviewEnabled:
        patch.livePreviewEnabled ?? snapshot.livePreviewEnabled,
      autoInject: patch.autoInject ?? snapshot.autoInject,
    })),
    getState: vi.fn(async () => snapshot),
    subscribeState: vi.fn(() => () => {}),
    startTestSession: vi.fn(async () => ({ ok: true, state: snapshot })),
    stopTestSession: vi.fn(async () => ({ ok: true, state: snapshot })),
    cancelSession: vi.fn(async () => ({ ok: true, state: snapshot })),
    copyLastDictation: vi.fn(async () => ({
      ok: true,
      copiedChars: 0,
      hasLastDictation: false,
    })),
    clearLastDictation: vi.fn(async () => snapshot),
    openAccessibilitySettings: vi.fn(async () => ({
      ok: true,
      opened: true,
      permissions: snapshot.permissions,
    })),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetLanguageForTest();
});

describe("P1-1: ShortcutRecorder WCAG 2.1.2 safety and non-hijacking", () => {
  it("cancels cleanly on Cancel Enter/Space, Tab, outside click, window blur, and typing in adjacent inputs", async () => {
    const onSaveShortcut = vi.fn(async () => undefined);
    const onResetShortcut = vi.fn(async () => undefined);

    render(
      <StrictMode>
        <div>
          <ShortcutRecorder
            defaultShortcut={DEFAULT_GLOBAL_DICTATION_ACCELERATOR}
            onResetShortcut={onResetShortcut}
            onSaveShortcut={onSaveShortcut}
            platform="darwin"
            shortcut={DEFAULT_GLOBAL_DICTATION_ACCELERATOR}
          />
          <input data-testid="adjacent-text-input" type="text" />
        </div>
      </StrictMode>,
    );

    const changeBtn = screen.getByTestId("global-dictation-shortcut-change");
    const adjacentInput = screen.getByTestId("adjacent-text-input");

    // 1. Focused Cancel button + Enter cancels without validation error.
    fireEvent.click(changeBtn);
    changeBtn.focus();
    expect(
      screen.getByTestId("global-dictation-shortcut-prompt"),
    ).toBeVisible();
    fireEvent.keyDown(changeBtn, { key: "Enter", code: "Enter" });
    expect(screen.queryByTestId("global-dictation-shortcut-prompt")).toBeNull();
    expect(screen.queryByTestId("global-dictation-shortcut-error")).toBeNull();

    // 2. Focused Cancel button + Space cancels without validation error.
    fireEvent.click(changeBtn);
    changeBtn.focus();
    fireEvent.keyDown(changeBtn, { key: " ", code: "Space" });
    expect(screen.queryByTestId("global-dictation-shortcut-prompt")).toBeNull();
    expect(screen.queryByTestId("global-dictation-shortcut-error")).toBeNull();

    // 3. Tab cancels recording without preventDefault (no WCAG 2.1.2 trap).
    fireEvent.click(changeBtn);
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      code: "Tab",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      expect(window.dispatchEvent(tabEvent)).toBe(true);
    });
    expect(screen.queryByTestId("global-dictation-shortcut-prompt")).toBeNull();

    // 4. Focusing/typing into adjacent input cancels recording and preserves keystrokes.
    fireEvent.click(changeBtn);
    fireEvent.pointerDown(adjacentInput);
    adjacentInput.focus();
    const keyEvent = new KeyboardEvent("keydown", {
      key: "O",
      code: "KeyO",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      expect(adjacentInput.dispatchEvent(keyEvent)).toBe(true);
    });
    fireEvent.change(adjacentInput, { target: { value: "OBS" } });
    expect(adjacentInput).toHaveValue("OBS");
    expect(screen.queryByTestId("global-dictation-shortcut-prompt")).toBeNull();
    expect(screen.queryByTestId("global-dictation-shortcut-error")).toBeNull();

    // 5. Window blur cancels recording.
    fireEvent.click(changeBtn);
    expect(
      screen.getByTestId("global-dictation-shortcut-prompt"),
    ).toBeVisible();
    fireEvent.blur(window);
    expect(screen.queryByTestId("global-dictation-shortcut-prompt")).toBeNull();

    // 6. Valid modifier chord still saves while Cancel button has focus.
    fireEvent.click(changeBtn);
    changeBtn.focus();
    fireEvent.keyDown(changeBtn, {
      key: "k",
      code: "KeyK",
      metaKey: true,
      altKey: true,
      shiftKey: true,
    });
    await waitFor(() =>
      expect(onSaveShortcut).toHaveBeenCalledWith(
        "CommandOrControl+Alt+Shift+K",
      ),
    );
  });

  it("resets recording and transient validation error when disabled becomes true", () => {
    const props = {
      defaultShortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      onResetShortcut: vi.fn(async () => undefined),
      onSaveShortcut: vi.fn(async () => undefined),
      platform: "darwin" as const,
      shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    };

    const view = render(
      <StrictMode>
        <ShortcutRecorder {...props} disabled={false} />
      </StrictMode>,
    );

    fireEvent.click(screen.getByTestId("global-dictation-shortcut-change"));
    fireEvent.keyDown(document.body, { key: "a", code: "KeyA" });
    expect(screen.getByTestId("global-dictation-shortcut-error")).toBeVisible();

    view.rerender(
      <StrictMode>
        <ShortcutRecorder {...props} disabled />
      </StrictMode>,
    );
    expect(screen.queryByTestId("global-dictation-shortcut-prompt")).toBeNull();
    expect(screen.queryByTestId("global-dictation-shortcut-error")).toBeNull();
  });

  it("cancels recording when document visibilityState becomes hidden", () => {
    render(
      <StrictMode>
        <ShortcutRecorder
          defaultShortcut={DEFAULT_GLOBAL_DICTATION_ACCELERATOR}
          onResetShortcut={vi.fn(async () => undefined)}
          onSaveShortcut={vi.fn(async () => undefined)}
          platform="darwin"
          shortcut={DEFAULT_GLOBAL_DICTATION_ACCELERATOR}
        />
      </StrictMode>,
    );

    const changeBtn = screen.getByTestId("global-dictation-shortcut-change");
    fireEvent.click(changeBtn);
    expect(
      screen.getByTestId("global-dictation-shortcut-prompt"),
    ).toBeVisible();

    const stateSpy = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    const hiddenSpy = vi
      .spyOn(document, "hidden", "get")
      .mockReturnValue(false);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(
      screen.getByTestId("global-dictation-shortcut-prompt"),
    ).toBeVisible();

    stateSpy.mockReturnValue("hidden");
    hiddenSpy.mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.queryByTestId("global-dictation-shortcut-prompt")).toBeNull();
    expect(screen.queryByTestId("global-dictation-shortcut-error")).toBeNull();
  });
});

describe("P1-2, P2-1, P2-3: GlobalDictationSection resilience, hydration race, and zh-CN cloud copy", () => {
  it("survives sync throws, non-function unsubscribe, and throwing unsubscribe", () => {
    const syncThrowBridge = makeDictationBridge({
      subscribeState: vi.fn(() => {
        throw new Error("sync subscribe boom");
      }),
      getState: vi.fn(() => {
        throw new Error("sync getState boom");
      }),
      getSettings: vi.fn(() => {
        throw new Error("sync getSettings boom");
      }),
    });
    const badUnsubBridge = makeDictationBridge({
      subscribeState: vi.fn(() => undefined as unknown as () => void),
    });
    const throwingUnsubBridge = makeDictationBridge({
      subscribeState: vi.fn(() => () => {
        throw new Error("teardown boom");
      }),
    });

    const view = render(
      <StrictMode>
        <GlobalDictationSection bridge={syncThrowBridge} />
        <GlobalDictationSection bridge={badUnsubBridge} />
        <GlobalDictationSection bridge={throwingUnsubBridge} />
      </StrictMode>,
    );
    expect(screen.getAllByTestId("global-dictation-section").length).toBe(3);
    expect(() => view.unmount()).not.toThrow();
  });

  it("prevents slow initial hydration from overwriting newer local updateSettings commits", async () => {
    let resolveState!: (value: GlobalDictationStateSnapshot) => void;
    let resolveSettings!: (value: GlobalDictationSettings) => void;
    const bridge = makeDictationBridge({
      getState: vi.fn(
        () =>
          new Promise<GlobalDictationStateSnapshot>((resolve) => {
            resolveState = resolve;
          }),
      ),
      getSettings: vi.fn(
        () =>
          new Promise<GlobalDictationSettings>((resolve) => {
            resolveSettings = resolve;
          }),
      ),
    });

    render(
      <StrictMode>
        <GlobalDictationSection bridge={bridge} />
      </StrictMode>,
    );

    const toggle = screen.getByTestId("global-dictation-enabled-switch");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));

    await act(async () => {
      resolveState(makeDictationSnapshot({ enabled: false }));
      resolveSettings({
        enabled: false,
        mode: "hold_to_talk",
        shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
        livePreviewEnabled: true,
        autoInject: true,
      });
    });

    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  it("renders localized zh-CN cloud fallback and cloud-aware description without offline contradiction", async () => {
    await setLanguage("zh-CN");
    const cloudBridge = makeDictationBridge(
      {},
      {
        enabled: true,
        transcriptionDestination: "cloud",
        providerLabel: "",
      },
    );

    const view = render(
      <StrictMode>
        <GlobalDictationSection bridge={cloudBridge} />
      </StrictMode>,
    );

    const section = await screen.findByTestId("global-dictation-section");
    const cloudAlert = await screen.findByTestId(
      "global-dictation-cloud-alert",
    );
    expect(cloudAlert).not.toHaveTextContent("Cloud");
    expect(cloudAlert).toHaveTextContent("\u4e91\u7aef\u670d\u52a1");
    expect(section).toHaveTextContent("\u4e91\u7aef\u8f6c\u5199\u540e");
    expect(section).not.toHaveTextContent("\u79bb\u7ebf\u8f6c\u5199\u540e");
    view.unmount();

    const localBridge = makeDictationBridge(
      {},
      {
        enabled: true,
        transcriptionDestination: "local",
      },
    );
    render(
      <StrictMode>
        <GlobalDictationSection bridge={localBridge} />
      </StrictMode>,
    );
    expect(
      await screen.findByTestId("global-dictation-section"),
    ).toHaveTextContent("\u79bb\u7ebf\u8f6c\u5199\u540e");
  });
});
