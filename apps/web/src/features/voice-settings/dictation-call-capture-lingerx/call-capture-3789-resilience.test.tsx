import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { CallCaptureSettingsSection } from "./call-capture-settings-section";
import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  normalizeCallDetectorEvent,
  normalizeCallDetectorSettings,
  normalizeCallDetectorState,
  normalizeDetectedMeetingApp,
  normalizeGlobalDictationState,
  type DesktopMeetingCallDetectorBridge,
  type MeetingCallCountdownPayload,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorSettings,
  type MeetingCallDetectorStateSnapshot,
} from "./desktop-bridges";
import { MeetingCallCountdownBanner } from "./meeting-call-countdown-banner";

const makeCountdown = (
  overrides: Partial<MeetingCallCountdownPayload> = {},
): MeetingCallCountdownPayload => ({
  countdownId: "cd-3789-1",
  sessionId: "sess-3789-1",
  meetingId: "meeting-3789-1",
  countdown_seconds: 5,
  total_countdown_seconds: 5,
  detected_app: { id: "zoom", name: "Zoom" },
  transcription_destination: "local",
  providerLabel: "SenseVoice Local",
  reason: "active_call_detected",
  startedAtMs: 1_700_000_000_000,
  expiresAtMs: 1_700_000_005_000,
  ...overrides,
});

const makeCallState = (
  overrides: Partial<MeetingCallDetectorStateSnapshot> = {},
): MeetingCallDetectorStateSnapshot => ({
  state: "idle",
  enabled: true,
  settings: { ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS, enabled: true },
  platformCapability: {
    supported: true,
    platform: "darwin",
    mode: "native_coreaudio_probe",
  },
  sessionId: null,
  meetingId: null,
  detected_app: null,
  transcription_destination: "local",
  providerLabel: "SenseVoice Local",
  countdown: null,
  countdown_seconds: null,
  autoStopGraceRemainingSeconds: null,
  autoStopTriggered: false,
  dndActive: false,
  screenLocked: false,
  isRecording: false,
  isUnrecordedNote: false,
  reason: null,
  updatedAtMs: 1_700_000_000_000,
  ...overrides,
});

function makeCallBridge(
  overrides: Partial<DesktopMeetingCallDetectorBridge> = {},
  initialState: Partial<MeetingCallDetectorStateSnapshot> = {},
) {
  const stateListeners = new Set<
    (state: MeetingCallDetectorStateSnapshot) => void
  >();
  const eventListeners = new Set<(event: MeetingCallDetectorEvent) => void>();
  const state = makeCallState(initialState);
  const bridge: DesktopMeetingCallDetectorBridge = {
    getSettings: vi.fn(async () => state.settings),
    updateSettings: vi.fn(async (patch) => ({ ...state.settings, ...patch })),
    getState: vi.fn(async () => state),
    getCapability: vi.fn(async () => state.platformCapability),
    reportMeetingNoteContext: vi.fn(async () => state),
    startNow: vi.fn(async () => ({ ok: true, state })),
    skipCurrentCall: vi.fn(async () => ({ ok: true, state })),
    subscribeState: vi.fn((l) => {
      stateListeners.add(l);
      return () => stateListeners.delete(l);
    }),
    subscribeEvents: vi.fn((l) => {
      eventListeners.add(l);
      return () => eventListeners.delete(l);
    }),
    ...overrides,
  };
  return {
    bridge,
    emitState: (next: unknown) =>
      stateListeners.forEach((l) =>
        l(next as MeetingCallDetectorStateSnapshot),
      ),
    emitEvent: (ev: unknown) =>
      eventListeners.forEach((l) => l(ev as MeetingCallDetectorEvent)),
  };
}

function renderBanner(
  bridge: DesktopMeetingCallDetectorBridge,
  meetingId = "meeting-3789-1",
) {
  defineGlobalProperty(window, "lingerDesktop", {
    configurable: true,
    value: { meetingCallDetector: bridge },
  });
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
    keep_loaded_seconds: 900,
    language: "auto",
    silence_timeout_seconds: 0,
    speech_provider: "auto",
    use_gpu: true,
  }));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MeetingCallCountdownBanner
            isUnrecordedNote
            meetingId={meetingId}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetLanguageForTest();
  Reflect.deleteProperty(window, "lingerDesktop");
});

