import { GitBranchIcon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { sideChatMessages } from "./side-chat.messages";
import { sideChatShortcutLabel } from "./side-chat-shortcut";

interface SideChatHeaderButtonProps {
  compact: boolean;
  creating: boolean;
  onCreate: () => void;
}

export function SideChatHeaderButton({
  compact,
  creating,
  onCreate,
}: SideChatHeaderButtonProps) {
  const t = useT();
  const tooltip = t(sideChatMessages.newSideChatTooltip, {
    shortcut: sideChatShortcutLabel(),
  });
  return (
    <Button
      aria-label={t(sideChatMessages.newSideChatAria)}
      aria-keyshortcuts="Meta+Alt+S Control+Alt+S"
      className={compact ? undefined : "gap-1! px-1.5!"}
      data-testid="side-chat-create-button"
      disabled={creating}
      loading={creating}
      onClick={onCreate}
      size={compact ? "compactIcon" : "compact"}
      title={tooltip}
      tone="ghost"
    >
      {!creating && <Icon icon={GitBranchIcon} size={14} />}
      {!compact ? <span>{t(sideChatMessages.newSideChat)}</span> : null}
    </Button>
  );
}
