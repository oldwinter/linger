import {
  AlarmClockIcon,
  Attachment01Icon,
  CheckListIcon,
  ComputerTerminal01Icon,
  Folder01Icon,
  PlayIcon,
  PlusSignIcon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode } from "react";

import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { crewEntryMessages as crewEntry } from "@/features/crew/crew-entry.messages";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { onboardingLxEntryMessages } from "@/features/onboarding-lx/onboarding-lx-entry.messages";
import {
  teachTaskEntryMessages,
  useOptionalTeachTask,
  useRoomTeachTask,
} from "@/features/teach-task/entry";
import { useT } from "@/i18n/use-translation";

import type { RoomTool } from "./discovery";
import { interfaceLayoutMessages as lm } from "./interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "./layout-policy";
import { modeMessages as m } from "./mode.messages";
import {
  CHOOSE_WORKING_FOLDER_EVENT,
  hasDesktopWorkingFolderBridge,
} from "./working-folder-entry";
import { useInterfaceMode } from "./workspace-context";

function toolMenuIcon(tool: RoomTool) {
  switch (tool) {
    case "routines":
      return <Icon icon={AlarmClockIcon} size={14} />;
    case "agentTasks":
      return <Icon icon={CheckListIcon} size={14} />;
    case "terminals":
      return <Icon icon={ComputerTerminal01Icon} size={14} />;
    case "collaboration":
      return <Icon icon={UserGroupIcon} size={14} />;
  }
}

function useTools(): Array<{
  icon: ReactNode;
  id: string;
  label: string;
  onSelect: () => void;
}> {
  const mode = useInterfaceMode();
  const policy = resolveLayoutPolicyFromContext(mode);
  const t = useT();
  const routinesEnabled = useCoreModuleEnabled("routines-proactive");
  const terminalWorkspaceEnabled = useCoreModuleEnabled("terminal-workspace");
  const tools: RoomTool[] = [];
  if (routinesEnabled) tools.push("routines");
  tools.push("agentTasks");
  if (policy.showComposerTerminalAction && terminalWorkspaceEnabled) {
    tools.push("terminals");
  }
  if (!mode?.inChat) return [];
  if (policy.showEngineeringNavItems && !mode.direct) {
    tools.push("collaboration");
  }
  return [
    ...tools.map((tool) => ({
      icon: toolMenuIcon(tool),
      id: `composer-tool:${tool}`,
      label: t(m[tool]),
      onSelect: () => mode.setRequest({ tool }),
    })),
    {
      icon: <Icon icon={UserGroupIcon} size={14} />,
      id: "composer-tool:new-group",
      label: t(m.newGroup),
      onSelect: mode.createRoom,
    },
  ];
}

export function ComposerTools({ attach }: { attach: () => void }) {
  const t = useT();
  const mode = useInterfaceMode();
  const policy = resolveLayoutPolicyFromContext(mode);
  const tools = useTools();
  const teachTask = useOptionalTeachTask();
  const showWorkingFolder = Boolean(
    policy.showWorkingFolderHeaderEntry &&
    mode?.direct &&
    hasDesktopWorkingFolderBridge(),
  );
  const currentChatItems: ActionMenuItem[] = [
    {
      icon: <Icon icon={Attachment01Icon} size={14} />,
      id: "composer-attach",
      label: t(m.attach),
      onSelect: attach,
    },
    ...(showWorkingFolder
      ? [
          {
            icon: <Icon icon={Folder01Icon} size={14} />,
            id: "composer-working-folder",
            label: t(lm.composerWorkingFolderAction),
            onSelect: () => {
              window.dispatchEvent(
                new CustomEvent(CHOOSE_WORKING_FOLDER_EVENT, {
                  cancelable: true,
                }),
              );
            },
          },
        ]
      : []),
    ...(teachTask
      ? [
          {
            icon: <Icon icon={PlayIcon} size={14} />,
            id: "composer-teach-task",
            label: t(teachTaskEntryMessages.actionLabel),
            onSelect: () => teachTask.openStudio({ entry: "composer_menu" }),
            shortcut: t(teachTaskEntryMessages.slashCommand),
          },
        ]
      : []),
  ];
  const sections: MenuSection[] = [
    {
      items: currentChatItems,
      label: t(m.composerCurrentChatSection),
    },
    ...(tools.length > 0
      ? [
          {
            items: tools,
            label: t(m.composerToolsSection),
          },
        ]
      : []),
  ];
  return (
    <ActionMenu
      label={t(m.add)}
      placement="top-start"
      sections={sections}
      trigger={<Icon icon={PlusSignIcon} size={16} />}
    />
  );
}

export function useModeMenu(roomId?: string, directAgentActorId?: string) {
  const openTeachTask = useRoomTeachTask(roomId, directAgentActorId);
  const t = useT();
  const mode = useInterfaceMode();
  const simple = Boolean(mode?.simple);

  // Both Everyday and Engineering modes host symmetric interface layout
  // switches in AccountMenu, Cmd+K, Settings > General, and Desktop Tray; the
  // Room overflow menu stays dedicated to conversation, notifications, and
  // right-panel workspace controls in both modes.
  const groupTeachAction: ActionMenuItem | undefined =
    !directAgentActorId && openTeachTask
      ? {
          icon: <Icon icon={PlayIcon} size={14} />,
          id: "room-teach-task",
          label: t(teachTaskEntryMessages.actionLabel),
          onSelect: () => openTeachTask("composer_menu"),
          trailing: (
            <kbd
              aria-hidden="true"
              className="rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
            >
              {t(teachTaskEntryMessages.slashCommand)}
            </kbd>
          ),
        }
      : undefined;

  return {
    groupTeachAction,
    items: [] as ActionMenuItem[],
    onOpenChange: undefined as ((open: boolean) => void) | undefined,
    simple,
  };
}

export function ModeCommands({
  query,
  close,
}: {
  query: string;
  close: () => void;
}) {
  const t = useT();
  const mode = useInterfaceMode();
  const onboarding = useOptionalOnboardingLx();
  const companionMeshEnabled = useCoreModuleEnabled("companion-mesh");
  const tools = useTools();
  if (!mode) return null;
  const items = [
    {
      label: t(
        mode.simple ? lm.switchToEngineeringFull : lm.switchToEverydayFull,
      ),
      onSelect: () => mode.choose(mode.simple ? "expert" : "simple"),
    },
    ...(!mode.simple && mode.openCrewOrganizer
      ? [
          {
            label: t(crewEntry.organizeMyCrew),
            onSelect: () => mode.openCrewOrganizer?.({ entry: "manual" }),
          },
        ]
      : []),
    ...(onboarding
      ? [
          ...(companionMeshEnabled
            ? [
                {
                  label: t(onboardingLxEntryMessages.pairPhoneLabel),
                  onSelect: () => onboarding.openPhonePairing(),
                },
              ]
            : []),
          {
            label: t(onboardingLxEntryMessages.guideLabel),
            onSelect: () => onboarding.openGuide({ mode: "revisit" }),
          },
        ]
      : []),
    ...tools,
  ].filter((item) =>
    item.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-1 border-b border-border px-3 py-2">
      {items.map((item) => (
        <Button
          key={item.label}
          size="compact"
          tone="secondary"
          onClick={() => {
            close();
            item.onSelect();
          }}
        >
          {item.label}
        </Button>
      ))}
    </div>
  );
}

export { ReplyRhythmToggle } from "./reply-rhythm-toggle";