describe("P1-2 & P1-3: Bridge resilience, null detected_app, and Escape skip", () => {
  it("survives sync throws, non-function unsubscribes, and null countdown.detected_app", () => {
    const syncThrow = () => {
      throw new Error("sync boom");
    };
    const { bridge: broken } = makeCallBridge({
      subscribeState: vi.fn(() => undefined as unknown as () => void),
      subscribeEvents: vi.fn(() => undefined as unknown as () => void),
      getState: vi.fn(syncThrow),
      getSettings: vi.fn(syncThrow),
      getCapability: vi.fn(syncThrow),
      reportMeetingNoteContext: vi.fn(syncThrow),
    });

    const settingsView = render(
      <StrictMode>
        <CallCaptureSettingsSection bridge={broken} />
      </StrictMode>,
    );
    expect(screen.getByTestId("call-capture-settings-section")).toBeVisible();
    expect(() => settingsView.unmount()).not.toThrow();
    expect(() => renderBanner(broken).unmount()).not.toThrow();

    const badCountdown = { ...makeCountdown(), detected_app: null };
    expect(
      normalizeCallDetectorState({
        ...makeCallState(),
        state: "countdown",
        countdown: badCountdown,
      })?.countdown,
    ).toBeNull();

    const { bridge, emitEvent, emitState } = makeCallBridge();
    renderBanner(bridge);
    act(() => {
      emitState({
        ...makeCallState(),
        state: "countdown",
        countdown: badCountdown,
      });
      emitEvent({
        kind: "countdown_started",
        countdown: badCountdown,
        timestampMs: 1_000,
      });
    });
    expect(screen.queryByTestId("meeting-call-countdown-banner")).toBeNull();
  });

  it("cancels active countdown on Escape once while respecting open modal dialogs", async () => {
    const { bridge, emitEvent } = makeCallBridge();
    renderBanner(bridge);
    act(() =>
      emitEvent({
        kind: "countdown_started",
        countdown: makeCountdown({ countdownId: "cd-esc-1" }),
        timestampMs: 1_000,
      }),
    );
    expect(
      await screen.findByTestId("meeting-call-countdown-banner"),
    ).toBeVisible();

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    expect(screen.getByTestId("meeting-call-countdown-banner")).toBeVisible();
    expect(bridge.skipCurrentCall).not.toHaveBeenCalled();
    modal.remove();

    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    expect(screen.queryByTestId("meeting-call-countdown-banner")).toBeNull();
    expect(bridge.skipCurrentCall).toHaveBeenCalledTimes(1);
    expect(bridge.skipCurrentCall).toHaveBeenCalledWith("cd-esc-1");

    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    expect(bridge.skipCurrentCall).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape in editable controls or open popups, exposes aria-keyshortcuts, and handles throwing getters", async () => {
    const { bridge, emitEvent, emitState } = makeCallBridge();
    renderBanner(bridge);
    act(() =>
      emitEvent({
        kind: "countdown_started",
        countdown: makeCountdown({ countdownId: "cd-esc-guard" }),
        timestampMs: 1_000,
      }),
    );
    expect(
      await screen.findByTestId("meeting-call-countdown-banner"),
    ).toBeVisible();
    expect(screen.getByTestId("meeting-call-countdown-skip")).toHaveAttribute(
      "aria-keyshortcuts",
      "Escape",
    );

    const probeEscape = (
      tag: string,
      attrs: Record<string, string>,
      focusTarget: boolean,
    ) => {
      const el = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      document.body.appendChild(el);
      if (focusTarget) el.focus();
      fireEvent.keyDown(focusTarget ? el : window, {
        key: "Escape",
        code: "Escape",
        bubbles: true,
      });
      el.remove();
    };
    probeEscape("input", { type: "text" }, true);
    probeEscape("input", { type: "search", role: "searchbox" }, true);
    probeEscape("textarea", {}, true);
    probeEscape("select", {}, true);
    probeEscape("div", { contenteditable: "true", tabindex: "0" }, true);
    probeEscape("div", { role: "combobox", tabindex: "0" }, true);
    probeEscape("div", { role: "listbox" }, false);
    probeEscape("div", { role: "menu" }, false);
    probeEscape("div", { "data-radix-popper-content-wrapper": "" }, false);
    probeEscape("div", { role: "dialog" }, false);
    expect(bridge.skipCurrentCall).not.toHaveBeenCalled();

    document.body.focus();
    fireEvent.keyDown(document.body, {
      key: "Escape",
      code: "Escape",
      bubbles: true,
    });
    expect(bridge.skipCurrentCall).toHaveBeenCalledTimes(1);
    expect(bridge.skipCurrentCall).toHaveBeenCalledWith("cd-esc-guard");

    const boom = (base: Record<string, unknown>, key: string, msg: string) =>
      Object.defineProperty(base, key, {
        enumerable: true,
        get: () => {
          throw new Error(msg);
        },
      });
    const boomPayload = boom(
      { ...makeCallState(), state: "countdown" },
      "detected_app",
      "getter boom",
    );
    const boomApp = boom({}, "name", "name getter boom");
    expect(normalizeDetectedMeetingApp(boomApp)).toBeNull();
    expect(normalizeCallDetectorState(boomPayload)?.detected_app).toBeNull();
    expect(normalizeCallDetectorSettings(boomPayload).enabled).toBe(true);
    expect(normalizeGlobalDictationState(boomPayload)?.enabled).toBe(true);
    expect(
      normalizeCallDetectorEvent({
        kind: "countdown_started",
        countdown: { ...makeCountdown(), detected_app: boomApp },
      }),
    ).toBeNull();
    expect(() =>
      act(() => {
        emitState(boomPayload);
        emitEvent({
          kind: "auto_stop_pending",
          sessionId: "s-1",
          detected_app: boomApp,
        });
      }),
    ).not.toThrow();
  });
});

