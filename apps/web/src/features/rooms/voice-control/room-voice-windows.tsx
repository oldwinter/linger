import { lazy, Suspense } from "react";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { useOptionalVoiceControl } from "./voice-control-context";
import { useRecordingWindow } from "./recording-window-store";
import { useOptionalVoiceModeSession } from "@/features/rooms/chat/voice-mode/voice-mode-session";

const VoiceModeMiniWindow = lazy(
  () => import("../chat/voice-mode/voice-mode-mini-window"),
);
const RecordingWindow = lazy(() => import("./recording-window"));

/** Loads the floating voice window only while a Voice Mode session runs. */
export function VoiceModeWindowHost(props: {
  anotherMeActorId?: string;
  currentActorId?: string;
}) {
  const voiceEnabled = useCoreModuleEnabled("voice-transcription");
  const session = useOptionalVoiceModeSession()?.session;
  if (!voiceEnabled || !session) return null;
  return (
    <Suspense fallback={null}>
      <VoiceModeMiniWindow {...props} />
    </Suspense>
  );
}

/**
 * Loads the Recording window while it is open or a recording is running,
 * whichever page is showing, so leaving a page never ends a recording. A
 * stopped recording saves in the background without reopening the window.
 */
export function RecordingWindowHost({ tenantId }: { tenantId: string }) {
  const livekit = useOptionalVoiceControl();
  const { open } = useRecordingWindow();
  const status = livekit?.captureState?.status;
  const running = Boolean(status && !notRunningStatuses.has(status));
  if (!open && !running) return null;
  return (
    <Suspense fallback={null}>
      <RecordingWindow tenantId={tenantId} />
    </Suspense>
  );
}

const notRunningStatuses = new Set<string>([
  "idle",
  "completed",
  "failed",
  "finalizing",
  "recovering",
  "permission_blocked",
  "processing",
  "processing_failed",
  "stop_pending",
]);
