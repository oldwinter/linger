import {
  Add01Icon,
  BotIcon,
  FolderAddIcon,
  PlusSignIcon,
  Shield01Icon,
  SparklesIcon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";

import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { crewEntryMessages as cm } from "@/features/crew/crew-entry.messages";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { useT } from "@/i18n/use-translation";

import { temporaryChatMessages as temporary } from "@/features/rooms/ephemeral-chat-lingerx/ephemeral-chat-lingerx.messages";
import { roomListMessages } from "./room-list.messages";

/** The 32px plus beside a navigation group title (AGENTS and ROOMS). */
export const navPlusButtonClass =
  "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-accent hover:text-accent-foreground active:scale-[0.85] active:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-11";

export function AgentCreateMenu({
  everyday = false,
  onCreateAgent,
  onCreateHelper,
  onCreateRoom,
  onTemporaryChat,
  onCreateSection,
  onOrganizeCrew,
}: {
  everyday?: boolean;
  onCreateAgent: () => void;
  onCreateHelper?: () => void;
  onCreateRoom: () => void;
  onTemporaryChat?: () => void;
  onCreateSection?: () => void;
  onOrganizeCrew?: () => void;
}) {
  const t = useT();
  const createItems: ActionMenuItem[] = [
    ...(onCreateHelper
      ? [
          {
            description: t(roomListMessages.newHelperDescription),
            icon: <Icon icon={SparklesIcon} size={14} />,
            id: "create-helper",
            label: t(helperUiMsg.newHelper),
            onSelect: onCreateHelper,
          },
        ]
      : []),
    ...(everyday
      ? []
      : [
          {
            description: t(roomListMessages.createAgentDescription),
            icon: <Icon icon={BotIcon} size={14} />,
            id: "create-agent",
            label: t(roomListMessages.createAgent),
            onSelect: onCreateAgent,
          },
        ]),
    {
      description: t(roomListMessages.createRoomDescription),
      icon: <Icon icon={UserGroupIcon} size={14} />,
      id: "create-room",
      label: t(roomListMessages.createRoom),
      onSelect: onCreateRoom,
    },
    ...(onTemporaryChat
      ? [
          {
            description: t(temporary.detail),
            icon: <Icon icon={Shield01Icon} size={14} />,
            id: "temporary-chat",
            label: t(temporary.start),
            onSelect: onTemporaryChat,
          },
        ]
      : []),
  ];

  const organizeItems: ActionMenuItem[] = [
    ...(onCreateSection
      ? [
          {
            icon: <Icon icon={FolderAddIcon} size={14} />,
            id: "sidebar-new-section",
            label: t(roomListMessages.newSection),
            onSelect: onCreateSection,
            testId: "sidebar-new-section-item",
          },
        ]
      : []),
    ...(onOrganizeCrew
      ? [
          {
            icon: <Icon icon={Add01Icon} size={14} />,
            id: "sidebar-organize-crew",
            label: t(cm.organizeMyCrew),
            onSelect: onOrganizeCrew,
            testId: "sidebar-organize-crew-item",
          },
        ]
      : []),
  ];

  const sections: MenuSection[] = [
    {
      items: createItems,
      label:
        organizeItems.length > 0
          ? t(roomListMessages.createSectionLabel)
          : undefined,
    },
    ...(organizeItems.length > 0
      ? [
          {
            items: organizeItems,
            label: t(roomListMessages.organizeSidebarSection),
          },
        ]
      : []),
  ];

  return (
    <ActionMenu
      buttonClassName={navPlusButtonClass}
      label={t(roomListMessages.createChat)}
      menuClassName="app-popover-card agent-create-menu fixed z-[100] min-w-[260px] max-w-[312px] p-1"
      placement="right-start"
      sections={sections}
      trigger={<Icon icon={PlusSignIcon} size={16} />}
    />
  );
}
