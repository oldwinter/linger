import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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

import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  type DesktopMeetingCallDetectorBridge,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorStateSnapshot,
} from "./desktop-bridges";

function makeCallBridge() {
  const eventListeners = new Set<(event: MeetingCallDetectorEvent) => void>();
  const state: MeetingCallDetectorStateSnapshot = {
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
  };
  const bridge: DesktopMeetingCallDetectorBridge = {
    getSettings: vi.fn(async () => state.settings),
    updateSettings: vi.fn(async () => state.settings),
    getState: vi.fn(async () => state),
    getCapability: vi.fn(async () => state.platformCapability),
    reportMeetingNoteContext: vi.fn(async () => state),
    startNow: vi.fn(async () => ({ ok: true, state })),
    skipCurrentCall: vi.fn(async () => ({ ok: true, state })),
    subscribeState: vi.fn(() => () => {}),
    subscribeEvents: vi.fn((listener) => {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    }),
  };
  return {
    bridge,
    emitEvent: (ev: unknown) =>
      eventListeners.forEach((l) => l(ev as MeetingCallDetectorEvent)),
  };
}

function makeVoice(
  status: "starting" | "recording",
  leavePage: () => Promise<void>,
): VoiceControlContextValue {
  return {
    acquireComposerMicrophone: vi.fn(async () => async () => undefined),
    boundDevice: { deviceId: "mic", groupId: "group", label: "Mic" },
    captureSyncStatus: "live",
    captureState: {
      status,
      capture: {
        created_at: "2026-10-12T02:00:00Z",
        gap_count: 0,
        gap_duration_ms: 0,
        id: "capture-starting-race",
        requested_start_offset_ms: 0,
        room_id: "room-1",
        status,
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
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetRecordingWindowForTest();
  setOpenRecordingWindowForTest(null);
  Reflect.deleteProperty(window, "lingerDesktop");
});

describe("P2-4: Deferred auto_stop_triggered arriving during starting phase", () => {
  it("defers auto-stop arriving during starting and executes once on transition to recording", async () => {
    const { bridge, emitEvent } = makeCallBridge();
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: { meetingCallDetector: bridge },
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
    const tree = (status: "starting" | "recording") => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceControlContext value={makeVoice(status, leavePage)}>
              <RecordingWindow />
            </VoiceControlContext>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    const view = render(tree("starting"));
    await waitFor(() => expect(bridge.subscribeEvents).toHaveBeenCalled());

    act(() => {
      emitEvent({
        kind: "auto_stop_pending",
        sessionId: "call-sess-starting-1",
        meetingId: "meeting-1",
        detected_app: null,
        graceSecondsRemaining: 5,
        totalGraceSeconds: 10,
        reason: "call_ended",
        timestampMs: 1_000,
      });
    });
    expect(
      await screen.findByTestId("recording-call-auto-stop-notice"),
    ).toHaveTextContent("a meeting app call ended");

    act(() => {
      emitEvent({
        kind: "auto_stop_triggered",
        autoStopTriggered: true,
        sessionId: "call-sess-starting-1",
        meetingId: "meeting-1",
        detected_app: { id: "zoom", name: "Zoom" },
        reason: "call_ended",
        timestampMs: 6_000,
      });
    });
    expect(leavePage).not.toHaveBeenCalled();

    view.rerender(tree("recording"));
    await waitFor(() => expect(leavePage).toHaveBeenCalledTimes(1));

    act(() => {
      emitEvent({
        kind: "auto_stop_triggered",
        autoStopTriggered: true,
        sessionId: "call-sess-starting-1",
        meetingId: "meeting-1",
        detected_app: { id: "zoom", name: "Zoom" },
        reason: "call_ended",
        timestampMs: 7_000,
      });
    });
    expect(leavePage).toHaveBeenCalledTimes(1);
  });

  it("clears a pending starting-phase auto-stop if auto_stop_cancelled arrives before recording starts", async () => {
    const { bridge, emitEvent } = makeCallBridge();
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: { meetingCallDetector: bridge },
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
    const tree = (status: "starting" | "recording") => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceControlContext value={makeVoice(status, leavePage)}>
              <RecordingWindow />
            </VoiceControlContext>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    const view = render(tree("starting"));
    await waitFor(() => expect(bridge.subscribeEvents).toHaveBeenCalled());

    act(() => {
      emitEvent({
        kind: "auto_stop_triggered",
        autoStopTriggered: true,
        sessionId: "call-sess-cancel-1",
        meetingId: "meeting-1",
        detected_app: { id: "zoom", name: "Zoom" },
        reason: "call_ended",
        timestampMs: 2_000,
      });
      emitEvent({
        kind: "auto_stop_cancelled",
        sessionId: "call-sess-cancel-1",
        meetingId: "meeting-1",
        detected_app: { id: "zoom", name: "Zoom" },
        reason: "active_call_detected",
        timestampMs: 2_500,
      });
    });

    view.rerender(tree("recording"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(leavePage).not.toHaveBeenCalled();
  });

  it("allows retry when auto-stop endRecording fails transiently and deduplicates after success", async () => {
    const { bridge, emitEvent } = makeCallBridge();
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: { meetingCallDetector: bridge },
    });
    openRecordingWindow();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/voice-captures/{captureSessionId}/questions",
      () => ({ items: [] }),
    );
    const queryClient = new QueryClient();
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: () => void;
    const leavePage = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceControlContext value={makeVoice("recording", leavePage)}>
              <RecordingWindow />
            </VoiceControlContext>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(bridge.subscribeEvents).toHaveBeenCalled());

    const triggerEvent = {
      kind: "auto_stop_triggered",
      autoStopTriggered: true,
      sessionId: "call-sess-retry-1",
      meetingId: "meeting-1",
      detected_app: { id: "zoom", name: "Zoom" },
      reason: "call_ended",
      timestampMs: 9_000,
    };

    // First attempt starts; duplicate while in flight is suppressed.
    act(() => {
      emitEvent(triggerEvent);
      emitEvent(triggerEvent);
    });
    expect(leavePage).toHaveBeenCalledTimes(1);

    // First attempt rejects -> session is NOT permanently marked handled.
    await act(async () => {
      rejectFirst(new Error("transient stop failure"));
      await Promise.resolve();
    });

    // Subsequent auto_stop_triggered retries and succeeds.
    act(() => {
      emitEvent({ ...triggerEvent, timestampMs: 10_000 });
    });
    expect(leavePage).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveSecond();
      await Promise.resolve();
    });

    // Once succeeded, further duplicates for the same session are ignored.
    act(() => {
      emitEvent({ ...triggerEvent, timestampMs: 11_000 });
    });
    expect(leavePage).toHaveBeenCalledTimes(2);
  });
});
