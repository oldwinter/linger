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

import RecordingWindow from "@/features/rooms/voice-control/recording-window";
import {
  openRecordingWindow,
  resetRecordingWindowForTest,
  setOpenRecordingWindowForTest,
} from "@/features/rooms/voice-control/recording-window-store";
import {
  VoiceControlContext,
  type VoiceControlContextValue,
} from "@/features/rooms/voice-control/voice-control-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { CallCaptureSettingsSection } from "./call-capture-settings-section";
import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  normalizeExcludedApps,
  type DesktopMeetingCallDetectorBridge,
  type MeetingCallCountdownPayload,
  type MeetingCallDetectorActionResult,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorPlatformCapability,
  type MeetingCallDetectorSettings,
  type MeetingCallDetectorSettingsPatch,
  type MeetingCallDetectorStateSnapshot,
  type MeetingNoteContextInput,
} from "./desktop-bridges";
import { MeetingCallCountdownBanner } from "./meeting-call-countdown-banner";

function makeCountdown(
  overrides: Partial<MeetingCallCountdownPayload> = {},
): MeetingCallCountdownPayload {
  return {
    countdownId: "cd-1",
    sessionId: "sess-1",
    meetingId: "meeting-unrecorded-1",
    countdown_seconds: 5,
    total_countdown_seconds: 5,
    detected_app: { id: "zoom", name: "Zoom" },
    transcription_destination: "local",
    providerLabel: "SenseVoice Local",
    reason: "active_call_detected",
    startedAtMs: 1_700_000_000_000,
    expiresAtMs: 1_700_000_005_000,
    ...overrides,
  };
}

function makeCallState(
  overrides: Partial<MeetingCallDetectorStateSnapshot> = {},
): MeetingCallDetectorStateSnapshot {
  return {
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
  };
}

type MockCallDetectorHarness = ReturnType<typeof createMockCallDetectorBridge>;

