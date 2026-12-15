import { lazy, Suspense } from "react";

import { useCoreModuleEnabled } from "@/features/core-modules/core-modules-context";
import { useOptionalVoiceModeSession } from "./voice-mode-session";

const VoiceCallShellCapsule = lazy(() => import("./voice-call-shell-capsule"));

/** Loads the compact topbar call capsule only while a voice call is active. */
export function VoiceCallCapsuleHost({
  anotherMeActorId,
}: {
  readonly anotherMeActorId?: string;
}) {
  const voiceEnabled = useCoreModuleEnabled("voice-transcription");
  const session = useOptionalVoiceModeSession()?.session;
  if (!voiceEnabled || !session || session.closing) return null;
  return (
    <Suspense fallback={null}>
      <VoiceCallShellCapsule anotherMeActorId={anotherMeActorId} />
    </Suspense>
  );
}
