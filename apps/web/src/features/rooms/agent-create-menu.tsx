import {
  BotIcon,
  PlusSignIcon,
  SparklesIcon,
  Upload01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";

import { ActionMenu } from "@/components/ui/action-menu";
import { helperSurfaceMessages as helpersMessages } from "@/features/helpers/helper-surface.messages";
import { useT } from "@/i18n/use-translation";

import { roomListMessages } from "./room-list.messages";

/** The 32px plus beside a navigation group title (AGENTS and ROOMS). */
export const navPlusButtonClass =
  "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-accent hover:text-accent-foreground active:scale-[0.85] active:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-11";

export function AgentCreateMenu({
  onCreateAgent,
  onCreateHelper,
  onCreateRoom,
  onImportAgentPackage,
}: {
  onCreateAgent: () => void;
  onCreateHelper?: () => void;
  onCreateRoom: () => void;
  onImportAgentPackage?: () => void;
}) {
  const t = useT();
  return (
    <ActionMenu
      label={t(roomListMessages.createChat)}
      menuClassName="app-popover-card agent-create-menu fixed z-[100] min-w-[232px] max-w-[300px] p-1"
      placement="right-start"
      buttonClassName={navPlusButtonClass}
      trigger={<Icon icon={PlusSignIcon} size={16} />}
      items={[
        ...(onCreateHelper
          ? [
              {
                label: t(helpersMessages.newHelper),
                icon: <Icon icon={SparklesIcon} size={14} />,
                onSelect: onCreateHelper,
              },
            ]
          : []),
        {
          label: t(roomListMessages.createAgent),
          icon: <Icon icon={BotIcon} size={14} />,
          onSelect: onCreateAgent,
        },
        ...(onImportAgentPackage
          ? [
              {
                label: t(roomListMessages.importAgentPackage),
                icon: <Icon icon={Upload01Icon} size={14} />,
                onSelect: onImportAgentPackage,
              },
            ]
          : []),
        {
          label: t(roomListMessages.createRoom),
          icon: <Icon icon={UserGroupIcon} size={14} />,
          onSelect: onCreateRoom,
        },
      ]}
    />
  );
}
