import { EventEmitter } from "node:events";
import path from "node:path";
import type { ChildProcess } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
  type DetectedMeetingApp,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorPlatformCapability,
} from "../../shared/meeting-call-detector-api.js";
import { ConfigStore } from "../config.js";
import { DefaultGlobalDictationAsrClient } from "../global-dictation-lingerx/asr-client.js";
import type { Logger } from "../log.js";
import {
  EventBus,
  ModuleHost,
  type BusEvents,
  type ModuleContext,
} from "../modules.js";
import { tempDirectory } from "../test-support.js";
import {
  MeetingCallDetectorController,
  type MeetingCallScreenMonitor,
  type TranscriptionRouteResolver,
} from "./controller.js";
import {
  CallProbeAbortedError,
  createBoundedCommandRunner,
  createDefaultMeetingCallProbe,
  type MeetingCallPlatformProbe,
  type MeetingCallProbeResult,
  type ProbeSpawnFn,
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

  it("pauses polling and aborts in-flight probes on lock-screen/suspend, handles overlapping pause events, and blocks enabling while locked", async () => {
    vi.useFakeTimers();

    const probeSignals: AbortSignal[] = [];
    let releaseBlockedProbe: (() => void) | undefined;
    let blockNextProbe = false;

    const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
    const bus = new EventBus();
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const screenListeners = new Set<
      (event: "lock-screen" | "unlock-screen" | "suspend" | "resume") => void
    >();

    const probeFn = vi.fn(
      async (signal?: AbortSignal): Promise<MeetingCallProbeResult> => {
        if (signal) probeSignals.push(signal);
        if (blockNextProbe) {
          blockNextProbe = false;
          return await new Promise<MeetingCallProbeResult>(
            (resolve, reject) => {
              const onAbort = (): void => {
                reject(new CallProbeAbortedError());
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
              releaseBlockedProbe = () => {
                signal?.removeEventListener("abort", onAbort);
                resolve({
                  micActive: true,
                  activeApps: [ZOOM],
                  dndActive: false,
                  rawClientCount: 1,
                });
              };
            },
          );
        }
        return {
          micActive: false,
          activeApps: [],
          dndActive: false,
          rawClientCount: 0,
        };
      },
    );

    const controller = new MeetingCallDetectorController({
      probe: {
        platform: "linux",
        getCapability: async () => ({
          supported: true,
          platform: "linux",
          mode: "linux_pipewire_pulse_probe",
        }),
        probe: probeFn,
        dispose: async () => undefined,
      },
      screenMonitor: {
        subscribe: (listener) => {
          screenListeners.add(listener);
          return () => screenListeners.delete(listener);
        },
      },
      pollIntervalMs: 2_000,
      now: () => Date.now(),
    });
    const host = new ModuleHost([controller], { config, log, bus });
    const emitScreen = (
      event: "lock-screen" | "unlock-screen" | "suspend" | "resume",
    ): void => {
      for (const listener of screenListeners) listener(event);
    };

    await host.start();
    controller.updateSettings({ enabled: true, detectDelaySeconds: 15 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeFn.mock.calls.length).toBeGreaterThanOrEqual(2);

    // 1. In-flight probe is immediately aborted on lock-screen, and 60s locked produces 0 polls.
    blockNextProbe = true;
    const inFlightPoll = controller.pollNow();
    const activeSignal = probeSignals[probeSignals.length - 1]!;
    expect(activeSignal.aborted).toBe(false);

    emitScreen("lock-screen");
    expect(activeSignal.aborted).toBe(true);
    await inFlightPoll;
    expect(controller.getState().state).toBe("suppressed");
    expect(controller.getState().reason).toBe("screen_locked");
    expect(controller.getState().screenLocked).toBe(true);

    const pollsAtLock = probeFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeFn.mock.calls.length - pollsAtLock).toBe(0);

    // 2. Overlapping lock-screen + suspend + resume keeps polling paused until unlock-screen too.
    emitScreen("suspend");
    emitScreen("resume");
    expect(controller.getState().screenLocked).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeFn.mock.calls.length - pollsAtLock).toBe(0);

    // 3. Leaving pause (unlock-screen) plus redundant unlock/resume starts strictly 1 polling timer.
    emitScreen("unlock-screen");
    emitScreen("unlock-screen");
    emitScreen("resume");
    expect(controller.getState().screenLocked).toBe(false);
    expect(controller.getState().state).toBe("idle");

    const pollsAtUnlock = probeFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeFn.mock.calls.length - pollsAtUnlock).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeFn.mock.calls.length - pollsAtUnlock).toBe(2);

    // 4. Pure suspend -> 60s -> 0 polls -> resume restarts single polling timer.
    emitScreen("suspend");
    const pollsAtSuspend = probeFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeFn.mock.calls.length - pollsAtSuspend).toBe(0);
    emitScreen("resume");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeFn.mock.calls.length - pollsAtSuspend).toBe(1);

    // 5. Enabling detector while locked/suspended does NOT start polling until unlock/resume.
    controller.updateSettings({ enabled: false });
    emitScreen("lock-screen");
    controller.updateSettings({ enabled: true });
    expect(controller.getState().state).toBe("suppressed");
    expect(controller.getState().reason).toBe("screen_locked");

    const pollsWhileEnabledLocked = probeFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeFn.mock.calls.length - pollsWhileEnabledLocked).toBe(0);

    emitScreen("unlock-screen");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeFn.mock.calls.length - pollsWhileEnabledLocked).toBe(1);

    releaseBlockedProbe?.();
    await host.stop("quit");
  });

  it("resets continuous mic debounce window across a 20s lock so unlock waits the full detectDelaySeconds fresh", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      resolveTranscriptionRoute: async () => ({
        destination: "local",
        providerLabel: "Local ASR (SenseVoice)",
      }),
    });
    await h.host.start();
    await h.controller.reportMeetingNoteContext({
      meetingId: "meeting-lock-debounce",
      isRecording: false,
      isUnrecordedNote: true,
      transcriptionDestination: "local",
    });
    h.setProbe({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    });
    h.controller.updateSettings({ enabled: true, detectDelaySeconds: 15 });

    // Mic detected continuously for 10s before lock.
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.controller.getState().state).toBe("debouncing");

    // Lock screen for 20s (exceeding the 15s detectDelaySeconds) with continuous active mic.
    h.emitScreen("lock-screen");
    const callsAtLock = h.probeFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.probeFn.mock.calls.length - callsAtLock).toBe(0);

    // Unlock: first post-unlock poll MUST NOT enter countdown immediately!
    h.emitScreen("unlock-screen");
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");
    expect(h.controller.getState().countdown).toBeNull();
    expect(h.events.filter((e) => e.kind === "countdown_started")).toHaveLength(
      0,
    );

    // After 14s post-unlock, still debouncing (full fresh 15s required).
    await vi.advanceTimersByTimeAsync(14_000);
    expect(h.controller.getState().state).toBe("debouncing");
    expect(h.events.filter((e) => e.kind === "countdown_started")).toHaveLength(
      0,
    );

    // At 15s post-unlock, now enters the 5-second countdown cleanly.
    await vi.advanceTimersByTimeAsync(1_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("countdown");
    expect(h.controller.getState().countdown_seconds).toBe(5);

    // Lock screen during active 5s countdown -> cancels countdown, pauses polling,
    // and unlocking requires another full fresh 15s debounce window.
    h.emitScreen("lock-screen");
    expect(h.controller.getState().countdown).toBeNull();
    expect(h.controller.getState().state).toBe("suppressed");
    expect(h.controller.getState().reason).toBe("screen_locked");
    const callsAtSecondLock = h.probeFn.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.probeFn.mock.calls.length - callsAtSecondLock).toBe(0);

    h.emitScreen("unlock-screen");
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");
    await vi.advanceTimersByTimeAsync(14_000);
    expect(h.controller.getState().state).toBe("debouncing");
    await vi.advanceTimersByTimeAsync(1_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("countdown");

    await h.host.stop("quit");
  });

  it("aborts hanging DefaultGlobalDictationAsrClient voice-settings fetch immediately on all 5 state transitions plus startNow/tickCountdown controls", async () => {
    const createHangingAsrHarness = (options?: {
      readonly fastFirstResolve?: boolean;
    }) => {
      let fetchCalls = 0;
      const capturedSignals: AbortSignal[] = [];
      let resolveFetchStarted!: () => void;
      let fetchStartedPromise = new Promise<void>((res) => {
        resolveFetchStarted = res;
      });

      const resetFetchBarrier = (): void => {
        fetchStartedPromise = new Promise<void>((res) => {
          resolveFetchStarted = res;
        });
      };

      const hangingFetch: typeof fetch = (_input, init) => {
        fetchCalls += 1;
        const signal = init?.signal;
        if (options?.fastFirstResolve && fetchCalls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ speech_provider: "local" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (signal) capturedSignals.push(signal);
        resolveFetchStarted();
        return new Promise<Response>((_resolve, reject) => {
          const abortError = (): Error =>
            new DOMException("The operation was aborted.", "AbortError");
          if (signal?.aborted) {
            reject(abortError());
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              reject(abortError());
            },
            { once: true },
          );
        });
      };

      const asrClient = new DefaultGlobalDictationAsrClient({
        getServerUrl: () => "https://linger.example.test",
        getTenantId: () => "tenant-1",
        getSessionCookie: async () => "session=test",
        isAirgapEnabled: () => false,
        discoverLocalSidecar: () => null,
        fetchImpl: hangingFetch,
      });

      let nowMs = 1_000_000;
      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const screenListeners = new Set<
        (event: "lock-screen" | "unlock-screen" | "suspend" | "resume") => void
      >();
      let recordingActive = false;

      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          }),
          dispose: async () => undefined,
        },
        screenMonitor: {
          subscribe: (listener) => {
            screenListeners.add(listener);
            return () => screenListeners.delete(listener);
          },
        },
        recordingMonitor: {
          isMeetingRecordingActive: () => recordingActive,
        },
        resolveTranscriptionRoute: async (signal) => {
          const route = await asrClient.resolveRoute(signal);
          return {
            destination: route.transcriptionDestination,
            providerLabel: route.providerLabel,
          };
        },
        pollIntervalMs: 60_000,
        now: () => nowMs,
      });

      const events: MeetingCallDetectorEvent[] = [];
      controller.subscribeEvents((event) => events.push(event));
      const host = new ModuleHost([controller], { config, log, bus });

      return {
        controller,
        host,
        events,
        capturedSignals,
        advanceNow: (ms: number) => {
          nowMs += ms;
        },
        waitForHangingFetch: () => fetchStartedPromise,
        resetFetchBarrier,
        emitScreen: (
          event: "lock-screen" | "unlock-screen" | "suspend" | "resume",
        ) => {
          for (const listener of screenListeners) listener(event);
        },
        setRecordingActive: (active: boolean) => {
          recordingActive = active;
          bus.emit("meeting-recording.changed", active);
        },
      };
    };

    const transitions = [
      "dispose",
      "stop",
      "lock_screen",
      "suspend",
      "note_switched",
      "disabled",
      "already_recording_bus",
      "already_recording_context",
    ] as const;

    for (const transition of transitions) {
      const h = createHangingAsrHarness();
      await h.host.start();
      await h.controller.reportMeetingNoteContext({
        meetingId: "note-hang",
        isRecording: false,
        isUnrecordedNote: true,
      });
      h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

      // First poll establishes active call at t=0.
      await h.controller.pollNow();
      expect(h.controller.getState().state).toBe("debouncing");

      // Advance logical clock past detectDelaySeconds and trigger attribution lookup.
      h.advanceNow(5_000);
      const pollPromise = h.controller.pollNow();
      await h.waitForHangingFetch();

      const activeSignal = h.capturedSignals[h.capturedSignals.length - 1]!;
      expect(activeSignal.aborted).toBe(false);

      const t0 = performance.now();
      if (transition === "dispose") {
        await h.controller.dispose();
        const disposeMs = performance.now() - t0;
        // Previously stalled 4,999-5,000ms waiting on VOICE_SETTINGS_TIMEOUT_MS.
        expect(disposeMs).toBeLessThan(200);
      } else if (transition === "stop") {
        await h.controller.stop();
        expect(performance.now() - t0).toBeLessThan(200);
      } else if (transition === "lock_screen") {
        h.emitScreen("lock-screen");
      } else if (transition === "suspend") {
        h.emitScreen("suspend");
      } else if (transition === "note_switched") {
        await h.controller.reportMeetingNoteContext({
          meetingId: "note-other",
          isRecording: false,
          isUnrecordedNote: false,
        });
      } else if (transition === "disabled") {
        h.controller.updateSettings({ enabled: false });
      } else if (transition === "already_recording_bus") {
        h.setRecordingActive(true);
      } else if (transition === "already_recording_context") {
        await h.controller.reportMeetingNoteContext({
          meetingId: "note-hang",
          isRecording: true,
          isUnrecordedNote: false,
        });
      }

      expect(activeSignal.aborted).toBe(true);
      await pollPromise;
      expect(performance.now() - t0).toBeLessThan(200);
      expect(h.controller.getState().countdown).toBeNull();
      expect(
        h.events.filter((e) => e.kind === "countdown_started"),
      ).toHaveLength(0);

      await h.controller.dispose();
    }

    // Control 1: startNow hanging voice-settings fetch aborts immediately on dispose().
    {
      const h = createHangingAsrHarness({ fastFirstResolve: true });
      await h.host.start();
      await h.controller.reportMeetingNoteContext({
        meetingId: "note-startnow-abort",
        isRecording: false,
        isUnrecordedNote: true,
      });
      h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
      await h.controller.pollNow();
      h.advanceNow(5_000);
      await h.controller.pollNow();

      const countdownId = h.controller.getState().countdown!.countdownId;
      h.resetFetchBarrier();
      const startNowPromise = h.controller.startNow(countdownId);
      await h.waitForHangingFetch();
      const startNowSignal = h.capturedSignals[h.capturedSignals.length - 1]!;
      expect(startNowSignal.aborted).toBe(false);

      const t0 = performance.now();
      await h.controller.dispose();
      const result = await startNowPromise;
      expect(startNowSignal.aborted).toBe(true);
      expect(performance.now() - t0).toBeLessThan(200);
      expect(result.ok).toBe(false);
      expect(
        h.events.filter((e) => e.kind === "auto_capture_triggered"),
      ).toHaveLength(0);
    }

    // Control 2: tickCountdown hanging voice-settings fetch aborts immediately on note_switched.
    {
      vi.useFakeTimers();
      const h = createHangingAsrHarness({ fastFirstResolve: true });
      await h.host.start();
      await h.controller.reportMeetingNoteContext({
        meetingId: "note-tick-abort",
        isRecording: false,
        isUnrecordedNote: true,
      });
      h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
      await h.controller.pollNow();
      h.advanceNow(5_000);
      await h.controller.pollNow();
      expect(h.controller.getState().state).toBe("countdown");

      h.resetFetchBarrier();
      vi.advanceTimersByTime(1_000);
      await h.waitForHangingFetch();
      const tickSignal = h.capturedSignals[h.capturedSignals.length - 1]!;
      expect(tickSignal.aborted).toBe(false);

      await h.controller.reportMeetingNoteContext({
        meetingId: "note-switched-away",
        isRecording: false,
        isUnrecordedNote: false,
      });
      expect(tickSignal.aborted).toBe(true);
      expect(h.controller.getState().countdown).toBeNull();
      expect(
        h.events.filter((e) => e.kind === "auto_capture_triggered"),
      ).toHaveLength(0);
      await h.controller.dispose();
    }
  });

  it("enforces start() idempotency, zero-leak aborted start(), reversible stop()->start(), terminal dispose()->start(), and normal host teardown", async () => {
    const createTrackedSubscriptions = () => {
      const counts = {
        recording: 0,
        dictation: 0,
        screen: 0,
        busRecording: 0,
        busDictation: 0,
      };
      const total = (): number =>
        counts.recording +
        counts.dictation +
        counts.screen +
        counts.busRecording +
        counts.busDictation;

      const bus = new EventBus();
      const origOn = bus.on.bind(bus);
      bus.on = <K extends keyof BusEvents>(
        event: K,
        listener: (...args: BusEvents[K]) => void,
      ) => {
        const off = origOn(event, listener);
        if (event === "meeting-recording.changed") counts.busRecording += 1;
        if (event === "global-dictation.changed") counts.busDictation += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          if (event === "meeting-recording.changed") counts.busRecording -= 1;
          if (event === "global-dictation.changed") counts.busDictation -= 1;
          off();
        };
      };

      const screenMonitor: MeetingCallScreenMonitor = {
        subscribe: () => {
          counts.screen += 1;
          let removed = false;
          return () => {
            if (removed) return;
            removed = true;
            counts.screen -= 1;
          };
        },
      };
      const recordingMonitor = {
        isMeetingRecordingActive: () => false,
        subscribe: () => {
          counts.recording += 1;
          let removed = false;
          return () => {
            if (removed) return;
            removed = true;
            counts.recording -= 1;
          };
        },
      };
      const dictationMonitor = {
        isGlobalDictationActive: () => false,
        subscribe: () => {
          counts.dictation += 1;
          let removed = false;
          return () => {
            if (removed) return;
            removed = true;
            counts.dictation -= 1;
          };
        },
      };

      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

      const makeCtx = (signal?: AbortSignal): ModuleContext => ({
        config,
        log,
        bus,
        ...(signal ? { signal } : {}),
        get: () => {
          throw new Error("Unused in test");
        },
      });

      return {
        counts,
        total,
        bus,
        config,
        log,
        screenMonitor,
        recordingMonitor,
        dictationMonitor,
        makeCtx,
      };
    };

    // 1. start() called twice (concurrently AND sequentially) keeps subscription count at 5 (never 10).
    {
      const env = createTrackedSubscriptions();
      const getCapability = vi.fn(async () => ({
        supported: true,
        platform: "linux" as const,
        mode: "linux_pipewire_pulse_probe" as const,
      }));
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability,
          probe: async () => ({
            micActive: false,
            activeApps: [],
            dndActive: false,
            rawClientCount: 0,
          }),
          dispose: async () => undefined,
        },
        screenMonitor: env.screenMonitor,
        recordingMonitor: env.recordingMonitor,
        dictationMonitor: env.dictationMonitor,
      });

      const ctx = env.makeCtx();
      await Promise.all([controller.start(ctx), controller.start(ctx)]);
      expect(env.total()).toBe(5);
      expect(getCapability).toHaveBeenCalledTimes(1);

      await controller.start(ctx);
      expect(env.total()).toBe(5);
      expect(getCapability).toHaveBeenCalledTimes(1);

      await controller.dispose();
      expect(env.total()).toBe(0);
    }

    // 2. Aborted/cancelled start() WITHOUT calling dispose() leaves strictly 0 leaked subscriptions.
    {
      const env = createTrackedSubscriptions();
      let seenSignal: AbortSignal | undefined;
      let releaseCapability!: () => void;
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: (signal) => {
            seenSignal = signal;
            return new Promise<MeetingCallDetectorPlatformCapability>(
              (resolve, reject) => {
                const onAbort = (): void => reject(new CallProbeAbortedError());
                signal?.addEventListener("abort", onAbort, { once: true });
                releaseCapability = () => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve({
                    supported: true,
                    platform: "linux",
                    mode: "linux_pipewire_pulse_probe",
                  });
                };
              },
            );
          },
          probe: async () => ({
            micActive: false,
            activeApps: [],
            dndActive: false,
            rawClientCount: 0,
          }),
          dispose: async () => undefined,
        },
        screenMonitor: env.screenMonitor,
        recordingMonitor: env.recordingMonitor,
        dictationMonitor: env.dictationMonitor,
      });

      // Pre-aborted signal registers 0 subscriptions.
      const preAborted = new AbortController();
      preAborted.abort();
      await controller.start(env.makeCtx(preAborted.signal));
      expect(env.total()).toBe(0);

      // Mid-flight abort rolls back all 5 subscriptions with NO dispose() call.
      const midAbort = new AbortController();
      const startPromise = controller.start(env.makeCtx(midAbort.signal));
      expect(env.total()).toBe(5);

      midAbort.abort();
      expect(seenSignal?.aborted).toBe(true);
      expect(env.total()).toBe(0);
      await startPromise;
      expect(env.total()).toBe(0);

      // A subsequent fresh start() still works cleanly after an aborted start().
      const freshPromise = controller.start(env.makeCtx());
      releaseCapability();
      await freshPromise;
      expect(env.total()).toBe(5);
      await controller.dispose();
      expect(env.total()).toBe(0);
    }

    // 3. Reversible stop()->start() keeps real Linux probe+runner alive, while terminal dispose()->start() rejects cleanly.
    {
      const env = createTrackedSubscriptions();
      const spawnFakeLinux: ProbeSpawnFn = (file, args) => {
        const stdout = new EventEmitter();
        const stderr = new EventEmitter();
        const child = Object.assign(new EventEmitter(), {
          pid: 5151,
          stdout,
          stderr,
          exitCode: null as number | null,
          signalCode: null as NodeJS.Signals | null,
          kill: vi.fn(() => true),
        });
        queueMicrotask(() => {
          if (file === "pactl" && args[0] === "info") {
            stdout.emit("data", Buffer.from("Server Name: PulseAudio\n"));
            child.exitCode = 0;
            child.emit("close", 0);
            return;
          }
          if (file === "pactl" && args[0] === "list") {
            stdout.emit(
              "data",
              Buffer.from(
                'Source Output #1\nCorked: no\napplication.name = "Zoom"\n',
              ),
            );
            child.exitCode = 0;
            child.emit("close", 0);
            return;
          }
          child.exitCode = 1;
          child.emit("close", 1);
        });
        return child as unknown as ChildProcess;
      };

      const runner = createBoundedCommandRunner({
        platform: "linux",
        spawnImpl: spawnFakeLinux,
      });
      const probe = createDefaultMeetingCallProbe({
        platform: "linux",
        runner,
      });
      const controller = new MeetingCallDetectorController({
        probe,
        screenMonitor: env.screenMonitor,
        recordingMonitor: env.recordingMonitor,
        dictationMonitor: env.dictationMonitor,
      });

      const ctx = env.makeCtx();
      await controller.start(ctx);
      expect(env.total()).toBe(5);
      controller.updateSettings({ enabled: true, detectDelaySeconds: 15 });
      const beforeStop = await controller.pollNow();
      expect(beforeStop.state).toBe("debouncing");
      expect(beforeStop.detected_app?.id).toBe("zoom");

      // stop() tears down subscriptions reversibly without disposing the Linux probe/runner.
      await controller.stop();
      expect(env.total()).toBe(0);
      expect(controller.getState().state).toBe("disabled");

      // start() after stop() restarts cleanly with 5 subscriptions and a working Linux probe.
      await controller.start(ctx);
      expect(env.total()).toBe(5);
      expect(controller.getCapability().supported).toBe(true);
      const afterRestart = await controller.pollNow();
      expect(afterRestart.state).toBe("debouncing");
      expect(afterRestart.detected_app?.id).toBe("zoom");

      // dispose() is terminal: clears subscriptions, disposes runner/probe, and rejects future start().
      await controller.dispose();
      expect(env.total()).toBe(0);
      expect(controller.getState().reason).toBe("disposed");

      await expect(controller.start(ctx)).rejects.toThrow(/disposed/i);
      expect(env.total()).toBe(0);
      await expect(probe.getCapability()).rejects.toBeInstanceOf(
        CallProbeAbortedError,
      );
    }

    // 4. Normal host shutdown control: prepareQuit dispose() + ModuleHost.stop("quit") leaves 0 subscriptions.
    {
      const env = createTrackedSubscriptions();
      const disposeProbe = vi.fn(async () => undefined);
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: false,
            activeApps: [],
            dndActive: false,
            rawClientCount: 0,
          }),
          dispose: disposeProbe,
        },
        screenMonitor: env.screenMonitor,
        recordingMonitor: env.recordingMonitor,
        dictationMonitor: env.dictationMonitor,
      });
      const host = new ModuleHost([controller], {
        config: env.config,
        log: env.log,
        bus: env.bus,
      });

      await host.start();
      expect(env.total()).toBe(5);

      const disposePromise = controller.dispose();
      await host.stop("quit");
      await disposePromise;

      expect(env.total()).toBe(0);
      expect(disposeProbe).toHaveBeenCalledTimes(1);
    }
  });

  it("preserves lock-screen/suspend pause state and clears stale note context across stop() -> start()", async () => {
    vi.useFakeTimers();
    const h = createHarness({
      initialProbe: {
        micActive: true,
        activeApps: [ZOOM],
        dndActive: false,
        rawClientCount: 1,
      },
      resolveTranscriptionRoute: async () => ({
        destination: "local",
        providerLabel: "Local ASR (SenseVoice)",
      }),
    });

    await h.host.start();
    await h.controller.reportMeetingNoteContext({
      meetingId: "note-stale-before-stop",
      isRecording: false,
      isUnrecordedNote: true,
      transcriptionDestination: "local",
    });
    h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

    // Lock + suspend, then stop() -> start() WITHOUT unlock/resume.
    h.emitScreen("lock-screen");
    h.emitScreen("suspend");
    await h.controller.stop();

    const pollsBeforeRestart = h.probeFn.mock.calls.length;
    await h.controller.start(h.host.ctx);

    expect(h.controller.getState().screenLocked).toBe(true);
    expect(h.controller.getState().state).toBe("suppressed");
    expect(h.controller.getState().reason).toBe("screen_locked");
    expect(h.controller.getState().isUnrecordedNote).toBe(false);
    expect(h.controller.getState().meetingId).toBeNull();

    // Still locked/suspended: 0 polls, 0 countdowns, 0 auto_capture_triggered.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.probeFn.mock.calls.length - pollsBeforeRestart).toBe(0);
    expect(h.events.filter((e) => e.kind === "countdown_started")).toHaveLength(
      0,
    );
    expect(
      h.events.filter((e) => e.kind === "auto_capture_triggered"),
    ).toHaveLength(0);

    // Resume alone keeps screen locked -> still 0 polls.
    h.emitScreen("resume");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.probeFn.mock.calls.length - pollsBeforeRestart).toBe(0);

    // Unlock -> polling resumes, mic active past 5s, but stale note context was cleared!
    h.emitScreen("unlock-screen");
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.probeFn.mock.calls.length - pollsBeforeRestart).toBeGreaterThan(0);
    expect(h.events.filter((e) => e.kind === "countdown_started")).toHaveLength(
      0,
    );
    expect(
      h.events.filter((e) => e.kind === "auto_capture_triggered"),
    ).toHaveLength(0);

    // Fresh reportMeetingNoteContext after restart now triggers countdown cleanly.
    await h.controller.reportMeetingNoteContext({
      meetingId: "note-fresh-after-restart",
      isRecording: false,
      isUnrecordedNote: true,
      transcriptionDestination: "local",
    });
    expect(h.controller.getState().state).toBe("countdown");
    expect(h.controller.getState().meetingId).toBe("note-fresh-after-restart");

    await h.controller.dispose();
  });

  it("cancels pending auto-stop grace timer on lock-screen/suspend and requires fresh negative probe and full grace after unlock", async () => {
    vi.useFakeTimers();

    for (const pauseEvent of ["lock-screen", "suspend"] as const) {
      const resumeEvent =
        pauseEvent === "lock-screen" ? "unlock-screen" : "resume";
      const h = createHarness();
      await h.host.start();
      h.controller.updateSettings({
        enabled: true,
        detectDelaySeconds: 5,
        autoStopOnCallEnd: true,
        autoStopGraceSeconds: 10,
      });

      await h.controller.reportMeetingNoteContext({
        meetingId: `meeting-autostop-${pauseEvent}`,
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

      // Mic drops -> starts 10s auto-stop grace timer; advance 5s (5s remaining).
      h.setProbe({
        micActive: false,
        activeApps: [],
        dndActive: false,
        rawClientCount: 0,
      });
      await h.controller.pollNow();
      expect(h.controller.getState().state).toBe("auto_stop_pending");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBe(5);

      // Pause event MUST cancel pending auto-stop grace timer immediately!
      h.emitScreen(pauseEvent);
      expect(h.controller.getState().state).toBe("suppressed");
      expect(h.controller.getState().reason).toBe("screen_locked");
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBeNull();
      expect(h.events.some((e) => e.kind === "auto_stop_cancelled")).toBe(true);

      // Advance 20s while paused -> 0 polls and 0 false auto_stop_triggered!
      const pollsAtPause = h.probeFn.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.probeFn.mock.calls.length - pollsAtPause).toBe(0);
      expect(
        h.events.filter((e) => e.kind === "auto_stop_triggered"),
      ).toHaveLength(0);

      // Unlock/resume: before any post-unlock negative probe, auto-stop has NOT restarted.
      h.emitScreen(resumeEvent);
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBeNull();
      expect(
        h.events.filter((e) => e.kind === "auto_stop_triggered"),
      ).toHaveLength(0);

      // Fresh negative mic probe after unlock restarts a FULL fresh 10s grace window.
      await h.controller.pollNow();
      expect(h.controller.getState().state).toBe("auto_stop_pending");
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBe(10);

      await vi.advanceTimersByTimeAsync(9_000);
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBe(1);
      expect(
        h.events.filter((e) => e.kind === "auto_stop_triggered"),
      ).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(
        h.events.filter((e) => e.kind === "auto_stop_triggered"),
      ).toHaveLength(1);

      await h.controller.dispose();
    }
  });

  it("bounds dispose() on hanging pre-fetch getSessionCookie() and drains note-triggered, startNow, and tickCountdown abort cleanups", async () => {
    // 1. Real DefaultGlobalDictationAsrClient with a permanently hanging getSessionCookie() before fetch().
    {
      let cookieRequested!: () => void;
      const cookieStarted = new Promise<void>((r) => {
        cookieRequested = r;
      });
      const asrClient = new DefaultGlobalDictationAsrClient({
        getServerUrl: () => "https://linger.example.test",
        getTenantId: () => "tenant-cookie-hang",
        getSessionCookie: () => {
          cookieRequested();
          return new Promise<string | undefined>(() => {
            // Intentionally never settles.
          });
        },
        isAirgapEnabled: () => false,
        discoverLocalSidecar: () => null,
      });

      let nowMs = 1_000_000;
      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          }),
          dispose: async () => undefined,
        },
        resolveTranscriptionRoute: async (signal) => {
          const route = await asrClient.resolveRoute(signal);
          return {
            destination: route.transcriptionDestination,
            providerLabel: route.providerLabel,
          };
        },
        pollIntervalMs: 60_000,
        now: () => nowMs,
      });
      const host = new ModuleHost([controller], { config, log, bus });
      await host.start();
      await controller.reportMeetingNoteContext({
        meetingId: "note-cookie-hang",
        isRecording: false,
        isUnrecordedNote: true,
      });
      controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
      await controller.pollNow();
      nowMs += 5_000;
      const pollPromise = controller.pollNow();
      await cookieStarted;

      const t0 = performance.now();
      await controller.dispose();
      const disposeMs = performance.now() - t0;
      await pollPromise;

      expect(disposeMs).toBeLessThan(200);
      expect(controller.getState().countdown).toBeNull();
    }

    // 2. Cooperative async abort cleanup drains before dispose() returns across
    // note-triggered lookup, startNow(), and tickCountdown().
    for (const source of [
      "note_context",
      "start_now",
      "tick_countdown",
    ] as const) {
      let lookupCount = 0;
      let cleanupSettled = false;
      let lookupStarted!: () => void;
      let startedPromise = new Promise<void>((r) => {
        lookupStarted = r;
      });
      const resetBarrier = (): void => {
        startedPromise = new Promise<void>((r) => {
          lookupStarted = r;
        });
      };

      let nowMs = 2_000_000;
      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          }),
          dispose: async () => undefined,
        },
        resolveTranscriptionRoute: (signal) => {
          lookupCount += 1;
          if (source !== "note_context" && lookupCount === 1) {
            return Promise.resolve({
              destination: "local" as const,
              providerLabel: "Local ASR",
            });
          }
          lookupStarted();
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => {
                  cleanupSettled = true;
                  reject(new DOMException("Aborted", "AbortError"));
                }, 15);
              },
              { once: true },
            );
          });
        },
        pollIntervalMs: 60_000,
        now: () => nowMs,
      });
      const host = new ModuleHost([controller], { config, log, bus });
      await host.start();
      controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

      if (source === "note_context") {
        // Call passes detectDelaySeconds while no unrecorded note is open, so poll settles first.
        await controller.pollNow();
        nowMs += 5_000;
        await controller.pollNow();
        // Now note context alone triggers the attribution lookup (no poll in flight!).
        const notePromise = controller.reportMeetingNoteContext({
          meetingId: "note-direct-drain",
          isRecording: false,
          isUnrecordedNote: true,
        });
        await startedPromise;
        expect(cleanupSettled).toBe(false);
        await controller.dispose();
        expect(cleanupSettled).toBe(true);
        await notePromise;
      } else if (source === "start_now") {
        await controller.reportMeetingNoteContext({
          meetingId: "note-startnow-drain",
          isRecording: false,
          isUnrecordedNote: true,
        });
        await controller.pollNow();
        nowMs += 5_000;
        await controller.pollNow();
        const cdId = controller.getState().countdown!.countdownId;
        resetBarrier();
        const startNowPromise = controller.startNow(cdId);
        await startedPromise;
        expect(cleanupSettled).toBe(false);
        await controller.dispose();
        expect(cleanupSettled).toBe(true);
        expect((await startNowPromise).ok).toBe(false);
      } else {
        await controller.reportMeetingNoteContext({
          meetingId: "note-tick-drain",
          isRecording: false,
          isUnrecordedNote: true,
        });
        await controller.pollNow();
        nowMs += 5_000;
        await controller.pollNow();
        resetBarrier();
        // Wait for the real 1_000ms countdown tick to enter attribution lookup.
        await startedPromise;
        expect(cleanupSettled).toBe(false);
        await controller.dispose();
        expect(cleanupSettled).toBe(true);
      }
    }
  });

  it("prevents synchronous abort listener re-entering reportMeetingNoteContext from orphaning live attribution signals", async () => {
    for (const termination of ["lock-screen", "dispose"] as const) {
      const capturedSignals: AbortSignal[] = [];
      let reentered = false;
      let nowMs = 3_000_000;
      const screenListeners = new Set<
        (event: "lock-screen" | "unlock-screen" | "suspend" | "resume") => void
      >();

      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          }),
          dispose: async () => undefined,
        },
        screenMonitor: {
          subscribe: (listener) => {
            screenListeners.add(listener);
            return () => screenListeners.delete(listener);
          },
        },
        resolveTranscriptionRoute: (signal) => {
          if (signal) {
            capturedSignals.push(signal);
            if (!reentered) {
              signal.addEventListener(
                "abort",
                () => {
                  if (reentered) return;
                  reentered = true;
                  void controller.reportMeetingNoteContext({
                    meetingId: "note-reentrant",
                    isRecording: false,
                    isUnrecordedNote: true,
                  });
                },
                { once: true },
              );
            }
          }
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        },
        pollIntervalMs: 60_000,
        now: () => nowMs,
      });
      const host = new ModuleHost([controller], { config, log, bus });
      await host.start();
      await controller.reportMeetingNoteContext({
        meetingId: "note-initial",
        isRecording: false,
        isUnrecordedNote: true,
      });
      controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
      await controller.pollNow();
      nowMs += 5_000;

      // Start lookup #1 (note-initial).
      const poll1 = controller.pollNow();
      await vi.waitFor(() => expect(capturedSignals).toHaveLength(1));

      // Trigger outer #evaluateCurrentCallState() which aborts lookup #1 ->
      // synchronous abort listener re-enters reportMeetingNoteContext(note-reentrant) -> lookup #2!
      controller.updateSettings({ respectDoNotDisturb: false });
      await vi.waitFor(() =>
        expect(capturedSignals.length).toBeGreaterThanOrEqual(2),
      );
      expect(capturedSignals[0]!.aborted).toBe(true);
      const innerSignal = capturedSignals[capturedSignals.length - 1]!;
      expect(innerSignal.aborted).toBe(false);

      if (termination === "lock-screen") {
        for (const listener of screenListeners) listener("lock-screen");
      } else {
        await controller.dispose();
      }

      // Every single attribution signal (including the re-entrant inner one) MUST be aborted!
      expect(capturedSignals.every((s) => s.aborted)).toBe(true);
      await poll1;
      await controller.dispose();
    }
  });

  it("rolls back all 5 subscriptions and skips polling when ctx.signal aborts synchronously inside initial state callback", async () => {
    vi.useFakeTimers();
    let activeSubscriptions = 0;
    const bus = new EventBus();
    const origOn = bus.on.bind(bus);
    bus.on = <K extends keyof BusEvents>(
      event: K,
      listener: (...args: BusEvents[K]) => void,
    ) => {
      const off = origOn(event, listener);
      if (
        event === "meeting-recording.changed" ||
        event === "global-dictation.changed"
      ) {
        activeSubscriptions += 1;
      }
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        if (
          event === "meeting-recording.changed" ||
          event === "global-dictation.changed"
        ) {
          activeSubscriptions -= 1;
        }
        off();
      };
    };

    const trackMonitor = () => {
      activeSubscriptions += 1;
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        activeSubscriptions -= 1;
      };
    };

    const config = new ConfigStore(path.join(tempDirectory(), "config.json"), {
      meetingCallDetector: {
        enabled: true,
        detectDelaySeconds: 15,
        excludedApps: [],
        autoStopOnCallEnd: false,
        autoStopGraceSeconds: 10,
        respectDoNotDisturb: true,
      },
    });
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const probeFn = vi.fn(async () => ({
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    }));

    const controller = new MeetingCallDetectorController({
      probe: {
        platform: "linux",
        getCapability: async () => ({
          supported: true,
          platform: "linux",
          mode: "linux_pipewire_pulse_probe",
        }),
        probe: probeFn,
        dispose: async () => undefined,
      },
      screenMonitor: { subscribe: trackMonitor },
      recordingMonitor: {
        isMeetingRecordingActive: () => false,
        subscribe: trackMonitor,
      },
      dictationMonitor: {
        isGlobalDictationActive: () => false,
        subscribe: trackMonitor,
      },
      pollIntervalMs: 2_000,
    });

    const ac = new AbortController();
    let abortedInCallback = false;
    controller.subscribeState(() => {
      if (!abortedInCallback) {
        abortedInCallback = true;
        ac.abort();
      }
    });

    await controller.start({
      config,
      log,
      bus,
      signal: ac.signal,
      get: () => {
        throw new Error("Unused");
      },
    });

    expect(abortedInCallback).toBe(true);
    expect(activeSubscriptions).toBe(0);
    expect(controller.getState().state).toBe("disabled");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeFn).not.toHaveBeenCalled();
  });

  it("queues a subsequent start() behind an in-flight stop() instead of coalescing onto a cancelled start()", async () => {
    let activeSubscriptions = 0;
    const bus = new EventBus();
    const origOn = bus.on.bind(bus);
    bus.on = <K extends keyof BusEvents>(
      event: K,
      listener: (...args: BusEvents[K]) => void,
    ) => {
      const off = origOn(event, listener);
      if (
        event === "meeting-recording.changed" ||
        event === "global-dictation.changed"
      ) {
        activeSubscriptions += 1;
      }
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        if (
          event === "meeting-recording.changed" ||
          event === "global-dictation.changed"
        ) {
          activeSubscriptions -= 1;
        }
        off();
      };
    };
    const trackMonitor = () => {
      activeSubscriptions += 1;
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        activeSubscriptions -= 1;
      };
    };

    let capCall = 0;
    const probeFn = vi.fn(async () => ({
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    }));
    const controller = new MeetingCallDetectorController({
      probe: {
        platform: "linux",
        getCapability: (signal) => {
          capCall += 1;
          if (capCall === 1) {
            return new Promise((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(new CallProbeAbortedError()),
                { once: true },
              );
            });
          }
          return Promise.resolve({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          });
        },
        probe: probeFn,
        dispose: async () => undefined,
      },
      screenMonitor: { subscribe: trackMonitor },
      recordingMonitor: {
        isMeetingRecordingActive: () => false,
        subscribe: trackMonitor,
      },
      dictationMonitor: {
        isGlobalDictationActive: () => false,
        subscribe: trackMonitor,
      },
      pollIntervalMs: 60_000,
    });

    const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ctx: ModuleContext = {
      config,
      log,
      bus,
      get: () => {
        throw new Error("Unused");
      },
    };

    // Start -> stop mid-capability -> immediate start synchronously.
    const p1 = controller.start(ctx);
    const pStop = controller.stop();
    const p2 = controller.start(ctx);
    expect(p2).not.toBe(p1);

    await Promise.all([p1, pStop, p2]);
    expect(capCall).toBe(2);
    expect(activeSubscriptions).toBe(5);
    expect(controller.getCapability().supported).toBe(true);

    controller.updateSettings({ enabled: true, detectDelaySeconds: 15 });
    const snapshot = await controller.pollNow();
    expect(snapshot.state).toBe("debouncing");
    expect(snapshot.detected_app?.id).toBe("zoom");

    await controller.dispose();
    expect(activeSubscriptions).toBe(0);
  });

  it("aborts in-flight attribution and returns to debouncing when detectDelaySeconds increases during lookup", async () => {
    vi.useFakeTimers();
    const capturedSignals: AbortSignal[] = [];
    let allowResolve = false;

    const h = createHarness({
      initialProbe: {
        micActive: true,
        activeApps: [ZOOM],
        dndActive: false,
        rawClientCount: 1,
      },
      resolveTranscriptionRoute: (signal) => {
        if (signal) capturedSignals.push(signal);
        if (allowResolve) {
          return Promise.resolve({
            destination: "local" as const,
            providerLabel: "Local ASR",
          });
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });

    await h.host.start();
    await h.controller.reportMeetingNoteContext({
      meetingId: "note-delay-increase",
      isRecording: false,
      isUnrecordedNote: true,
    });
    h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");

    // Advance 5s and enter attribution lookup.
    await vi.advanceTimersByTimeAsync(5_000);
    const pollAt5s = h.controller.pollNow();
    await Promise.resolve();
    await Promise.resolve();
    expect(capturedSignals).toHaveLength(1);
    expect(capturedSignals[0]!.aborted).toBe(false);

    // Increase detectDelaySeconds 5 -> 60s while attribution lookup is in flight.
    h.controller.updateSettings({ detectDelaySeconds: 60 });
    expect(capturedSignals[0]!.aborted).toBe(true);

    await pollAt5s;
    expect(h.controller.getState().state).toBe("debouncing");
    expect(h.controller.getState().countdown).toBeNull();
    expect(h.events.filter((e) => e.kind === "countdown_started")).toHaveLength(
      0,
    );

    // At 59s total (54s more): still debouncing even with fast attribution enabled.
    allowResolve = true;
    await vi.advanceTimersByTimeAsync(54_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("debouncing");
    expect(h.controller.getState().countdown).toBeNull();

    // At 60s total (1s more): now enters countdown cleanly.
    await vi.advanceTimersByTimeAsync(1_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("countdown");
    expect(h.controller.getState().countdown_seconds).toBe(5);

    await h.controller.dispose();
  });

  it("never deadlocks on stop()->start()->await stop()->stop()/dispose() and leaks 0 subs on synchronous stop();start();start();stop()", async () => {
    const createTrackedController = (options?: {
      readonly pollIntervalMs?: number;
      readonly capabilityDelayMs?: number;
    }) => {
      let activeSubscriptions = 0;
      const bus = new EventBus();
      const origOn = bus.on.bind(bus);
      bus.on = <K extends keyof BusEvents>(
        event: K,
        listener: (...args: BusEvents[K]) => void,
      ) => {
        const off = origOn(event, listener);
        if (
          event === "meeting-recording.changed" ||
          event === "global-dictation.changed"
        ) {
          activeSubscriptions += 1;
        }
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          if (
            event === "meeting-recording.changed" ||
            event === "global-dictation.changed"
          ) {
            activeSubscriptions -= 1;
          }
          off();
        };
      };
      const trackMonitor = () => {
        activeSubscriptions += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          activeSubscriptions -= 1;
        };
      };

      const probeFn = vi.fn(async () => ({
        micActive: false,
        activeApps: [],
        dndActive: false,
        rawClientCount: 0,
      }));
      const disposeProbeFn = vi.fn(async () => undefined);
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: (signal) =>
            new Promise((resolve, reject) => {
              const onAbort = (): void => {
                clearTimeout(timer);
                reject(new CallProbeAbortedError());
              };
              if (signal?.aborted) {
                reject(new CallProbeAbortedError());
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
              const timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve({
                  supported: true,
                  platform: "linux",
                  mode: "linux_pipewire_pulse_probe",
                });
              }, options?.capabilityDelayMs ?? 10);
            }),
          probe: probeFn,
          dispose: disposeProbeFn,
        },
        screenMonitor: { subscribe: trackMonitor },
        recordingMonitor: {
          isMeetingRecordingActive: () => false,
          subscribe: trackMonitor,
        },
        dictationMonitor: {
          isGlobalDictationActive: () => false,
          subscribe: trackMonitor,
        },
        pollIntervalMs: options?.pollIntervalMs ?? 100,
      });

      const config = new ConfigStore(
        path.join(tempDirectory(), "config.json"),
        {
          meetingCallDetector: {
            enabled: true,
            detectDelaySeconds: 15,
            excludedApps: [],
            autoStopOnCallEnd: false,
            autoStopGraceSeconds: 10,
            respectDoNotDisturb: true,
          },
        },
      );
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctx: ModuleContext = {
        config,
        log,
        bus,
        get: () => {
          throw new Error("Unused");
        },
      };

      return {
        controller,
        ctx,
        probeFn,
        disposeProbeFn,
        getActiveSubscriptions: () => activeSubscriptions,
      };
    };

    // 1. P2-1: 10/10 runs of `const s = stop(); const r = start(); await s; await stop()` and `dispose()` settle fast with 0 deadlocks.
    for (let i = 0; i < 10; i += 1) {
      const env = createTrackedController({ capabilityDelayMs: 5 });
      await env.controller.start(env.ctx);
      expect(env.getActiveSubscriptions()).toBe(5);

      const t0 = performance.now();
      const s = env.controller.stop();
      const r = env.controller.start(env.ctx);
      await s;
      if (i % 2 === 0) {
        await env.controller.stop();
      } else {
        await env.controller.dispose();
      }
      await r;
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(200);
      expect(env.getActiveSubscriptions()).toBe(0);
      const callsAfter = env.probeFn.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(env.probeFn.mock.calls.length).toBe(callsAfter);

      await env.controller.dispose();
      expect(env.disposeProbeFn).toHaveBeenCalledTimes(1);
    }

    // 2. P2-2: Synchronous `stop(); start(); start(); stop()` ends with strictly 0 subscriptions and 0 polls over 500ms.
    {
      vi.useFakeTimers();
      const env = createTrackedController({
        capabilityDelayMs: 0,
        pollIntervalMs: 100,
      });
      const initStart = env.controller.start(env.ctx);
      await vi.advanceTimersByTimeAsync(1);
      await initStart;
      expect(env.getActiveSubscriptions()).toBe(5);

      const p1 = env.controller.stop();
      const p2 = env.controller.start(env.ctx);
      const p3 = env.controller.start(env.ctx);
      const p4 = env.controller.stop();
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([p1, p2, p3, p4]);

      expect(env.getActiveSubscriptions()).toBe(0);
      const callsAfterStop = env.probeFn.mock.calls.length;
      await vi.advanceTimersByTimeAsync(600);
      expect(env.probeFn.mock.calls.length - callsAfterStop).toBe(0);

      await env.controller.dispose();
    }
  });

  it("never fires auto_stop_triggered after resume while micActive is true under an unrecognized or excluded app", async () => {
    vi.useFakeTimers();

    for (const postResumeProbe of [
      {
        label: "unrecognized app with micActive=true",
        probe: {
          micActive: true,
          activeApps: [] as readonly DetectedMeetingApp[],
          dndActive: false,
          rawClientCount: 1,
        },
      },
      {
        label: "excluded app with micActive=true",
        probe: {
          micActive: true,
          activeApps: [DISCORD] as readonly DetectedMeetingApp[],
          dndActive: false,
          rawClientCount: 1,
        },
      },
    ]) {
      const h = createHarness();
      await h.host.start();
      h.controller.updateSettings({
        enabled: true,
        detectDelaySeconds: 5,
        excludedApps: ["Discord"],
        autoStopOnCallEnd: true,
        autoStopGraceSeconds: 5,
      });

      await h.controller.reportMeetingNoteContext({
        meetingId: `meeting-resume-${postResumeProbe.label}`,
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

      // Lock/suspend, then unlock/resume into a probe where micActive is STILL true
      // (held by an unrecognized or excluded app, NOT a released microphone).
      h.emitScreen("lock-screen");
      h.setProbe(postResumeProbe.probe);
      h.emitScreen("unlock-screen");

      await h.controller.pollNow();
      expect(h.controller.getState().state).toBe("recording_monitored");
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBeNull();

      // Advance well past the 5s grace period while micActive stays true -> 0 auto_stop_triggered!
      await vi.advanceTimersByTimeAsync(15_000);
      expect(
        h.events.filter(
          (e) =>
            e.kind === "auto_stop_pending" || e.kind === "auto_stop_triggered",
        ),
      ).toHaveLength(0);

      // Only a genuine microphone release (`micActive: false`) + full 5s grace fires auto_stop_triggered.
      h.setProbe({
        micActive: false,
        activeApps: [],
        dndActive: false,
        rawClientCount: 0,
      });
      await h.controller.pollNow();
      expect(h.controller.getState().state).toBe("auto_stop_pending");
      expect(h.controller.getState().autoStopGraceRemainingSeconds).toBe(5);

      await vi.advanceTimersByTimeAsync(4_000);
      expect(
        h.events.filter((e) => e.kind === "auto_stop_triggered"),
      ).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(
        h.events.filter((e) => e.kind === "auto_stop_triggered"),
      ).toHaveLength(1);

      await h.controller.dispose();
    }
  });

  it("evicts timed-out hung attribution tasks after bounded drain and drains cleanup even if resolver calls dispose() synchronously", async () => {
    // 1. P3-1: Timed-out permanently hung pre-fetch attribution is evicted after first stop() drain,
    // so a subsequent stop()/dispose() settles immediately (< 5ms) without another 50ms wait.
    {
      let cookieStarted!: () => void;
      const cookieReady = new Promise<void>((r) => {
        cookieStarted = r;
      });
      const asrClient = new DefaultGlobalDictationAsrClient({
        getServerUrl: () => "https://linger.example.test",
        getTenantId: () => "tenant-evict",
        getSessionCookie: () => {
          cookieStarted();
          return new Promise<string | undefined>(() => {
            // Permanently hung pre-fetch promise.
          });
        },
        isAirgapEnabled: () => false,
        discoverLocalSidecar: () => null,
      });

      let nowMs = 1_000_000;
      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          }),
          dispose: async () => undefined,
        },
        resolveTranscriptionRoute: async (signal) => {
          const route = await asrClient.resolveRoute(signal);
          return {
            destination: route.transcriptionDestination,
            providerLabel: route.providerLabel,
          };
        },
        pollIntervalMs: 60_000,
        now: () => nowMs,
      });
      const host = new ModuleHost([controller], { config, log, bus });
      await host.start();
      await controller.reportMeetingNoteContext({
        meetingId: "note-evict",
        isRecording: false,
        isUnrecordedNote: true,
      });
      controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
      await controller.pollNow();
      nowMs += 5_000;
      const pollPromise = controller.pollNow();
      await cookieReady;

      // First stop() pays the bounded ~50ms drain and evicts the permanently hung entry.
      await controller.stop();
      await pollPromise;

      // Second stop() and dispose() MUST settle immediately (< 20ms, typically < 1ms).
      const tSecondStop = performance.now();
      await controller.stop();
      expect(performance.now() - tSecondStop).toBeLessThan(20);

      const tDispose = performance.now();
      await controller.dispose();
      expect(performance.now() - tDispose).toBeLessThan(20);
    }

    // 2. P3-2: Attribution task is registered BEFORE invoking resolver(signal), so even if
    // resolver(signal) calls dispose() synchronously before returning its Promise, dispose()
    // still drains its 15ms cooperative abort cleanup before resolving.
    {
      let cleanupSettled = false;
      let syncDisposePromise: Promise<void> | undefined;
      let nowMs = 2_000_000;
      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          }),
          dispose: async () => undefined,
        },
        resolveTranscriptionRoute: (signal) => {
          const pending = new Promise<{
            readonly destination: "local";
            readonly providerLabel: string;
          }>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                setTimeout(() => {
                  cleanupSettled = true;
                  reject(new DOMException("Aborted", "AbortError"));
                }, 15);
              },
              { once: true },
            );
          });
          // Trigger dispose() synchronously BEFORE returning the promise from resolver!
          syncDisposePromise = controller.dispose();
          return pending;
        },
        pollIntervalMs: 60_000,
        now: () => nowMs,
      });
      const host = new ModuleHost([controller], { config, log, bus });
      await host.start();
      controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
      await controller.pollNow();
      nowMs += 5_000;
      await controller.pollNow();

      const notePromise = controller.reportMeetingNoteContext({
        meetingId: "note-sync-dispose",
        isRecording: false,
        isUnrecordedNote: true,
      });
      expect(syncDisposePromise).toBeDefined();
      expect(cleanupSettled).toBe(false);
      await syncDisposePromise;
      expect(cleanupSettled).toBe(true);
      await notePromise;
    }
  });

  it("leaves zero live attribution signals when a call-ended abort listener synchronously re-enters reportMeetingNoteContext", async () => {
    const capturedSignals: AbortSignal[] = [];
    let reentered = false;
    let nowMs = 4_000_000;
    let currentProbe: MeetingCallProbeResult = {
      micActive: true,
      activeApps: [ZOOM],
      dndActive: false,
      rawClientCount: 1,
    };

    const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
    const bus = new EventBus();
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const controller = new MeetingCallDetectorController({
      probe: {
        platform: "linux",
        getCapability: async () => ({
          supported: true,
          platform: "linux",
          mode: "linux_pipewire_pulse_probe",
        }),
        probe: async () => currentProbe,
        dispose: async () => undefined,
      },
      resolveTranscriptionRoute: (signal) => {
        if (signal) {
          capturedSignals.push(signal);
          if (!reentered) {
            signal.addEventListener(
              "abort",
              () => {
                if (reentered) return;
                reentered = true;
                void controller.reportMeetingNoteContext({
                  meetingId: "note-reentered-on-call-end",
                  isRecording: false,
                  isUnrecordedNote: true,
                });
              },
              { once: true },
            );
          }
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
      pollIntervalMs: 60_000,
      now: () => nowMs,
    });
    const host = new ModuleHost([controller], { config, log, bus });
    await host.start();
    controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

    await controller.pollNow();
    nowMs += 5_000;
    await controller.pollNow();

    // Start note-triggered attribution lookup while call is active (no poll in flight).
    const noteLookup = controller.reportMeetingNoteContext({
      meetingId: "note-before-call-end",
      isRecording: false,
      isUnrecordedNote: true,
    });
    await vi.waitFor(() => expect(capturedSignals).toHaveLength(1));
    expect(capturedSignals[0]!.aborted).toBe(false);

    // Call ends -> poll detects mic release -> aborts lookup #1 -> abort listener
    // synchronously calls reportMeetingNoteContext(note-reentered-on-call-end).
    // Because #activeCall is already cleared before abort, zero new lookup starts!
    currentProbe = {
      micActive: false,
      activeApps: [],
      dndActive: false,
      rawClientCount: 0,
    };
    await controller.pollNow();
    await noteLookup;

    expect(reentered).toBe(true);
    expect(capturedSignals).toHaveLength(1);
    expect(capturedSignals.every((s) => s.aborted)).toBe(true);
    expect(controller.getState().state).toBe("idle");
    expect(controller.getState().countdown).toBeNull();

    await controller.dispose();
  });

  it("cancels countdown and aborts tickCountdown attribution when detectDelaySeconds increases from 5s to 60s mid-tick", async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const tickSignals: AbortSignal[] = [];

    const h = createHarness({
      initialProbe: {
        micActive: true,
        activeApps: [ZOOM],
        dndActive: false,
        rawClientCount: 1,
      },
      resolveTranscriptionRoute: (signal) => {
        callCount += 1;
        // First lookup starts the 5s countdown immediately.
        if (callCount === 1) {
          return Promise.resolve({
            destination: "local" as const,
            providerLabel: "Local ASR",
          });
        }
        // Tick revalidation hangs so we can raise detectDelaySeconds mid-tick.
        if (signal) tickSignals.push(signal);
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });

    await h.host.start();
    await h.controller.reportMeetingNoteContext({
      meetingId: "note-tick-delay-increase",
      isRecording: false,
      isUnrecordedNote: true,
    });
    h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

    await h.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await h.controller.pollNow();
    expect(h.controller.getState().state).toBe("countdown");
    expect(h.controller.getState().countdown_seconds).toBe(5);

    // Advance 1s to enter #tickCountdown()'s attribution lookup.
    vi.advanceTimersByTime(1_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(tickSignals).toHaveLength(1);
    expect(tickSignals[0]!.aborted).toBe(false);

    // Raise detectDelaySeconds 5 -> 60s mid-tick!
    h.controller.updateSettings({ detectDelaySeconds: 60 });
    expect(tickSignals[0]!.aborted).toBe(true);
    expect(h.controller.getState().countdown).toBeNull();
    expect(h.controller.getState().state).toBe("debouncing");

    // Advance past original 10s completion time (to 20s): MUST NEVER fire auto_capture_triggered!
    await vi.advanceTimersByTimeAsync(14_000);
    expect(
      h.events.filter((e) => e.kind === "auto_capture_triggered"),
    ).toHaveLength(0);
    expect(h.controller.getState().state).toBe("debouncing");

    await h.controller.dispose();
  });

  it("invokes probe.dispose() immediately once and settles in <50ms when getCapability() blocks on probe.dispose()", async () => {
    for (let i = 0; i < 10; i += 1) {
      let activeSubscriptions = 0;
      const trackMonitor = () => {
        activeSubscriptions += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          activeSubscriptions -= 1;
        };
      };

      let unblockCapability!: () => void;
      let probeDisposeCalls = 0;
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          // Intentionally ignores AbortSignal and blocks until probe.dispose() is called.
          getCapability: () =>
            new Promise((_resolve, reject) => {
              unblockCapability = () => reject(new CallProbeAbortedError());
            }),
          probe: async () => ({
            micActive: false,
            activeApps: [],
            dndActive: false,
            rawClientCount: 0,
          }),
          dispose: async () => {
            probeDisposeCalls += 1;
            unblockCapability();
          },
        },
        screenMonitor: { subscribe: trackMonitor },
        recordingMonitor: {
          isMeetingRecordingActive: () => false,
          subscribe: trackMonitor,
        },
        dictationMonitor: {
          isGlobalDictationActive: () => false,
          subscribe: trackMonitor,
        },
      });

      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctx: ModuleContext = {
        config,
        log,
        bus,
        get: () => {
          throw new Error("Unused");
        },
      };

      const startPromise = controller.start(ctx);
      expect(activeSubscriptions).toBe(3);

      const t0 = performance.now();
      await controller.dispose();
      const disposeMs = performance.now() - t0;
      await startPromise;

      expect(probeDisposeCalls).toBe(1);
      expect(disposeMs).toBeLessThan(50);
      expect(activeSubscriptions).toBe(0);
    }
  });

  it("keeps concurrent start(s1) alive with 5 subscriptions and polling when only start(s2) aborts", async () => {
    for (let i = 0; i < 10; i += 1) {
      let activeSubscriptions = 0;
      const bus = new EventBus();
      const origOn = bus.on.bind(bus);
      bus.on = <K extends keyof BusEvents>(
        event: K,
        listener: (...args: BusEvents[K]) => void,
      ) => {
        const off = origOn(event, listener);
        if (
          event === "meeting-recording.changed" ||
          event === "global-dictation.changed"
        ) {
          activeSubscriptions += 1;
        }
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          if (
            event === "meeting-recording.changed" ||
            event === "global-dictation.changed"
          ) {
            activeSubscriptions -= 1;
          }
          off();
        };
      };
      const trackMonitor = () => {
        activeSubscriptions += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          activeSubscriptions -= 1;
        };
      };

      let capSignal: AbortSignal | undefined;
      let releaseCapability!: () => void;
      const getCapability = vi.fn(
        (signal?: AbortSignal) =>
          new Promise<MeetingCallDetectorPlatformCapability>(
            (resolve, reject) => {
              capSignal = signal;
              signal?.addEventListener(
                "abort",
                () => reject(new CallProbeAbortedError()),
                { once: true },
              );
              releaseCapability = () =>
                resolve({
                  supported: true,
                  platform: "linux",
                  mode: "linux_pipewire_pulse_probe",
                });
            },
          ),
      );
      const probeFn = vi.fn(async () => ({
        micActive: true,
        activeApps: [ZOOM],
        dndActive: false,
        rawClientCount: 1,
      }));

      const config = new ConfigStore(
        path.join(tempDirectory(), "config.json"),
        {
          meetingCallDetector: {
            enabled: true,
            detectDelaySeconds: 15,
            excludedApps: [],
            autoStopOnCallEnd: false,
            autoStopGraceSeconds: 10,
            respectDoNotDisturb: true,
          },
        },
      );
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const makeCtx = (signal?: AbortSignal): ModuleContext => ({
        config,
        log,
        bus,
        ...(signal ? { signal } : {}),
        get: () => {
          throw new Error("Unused");
        },
      });

      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability,
          probe: probeFn,
          dispose: async () => undefined,
        },
        screenMonitor: { subscribe: trackMonitor },
        recordingMonitor: {
          isMeetingRecordingActive: () => false,
          subscribe: trackMonitor,
        },
        dictationMonitor: {
          isGlobalDictationActive: () => false,
          subscribe: trackMonitor,
        },
        pollIntervalMs: 60_000,
      });

      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = controller.start(makeCtx(ac1.signal));
      const p2 = controller.start(makeCtx(ac2.signal));
      expect(getCapability).toHaveBeenCalledTimes(1);
      expect(activeSubscriptions).toBe(5);

      // Abort ONLY caller 2 -> must unwind p2 without breaking p1!
      ac2.abort();
      await p2;
      expect(capSignal?.aborted).toBe(false);
      expect(activeSubscriptions).toBe(5);

      releaseCapability();
      await p1;
      expect(activeSubscriptions).toBe(5);
      const snapshot = await controller.pollNow();
      expect(snapshot.state).toBe("debouncing");
      expect(snapshot.detected_app?.id).toBe("zoom");

      await controller.dispose();
      expect(activeSubscriptions).toBe(0);
    }
  });

  it("handles countdown_cancelled listeners disabling detector or excluding active app during updateSettings(detectDelaySeconds) without TypeError", async () => {
    vi.useFakeTimers();

    for (let i = 0; i < 10; i += 1) {
      for (const listenerAction of ["disable", "exclude_app"] as const) {
        const h = createHarness({
          initialProbe: {
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          },
          resolveTranscriptionRoute: async () => ({
            destination: "local",
            providerLabel: "Local ASR",
          }),
        });
        await h.host.start();
        await h.controller.reportMeetingNoteContext({
          meetingId: `note-reentrant-${listenerAction}-${i}`,
          isRecording: false,
          isUnrecordedNote: true,
        });
        h.controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });

        await h.controller.pollNow();
        await vi.advanceTimersByTimeAsync(5_000);
        await h.controller.pollNow();
        expect(h.controller.getState().state).toBe("countdown");

        let listenerRan = false;
        h.controller.subscribeEvents((event) => {
          if (event.kind !== "countdown_cancelled" || listenerRan) return;
          listenerRan = true;
          if (listenerAction === "disable") {
            h.controller.updateSettings({ enabled: false });
          } else {
            h.controller.updateSettings({ excludedApps: ["Zoom"] });
          }
        });

        expect(() =>
          h.controller.updateSettings({ detectDelaySeconds: 60 }),
        ).not.toThrow();
        expect(listenerRan).toBe(true);
        if (listenerAction === "disable") {
          expect(h.controller.getState().state).toBe("disabled");
          expect(h.controller.getState().reason).toBe("disabled");
        } else {
          expect(h.controller.getState().state).toBe("suppressed");
          expect(h.controller.getState().reason).toBe("app_excluded");
        }

        await h.controller.dispose();
      }
    }
  });

  it("preserves subscriptions on synchronous stop()+start() inside getCapability() and invokes probe.dispose() once on re-entrant dispose() inside abort listener", async () => {
    // 1. Synchronous re-entrant stop() + start() inside probe.getCapability().
    {
      let activeSubscriptions = 0;
      const bus = new EventBus();
      const origOn = bus.on.bind(bus);
      bus.on = <K extends keyof BusEvents>(
        event: K,
        listener: (...args: BusEvents[K]) => void,
      ) => {
        const off = origOn(event, listener);
        if (
          event === "meeting-recording.changed" ||
          event === "global-dictation.changed"
        ) {
          activeSubscriptions += 1;
        }
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          if (
            event === "meeting-recording.changed" ||
            event === "global-dictation.changed"
          ) {
            activeSubscriptions -= 1;
          }
          off();
        };
      };
      const trackMonitor = () => {
        activeSubscriptions += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          activeSubscriptions -= 1;
        };
      };

      const config = new ConfigStore(
        path.join(tempDirectory(), "config.json"),
        {
          meetingCallDetector: {
            enabled: true,
            detectDelaySeconds: 15,
            excludedApps: [],
            autoStopOnCallEnd: false,
            autoStopGraceSeconds: 10,
            respectDoNotDisturb: true,
          },
        },
      );
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctx: ModuleContext = {
        config,
        log,
        bus,
        get: () => {
          throw new Error("Unused");
        },
      };

      let capCalls = 0;
      let nestedStopPromise: Promise<void> | undefined;
      let nestedStartPromise: Promise<void> | undefined;
      const probeFn = vi.fn(async () => ({
        micActive: true,
        activeApps: [ZOOM],
        dndActive: false,
        rawClientCount: 1,
      }));
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: () => {
            capCalls += 1;
            if (capCalls === 1) {
              nestedStopPromise = controller.stop();
              nestedStartPromise = controller.start(ctx);
            }
            return Promise.resolve({
              supported: true,
              platform: "linux",
              mode: "linux_pipewire_pulse_probe",
            });
          },
          probe: probeFn,
          dispose: async () => undefined,
        },
        screenMonitor: { subscribe: trackMonitor },
        recordingMonitor: {
          isMeetingRecordingActive: () => false,
          subscribe: trackMonitor,
        },
        dictationMonitor: {
          isGlobalDictationActive: () => false,
          subscribe: trackMonitor,
        },
        pollIntervalMs: 60_000,
      });

      const firstStart = controller.start(ctx);
      expect(nestedStopPromise).toBeDefined();
      expect(nestedStartPromise).toBeDefined();
      await Promise.all([firstStart, nestedStopPromise, nestedStartPromise]);

      expect(capCalls).toBe(2);
      expect(activeSubscriptions).toBe(5);
      const snapshot = await controller.pollNow();
      expect(snapshot.state).toBe("debouncing");
      expect(snapshot.detected_app?.id).toBe("zoom");

      await controller.dispose();
      expect(activeSubscriptions).toBe(0);
    }

    // 2. Synchronous re-entrant dispose() inside an abort listener calls probe.dispose() strictly once.
    {
      let probeDisposeCalls = 0;
      let reentrantDisposePromise: Promise<void> | undefined;
      let lookupReady!: () => void;
      const lookupStarted = new Promise<void>((r) => {
        lookupReady = r;
      });
      let nowMs = 5_000_000;

      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: true,
            activeApps: [ZOOM],
            dndActive: false,
            rawClientCount: 1,
          }),
          dispose: async () => {
            probeDisposeCalls += 1;
          },
        },
        resolveTranscriptionRoute: (signal) => {
          lookupReady();
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                reentrantDisposePromise = controller.dispose();
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
        },
        pollIntervalMs: 60_000,
        now: () => nowMs,
      });
      const host = new ModuleHost([controller], { config, log, bus });
      await host.start();
      await controller.reportMeetingNoteContext({
        meetingId: "note-reentrant-dispose",
        isRecording: false,
        isUnrecordedNote: true,
      });
      controller.updateSettings({ enabled: true, detectDelaySeconds: 5 });
      await controller.pollNow();
      nowMs += 5_000;
      const pollPromise = controller.pollNow();
      await lookupStarted;

      const outerDispose = controller.dispose();
      expect(reentrantDisposePromise).toBe(outerDispose);
      await Promise.all([outerDispose, reentrantDisposePromise, pollPromise]);
      expect(probeDisposeCalls).toBe(1);
    }
  });

  it("drains local per-start subscriptions with 0 leaks when recordingMonitor.subscribe aborts ctx.signal before returning off", async () => {
    for (let i = 0; i < 10; i += 1) {
      let activeSubscriptions = 0;
      const screenListeners = new Set<
        (event: "lock-screen" | "unlock-screen" | "suspend" | "resume") => void
      >();
      const bus = new EventBus();
      const origOn = bus.on.bind(bus);
      bus.on = <K extends keyof BusEvents>(
        event: K,
        listener: (...args: BusEvents[K]) => void,
      ) => {
        const off = origOn(event, listener);
        if (
          event === "meeting-recording.changed" ||
          event === "global-dictation.changed"
        ) {
          activeSubscriptions += 1;
        }
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          if (
            event === "meeting-recording.changed" ||
            event === "global-dictation.changed"
          ) {
            activeSubscriptions -= 1;
          }
          off();
        };
      };

      const ac = new AbortController();
      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: async () => ({
            supported: true,
            platform: "linux",
            mode: "linux_pipewire_pulse_probe",
          }),
          probe: async () => ({
            micActive: false,
            activeApps: [],
            dndActive: false,
            rawClientCount: 0,
          }),
          dispose: async () => undefined,
        },
        recordingMonitor: {
          isMeetingRecordingActive: () => false,
          subscribe: () => {
            activeSubscriptions += 1;
            // Synchronously abort ctx.signal BEFORE returning the unsubscribe handle!
            ac.abort();
            let removed = false;
            return () => {
              if (removed) return;
              removed = true;
              activeSubscriptions -= 1;
            };
          },
        },
        dictationMonitor: {
          isGlobalDictationActive: () => false,
          subscribe: () => {
            activeSubscriptions += 1;
            let removed = false;
            return () => {
              if (removed) return;
              removed = true;
              activeSubscriptions -= 1;
            };
          },
        },
        screenMonitor: {
          subscribe: (listener) => {
            activeSubscriptions += 1;
            screenListeners.add(listener);
            let removed = false;
            return () => {
              if (removed) return;
              removed = true;
              screenListeners.delete(listener);
              activeSubscriptions -= 1;
            };
          },
        },
      });

      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      await controller.start({
        config,
        log,
        bus,
        signal: ac.signal,
        get: () => {
          throw new Error("Unused");
        },
      });

      expect(activeSubscriptions).toBe(0);
      expect(screenListeners.size).toBe(0);
      // Verify lock-screen is NOT delivered to any leaked listener.
      for (const listener of screenListeners) listener("lock-screen");
      expect(controller.getState().screenLocked).toBe(false);

      await controller.dispose();
    }
  });

  it("drains delayed-exit capability probe on reversible stop() before queued start() with 0 child overlap while keeping dispose() immediate", async () => {
    for (let i = 0; i < 10; i += 1) {
      let inFlightCapabilities = 0;
      let maxConcurrentCapabilities = 0;
      let capCalls = 0;

      const controller = new MeetingCallDetectorController({
        probe: {
          platform: "linux",
          getCapability: (signal) => {
            capCalls += 1;
            const callIndex = capCalls;
            inFlightCapabilities += 1;
            maxConcurrentCapabilities = Math.max(
              maxConcurrentCapabilities,
              inFlightCapabilities,
            );
            return new Promise((resolve, reject) => {
              if (callIndex === 1) {
                // Simulate a real OS child taking 70ms to exit after SIGTERM on abort.
                signal?.addEventListener(
                  "abort",
                  () => {
                    setTimeout(() => {
                      inFlightCapabilities -= 1;
                      reject(new CallProbeAbortedError());
                    }, 70);
                  },
                  { once: true },
                );
                return;
              }
              setTimeout(() => {
                inFlightCapabilities -= 1;
                resolve({
                  supported: true,
                  platform: "linux",
                  mode: "linux_pipewire_pulse_probe",
                });
              }, 5);
            });
          },
          probe: async () => ({
            micActive: false,
            activeApps: [],
            dndActive: false,
            rawClientCount: 0,
          }),
          dispose: async () => undefined,
        },
        pollIntervalMs: 60_000,
      });

      const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
      const bus = new EventBus();
      const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const ctx: ModuleContext = {
        config,
        log,
        bus,
        get: () => {
          throw new Error("Unused");
        },
      };

      const p1 = controller.start(ctx);
      const pStop = controller.stop();
      const p2 = controller.start(ctx);
      await Promise.all([p1, pStop, p2]);

      expect(capCalls).toBe(2);
      expect(maxConcurrentCapabilities).toBe(1);
      expect(inFlightCapabilities).toBe(0);
      expect(controller.getCapability().supported).toBe(true);

      await controller.dispose();
    }
  });
});
