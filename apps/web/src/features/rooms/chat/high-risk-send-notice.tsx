import { ChatComposerNotice } from "./chat-notice-bar";
import { useState } from "react";

export function highRiskSendBlockMessage(
  computerBlocked: boolean,
  currentTargetComputerId: string | undefined,
  pendingTargetComputerId: string | undefined,
) {
  if (!computerBlocked && pendingTargetComputerId === currentTargetComputerId)
    return undefined;
  return "The selected computer is unavailable or changed. Your draft was kept. Choose a computer and confirm again.";
}

export function highRiskSendErrorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : "The message could not be sent. Your draft was kept.";
}

export function HighRiskSendNotice({
  message,
  onDismiss,
}: {
  message: string | null;
  onDismiss: () => void;
}) {
  if (!message) return null;
  return (
    <ChatComposerNotice onDismiss={onDismiss} role="alert" tone="danger">
      {message}
    </ChatComposerNotice>
  );
}

export function useHighRiskSendNotice() {
  const [message, setMessage] = useState<string | null>(null);
  return {
    message,
    setMessage,
    notice: (
      <HighRiskSendNotice
        message={message}
        onDismiss={() => setMessage(null)}
      />
    ),
  };
}

export function shouldMountModelRecoverySlot(
  memoryOnly: boolean | undefined,
  hasLocalQueueItems: boolean,
  hasStoredQueue: boolean,
  currentRunFailed: boolean,
  latestRunAborted: boolean,
) {
  return (
    !memoryOnly &&
    (hasLocalQueueItems ||
      hasStoredQueue ||
      currentRunFailed ||
      latestRunAborted)
  );
}
