import {
  MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS,
  type DetectedMeetingApp,
  type MeetingCallCountdownPayload,
  type MeetingCallDetectorEvent,
  type MeetingCallDetectorReason,
} from "./desktop-bridges";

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
  const candidate = raw as Partial<DetectedMeetingApp>;
  const name = typeof candidate.name === "string" ? candidate.name.trim() : "";
  if (!name) return null;
  const id =
    typeof candidate.id === "string" && candidate.id.trim()
      ? candidate.id.trim()
      : name.toLowerCase();
  return {
    id,
    name,
    ...(typeof candidate.bundleId === "string"
      ? { bundleId: candidate.bundleId }
      : {}),
    ...(typeof candidate.executable === "string"
      ? { executable: candidate.executable }
      : {}),
  };
}

export function normalizeCallCountdownPayload(
  raw: unknown,
): MeetingCallCountdownPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<MeetingCallCountdownPayload>;
  const countdownId =
    typeof candidate.countdownId === "string"
      ? candidate.countdownId.trim()
      : "";
  const meetingId =
    typeof candidate.meetingId === "string" ? candidate.meetingId.trim() : "";
  const detectedApp = normalizeDetectedMeetingApp(candidate.detected_app);
  if (!countdownId || !meetingId || !detectedApp) return null;
  const totalSeconds =
    typeof candidate.total_countdown_seconds === "number" &&
    Number.isFinite(candidate.total_countdown_seconds) &&
    candidate.total_countdown_seconds > 0
      ? candidate.total_countdown_seconds
      : MEETING_CALL_DETECTOR_COUNTDOWN_SECONDS;
  const remainingSeconds =
    typeof candidate.countdown_seconds === "number" &&
    Number.isFinite(candidate.countdown_seconds)
      ? Math.max(0, candidate.countdown_seconds)
      : totalSeconds;
  return {
    countdownId,
    sessionId:
      typeof candidate.sessionId === "string" ? candidate.sessionId : "",
    meetingId,
    countdown_seconds: remainingSeconds,
    total_countdown_seconds: totalSeconds,
    detected_app: detectedApp,
    transcription_destination:
      candidate.transcription_destination === "cloud" ? "cloud" : "local",
    providerLabel:
      typeof candidate.providerLabel === "string"
        ? candidate.providerLabel.trim()
        : "",
    reason:
      typeof candidate.reason === "string"
        ? candidate.reason
        : "active_call_detected",
    startedAtMs:
      typeof candidate.startedAtMs === "number" &&
      Number.isFinite(candidate.startedAtMs)
        ? candidate.startedAtMs
        : 0,
    expiresAtMs:
      typeof candidate.expiresAtMs === "number" &&
      Number.isFinite(candidate.expiresAtMs)
        ? candidate.expiresAtMs
        : 0,
  };
}

function normalizeAutoStopEvent(
  event: Record<string, unknown>,
  timestampMs: number,
): MeetingCallDetectorEvent | null {
  const kind = event.kind;
  if (kind === "auto_stop_pending") {
    const sessionId =
      typeof event.sessionId === "string" ? event.sessionId.trim() : "";
    if (!sessionId) return null;
    const graceSecondsRemaining =
      typeof event.graceSecondsRemaining === "number" &&
      Number.isFinite(event.graceSecondsRemaining)
        ? Math.max(0, Math.round(event.graceSecondsRemaining))
        : 0;
    const totalGraceSeconds =
      typeof event.totalGraceSeconds === "number" &&
      Number.isFinite(event.totalGraceSeconds)
        ? Math.max(0, Math.round(event.totalGraceSeconds))
        : graceSecondsRemaining;
    return {
      kind,
      sessionId,
      meetingId: typeof event.meetingId === "string" ? event.meetingId : null,
      detected_app: normalizeDetectedMeetingApp(event.detected_app) ?? {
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
    return {
      kind,
      sessionId: typeof event.sessionId === "string" ? event.sessionId : "",
      meetingId: typeof event.meetingId === "string" ? event.meetingId : null,
      detected_app: normalizeDetectedMeetingApp(event.detected_app),
      reason:
        event.reason === "disabled" ||
        event.reason === "recording_stopped" ||
        event.reason === "disposed"
          ? event.reason
          : "active_call_detected",
      timestampMs,
    };
  }
  if (kind === "auto_stop_triggered") {
    const sessionId =
      typeof event.sessionId === "string" ? event.sessionId.trim() : "";
    if (!sessionId) return null;
    return {
      kind,
      autoStopTriggered: true,
      sessionId,
      meetingId: typeof event.meetingId === "string" ? event.meetingId : null,
      detected_app: normalizeDetectedMeetingApp(event.detected_app) ?? {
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
  const event = raw as Record<string, unknown>;
  const kind = event.kind;
  const timestampMs =
    typeof event.timestampMs === "number" && Number.isFinite(event.timestampMs)
      ? event.timestampMs
      : Date.now();
  if (kind === "countdown_started" || kind === "countdown_tick") {
    const countdown = normalizeCallCountdownPayload(event.countdown);
    return countdown ? { kind, countdown, timestampMs } : null;
  }
  if (kind === "countdown_cancelled") {
    const countdownId =
      typeof event.countdownId === "string" ? event.countdownId.trim() : "";
    if (!countdownId) return null;
    return {
      kind,
      countdownId,
      sessionId: typeof event.sessionId === "string" ? event.sessionId : "",
      meetingId: typeof event.meetingId === "string" ? event.meetingId : null,
      detected_app: normalizeDetectedMeetingApp(event.detected_app),
      transcription_destination:
        event.transcription_destination === "cloud" ? "cloud" : "local",
      reason:
        typeof event.reason === "string"
          ? (event.reason as MeetingCallDetectorReason)
          : "user_skipped",
      timestampMs,
    };
  }
  if (kind === "auto_capture_triggered") {
    const countdownId =
      typeof event.countdownId === "string" ? event.countdownId.trim() : "";
    const meetingId =
      typeof event.meetingId === "string" ? event.meetingId.trim() : "";
    if (!countdownId || !meetingId) return null;
    return {
      kind,
      countdownId,
      sessionId: typeof event.sessionId === "string" ? event.sessionId : "",
      meetingId,
      detected_app: normalizeDetectedMeetingApp(event.detected_app) ?? {
        id: "unknown",
        name: "",
      },
      transcription_destination:
        event.transcription_destination === "cloud" ? "cloud" : "local",
      providerLabel:
        typeof event.providerLabel === "string"
          ? event.providerLabel.trim()
          : "",
      reason:
        event.reason === "user_started_now"
          ? "user_started_now"
          : "countdown_completed",
      timestampMs,
    };
  }
  return normalizeAutoStopEvent(event, timestampMs);
}
