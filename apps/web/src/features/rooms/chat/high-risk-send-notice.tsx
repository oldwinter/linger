import { ChatComposerNotice } from "./chat-notice-bar";
import { useTranslation } from "@/i18n/use-translation";
import { useEffect, useState } from "react";
import { computerCopy } from "./target-computer/computer-copy";

export function highRiskSendBlockMessage(
  computerBlocked: boolean,
  currentTargetComputerId: string | undefined,
  pendingTargetComputerId: string | undefined,
  language: string,
) {
  if (!computerBlocked && pendingTargetComputerId === currentTargetComputerId)
    return undefined;
  return computerCopy(language).highRiskTargetChanged;
}

export function highRiskSendErrorMessage(error: unknown, language: string) {
  return error instanceof Error
    ? error.message
    : computerCopy(language).highRiskSendError;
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

export function useHighRiskSendNotice(scopeKey?: string) {
  const { language } = useTranslation();
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    setMessage(null);
  }, [scopeKey]);
  return {
    language,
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