function createMockCallDetectorBridge(options?: {
  capability?: MeetingCallDetectorPlatformCapability;
  settings?: MeetingCallDetectorSettings;
  state?: Partial<MeetingCallDetectorStateSnapshot>;
}) {
  const capability: MeetingCallDetectorPlatformCapability =
    options?.capability ?? {
      supported: true,
      platform: "darwin",
      mode: "native_coreaudio_probe",
    };
  let settings: MeetingCallDetectorSettings = options?.settings ?? {
    ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
    enabled: false,
  };
  let current = makeCallState({
    platformCapability: capability,
    settings,
    enabled: settings.enabled,
    ...options?.state,
  });

  const stateListeners = new Set<
    (state: MeetingCallDetectorStateSnapshot) => void
  >();
  const eventListeners = new Set<(event: MeetingCallDetectorEvent) => void>();

  const emitState = (next: MeetingCallDetectorStateSnapshot) => {
    current = next;
    for (const listener of stateListeners) listener(current);
  };

  const emitEvent = (event: MeetingCallDetectorEvent) => {
    for (const listener of eventListeners) listener(event);
  };

  const updateSettings = vi.fn(
    async (
      patch: MeetingCallDetectorSettingsPatch,
    ): Promise<MeetingCallDetectorSettings> => {
      settings = {
        ...settings,
        ...patch,
        excludedApps: patch.excludedApps
          ? normalizeExcludedApps(patch.excludedApps)
          : settings.excludedApps,
      };
      emitState({ ...current, settings, enabled: settings.enabled });
      return settings;
    },
  );

  const reportMeetingNoteContext = vi.fn(
    async (
      context: MeetingNoteContextInput,
    ): Promise<MeetingCallDetectorStateSnapshot> => {
      current = {
        ...current,
        meetingId: context.meetingId,
        isRecording: context.isRecording,
        isUnrecordedNote: context.isUnrecordedNote,
      };
      return current;
    },
  );

  const startNow = vi.fn(
    async (countdownId: string): Promise<MeetingCallDetectorActionResult> => {
      const cd = current.countdown;
      current = { ...current, state: "suppressed", countdown: null };
      if (cd && cd.countdownId === countdownId) {
        emitEvent({
          ...cd,
          kind: "auto_capture_triggered",
          reason: "user_started_now",
          timestampMs: Date.now(),
        });
      }
      return { ok: true, state: current };
    },
  );

  const skipCurrentCall = vi.fn(
    async (countdownId: string): Promise<MeetingCallDetectorActionResult> => {
      const cd = current.countdown;
      current = { ...current, state: "suppressed", countdown: null };
      emitEvent({
        kind: "countdown_cancelled",
        countdownId,
        sessionId: cd?.sessionId ?? "sess-1",
        meetingId: cd?.meetingId ?? null,
        detected_app: cd?.detected_app ?? null,
        transcription_destination: cd?.transcription_destination ?? "local",
        reason: "user_skipped",
        timestampMs: Date.now(),
      });
      return { ok: true, state: current };
    },
  );

  const bridge: DesktopMeetingCallDetectorBridge = {
    getSettings: vi.fn(async () => settings),
    updateSettings,
    getState: vi.fn(async () => current),
    getCapability: vi.fn(async () => capability),
    reportMeetingNoteContext,
    startNow,
    skipCurrentCall,
    subscribeState: (listener) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    subscribeEvents: (listener) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
  };

  return {
    bridge,
    emitState,
    emitEvent,
    spies: {
      updateSettings,
      reportMeetingNoteContext,
      startNow,
      skipCurrentCall,
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetRecordingWindowForTest();
  setOpenRecordingWindowForTest(null);
  Reflect.deleteProperty(window, "lingerDesktop");
});

describe("CallCaptureSettingsSection under React.StrictMode", () => {
  it("honestly disables the toggle when platform capability is unsupported and never exposes raw audio stack jargon", async () => {
    const harness = createMockCallDetectorBridge({
      capability: {
        supported: false,
        platform: "linux",
        mode: "unsupported",
        reason: "PipeWire and PulseAudio unavailable",
      },
      settings: {
        ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
        enabled: true,
      },
    });

    render(
      <StrictMode>
        <CallCaptureSettingsSection bridge={harness.bridge} />
      </StrictMode>,
    );

    const notice = await screen.findByTestId("call-capture-unsupported-notice");
    expect(notice).toBeVisible();
    expect(notice).not.toHaveTextContent(/PipeWire|PulseAudio|CoreAudio/i);
    expect(screen.getByTestId("call-capture-privacy-note")).toBeVisible();

    const toggle = screen.getByTestId("call-capture-enabled-switch");
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(harness.spies.updateSettings).not.toHaveBeenCalled();
  });

  it("handles Go-nil excludedApps safely, commits delay only on drag release, and enforces IME + chip validation", async () => {
    const harness = createMockCallDetectorBridge({
      settings: {
        ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
        enabled: true,
        detectDelaySeconds: 15,
        excludedApps: null as unknown as readonly string[],
        autoStopOnCallEnd: true,
        autoStopGraceSeconds: 10,
      },
    });

    render(
      <StrictMode>
        <CallCaptureSettingsSection bridge={harness.bridge} />
      </StrictMode>,
    );

    const slider = await screen.findByTestId("call-capture-delay-slider");
    expect(screen.getByTestId("call-capture-delay-value")).toHaveTextContent(
      "15s",
    );

    // Dragging across many steps must NOT fire IPCs until pointerUp.
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: "25" } });
    fireEvent.change(slider, { target: { value: "35" } });
    fireEvent.change(slider, { target: { value: "45" } });
    expect(harness.spies.updateSettings).not.toHaveBeenCalled();
    expect(screen.getByTestId("call-capture-delay-value")).toHaveTextContent(
      "45s",
    );

    fireEvent.pointerUp(slider);
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledTimes(1),
    );
    expect(harness.spies.updateSettings).toHaveBeenCalledWith({
      detectDelaySeconds: 45,
    });

    // Preset button commits directly.
    fireEvent.click(screen.getByTestId("call-capture-delay-preset-30"));
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        detectDelaySeconds: 30,
      }),
    );

    // Chinese IME composition Enter must NOT add premature text.
    const input = screen.getByTestId("call-capture-excluded-input");
    fireEvent.change(input, { target: { value: "obs" } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(harness.spies.updateSettings).toHaveBeenCalledTimes(2);
    fireEvent.compositionEnd(input);

    // Control characters rejected.
    fireEvent.change(input, { target: { value: "bad\u0007app" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("call-capture-excluded-error")).toBeVisible();

    // Valid custom app added cleanly and removable chip has targeted aria-label + data-voice-risk="never".
    fireEvent.change(input, { target: { value: "OBS Studio" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        excludedApps: ["obs studio"],
      }),
    );

    const removeBtn = await screen.findByRole("button", {
      name: "Remove excluded app obs studio",
    });
    expect(removeBtn).toHaveAttribute("data-voice-risk", "never");

    // Case-insensitive duplicate rejected.
    fireEvent.change(input, { target: { value: "  OBS   STUDIO " } });
    fireEvent.click(screen.getByTestId("call-capture-excluded-add"));
    expect(screen.getByTestId("call-capture-excluded-error")).toHaveTextContent(
      /already in the excluded list/i,
    );

    // Quick-toggle chip toggles canonical catalog entry.
    fireEvent.click(screen.getByTestId("call-capture-quick-chip-zoom"));
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        excludedApps: ["obs studio", "zoom"],
      }),
    );

    // Auto-stop grace selector + DND toggle.
    fireEvent.click(
      screen.getByRole("combobox", { name: "Choose call-end grace period" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "20s" }));
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        autoStopGraceSeconds: 20,
      }),
    );

    fireEvent.click(screen.getByTestId("call-capture-dnd-switch"));
    await waitFor(() =>
      expect(harness.spies.updateSettings).toHaveBeenCalledWith({
        respectDoNotDisturb: false,
      }),
    );
  });

  it("enforces the 100-item excludedApps cap", async () => {
    const fullList = Array.from({ length: 100 }, (_, i) => `app-${i}`);
    const harness = createMockCallDetectorBridge({
      settings: {
        ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
        enabled: true,
        excludedApps: fullList,
      },
    });

    render(
      <StrictMode>
        <CallCaptureSettingsSection bridge={harness.bridge} />
      </StrictMode>,
    );

    await screen.findByTestId("call-capture-excluded-chip-app-99");
    const input = screen.getByTestId("call-capture-excluded-input");
    fireEvent.change(input, { target: { value: "app-overflow" } });
    fireEvent.click(screen.getByTestId("call-capture-excluded-add"));
    expect(screen.getByTestId("call-capture-excluded-error")).toHaveTextContent(
      /at most 100/i,
    );
    expect(harness.spies.updateSettings).not.toHaveBeenCalled();
  });
});

