import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
  type DetectedMeetingApp,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorPlatformCapability,
} from "../../shared/meeting-call-detector-api.js";
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import {
  MeetingCallDetectorController,
  type MeetingCallScreenMonitor,
  type TranscriptionRouteResolver,
} from "./controller.js";
import type {
  MeetingCallPlatformProbe,
  MeetingCallProbeResult,
} from "./platform-probes.js";

const ZOOM: DetectedMeetingApp = {
  id: "zoom",
  name: "Zoom",
  bundleId: "us.zoom.xos",
};

const TEAMS: DetectedMeetingApp = {
  id: "microsoft-teams",
  name: "Microsoft Teams",
  bundleId: "com.microsoft.teams2",
};

const DISCORD: DetectedMeetingApp = {
  id: "discord",
  name: "Discord",
  bundleId: "com.hnc.Discord",
};

function createHarness(options?: {
  readonly capability?: MeetingCallDetectorPlatformCapability;
  readonly initialProbe?: MeetingCallProbeResult;
  readonly resolveTranscriptionRoute?: TranscriptionRouteResolver;
  readonly pollIntervalMs?: number;
}) {
  const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
  const bus = new EventBus();
  const log: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  let currentProbe: MeetingCallProbeResult = options?.initialProbe ?? {
    micActive: false,
    activeApps: [],
    dndActive: false,
    rawClientCount: 0,
  };
  let capability: MeetingCallDetectorPlatformCapability =
    options?.capability ?? {
      supported: true,
      platform: "darwin",
      mode: "native_coreaudio_probe",
    };

  const probeFn = vi.fn(
    async (_signal?: AbortSignal): Promise<MeetingCallProbeResult> =>
      currentProbe,
  );
  const disposeProbeFn = vi.fn(async () => undefined);
  const probe: MeetingCallPlatformProbe = {
    platform: capability.platform,
    getCapability: vi.fn(async () => capability),
    probe: probeFn,
    dispose: disposeProbeFn,
  };

  const screenListeners = new Set<
    (event: "lock-screen" | "unlock-screen" | "suspend" | "resume") => void
  >();
  const screenMonitor: MeetingCallScreenMonitor = {
    subscribe: (listener) => {
      screenListeners.add(listener);
      return () => {
        screenListeners.delete(listener);
      };
    },
  };

  let recordingActive = false;
  let dictationActive = false;

  const controller = new MeetingCallDetectorController({
    probe,
    screenMonitor,
    recordingMonitor: {
      isMeetingRecordingActive: () => recordingActive,
    },
    dictationMonitor: {
      isGlobalDictationActive: () => dictationActive,
    },
    ...(options?.resolveTranscriptionRoute
      ? { resolveTranscriptionRoute: options.resolveTranscriptionRoute }
      : {}),
    pollIntervalMs: options?.pollIntervalMs ?? 2_000,
    now: () => Date.now(),
  });

  const events: MeetingCallDetectorEvent[] = [];
  controller.subscribeEvents((event) => {
    events.push(event);
  });

  const host = new ModuleHost([controller], { config, log, bus });

  return {
    config,
    bus,
    log,
    host,
    controller,
    events,
    probeFn,
    disposeProbeFn,
    screenListeners,
    setProbe: (next: MeetingCallProbeResult) => {
      currentProbe = next;
    },
    setCapability: (next: MeetingCallDetectorPlatformCapability) => {
      capability = next;
    },
    emitScreen: (
      event: "lock-screen" | "unlock-screen" | "suspend" | "resume",
    ) => {
      for (const listener of screenListeners) listener(event);
    },
    setRecordingActive: (active: boolean) => {
      recordingActive = active;
      bus.emit("meeting-recording.changed", active);
    },
    setDictationActive: (active: boolean) => {
      dictationActive = active;
      bus.emit("global-dictation.changed", {
        state: active ? "listening" : "idle",
      } as never);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("MeetingCallDetectorController state machine", () => {
  it("defaults disabled (opt-in) with zero polling and degrades honestly on unsupported platforms", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    await h.host.start();

    expect(h.controller.getSettings()).toEqual({
      enabled: false,
      detectDelaySeconds: 15,
      excludedApps: [],
      autoStopOnCallEnd: false,
      autoStopGraceSeconds: 10,
      respectDoNotDisturb: true,
    });
    expect(h.controller.getState().state).toBe("disabled");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.probeFn).not.toHaveBeenCalled();

    await h.host.stop("quit");

    const unsupported = createHarness({
      capability: {
        supported: false,
        platform: "linux",
        mode: "unsupported",
        reason: "Neither pactl nor wpctl is available.",
      },
    });
    await unsupported.host.start();
    unsupported.controller.updateSettings({ enabled: true });
    expect(unsupported.controller.getState().state).toBe("unsupported");
    expect(unsupported.controller.getState().platformCapability.supported).toBe(
      false,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(unsupported.probeFn).not.toHaveBeenCalled();
    await unsupported.host.stop("quit");
  });

  it("enforces continuous detectDelaySeconds debounce, ignores transient mic blips, and completes the 5s countdown", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      resolveTranscriptionRoute: async () => ({
        destination: "local",
        providerLabel: "Local ASR (SenseVoice)",
      }),
    });
    await h.host.start();
    await h.controller.reportMeetingNoteContext({
      meetingId: "meeting-1",
      isRecording: false,
      isUnrecordedNote: true,
      transcriptionDestination: "local",
    });
    h.controller.updateSettings({ enabled: true, detectDelaySeconds: 15 });

    // Transient mic blip for 6s then release -> must reset debounce and NEVER trigger.
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");

    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.controller.getState().state).toBe("debouncing");

    h.setProbe({
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("idle");

    // Genuine sustained call: 14s still debouncing, 15s starts 5s countdown.
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");

    await vi.advanceTimersByTimeAsync(13_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");
    expect(h.events).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(2_000);
    await h.controller.pollNow();

    const startedState = h.controller.getState();
    expect(startedState.state).toBe("countdown");
    expect(startedState.countdown_seconds).toBe(
      MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
    );
    expect(startedState.detected_app).toMatchObject({
      id: "zoom",
      name: "Zoom",
    });
    expect(startedState.transcription_destination).toBe("local");

    const startedEvt = h.events.find((e) => e.kind === "countdown_started");
    expect(startedEvt).toBeDefined();
    if (startedEvt?.kind === "countdown_started") {
      expect(startedEvt.countdown.countdown_seconds).toBe(5);
      expect(startedEvt.countdown.transcription_destination).toBe("local");
    }

    // Advance through 5-second countdown (5 -> 4 -> 3 -> 2 -> 1 -> 0).
    await vi.advanceTimersByTimeAsync(5_000);

    const tickSeconds = h.events
      .filter(
        (
          e,
        ): e is Extract<MeetingCallDetectorEvent, { kind: "countdown_tick" }> =>
          e.kind === "countdown_tick",
      )
      .map((e) => e.countdown.countdown_seconds);
    expect(tickSeconds).toEqual([4, 3, 2, 1, 0]);

    const triggered = h.events.find(
      (
        e,
      ): e is Extract<
        MeetingCallDetectorEvent,
        { kind: "auto_capture_triggered" }
      > => e.kind === "auto_capture_triggered",
    );
    expect(triggered).toMatchObject({
      kind: "auto_capture_triggered",
      meetingId: "meeting-1",
      detected_app: { id: "zoom", name: "Zoom" },
      transcription_destination: "local",
      reason: "countdown_completed",
    });

    await h.host.stop("quit");
  });

  it("supports startNow and skipCurrentCall (suppressing same call and re-arming on next call)", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      resolveTranscriptionRoute: async () => ({
        destination: "cloud",
        providerLabel: "Cloud Transcription (Soniox)",
      }),
    });
    await h.host.start();
    await h.controller.reportMeetingNoteContext({
      meetingId: "meeting-skip",
      isRecording: false,
      isUnrecordedNote: true,
    });
    h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

    // First call -> countdown starts with cloud attribution -> user skips.
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await h.controller.pollNow();

    const cd1 = h.controller.getState().countdown;
    expect(cd1).not.toBeNull();
    expect(cd1!.transcription_destination).toBe("cloud");

    // Stale/wrong countdownId is rejected cleanly.
    expect(h.controller.skipCurrentCall("cd-wrong").ok).toBe(false);
    expect((await h.controller.startNow("cd-wrong")).ok).toBe(false);

    const skipRes = h.controller.skipCurrentCall(cd1!.countdownId);
    expect(skipRes.ok).toBe(true);
    expect(skipRes.state.state).toBe("suppressed");
    expect(skipRes.state.reason).toBe("user_skipped");

    // Same call stays active for 20s more -> MUST NOT re-trigger countdown!
    await vi.advanceTimersByTimeAsync(20_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("suppressed");
    expect(h.controller.getState().countdown).toBeNull();

    // Call ends -> detector re-arms!
    h.setProbe({
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("idle");

    // Genuinely new call starts -> triggers countdown -> user clicks startNow.
    h.setProbe({
      micActive: true,
      activeApps: [TEAMS],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await h.controller.pollNow();

    const cd2 = h.controller.getState().countdown;
    expect(cd2).not.toBeNull();
    expect(cd2!.detected_app.id).toBe("microsoft-teams");
    expect(cd2!.sessionId).not.toBe(cd1!.sessionId);

    const startRes = await h.controller.startNow(cd2!.countdownId);
    expect(startRes.ok).toBe(true);
    expect(
      h.events.some(
        (e) =>
          e.kind === "auto_capture_triggered" &&
          e.countdownId === cd2!.countdownId &&
          e.reason === "user_started_now" &&
          e.transcription_destination === "cloud",
      ),
    ).toBe(true);

    await h.host.stop("quit");
  });

  it("cancels an active countdown immediately on note_switched, screen_locked, call_ended, and already_recording", async () => {
    vi.useFakeTimers();

    const runCancelScenario = async (
      trigger:
        | "note_switched"
        | "screen_locked"
        | "call_ended"
        | "already_recording",
    ) => {
      const h = createHarness({
        resolveTranscriptionRoute: async () => ({
          destination: "local",
          providerLabel: "Local ASR",
        }),
      });
      await h.host.start();
      await h.controller.reportMeetingNoteContext({
        meetingId: "note-a",
        isRecording: false,
        isUnrecordedNote: true,
        transcriptionDestination: "local",
      });
      h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

      h.setProbe({
        micActive: true,
        activeApps: [ZOOM],
        dndActive: false,
        rawClientCount: 1,
      });
      await h.controller.pollNow();
      await vi.advanceTimersByTimeAsync(5_000);
      await h.controller.pollNow();
      expect(h.controller.getState().state).toBe("countdown");

      if (trigger === "note_switched") {
        await h.controller.reportMeetingNoteContext({
          meetingId: "note-b",
          isRecording: false,
          isUnrecordedNote: false,
        });
      } else if (trigger === "screen_locked") {
        h.emitScreen("lock-screen");
      } else if (trigger === "call_ended") {
        h.setProbe({
          micActive: false,
          activeApps: [],
          dndActive: false,
          rawClientCount: 0,
        });
        await h.controller.pollNow();
      } else if (trigger === "already_recording") {
        h.setRecordingActive(true);
      }

      expect(h.controller.getState().countdown).toBeNull();
      const cancelEvt = h.events.find(
        (
          e,
        ): e is Extract<
          MeetingCallDetectorEvent,
          { kind: "countdown_cancelled" }
        > => e.kind === "countdown_cancelled",
      );
      expect(cancelEvt?.reason).toBe(trigger);

      // Advance well past 5s: zero stale auto_capture_triggered events may fire!
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        h.events.filter((e) => e.kind === "auto_capture_triggered"),
      ).toHaveLength(0);

      await h.host.stop("quit");
    };

    await runCancelScenario("note_switched");
    await runCancelScenario("screen_locked");
    await runCancelScenario("call_ended");
    await runCancelScenario("already_recording");
  });

  it("enforces DND, excludedApps, already-recording, and dictation-active guardrails and fails closed to cloud attribution", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      // Simulate failing ASR resolver -> MUST fail closed to "cloud"!
      resolveTranscriptionRoute: async () => {
        throw new Error("route unavailable");
      },
    });
    await h.host.start();
    await h.controller.reportMeetingNoteContext({
      meetingId: "note-guard",
      isRecording: false,
      isUnrecordedNote: true,
      transcriptionDestination: "local",
    });
    h.controller.updateSettings({
      enabled: true,
      detectDelaySeconds: 5,
      excludedApps: ["Discord"],
      respectDoNotDisturb: true,
    });

    // 1. Excluded app alone is suppressed.
    h.setProbe({
      micActive: true,
      activeApps: [DISCORD],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("suppressed");
    expect(h.controller.getState().reason).toBe("app_excluded");

    // 2. DND active suppresses Zoom when respectDoNotDisturb is true.
    h.setProbe({
      micActive: true,
      activeApps: [DISCORD, ZOOM],
      dndActive: true,
      rawClientCount: 2,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("suppressed");
    expect(h.controller.getState().reason).toBe("dnd_active");

    // 3. Global Dictation active suppresses countdown.
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    h.setDictationActive(true);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("suppressed");
    expect(h.controller.getState().reason).toBe("dictation_active");

    // 4. Dictation stops -> delay passes -> countdown starts with fail-closed "cloud"!
    h.setDictationActive(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("countdown");
    expect(h.controller.getState().transcription_destination).toBe("cloud");

    await h.host.stop("quit");
  });

  it("handles opt-in autoStopOnCallEnd: disabled by default, 10s Bluetooth reconnect cancels false stop, sustained release triggers once", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    await h.host.start();
    h.controller.updateSettings({
      enabled: true,
      detectDelaySeconds: 5,
      autoStopOnCallEnd: false,
    });

    // Active recording paired with Zoom while autoStopOnCallEnd is false (default).
    await h.controller.reportMeetingNoteContext({
      meetingId: "meeting-rec-1",
      isRecording: true,
      isUnrecordedNote: false,
    });
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("recording_monitored");

    // Mic releases with autoStopOnCallEnd=false -> NEVER triggers auto-stop!
    h.setProbe({
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    });
    await h.controller.pollNow();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(
      h.events.filter(
        (e) =>
          e.kind === "auto_stop_pending" || e.kind === "auto_stop_triggered",
      ),
    ).toHaveLength(0);

    // Enable opt-in autoStopOnCallEnd (default 10s grace window).
    h.controller.updateSettings({
      autoStopOnCallEnd: true,
      autoStopGraceSeconds: 10,
    });
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("recording_monitored");

    // Brief Bluetooth headset switch drops mic for 6s, then reconnects -> cancels pending auto-stop!
    h.setProbe({
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("auto_stop_pending");
    expect(h.controller.getState().autoStopGraceRemainingSeconds).toBe(10);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.controller.getState().state).toBe("auto_stop_pending");

    // Mic reconnects before 10s expires -> cancels auto-stop cleanly!
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("recording_monitored");
    expect(
      h.events.some(
        (e) =>
          e.kind === "auto_stop_cancelled" &&
          e.reason === "active_call_detected",
      ),
    ).toBe(true);
    expect(
      h.events.filter((e) => e.kind === "auto_stop_triggered"),
    ).toHaveLength(0);

    // Now the call genuinely ends and stays silent across the full 10s grace period.
    h.setProbe({
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    });
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("auto_stop_pending");

    await vi.advanceTimersByTimeAsync(10_000);

    const stopEvents = h.events.filter(
      (
        e,
      ): e is Extract<
        MeetingCallDetectorEvent,
        { kind: "auto_stop_triggered" }
      > => e.kind === "auto_stop_triggered",
    );
    expect(stopEvents).toHaveLength(1);
    expect(stopEvents[0]).toMatchObject({
      kind: "auto_stop_triggered",
      autoStopTriggered: true,
      meetingId: "meeting-rec-1",
      detected_app: { id: "zoom", name: "Zoom" },
      reason: "call_ended",
    });
    expect(h.controller.getState().autoStopTriggered).toBe(true);

    // Extra polls while renderer finishes saving MUST NOT double-fire auto_stop_triggered.
    await vi.advanceTimersByTimeAsync(15_000);
    await h.controller.pollNow();
    expect(
      h.events.filter((e) => e.kind === "auto_stop_triggered"),
    ).toHaveLength(1);

    await h.host.stop("quit");
  });

  it("cleans up timers, powerMonitor listeners, and awaits probe teardown on dispose()", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    await h.host.start();
    h.controller.updateSettings({ enabled: true });

    expect(h.screenListeners.size).toBe(1);
    await Promise.all([h.controller.dispose(), h.controller.dispose()]);

    expect(h.screenListeners.size).toBe(0);
    expect(h.disposeProbeFn).toHaveBeenCalledOnce();
    const callsBefore = h.probeFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.probeFn).toHaveBeenCalledTimes(callsBefore);
  });

  it("revalidates local -> cloud mid-countdown and at completion without silently triggering under stale local consent", async () => {
    vi.useFakeTimers();
    let route: { destination: "local" | "cloud"; providerLabel: string } = {
      destination: "local",
      providerLabel: "Local ASR (SenseVoice)",
    };

    // Scenario A: local -> cloud mid-countdown (after 2 ticks) restarts full 5s cloud warning.
    const hMid = createHarness({
      resolveTranscriptionRoute: async () => route,
    });
    await hMid.host.start();
    await hMid.controller.reportMeetingNoteContext({
      meetingId: "note-mid-escalate",
      isRecording: false,
      isUnrecordedNote: true,
    });
    hMid.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
    hMid.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await hMid.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await hMid.controller.pollNow();

    const localCountdown = hMid.controller.getState().countdown;
    expect(localCountdown).not.toBeNull();
    expect(localCountdown!.transcription_destination).toBe("local");

    // Tick twice (5 -> 4 -> 3) while still local.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hMid.controller.getState().countdown_seconds).toBe(3);

    // Local sidecar drops -> switches to cloud before tick 3.
    route = {
      destination: "cloud",
      providerLabel: "Cloud Transcription (Soniox)",
    };
    await vi.advanceTimersByTimeAsync(1_000);

    // Must NOT have triggered capture; must have cancelled stale local countdown
    // and restarted a fresh full 5s cloud warning countdown with new countdownId.
    expect(
      hMid.events.filter((e) => e.kind === "auto_capture_triggered"),
    ).toHaveLength(0);
    const cloudCountdown = hMid.controller.getState().countdown;
    expect(cloudCountdown).not.toBeNull();
    expect(cloudCountdown!.countdownId).not.toBe(localCountdown!.countdownId);
    expect(cloudCountdown!.countdown_seconds).toBe(5);
    expect(cloudCountdown!.transcription_destination).toBe("cloud");

    // Advance 4s: still warning under cloud (1s left), still zero auto_capture_triggered.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(hMid.controller.getState().countdown_seconds).toBe(1);
    expect(
      hMid.events.filter((e) => e.kind === "auto_capture_triggered"),
    ).toHaveLength(0);

    // Advance final 1s: now completes cleanly with honest "cloud" destination.
    await vi.advanceTimersByTimeAsync(1_000);
    const triggersMid = hMid.events.filter(
      (
        e,
      ): e is Extract<
        MeetingCallDetectorEvent,
        { kind: "auto_capture_triggered" }
      > => e.kind === "auto_capture_triggered",
    );
    expect(triggersMid).toHaveLength(1);
    expect(triggersMid[0]!.transcription_destination).toBe("cloud");
    expect(triggersMid[0]!.countdownId).toBe(cloudCountdown!.countdownId);
    await hMid.host.stop("quit");

    // Scenario B: local -> cloud right at countdown completion (countdown_seconds === 1)
    // blocks silent local trigger and forces a fresh 5s cloud re-disclosure countdown.
    route = { destination: "local", providerLabel: "Local ASR (SenseVoice)" };
    const hEnd = createHarness({
      resolveTranscriptionRoute: async () => route,
    });
    await hEnd.host.start();
    await hEnd.controller.reportMeetingNoteContext({
      meetingId: "note-end-escalate",
      isRecording: false,
      isUnrecordedNote: true,
    });
    hEnd.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
    hEnd.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await hEnd.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await hEnd.controller.pollNow();

    const localAtEnd = hEnd.controller.getState().countdown!;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(hEnd.controller.getState().countdown_seconds).toBe(1);

    // Route degrades to cloud right before completion tick (1 -> 0).
    route = {
      destination: "cloud",
      providerLabel: "Cloud Transcription (Soniox)",
    };
    await vi.advanceTimersByTimeAsync(1_000);

    expect(
      hEnd.events.filter((e) => e.kind === "auto_capture_triggered"),
    ).toHaveLength(0);
    const replacement = hEnd.controller.getState().countdown;
    expect(replacement).not.toBeNull();
    expect(replacement!.countdownId).not.toBe(localAtEnd.countdownId);
    expect(replacement!.countdown_seconds).toBe(5);
    expect(replacement!.transcription_destination).toBe("cloud");
    await hEnd.host.stop("quit");
  });

  it("blocks startNow under stale local consent when route flips to cloud, and updates cloud -> local honestly", async () => {
    vi.useFakeTimers();

    // Scenario A: local -> cloud right before startNow().
    let routeA: { destination: "local" | "cloud"; providerLabel: string } = {
      destination: "local",
      providerLabel: "Local ASR (SenseVoice)",
    };
    const hA = createHarness({
      resolveTranscriptionRoute: async () => routeA,
    });
    await hA.host.start();
    await hA.controller.reportMeetingNoteContext({
      meetingId: "note-startnow-escalate",
      isRecording: false,
      isUnrecordedNote: true,
    });
    hA.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
    hA.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    await hA.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await hA.controller.pollNow();

    const staleLocalId = hA.controller.getState().countdown!.countdownId;
    expect(hA.controller.getState().transcription_destination).toBe("local");

    // Sidecar drops to cloud just before user clicks Start Now on the stale local banner.
    routeA = {
      destination: "cloud",
      providerLabel: "Cloud Transcription (Soniox)",
    };
    const rejected = await hA.controller.startNow(staleLocalId);
    expect(rejected.ok).toBe(false);
    expect(rejected.state.state).toBe("countdown");
    expect(rejected.state.countdown_seconds).toBe(5);
    expect(rejected.state.transcription_destination).toBe("cloud");
    expect(rejected.state.countdown!.countdownId).not.toBe(staleLocalId);
    expect(
      hA.events.filter((e) => e.kind === "auto_capture_triggered"),
    ).toHaveLength(0);

    // After seeing the new cloud countdown, explicit startNow(newCloudId) succeeds honestly.
    const confirmed = await hA.controller.startNow(
      rejected.state.countdown!.countdownId,
    );
    expect(confirmed.ok).toBe(true);
    const triggersA = hA.events.filter(
      (
        e,
      ): e is Extract<
        MeetingCallDetectorEvent,
        { kind: "auto_capture_triggered" }
      > => e.kind === "auto_capture_triggered",
    );
    expect(triggersA).toHaveLength(1);
    expect(triggersA[0]!.transcription_destination).toBe("cloud");
    expect(triggersA[0]!.reason).toBe("user_started_now");
    await hA.host.stop("quit");

    // Scenario B: cloud -> local mid-countdown updates live and triggers honestly as "local".
    let routeB: { destination: "local" | "cloud"; providerLabel: string } = {
      destination: "cloud",
      providerLabel: "Cloud Transcription (Soniox)",
    };
    const hB = createHarness({
      resolveTranscriptionRoute: async () => routeB,
    });
    await hB.host.start();
    await hB.controller.reportMeetingNoteContext({
      meetingId: "note-cloud-to-local",
      isRecording: false,
      isUnrecordedNote: true,
    });
    hB.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
    hB.setProbe({
      micActive: true,
      activeApps: [TEAMS],
      dndActive: false,
      rawClientCount: 1,
    });
    await hB.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await hB.controller.pollNow();

    const initialCloudId = hB.controller.getState().countdown!.countdownId;
    expect(hB.controller.getState().transcription_destination).toBe("cloud");

    // Local ASR becomes ready after 2 ticks -> updates in-place without restarting countdown.
    await vi.advanceTimersByTimeAsync(2_000);
    routeB = {
      destination: "local",
      providerLabel: "Local ASR (SenseVoice)",
    };
    await vi.advanceTimersByTimeAsync(1_000);

    expect(hB.controller.getState().countdown!.countdownId).toBe(
      initialCloudId,
    );
    expect(hB.controller.getState().countdown_seconds).toBe(2);
    expect(hB.controller.getState().transcription_destination).toBe("local");

    // Complete remaining 2 seconds -> triggers with honest "local" attribution.
    await vi.advanceTimersByTimeAsync(2_000);
    const triggersB = hB.events.filter(
      (
        e,
      ): e is Extract<
        MeetingCallDetectorEvent,
        { kind: "auto_capture_triggered" }
      > => e.kind === "auto_capture_triggered",
    );
    expect(triggersB).toHaveLength(1);
    expect(triggersB[0]!.transcription_destination).toBe("local");
    expect(triggersB[0]!.providerLabel).toBe("Local ASR (SenseVoice)");
    await hB.host.stop("quit");
  });
});