describe("P2-1 & P2-3: Hydration race, input preservation, 15s grace, and zh-CN fallback", () => {
  it("guards late hydration overwrite and preserves excluded-app input on failed save", async () => {
    let resolveSettings!: (v: MeetingCallDetectorSettings) => void;
    let resolveState!: (v: MeetingCallDetectorStateSnapshot) => void;
    const updateSettings = vi
      .fn<DesktopMeetingCallDetectorBridge["updateSettings"]>()
      .mockResolvedValueOnce({
        ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
        enabled: true,
      })
      .mockRejectedValueOnce(new Error("save failed"))
      .mockResolvedValueOnce({
        ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
        enabled: true,
        excludedApps: ["obs studio"],
      });

    const { bridge } = makeCallBridge({
      getSettings: vi.fn(
        () =>
          new Promise<MeetingCallDetectorSettings>(
            (r) => (resolveSettings = r),
          ),
      ),
      getState: vi.fn(
        () =>
          new Promise<MeetingCallDetectorStateSnapshot>(
            (r) => (resolveState = r),
          ),
      ),
      updateSettings,
    });

    render(
      <StrictMode>
        <CallCaptureSettingsSection bridge={bridge} />
      </StrictMode>,
    );

    const toggle = screen.getByTestId("call-capture-enabled-switch");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));

    await act(async () => {
      resolveSettings({
        ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
        enabled: false,
      });
      resolveState(
        makeCallState({
          enabled: false,
          settings: {
            ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
            enabled: false,
          },
        }),
      );
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    const input = screen.getByTestId("call-capture-excluded-input");
    fireEvent.change(input, { target: { value: "OBS Studio" } });
    fireEvent.click(screen.getByTestId("call-capture-excluded-add"));
    await waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));
    expect(input).toHaveValue("OBS Studio");

    fireEvent.click(screen.getByTestId("call-capture-excluded-add"));
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("renders custom autoStopGraceSeconds=15 and localized zh-CN cloud fallback", async () => {
    await setLanguage("zh-CN");
    const { bridge, emitEvent } = makeCallBridge(
      {},
      {
        settings: {
          ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
          enabled: true,
          autoStopOnCallEnd: true,
          autoStopGraceSeconds: 15,
        },
      },
    );

    render(
      <StrictMode>
        <CallCaptureSettingsSection bridge={bridge} />
      </StrictMode>,
    );
    const graceSelect = await screen.findByRole("combobox", {
      name: "\u9009\u62e9\u901a\u8bdd\u7ed3\u675f\u7f13\u51b2\u65f6\u957f",
    });
    expect(graceSelect).toHaveTextContent("15 \u79d2");

    renderBanner(bridge);
    act(() =>
      emitEvent({
        kind: "countdown_started",
        countdown: makeCountdown({
          countdownId: "cd-zh-cloud",
          transcription_destination: "cloud",
          providerLabel: "",
        }),
        timestampMs: 1_000,
      }),
    );
    const warning = await screen.findByTestId(
      "meeting-call-countdown-cloud-warning",
    );
    expect(warning).not.toHaveTextContent("Cloud");
    expect(warning).toHaveTextContent("\u4e91\u7aef\u670d\u52a1");
  });
});