describe("MeetingCallCountdownBanner under React.StrictMode", () => {
  function renderBanner(options: {
    harness: MockCallDetectorHarness;
    meetingId?: string;
    isUnrecordedNote?: boolean;
    speechProvider?: "auto" | "local" | "cloud";
  }) {
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: { meetingCallDetector: options.harness.bridge },
    });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/voice-settings", () => ({
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: options.speechProvider ?? "auto",
      use_gpu: true,
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const tree = (meetingId: string, isUnrecordedNote: boolean) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MeetingCallCountdownBanner
              isUnrecordedNote={isUnrecordedNote}
              meetingId={meetingId}
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    const view = render(
      tree(
        options.meetingId ?? "meeting-unrecorded-1",
        options.isUnrecordedNote ?? true,
      ),
    );
    return {
      rerender: (meetingId: string, isUnrecordedNote = true) =>
        view.rerender(tree(meetingId, isUnrecordedNote)),
      unmount: view.unmount,
    };
  }

  it("omits transcriptionDestination for speech_provider=auto and clears context immediately on meetingId switch and unmount", async () => {
    const harness = createMockCallDetectorBridge();
    const { rerender, unmount } = renderBanner({
      harness,
      speechProvider: "auto",
    });

    await waitFor(() =>
      expect(harness.spies.reportMeetingNoteContext).toHaveBeenCalledWith({
        meetingId: "meeting-unrecorded-1",
        isRecording: false,
        isUnrecordedNote: true,
      }),
    );

    // Switching meetingId must immediately report null context for previous note.
    rerender("meeting-unrecorded-2", true);
    await waitFor(() =>
      expect(harness.spies.reportMeetingNoteContext).toHaveBeenCalledWith({
        meetingId: null,
        isRecording: false,
        isUnrecordedNote: false,
      }),
    );
    await waitFor(() =>
      expect(harness.spies.reportMeetingNoteContext).toHaveBeenCalledWith({
        meetingId: "meeting-unrecorded-2",
        isRecording: false,
        isUnrecordedNote: true,
      }),
    );

    harness.spies.reportMeetingNoteContext.mockClear();
    unmount();
    expect(harness.spies.reportMeetingNoteContext).toHaveBeenCalledWith({
      meetingId: null,
      isRecording: false,
      isUnrecordedNote: false,
    });
  });

  it("renders calm local countdown, resets cleanly to 5s amber role=alert on mid-countdown local->cloud switch, and deduplicates auto_capture_triggered", async () => {
    const openSpy = vi.fn();
    setOpenRecordingWindowForTest(openSpy);

    const harness = createMockCallDetectorBridge();
    renderBanner({ harness, speechProvider: "local" });

    const local = makeCountdown({ countdownId: "cd-local-1" });
    const cloud = makeCountdown({
      countdownId: "cd-cloud-2",
      transcription_destination: "cloud",
      providerLabel: "Soniox Cloud",
    });
    act(() => {
      harness.emitEvent({
        kind: "countdown_started",
        countdown: local,
        timestampMs: 1_000,
      });
    });
    const banner = await screen.findByTestId("meeting-call-countdown-banner");
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveAttribute("data-countdown-destination", "local");
    expect(banner.innerHTML).not.toContain("animate-pulse");

    act(() => {
      harness.emitEvent({
        kind: "countdown_tick",
        countdown: { ...local, countdown_seconds: 3 },
        timestampMs: 3_000,
      });
    });
    expect(
      screen.getByTestId("meeting-call-countdown-seconds"),
    ).toHaveTextContent("3s");
    expect(screen.getByTestId("meeting-call-countdown-progress")).toHaveStyle({
      transform: "scaleX(0.6)",
    });

    // Mid-countdown local -> cloud switch: old countdown cancelled, fresh 5s cloud countdown starts.
    act(() => {
      harness.emitEvent({
        ...local,
        kind: "countdown_cancelled",
        transcription_destination: "cloud",
        timestampMs: 3_100,
      });
      harness.emitEvent({
        kind: "countdown_started",
        countdown: cloud,
        timestampMs: 3_101,
      });
    });

    const cloudBanner = await screen.findByTestId(
      "meeting-call-countdown-banner",
    );
    expect(cloudBanner).toHaveAttribute("role", "alert");
    expect(cloudBanner).toHaveAttribute("data-countdown-destination", "cloud");
    expect(
      screen.getByTestId("meeting-call-countdown-seconds"),
    ).toHaveTextContent("5s");
    expect(
      screen.getByTestId("meeting-call-countdown-cloud-warning"),
    ).toHaveTextContent("Soniox Cloud");
    expect(screen.getByTestId("meeting-call-countdown-skip")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );

    // Duplicate auto_capture_triggered events with same countdownId open recording strictly ONCE.
    act(() => {
      const trigger: MeetingCallDetectorEvent = {
        ...cloud,
        kind: "auto_capture_triggered",
        reason: "countdown_completed",
        timestampMs: 8_100,
      };
      harness.emitEvent(trigger);
      harness.emitEvent(trigger);
    });

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith({ autoStart: true });
    expect(screen.queryByTestId("meeting-call-countdown-banner")).toBeNull();
  });

  it("does not restore a countdown from a late initial snapshot after an idle push", async () => {
    const harness = createMockCallDetectorBridge();
    let resolveSnapshot!: (value: MeetingCallDetectorStateSnapshot) => void;
    const pending = new Promise<MeetingCallDetectorStateSnapshot>((resolve) => {
      resolveSnapshot = resolve;
    });
    vi.mocked(harness.bridge.getState).mockReturnValue(pending);
    renderBanner({ harness });
    act(() => harness.emitState(makeCallState()));
    await act(async () => {
      resolveSnapshot(
        makeCallState({ state: "countdown", countdown: makeCountdown() }),
      );
      await pending;
    });
    expect(screen.queryByTestId("meeting-call-countdown-banner")).toBeNull();
  });

  it("ignores late capture events when the note gains a recording", async () => {
    const openSpy = vi.fn();
    setOpenRecordingWindowForTest(openSpy);
    const harness = createMockCallDetectorBridge();
    const { rerender } = renderBanner({ harness });
    const countdown = makeCountdown();
    act(() => {
      harness.emitEvent({
        kind: "countdown_started",
        countdown,
        timestampMs: 1_000,
      });
    });
    expect(
      await screen.findByTestId("meeting-call-countdown-banner"),
    ).toBeVisible();
    rerender(countdown.meetingId, false);
    expect(screen.queryByTestId("meeting-call-countdown-banner")).toBeNull();
    act(() => {
      harness.emitEvent({
        ...countdown,
        kind: "auto_capture_triggered",
        reason: "countdown_completed",
        timestampMs: 6_000,
      });
    });
    expect(openSpy).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject", "cancel"])(
    "suppresses late events and snapshots for only the skipped or cancelled call (%s)",
    async (outcome) => {
      const harness = createMockCallDetectorBridge();
      const { emitEvent, emitState, spies } = harness;
      const open = vi.fn();
      setOpenRecordingWindowForTest(open);
      const cd = makeCountdown({ transcription_destination: "cloud" });
      const next = makeCountdown({ countdownId: "cd-2" });
      const stale = makeCallState({ state: "countdown", countdown: cd });
      let settle!: () => void;
      spies.skipCurrentCall.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settle = () =>
              outcome === "reject"
                ? reject(new Error("offline"))
                : resolve({ ok: true, state: makeCallState() });
          }),
      );
      const banner = () =>
        screen.queryByTestId("meeting-call-countdown-banner");
      const emit = (event: MeetingCallDetectorEvent) =>
        act(() => emitEvent(event));
      const start = (countdown: MeetingCallCountdownPayload) =>
        emit({ kind: "countdown_started", countdown, timestampMs: 1 });
      const trigger = (countdown: MeetingCallCountdownPayload) =>
        emit({
          ...countdown,
          kind: "auto_capture_triggered",
          reason: "countdown_completed",
          timestampMs: 2,
        });
      const replay = () => {
        trigger(cd);
        expect(open).not.toHaveBeenCalled();
        start(cd);
        expect(banner()).toBeNull();
        emit({ kind: "countdown_tick", countdown: cd, timestampMs: 3 });
        expect(banner()).toBeNull();
        act(() => emitState(stale));
        expect(banner()).toBeNull();
      };
      const { unmount } = renderBanner({ harness });
      start(cd);
      if (outcome === "cancel") {
        emit({
          ...cd,
          kind: "countdown_cancelled",
          reason: "user_skipped",
          timestampMs: 2,
        });
      } else {
        fireEvent.click(screen.getByTestId("meeting-call-countdown-skip"));
        expect(spies.skipCurrentCall).toHaveBeenCalledExactlyOnceWith(
          cd.countdownId,
        );
        expect(banner()).toBeNull();
        replay();
        await act(async () => settle());
      }
      replay();
      unmount();
      await act(async () => {
        renderBanner({ harness });
      });
      expect(banner()).toBeNull();
      trigger(cd);
      expect(open).not.toHaveBeenCalled();
      start(next);
      act(() => emitState(stale));
      expect(
        screen.getByTestId("meeting-call-countdown-banner"),
      ).toHaveAttribute("data-countdown-destination", "local");
      trigger(next);
      expect(open).toHaveBeenCalledExactlyOnceWith({ autoStart: true });
      start(next);
      expect(banner()).toBeNull();
    },
  );

  it("blocks same-tick double clicks on Start now and supports Skip this call", async () => {
    let resolveStart!: (value: MeetingCallDetectorActionResult) => void;
    const harness = createMockCallDetectorBridge();
    harness.spies.startNow.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );

    renderBanner({ harness });

    act(() => {
      harness.emitEvent({
        kind: "countdown_started",
        countdown: makeCountdown({ countdownId: "cd-btn-1" }),
        timestampMs: 1_000,
      });
    });

    const startBtn = await screen.findByTestId(
      "meeting-call-countdown-start-now",
    );
    fireEvent.click(startBtn);
    fireEvent.click(startBtn);
    expect(harness.spies.startNow).toHaveBeenCalledTimes(1);
    expect(harness.spies.startNow).toHaveBeenCalledWith("cd-btn-1");

    await act(async () => {
      resolveStart({ ok: true, state: makeCallState() });
    });

    // Trigger another countdown and click Skip this call.
    act(() => {
      harness.emitEvent({
        kind: "countdown_started",
        countdown: makeCountdown({ countdownId: "cd-skip-2" }),
        timestampMs: 2_000,
      });
    });
    const skipBtn = await screen.findByTestId("meeting-call-countdown-skip");
    expect(skipBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(skipBtn);
    await waitFor(() =>
      expect(harness.spies.skipCurrentCall).toHaveBeenCalledWith("cd-skip-2"),
    );
    expect(screen.queryByTestId("meeting-call-countdown-banner")).toBeNull();
  });
});

