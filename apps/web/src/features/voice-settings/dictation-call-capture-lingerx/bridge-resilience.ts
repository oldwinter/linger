import {
  DEFAULT_MEETING_CALL_DETECTOR_SETTINGS,
  MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
  MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
  MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS,
  MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS,
  detectUiPlatform,
  normalizeExcludedApps,
  type DetectedMeetingApp,
  type MeetingCallCountdownPayload,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorPlatformCapability,
  type MeetingCallDetectorReason,
  type MeetingCallDetectorSettings,
  type MeetingCallDetectorState,
  type MeetingCallDetectorStateSnapshot,
} from "./desktop-bridges";

/**
 * Safely reads an own or inherited property from a preload payload so
 * throwing getters or hostile proxies cannot crash normalization or render.
 */
export function safeReadProp(target: unknown, key: string): unknown {
  if (!target || typeof target !== "object") return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function readSafeString(target: unknown, key: string): string | null {
  const value = safeReadProp(target, key);
  return typeof value === "string" ? value : null;
}

export function readSafeTrimmed(target: unknown, key: string): string {
  const value = safeReadProp(target, key);
  return typeof value === "string" ? value.trim() : "";
}

export function readSafeBool(
  target: unknown,
  key: string,
  fallback = false,
): boolean {
  const value = safeReadProp(target, key);
  return typeof value === "boolean" ? value : fallback;
}

export function readSafeFinite(target: unknown, key: string): number | null {
  const value = safeReadProp(target, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Wraps a desktop preload bridge invocation so synchronous throws and
 * non-Promise returns are consistently converted into a Promise.
 */
export function safeBridgeInvoke<T>(invoke: () => T | Promise<T>): Promise<T> {
  try {
    return Promise.resolve(invoke());
  } catch (cause) {
    return Promise.reject(cause);
  }
}

/**
 * Wraps a desktop preload bridge subscription callback so throwing getters or
 * malformed payloads dispatched by preload listeners cannot crash React.
 */
export function safeBridgeListener<Args extends unknown[]>(
  listener: (...args: Args) => void,
): (...args: Args) => void {
  return (...args: Args) => {
    try {
      listener(...args);
    } catch {
      // Ignore exceptions from malformed preload payloads during dispatch.
    }
  };
}

/**
 * Wraps a desktop preload bridge subscription so synchronous throws,
 * non-function unsubscribe values, and teardown exceptions never crash UI.
 */
export function safeBridgeSubscribe(subscribe: () => unknown): () => void {
  let unsubscribe: unknown;
  try {
    unsubscribe = subscribe();
  } catch {
    return () => {};
  }
  if (typeof unsubscribe !== "function") {
    return () => {};
  }
  return () => {
    try {
      (unsubscribe as () => unknown)();
    } catch {
      // Ignore teardown errors from broken or torn-down desktop preloads.
    }
  };
}

export function normalizeDetectedMeetingApp(
  raw: unknown,
): DetectedMeetingApp | null {
  if (!raw || typeof raw !== "object") return null;
  try {
    const name = readSafeTrimmed(raw, "name");
    if (!name) return null;
    const id = readSafeTrimmed(raw, "id") || name.toLowerCase();
    const bundleId = readSafeString(raw, "bundleId");
    const executable = readSafeString(raw, "executable");
    return {
      id,
      name,
      ...(bundleId !== null ? { bundleId } : {}),
      ...(executable !== null ? { executable } : {}),
    };
  } catch {
    return null;
  }
}

export function normalizeCallCountdownPayload(
  raw: unknown,
): MeetingCallCountdownPayload | null {
  if (!raw || typeof raw !== "object") return null;
  try {
    const countdownId = readSafeTrimmed(raw, "countdownId");
    const meetingId = readSafeTrimmed(raw, "meetingId");
    const detectedApp = normalizeDetectedMeetingApp(
      safeReadProp(raw, "detected_app"),
    );
    if (!countdownId || !meetingId || !detectedApp) return null;
    const rawTotal = readSafeFinite(raw, "total_countdown_seconds");
    const totalSeconds =
      rawTotal !== null && rawTotal > 0
        ? (rawTotal as typeof MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS)
        : MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS;
    const rawRemaining = readSafeFinite(raw, "countdown_seconds");
    const remainingSeconds =
      rawRemaining !== null ? Math.max(0, rawRemaining) : totalSeconds;
    const reason = readSafeString(raw, "reason");
    return {
      countdownId,
      sessionId: readSafeString(raw, "sessionId") ?? "",
      meetingId,
      countdown_seconds: remainingSeconds,
      total_countdown_seconds: totalSeconds,
      detected_app: detectedApp,
      transcription_destination:
        safeReadProp(raw, "transcription_destination") === "cloud"
          ? "cloud"
          : "local",
      providerLabel: readSafeTrimmed(raw, "providerLabel"),
      reason:
        reason !== null
          ? (reason as MeetingCallDetectorReason)
          : "active_call_detected",
      startedAtMs: readSafeFinite(raw, "startedAtMs") ?? 0,
      expiresAtMs: readSafeFinite(raw, "expiresAtMs") ?? 0,
    };
  } catch {
    return null;
  }
}

function normalizeAutoStopEvent(
  raw: unknown,
  kind: unknown,
  timestampMs: number,
): MeetingCallDetectorEvent | null {
  if (kind === "auto_stop_pending") {
    const sessionId = readSafeTrimmed(raw, "sessionId");
    if (!sessionId) return null;
    const rawGrace = readSafeFinite(raw, "graceSecondsRemaining");
    const graceSecondsRemaining =
      rawGrace !== null ? Math.max(0, Math.round(rawGrace)) : 0;
    const rawTotal = readSafeFinite(raw, "totalGraceSeconds");
    const totalGraceSeconds =
      rawTotal !== null
        ? Math.max(0, Math.round(rawTotal))
        : graceSecondsRemaining;
    return {
      kind,
      sessionId,
      meetingId: readSafeString(raw, "meetingId"),
      detected_app: normalizeDetectedMeetingApp(
        safeReadProp(raw, "detected_app"),
      ) ?? {
        id: "unknown",
        name: "",
      },
      graceSecondsRemaining,
      totalGraceSeconds,
      reason: "call_ended",
      timestampMs,
    };
  }
  if (kind === "auto_stop_cancelled") {
    const reason = safeReadProp(raw, "reason");
    return {
      kind,
      sessionId: readSafeString(raw, "sessionId") ?? "",
      meetingId: readSafeString(raw, "meetingId"),
      detected_app: normalizeDetectedMeetingApp(
        safeReadProp(raw, "detected_app"),
      ),
      reason:
        reason === "disabled" ||
        reason === "recording_stopped" ||
        reason === "disposed"
          ? reason
          : "active_call_detected",
      timestampMs,
    };
  }
  if (kind === "auto_stop_triggered") {
    const sessionId = readSafeTrimmed(raw, "sessionId");
    if (!sessionId) return null;
    return {
      kind,
      autoStopTriggered: true,
      sessionId,
      meetingId: readSafeString(raw, "meetingId"),
      detected_app: normalizeDetectedMeetingApp(
        safeReadProp(raw, "detected_app"),
      ) ?? {
        id: "unknown",
        name: "",
      },
      reason: "call_ended",
      timestampMs,
    };
  }
  return null;
}

export function normalizeCallDetectorEvent(
  raw: unknown,
): MeetingCallDetectorEvent | null {
  if (!raw || typeof raw !== "object") return null;
  try {
    const kind = safeReadProp(raw, "kind");
    const timestampMs = readSafeFinite(raw, "timestampMs") ?? Date.now();
    if (kind === "countdown_started" || kind === "countdown_tick") {
      const countdown = normalizeCallCountdownPayload(
        safeReadProp(raw, "countdown"),
      );
      return countdown ? { kind, countdown, timestampMs } : null;
    }
    if (kind === "countdown_cancelled") {
      const countdownId = readSafeTrimmed(raw, "countdownId");
      if (!countdownId) return null;
      const reason = readSafeString(raw, "reason");
      return {
        kind,
        countdownId,
        sessionId: readSafeString(raw, "sessionId") ?? "",
        meetingId: readSafeString(raw, "meetingId"),
        detected_app: normalizeDetectedMeetingApp(
          safeReadProp(raw, "detected_app"),
        ),
        transcription_destination:
          safeReadProp(raw, "transcription_destination") === "cloud"
            ? "cloud"
            : "local",
        reason:
          reason !== null
            ? (reason as MeetingCallDetectorReason)
            : "user_skipped",
        timestampMs,
      };
    }
    if (kind === "auto_capture_triggered") {
      const countdownId = readSafeTrimmed(raw, "countdownId");
      const meetingId = readSafeTrimmed(raw, "meetingId");
      if (!countdownId || !meetingId) return null;
      return {
        kind,
        countdownId,
        sessionId: readSafeString(raw, "sessionId") ?? "",
        meetingId,
        detected_app: normalizeDetectedMeetingApp(
          safeReadProp(raw, "detected_app"),
        ) ?? {
          id: "unknown",
          name: "",
        },
        transcription_destination:
          safeReadProp(raw, "transcription_destination") === "cloud"
            ? "cloud"
            : "local",
        providerLabel: readSafeTrimmed(raw, "providerLabel"),
        reason:
          safeReadProp(raw, "reason") === "user_started_now"
            ? "user_started_now"
            : "countdown_completed",
        timestampMs,
      };
    }
    return normalizeAutoStopEvent(raw, kind, timestampMs);
  } catch {
    return null;
  }
}

function clampInteger(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeCallDetectorSettings(
  raw: unknown,
): MeetingCallDetectorSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS };
  }
  try {
    return {
      enabled: Boolean(safeReadProp(raw, "enabled")),
      detectDelaySeconds: clampInteger(
        safeReadProp(raw, "detectDelaySeconds"),
        MEETING_CALL_DETECTOR_MIN_DELAY_SECONDS,
        MEETING_CALL_DETECTOR_MAX_DELAY_SECONDS,
        MEETING_CALL_DETECTOR_DEFAULT_DELAY_SECONDS,
      ),
      excludedApps: normalizeExcludedApps(safeReadProp(raw, "excludedApps")),
      autoStopOnCallEnd: Boolean(safeReadProp(raw, "autoStopOnCallEnd")),
      autoStopGraceSeconds: clampInteger(
        safeReadProp(raw, "autoStopGraceSeconds"),
        MEETING_CALL_DETECTOR_MIN_AUTO_STOP_GRACE_SECONDS,
        MEETING_CALL_DETECTOR_MAX_AUTO_STOP_GRACE_SECONDS,
        MEETING_CALL_DETECTOR_DEFAULT_AUTO_STOP_GRACE_SECONDS,
      ),
      respectDoNotDisturb: readSafeBool(
        raw,
        "respectDoNotDisturb",
        DEFAULT_MEETING_CALL_DETECTOR_SETTINGS.respectDoNotDisturb,
      ),
    };
  } catch {
    return { ...DEFAULT_MEETING_CALL_DETECTOR_SETTINGS };
  }
}

export function normalizeCallDetectorCapability(
  raw: unknown,
): MeetingCallDetectorPlatformCapability | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  try {
    const supported = safeReadProp(raw, "supported");
    if (typeof supported !== "boolean") return undefined;
    const mode = safeReadProp(raw, "mode");
    const reason = readSafeString(raw, "reason");
    return {
      supported,
      platform: readSafeTrimmed(raw, "platform") || detectUiPlatform(),
      mode:
        mode === "native_coreaudio_probe" ||
        mode === "windows_audio_session_probe" ||
        mode === "linux_pipewire_pulse_probe" ||
        mode === "unsupported"
          ? mode
          : "unsupported",
      ...(reason !== null ? { reason } : {}),
    };
  } catch {
    return undefined;
  }
}

