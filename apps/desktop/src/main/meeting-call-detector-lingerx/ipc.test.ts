import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MEETING_CALL_DETECTOR_IPC,
  type MeetingCallDetectorActionResult,
  type MeetingCallDetectorStateSnapshot,
} from "../../shared/meeting-call-detector-api.js";
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import { MeetingCallDetectorController } from "./controller.js";
import { registerMeetingCallDetectorIpc } from "./ipc.js";
import type { MeetingCallProbeResult } from "./platform-probes.js";

function setupIpcHarness() {
  const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
  const bus = new EventBus();
  const log: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  let probeResult: MeetingCallProbeResult = {
    micActive: false,
    activeApps: [],
    dndActive: false,
    rawClientCount: 0,
  };

  const controller = new MeetingCallDetectorController({
    probe: {
      platform: "darwin",
      getCapability: async () => ({
        supported: true,
        platform: "darwin",
        mode: "native_coreaudio_probe",
      }),
      probe: async () => probeResult,
      dispose: async () => undefined,
    },
    resolveTranscriptionRoute: async () => ({
      destination: "cloud",
      providerLabel: "Cloud Transcription (Soniox)",
    }),
    pollIntervalMs: 2_000,
    now: () => Date.now(),
  });

  const host = new ModuleHost([controller], { config, log, bus });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sentEvents: Array<{ channel: string; payload: unknown }> = [];

  const cleanup = registerMeetingCallDetectorIpc({
    handle: (channel, handler) => {
      handlers.set(channel, handler);
    },
    sendToWindow: (channel, payload) => {
      sentEvents.push({ channel, payload });
      return true;
    },
    ctx: host.ctx,
  });

  return {
    host,
    controller,
    handlers,
    sentEvents,
    cleanup,
    setProbeResult: (next: MeetingCallProbeResult) => {
      probeResult = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Meeting Call Detector Desktop IPC handlers", () => {
  it("validates settings and context strictly, rejects prototype pollution, and forwards countdown events", async () => {
    vi.useFakeTimers();
    const h = setupIpcHarness();
    await h.host.start();

    const getSettings = h.handlers.get(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorGetSettings,
    )!;
    const updateSettings = h.handlers.get(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorUpdateSettings,
    )!;
    const getState = h.handlers.get(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorGetState,
    )!;
    const getCapability = h.handlers.get(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorGetCapability,
    )!;
    const reportContext = h.handlers.get(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorReportContext,
    )!;
    const startNow = h.handlers.get(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorStartNow,
    )!;
    const skipCurrentCall = h.handlers.get(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorSkipCurrentCall,
    )!;

    expect(getSettings()).toEqual({
      enabled: false,
      detectDelaySeconds: 15,
      excludedApps: [],
      autoStopOnCallEnd: false,
      autoStopGraceSeconds: 10,
      respectDoNotDisturb: true,
    });
    expect(getCapability()).toEqual({
      supported: true,
      platform: "darwin",
      mode: "native_coreaudio_probe",
    });

    // Reject unknown keys, out-of-range delays, control chars, and prototype pollution.
    expect(() =>
      updateSettings({ enabled: true, unknownField: 123 }),
    ).toThrow();
    expect(() => updateSettings({ detectDelaySeconds: 4 })).toThrow();
    expect(() => updateSettings({ detectDelaySeconds: 121 })).toThrow();
    expect(() => updateSettings({ excludedApps: ["Zoom\u0000"] })).toThrow();
    expect(() =>
      updateSettings(JSON.parse('{"enabled":true,"__proto__":{"x":1}}')),
    ).toThrow();
    expect(() =>
      reportContext({
        meetingId: "m1",
        isRecording: false,
        isUnrecordedNote: true,
        transcriptionDestination: "invalid",
      }),
    ).toThrow();
    expect(() => startNow("")).toThrow();
    expect(() => skipCurrentCall("bad\nid")).toThrow();

    // Valid settings update normalizes and deduplicates excludedApps case-insensitively.
    const updated = updateSettings({
      enabled: true,
      detectDelaySeconds: 5,
      excludedApps: ["  Discord ", "discord", "Slack"],
      autoStopOnCallEnd: true,
      respectDoNotDisturb: true,
    });
    expect(updated).toEqual({
      enabled: true,
      detectDelaySeconds: 5,
      excludedApps: ["discord", "slack"],
      autoStopOnCallEnd: true,
      autoStopGraceSeconds: 10,
      respectDoNotDisturb: true,
    });

    await reportContext({
      meetingId: "meeting-ipc-1",
      isRecording: false,
      isUnrecordedNote: true,
      transcriptionDestination: "cloud",
      providerLabel: "Cloud Transcription (Soniox)",
    });

    h.setProbeResult({
      micActive: true,
      activeApps: [{ id: "zoom", name: "Zoom", bundleId: "us.zoom.xos" }],
      dndActive: false,
      rawClientCount: 1,
    });
    await h.controller.pollNow();
    await vi.advanceTimersByTimeAsync(5_000);
    await h.controller.pollNow();

    const state = getState() as MeetingCallDetectorStateSnapshot;
    expect(state.state).toBe("countdown");
    expect(state.countdown_seconds).toBe(5);
    expect(state.transcription_destination).toBe("cloud");
    expect(state.detected_app?.id).toBe("zoom");

    const startedRes = (await startNow(
      state.countdown!.countdownId,
    )) as MeetingCallDetectorActionResult;
    expect(startedRes.ok).toBe(true);

    expect(
      h.sentEvents.some(
        (evt) =>
          evt.channel ===
          MEETING_CALL_DETECTOR_IPC.meetingCallDetectorStateEvent,
      ),
    ).toBe(true);
    expect(
      h.sentEvents.some(
        (evt) =>
          evt.channel === MEETING_CALL_DETECTOR_IPC.meetingCallDetectorEvent,
      ),
    ).toBe(true);

    h.cleanup();
    await h.host.stop("quit");
  });
});
