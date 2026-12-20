import {
  Clock04Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  FolderTransferIcon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
} from "@hugeicons/core-free-icons";
import { Spinner } from "@/components/ui/spinner";
import { Icon } from "@/components/ui/icon";
import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { libraryMessages } from "@/features/library/library.messages";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { documentPageMessages as m } from "./document-page.messages";

export interface RoomDocumentMenuActions {
  busy?: boolean;
  canDelete?: boolean;
  canDuplicate?: boolean;
  canExport?: boolean;
  canUseVersion: boolean;
  onCopyLink: () => void;
  onRename?: () => void;
  canRename?: boolean;
  onDelete: () => void;
  onDuplicate: () => void;
  onExport: () => void;
  onShowHistory?: () => void;
  onCopyToMyDocuments?: () => void;
}

export function DocumentActionsMenu({
  actions,
  contextOnly = false,
  label,
  buttonClassName = "flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
}: {
  actions: RoomDocumentMenuActions;
  contextOnly?: boolean;
  label?: string;
  buttonClassName?: string;
}) {
  const t = useT();
  const canExport = actions.canExport ?? actions.canUseVersion;
  const canDuplicate = actions.canDuplicate ?? actions.canUseVersion;
  const canDelete = actions.canDelete ?? true;

  const primaryItems: ActionMenuItem[] = !contextOnly
    ? [
        {
          disabled: actions.busy,
          icon: <Icon icon={Copy01Icon} size={14} />,
          id: "doc-copy-link",
          label: t(libraryMessages.copyLink),
          onSelect: actions.onCopyLink,
        },
        ...(actions.onRename
          ? [
              {
                disabled: actions.busy || !actions.canRename,
                icon: <Icon icon={PencilEdit01Icon} size={14} />,
                id: "doc-rename",
                label: t(libraryMessages.rename),
                onSelect: actions.onRename,
              },
            ]
          : []),
        {
          disabled: actions.busy || !canExport,
          icon: <Icon icon={Download04Icon} size={14} />,
          id: "doc-download",
          label: t(libraryMessages.download),
          onSelect: actions.onExport,
        },
      ]
    : [];

  const copyAndHistoryItems: ActionMenuItem[] = [
    ...(!contextOnly
      ? [
          {
            description: t(libraryMessages.duplicateDescription),
            disabled: actions.busy || !canDuplicate,
            icon: <Icon icon={Copy01Icon} size={14} />,
            id: "doc-duplicate",
            label: t(libraryMessages.duplicate),
            onSelect: actions.onDuplicate,
          },
        ]
      : []),
    ...(actions.onCopyToMyDocuments
      ? [
          {
            description: t(libraryMessages.copyToMyDocumentsDescription),
            disabled: actions.busy || !canDuplicate,
            icon: <Icon icon={FolderTransferIcon} size={14} />,
            id: "doc-copy-to-my-pages",
            label: t(libraryMessages.copyToMyDocuments),
            onSelect: actions.onCopyToMyDocuments,
          },
        ]
      : []),
    ...(actions.onShowHistory
      ? [
          {
            disabled: actions.busy,
            icon: <Icon icon={Clock04Icon} size={14} />,
            id: "doc-page-history",
            label: t(m.pageHistory),
            onSelect: actions.onShowHistory,
          },
        ]
      : []),
  ];

  const dangerItems: ActionMenuItem[] = !contextOnly
    ? [
        {
          danger: true,
          disabled: actions.busy || !canDelete,
          icon: <Icon icon={Delete02Icon} size={14} />,
          id: "doc-delete",
          label: t(commonMessages.delete),
          onSelect: actions.onDelete,
          voiceRisk: "never" as const,
        },
      ]
    : [];

  const sections: MenuSection[] = [
    ...(primaryItems.length > 0 ? [{ items: primaryItems }] : []),
    ...(copyAndHistoryItems.length > 0 ? [{ items: copyAndHistoryItems }] : []),
    ...(dangerItems.length > 0 ? [{ danger: true, items: dangerItems }] : []),
  ];

  return (
    <ActionMenu
      buttonClassName={buttonClassName}
      label={label ?? t(m.moreActions)}
      menuClassName="app-popover-card fixed z-[100] w-[256px] p-1"
      sections={sections}
      trigger={
        actions.busy ? (
          <Spinner size={16} />
        ) : (
          <Icon icon={MoreHorizontalIcon} />
        )
      }
    />
  );
}
