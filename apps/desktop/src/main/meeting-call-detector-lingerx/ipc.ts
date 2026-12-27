// Origin-checked main-SPA IPC registration for Meeting Call Auto-Detector
// (Anarlog Wave 2 PR-W2-B3). Zero runtime Electron imports.

import { z } from "zod";

import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  MEETING_CALL_DETECTOR_IPC,
  MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS,
  MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS,
  MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_TRANSCRIPTION_DESTINATIONS,
  normalizeExcludedAppEntry,
  type MeetingCallDetectorActionResult,
  type MeetingCallDetectorPlatformCapability,
  type MeetingCallDetectorSettings,
  type MeetingCallDetectorSettingsPatch,
  type MeetingCallDetectorStateSnapshot,
  type MeetingNoteContextInput,
} from "../../shared/meeting-call-detector-api.js";
import { rejectForbiddenKeys } from "../desktop-ipc-sanitizers.js";
import type { ModuleContext } from "../modules.js";
import { hasControlChars } from "../navigation.js";
import type { MeetingCallDetectorController } from "./controller.js";
import { normalizeStoredSettings } from "./state-machine.js";

const noControlChars = (value: string): boolean => !hasControlChars(value);

const excludedAppEntrySchema = z
  .string()
  .trim()
  .min(1)
  .max(MEETING_CALL_DETECTOR_MAX_EXCLUDED_APP_CHARS)
  .refine(
    (value) => normalizeExcludedAppEntry(value) !== null,
    "Invalid excluded app identifier",
  );

export const meetingCallDetectorSettingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    detectDelaySeconds: z
      .number()
      .int()
      .min(MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS)
      .max(MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS)
      .optional(),
    excludedApps: z
      .array(excludedAppEntrySchema)
      .max(MEETING_CALL_DETECTOR_MAX_EXCLUDED_APPS)
      .optional(),
    autoStopOnCallEnd: z.boolean().optional(),
    autoStopGraceSeconds: z
      .number()
      .int()
      .min(MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS)
      .max(MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS)
      .optional(),
    respectDoNotDisturb: z.boolean().optional(),
  })
  .strict();

export const meetingNoteContextInputSchema = z
  .object({
    meetingId: z.union([
      z.null(),
      z
        .string()
        .trim()
        .min(1)
        .max(128)
        .refine(noControlChars, "Invalid meeting id"),
    ]),
    isRecording: z.boolean(),
    isUnrecordedNote: z.boolean(),
    transcriptionDestination: z
      .enum(MEETING_CALL_DETECTOR_TRANSCRIPTION_DESTINATIONS)
      .optional(),
    providerLabel: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine(noControlChars, "Invalid provider label")
      .optional(),
  })
  .strict();

const countdownIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(noControlChars, "Invalid countdown id");

export interface MeetingCallDetectorDesktopHost {
  getSettings(): MeetingCallDetectorSettings;
  updateSettings(
    patch: MeetingCallDetectorSettingsPatch,
  ): MeetingCallDetectorSettings;
  getState(): MeetingCallDetectorStateSnapshot;
  getCapability(): MeetingCallDetectorPlatformCapability;
  reportMeetingNoteContext(
    context: MeetingNoteContextInput,
  ): Promise<MeetingCallDetectorStateSnapshot>;
  startNow(countdownId: string): Promise<MeetingCallDetectorActionResult>;
  skipCurrentCall(countdownId: string): MeetingCallDetectorActionResult;
}

export interface RegisterMeetingCallDetectorIpcOptions {
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => boolean;
  readonly ctx: ModuleContext;
  readonly host?: MeetingCallDetectorDesktopHost;
}

function optionalHost(
  ctx: ModuleContext,
): MeetingCallDetectorDesktopHost | undefined {
  try {
    return ctx.get<MeetingCallDetectorController>("MeetingCallDetector");
  } catch {
    return undefined;
  }
}

function fallbackSettings(ctx: ModuleContext): MeetingCallDetectorSettings {
  const saved = ctx.config.get().meetingCallDetector;
  return saved
    ? normalizeStoredSettings(saved)
    : { ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS };
}

/**
 * Registers `window.lingerDesktop.meetingCallDetector` IPC handlers through
 * `DesktopIpcModule`'s origin-checked main-frame handler wrapper.
 */
export function registerMeetingCallDetectorIpc(
  options: RegisterMeetingCallDetectorIpcOptions,
): () => void {
  const { handle, sendToWindow, ctx } = options;
  const resolveHost = (): MeetingCallDetectorDesktopHost | undefined =>
    options.host ?? optionalHost(ctx);

  const requireHost = (): MeetingCallDetectorDesktopHost => {
    const host = resolveHost();
    if (!host) {
      throw new Error("Meeting Call Detector is unavailable");
    }
    return host;
  };

  handle(MEETING_CALL_DETECTOR_IPC.meetingCallDetectorGetSettings, () => {
    const host = resolveHost();
    return host ? host.getSettings() : fallbackSettings(ctx);
  });

  handle(
    MEETING_CALL_DETECTOR_IPC.meetingCallDetectorUpdateSettings,
    (rawPatch) => {
      const parsed = meetingCallDetectorSettingsPatchSchema.parse(
        rejectForbiddenKeys(rawPatch),
      );
      return requireHost().updateSettings(parsed);
    },
  );

  handle(MEETING_CALL_DETECTOR_IPC.meetingCallDetectorGetState, () =>
    requireHost().getState(),
  );

  handle(MEETING_CALL_DETECTOR_IPC.meetingCallDetectorGetCapability, () =>
    requireHost().getCapability(),
  );

  handle(
    MEETING_CALL_DETECTOR_IPC.meetingCallDetectorReportContext,
    (rawContext) => {
      const parsed = meetingNoteContextInputSchema.parse(
        rejectForbiddenKeys(rawContext),
      );
      return requireHost().reportMeetingNoteContext(parsed);
    },
  );

  handle(
    MEETING_CALL_DETECTOR_IPC.meetingCallDetectorStartNow,
    (rawCountdownId) => {
      const countdownId = countdownIdSchema.parse(rawCountdownId);
      return requireHost().startNow(countdownId);
    },
  );

  handle(
    MEETING_CALL_DETECTOR_IPC.meetingCallDetectorSkipCurrentCall,
    (rawCountdownId) => {
      const countdownId = countdownIdSchema.parse(rawCountdownId);
      return requireHost().skipCurrentCall(countdownId);
    },
  );

  const offState = ctx.bus.on("meeting-call-detector.changed", (state) => {
    sendToWindow(
      MEETING_CALL_DETECTOR_IPC.meetingCallDetectorStateEvent,
      state,
    );
  });

  const offEvent = ctx.bus.on("meeting-call-detector.event", (event) => {
    sendToWindow(MEETING_CALL_DETECTOR_IPC.meetingCallDetectorEvent, event);
  });

  return () => {
    offState();
    offEvent();
  };
}