export function normalizeCallDetectorState(
  raw: unknown,
): MeetingCallDetectorStateSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  try {
    const enabled = Boolean(safeReadProp(raw, "enabled"));
    const state = readSafeString(raw, "state");
    const countdown = normalizeCallCountdownPayload(
      safeReadProp(raw, "countdown"),
    );
    const platformCapability = normalizeCallDetectorCapability(
      safeReadProp(raw, "platformCapability"),
    );
    const reason = readSafeString(raw, "reason");
    return {
      state:
        state !== null
          ? (state as MeetingCallDetectorState)
          : enabled
            ? "idle"
            : "disabled",
      enabled,
      settings: normalizeCallDetectorSettings(safeReadProp(raw, "settings")),
      platformCapability:
        platformCapability ??
        (undefined as unknown as MeetingCallDetectorPlatformCapability),
      sessionId: readSafeString(raw, "sessionId"),
      meetingId: readSafeString(raw, "meetingId"),
      detected_app: normalizeDetectedMeetingApp(
        safeReadProp(raw, "detected_app"),
      ),
      transcription_destination:
        safeReadProp(raw, "transcription_destination") === "cloud"
          ? "cloud"
          : "local",
      providerLabel: readSafeTrimmed(raw, "providerLabel"),
      countdown,
      countdown_seconds: countdown ? countdown.countdown_seconds : null,
      autoStopGraceRemainingSeconds: readSafeFinite(
        raw,
        "autoStopGraceRemainingSeconds",
      ),
      autoStopTriggered: Boolean(safeReadProp(raw, "autoStopTriggered")),
      dndActive: Boolean(safeReadProp(raw, "dndActive")),
      screenLocked: Boolean(safeReadProp(raw, "screenLocked")),
      isRecording: Boolean(safeReadProp(raw, "isRecording")),
      isUnrecordedNote: Boolean(safeReadProp(raw, "isUnrecordedNote")),
      reason: reason !== null ? (reason as MeetingCallDetectorReason) : null,
      updatedAtMs: readSafeFinite(raw, "updatedAtMs") ?? Date.now(),
    };
  } catch {
    return null;
  }
}