describe("RecordingWindow call-end auto-stop integration under React.StrictMode", () => {
  function renderRecording(meetingId?: string) {
    const harness = createMockCallDetectorBridge();
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: { meetingCallDetector: harness.bridge },
    });

    openRecordingWindow();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/voice-captures/{captureSessionId}/questions",
      () => ({ items: [] }),
    );
    const queryClient = new QueryClient();
    const leavePage = vi.fn(async () => undefined);
    const voice: VoiceControlContextValue = {
      acquireComposerMicrophone: vi.fn(async () => async () => undefined),
      boundDevice: { deviceId: "mic", groupId: "group", label: "Mic" },
      captureSyncStatus: "live",
      captureState: {
        status: "recording",
        capture: {
          created_at: "2026-10-12T02:00:00Z",
          gap_count: 0,
          gap_duration_ms: 0,
          id: "capture-auto-stop",
          requested_start_offset_ms: 0,
          room_id: "room-1",
          status: "recording",
          updated_at: "2026-10-12T02:00:00Z",
          voice_session_id: "voice-session-1",
        },
      },
      composerMicrophoneActive: false,
      connectDevice: vi.fn(async () => undefined),
      devices: [],
      discoverDevices: vi.fn(async () => []),
      disconnectDevice: vi.fn(async () => undefined),
      disable: vi.fn(async () => undefined),
      enable: vi.fn(async () => undefined),
      leavePage,
      listenerStatus: "listening",
      selectedDeviceId: "mic",
      microphoneMuted: false,
      setMicrophoneMuted: vi.fn(async () => undefined),
      selectDevice: vi.fn(async () => undefined),
      startCapture: vi.fn(async () => undefined),
      startNewCapture: vi.fn(async () => undefined),
      stopCapture: vi.fn(async () => undefined),
      targetAgentName: "Another Me",
      transcriptItems: [],
      transcriptStatus: "live",
    };

    const subscribeSpy = vi.spyOn(harness.bridge, "subscribeEvents");

    const tree = (id?: string, recording = true) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceControlContext
              value={
                recording
                  ? voice
                  : { ...voice, captureState: { status: "idle" } }
              }
            >
              {id && (
                <MeetingCallCountdownBanner
                  isUnrecordedNote
                  meetingId={id}
                  tenantId="tenant-northstar"
                />
              )}
              <RecordingWindow />
            </VoiceControlContext>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );
    const view = render(tree(meetingId));
    return {
      harness,
      leavePage,
      subscribeSpy,
      unmount: view.unmount,
      update: (id?: string, recording = true) =>
        view.rerender(tree(id, recording)),
    };
  }

  it.each(["stop", "close", "return"])(
    "preserves recording across note switches and detachment until %s",
    async (end) => {
      const { harness, update, unmount } = renderRecording("m1");
      const report = harness.spies.reportMeetingNoteContext;
      const context = (meetingId: string | null, isRecording: boolean) => ({
        meetingId,
        isRecording,
        isUnrecordedNote: !!meetingId && !isRecording,
      });
      const expectNote = (id: string, recording = true) =>
        waitFor(() =>
          expect(report).toHaveBeenLastCalledWith(context(id, recording)),
        );
      await expectNote("m1");
      expect(report).toHaveBeenCalledTimes(1);
      update("m1", false);
      await expectNote("m1", false);
      report.mockClear();
      update("m1");
      await expectNote("m1");
      update("m2");
      await expectNote("m2");
      update();
      expect(report.mock.calls).toEqual([
        [context("m1", true)],
        [context(null, true)],
        [context("m2", true)],
        [context(null, true)],
      ]);
      report.mockClear();
      if (end === "return") {
        update("m3");
        await expectNote("m3");
      }
      if (end === "close") unmount();
      else update(end === "return" ? "m3" : undefined, false);
      await waitFor(() =>
        expect(report).toHaveBeenLastCalledWith(
          context(end === "return" ? "m3" : null, false),
        ),
      );
      expect(report).toHaveBeenCalledTimes(end === "return" ? 2 : 1);
    },
  );

  it("shows grace notice on auto_stop_pending, clears on auto_stop_cancelled, and calls endRecording once per sessionId", async () => {
    const { harness, subscribeSpy, leavePage } = renderRecording();
    await waitFor(() => expect(subscribeSpy).toHaveBeenCalled());

    act(() => {
      harness.emitEvent({
        kind: "auto_stop_pending",
        sessionId: "call-sess-1",
        meetingId: "meeting-1",
        detected_app: { id: "zoom", name: "Zoom" },
        graceSecondsRemaining: 8,
        totalGraceSeconds: 10,
        reason: "call_ended",
        timestampMs: 1_000,
      });
    });

    expect(
      await screen.findByTestId("recording-call-auto-stop-notice"),
    ).toHaveTextContent("Zoom call ended");
    expect(
      screen.getByTestId("recording-call-auto-stop-notice"),
    ).toHaveTextContent("8s");

    // Reconnect cancels the grace countdown cleanly.
    act(() => {
      harness.emitEvent({
        kind: "auto_stop_cancelled",
        sessionId: "call-sess-1",
        meetingId: "meeting-1",
        detected_app: { id: "zoom", name: "Zoom" },
        reason: "active_call_detected",
        timestampMs: 2_000,
      });
    });
    expect(screen.queryByTestId("recording-call-auto-stop-notice")).toBeNull();

    // Duplicate auto_stop_triggered events for the same sessionId invoke endRecording strictly once.
    act(() => {
      const triggered: MeetingCallDetectorEvent = {
        kind: "auto_stop_triggered",
        autoStopTriggered: true,
        sessionId: "call-sess-1",
        meetingId: "meeting-1",
        detected_app: { id: "zoom", name: "Zoom" },
        reason: "call_ended",
        timestampMs: 12_000,
      };
      harness.emitEvent(triggered);
      harness.emitEvent(triggered);
    });

    await waitFor(() => expect(leavePage).toHaveBeenCalledTimes(1));
  });
});
