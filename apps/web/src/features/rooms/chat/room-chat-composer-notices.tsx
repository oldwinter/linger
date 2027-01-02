import { useState } from "react";

import { useT } from "@/i18n/use-translation";

import { ChatComposerNotice, ChatNoticeRetryButton } from "./chat-notice-bar";
import { composerMessages } from "./composer.messages";

interface RoomChatComposerNoticesProps {
  agentDirectoryError: boolean;
  dismissed?: boolean;
  errorKey?: number;
  onDismiss?: () => void;
  onRetryAgents: () => void;
}

export function RoomChatComposerNotices({
  agentDirectoryError,
  dismissed,
  errorKey = 0,
  onDismiss,
  onRetryAgents,
}: RoomChatComposerNoticesProps) {
  const t = useT();
  const [localDismissedKey, setLocalDismissedKey] = useState<
    number | undefined
  >();
  if (!agentDirectoryError && localDismissedKey !== undefined) {
    setLocalDismissedKey(undefined);
  }
  const isDismissed =
    dismissed !== undefined ? dismissed : localDismissedKey === errorKey;
  if (!agentDirectoryError || isDismissed) return null;
  return (
    <ChatComposerNotice
      action={<ChatNoticeRetryButton onClick={onRetryAgents} />}
      onDismiss={() => {
        if (onDismiss) {
          onDismiss();
        } else {
          setLocalDismissedKey(errorKey);
        }
      }}
      role="alert"
      tone="danger"
    >
      {t(composerMessages.agentsUnavailable)}
    </ChatComposerNotice>
  );
}
