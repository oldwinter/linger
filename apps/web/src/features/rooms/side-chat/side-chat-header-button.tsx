import {
  ArrowDown01Icon,
  Clock04Icon,
  GitBranchIcon,
} from "@hugeicons/core-free-icons";

import { ActionMenu, type MenuSection } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { sideChatMessages } from "./side-chat.messages";
import { sideChatShortcutLabel } from "./side-chat-shortcut";

export interface ArchivedSideChatOption {
  readonly id: string;
  readonly title: string;
}

interface SideChatHeaderButtonProps {
  archivedSideChats?: readonly ArchivedSideChatOption[];
  compact: boolean;
  creating: boolean;
  /** Narrow mobile headers collapse the split button into a single menu trigger. */
  menuOnly?: boolean;
  onCreate: () => void;
  onOpenArchivedSideChat?: (sideChatId: string) => void;
}

export function SideChatHeaderButton({
  archivedSideChats = [],
  compact,
  creating,
  menuOnly = false,
  onCreate,
  onOpenArchivedSideChat,
}: SideChatHeaderButtonProps) {
  const t = useT();
  const shortcut = sideChatShortcutLabel();
  const tooltip = t(sideChatMessages.newSideChatTooltip, {
    shortcut,
  });

  const sections: MenuSection[] = [
    {
      items: [
        {
          description: t(sideChatMessages.newSideChatDescription),
          disabled: creating,
          icon: <Icon icon={GitBranchIcon} size={14} />,
          id: "side-chat-new",
          label: t(sideChatMessages.newSideChatAction),
          onSelect: onCreate,
          shortcut,
        },
      ],
      label: t(sideChatMessages.sideChatBranchesSection),
    },
    {
      items:
        archivedSideChats.length > 0 && onOpenArchivedSideChat
          ? [
              {
                children: archivedSideChats.map((item) => ({
                  icon: <Icon icon={Clock04Icon} size={14} />,
                  id: `archived-side-chat:${item.id}`,
                  label: item.title,
                  onSelect: () => onOpenArchivedSideChat(item.id),
                })),
                description: t(
                  sideChatMessages.viewArchivedSideChatsDescription,
                ),
                icon: <Icon icon={Clock04Icon} size={14} />,
                id: "side-chat-view-archived",
                label: t(sideChatMessages.viewArchivedSideChats, {
                  count: archivedSideChats.length,
                }),
                voiceRisk: "never",
              },
            ]
          : [
              {
                disabled: true,
                icon: <Icon icon={Clock04Icon} size={14} />,
                id: "side-chat-archived-empty",
                label: t(sideChatMessages.archivedEmpty),
                voiceRisk: "never",
              },
            ],
      label: t(sideChatMessages.historyReadOnlySection),
    },
  ];

  if (menuOnly) {
    return (
      <ActionMenu
        buttonClassName="flex size-8 shrink-0 items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink aria-expanded:bg-app-hover aria-expanded:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        label={t(sideChatMessages.sideChatMenuAria)}
        menuClassName="app-popover-card fixed z-[100] w-[280px] p-1"
        placement="bottom-end"
        sections={sections}
        trigger={<Icon icon={GitBranchIcon} size={15} />}
        triggerTestId="side-chat-menu-trigger"
      />
    );
  }

  return (
    <div
      className="inline-flex shrink-0 items-center rounded-lg"
      data-testid="side-chat-split-button"
    >
      <Button
        aria-keyshortcuts="Meta+Alt+S Control+Alt+S"
        aria-label={t(sideChatMessages.newSideChatAria)}
        className={
          compact ? "rounded-r-none!" : "gap-1! px-1.5! rounded-r-none!"
        }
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
      <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border/50" />
      <ActionMenu
        buttonClassName={
          compact
            ? "flex h-8 w-5 shrink-0 items-center justify-center rounded-l-none rounded-r-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink aria-expanded:bg-app-hover aria-expanded:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            : "flex size-8 shrink-0 items-center justify-center rounded-l-none rounded-r-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink aria-expanded:bg-app-hover aria-expanded:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        }
        label={t(sideChatMessages.sideChatMenuAria)}
        menuClassName="app-popover-card fixed z-[100] w-[280px] p-1"
        placement="bottom-end"
        sections={sections}
        trigger={<Icon icon={ArrowDown01Icon} size={13} />}
        triggerTestId="side-chat-menu-trigger"
      />
    </div>
  );
}
