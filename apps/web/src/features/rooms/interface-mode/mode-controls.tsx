import {
  AlarmClockIcon,
  Archive02Icon,
  ArrowLeft01Icon,
  Attachment01Icon,
  Cancel01Icon,
  CheckListIcon,
  Clock01Icon,
  ComputerTerminal01Icon,
  LayoutTwoColumnIcon,
  Message01Icon,
  PlayIcon,
  PlusSignIcon,
  Search01Icon,
  Settings01Icon,
  Shield01Icon,
  SidebarLeftIcon,
  SparklesIcon,
  Tick02Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { desktopPlatform } from "@/app/desktop-shell";
import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { crewEntryMessages as crewEntry } from "@/features/crew/crew-entry.messages";
import { isMacLikePlatform } from "@/features/search/search-shortcut";
import { useT } from "@/i18n/use-translation";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { ChannelBrandIcon } from "../channel-icon";
import { channelDisplayName } from "../side-chat/another-me-channels-lingerx/channel-registry";
import { activityTimestamp } from "../sidebar-organization/sidebar-organization";
import type { useRoomActivity } from "../use-room-activity";
import { roomListMessages } from "../room-list.messages";
import { roomChatPath } from "../room-routes";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { onboardingLxEntryMessages } from "@/features/onboarding-lx/onboarding-lx-entry.messages";
import {
  teachTaskEntryMessages,
  useOptionalTeachTask,
  useRoomTeachTask,
} from "@/features/teach-task/entry";
import { useInterfaceMode } from "./workspace-context";
import { temporaryChatMessages as temporary } from "@/features/rooms/ephemeral-chat-lingerx/ephemeral-chat-lingerx.messages";
import { modeMessages as m } from "./mode.messages";
import type { RoomTool } from "./discovery";

export function RecentChats({
  activity,
  rooms,
  tenantId,
  pending,
  onActions,
  onSearch,
}: {
  activity: ReturnType<typeof useRoomActivity>;
  rooms: TeamHubRoomListItem[];
  tenantId: string;
  pending: number;
  onActions: () => void;
  onSearch: () => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const mode = useInterfaceMode();
  const { runningRoomIds, failedRoomIds, runningTasksByRoom } = activity;
  const recent = useMemo(() => {
    const running = new Set(runningRoomIds);
    const failed = new Set(failedRoomIds);
    return [...rooms]
      .filter((room) => !room.archived_at && !room.direct_peer_archived)
      .sort((a, b) => activityTimestamp(b) - activityTimestamp(a))
      .map((room) => ({
        icon: room.channel ? (
          <ChannelBrandIcon
            channel={room.channel}
            className="rounded-[3px]"
            size={14}
          />
        ) : (
          <Icon icon={Message01Icon} size={14} />
        ),
        id: `recent-room:${room.id}`,
        label: room.channel
          ? channelDisplayName(room.channel, t, room.name)
          : room.direct_peer?.display_name || room.name,
        trailing:
          running.has(room.id) || runningTasksByRoom.has(room.id)
            ? t(roomListMessages.workingNow)
            : failed.has(room.id)
              ? t(roomListMessages.lastRunFailed)
              : undefined,
        onSelect: () => void navigate(roomChatPath(tenantId, room.id)),
      }));
  }, [
    rooms,
    runningRoomIds,
    failedRoomIds,
    runningTasksByRoom,
    t,
    navigate,
    tenantId,
  ]);
  const archivedCount = mode?.archivedHelpersCount ?? 0;
  const quickActionItems: ActionMenuItem[] = [
    ...(mode?.createHelper
      ? [
          {
            id: "action:new-helper",
            label: t(helperUiMsg.newHelper),
            icon: <Icon icon={SparklesIcon} size={14} />,
            onSelect: mode.createHelper,
          },
        ]
      : []),
    {
      id: "action:temporary-chat",
      label: t(temporary.start),
      icon: <Icon icon={Shield01Icon} size={14} />,
      onSelect: () =>
        void navigate(`/t/${encodeURIComponent(tenantId)}/temporary-chat`),
    },
    {
      id: "action:search",
      label: t(m.search),
      icon: <Icon icon={Search01Icon} size={14} />,
      onSelect: onSearch,
    },
    ...(mode?.openCrewOrganizer
      ? [
          {
            id: "action:organize-crew",
            label: t(crewEntry.organizeMyCrew),
            icon: <Icon icon={UserGroupIcon} size={14} />,
            onSelect: () => mode.openCrewOrganizer?.({ entry: "manual" }),
          },
        ]
      : []),
  ];
  const recentSections: MenuSection[] = [
    {
      items: quickActionItems,
      label: t(m.recentQuickActionsSection),
    },
    ...(recent.length > 0
      ? [
          {
            items: recent,
            label: t(m.recentConversationsSection),
          },
        ]
      : []),
    ...(mode?.openArchivedHelpers && archivedCount > 0
      ? [
          {
            items: [
              {
                id: "action:archived-helpers",
                label: t(helperUiMsg.archivedHelpersTitle),
                icon: <Icon icon={Archive02Icon} size={14} />,
                trailing: String(archivedCount),
                onSelect: mode.openArchivedHelpers,
                voiceRisk: "never" as const,
              },
            ],
            label: t(m.recentArchivedSection),
          },
        ]
      : []),
  ];
  return (
    <div
      className="flex min-w-0 shrink-0 items-center gap-1"
      data-desktop-no-drag=""
    >
      <ActionMenu
        label={t(m.recent)}
        placement="bottom-start"
        trigger={<Icon icon={SidebarLeftIcon} size={18} />}
        menuClassName="app-popover-card fixed z-[100] max-h-[70dvh] w-72 max-w-[90vw] overflow-auto p-1"
        sections={recentSections}
      />
      {mode?.createHelper ? (
        <Button
          size="compactIcon"
          tone="ghost"
          aria-label={t(helperUiMsg.newHelper)}
          title={t(helperUiMsg.newHelper)}
          onClick={mode.createHelper}
        >
          <Icon icon={PlusSignIcon} size={16} />
        </Button>
      ) : null}
      <Button
        aria-label={t(m.search)}
        className="max-sm:hidden"
        size="compactIcon"
        tone="ghost"
        title={t(m.search)}
        onClick={onSearch}
      >
        <Icon icon={Search01Icon} size={16} />
      </Button>
      {pending > 0 && (
        <Button size="compact" tone="secondary" onClick={onActions}>
          {t(m.pending, { count: pending })}
        </Button>
      )}
    </div>
  );
}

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
  const t = useT();
  const routinesEnabled = useCoreModuleEnabled("routines-proactive");
  const terminalWorkspaceEnabled = useCoreModuleEnabled("terminal-workspace");
  const tools: RoomTool[] = [];
  if (routinesEnabled) tools.push("routines");
  tools.push("agentTasks");
  if (terminalWorkspaceEnabled) tools.push("terminals");
  if (!mode?.inChat) return [];
  if (!mode.direct) tools.push("collaboration");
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
  const tools = useTools();
  const teachTask = useOptionalTeachTask();
  const currentChatItems: ActionMenuItem[] = [
    {
      icon: <Icon icon={Attachment01Icon} size={14} />,
      id: "composer-attach",
      label: t(m.attach),
      onSelect: attach,
    },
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

function settingsShortcutBadge(): string {
  const platform = desktopPlatform();
  return platform === "darwin" ||
    (platform === undefined && isMacLikePlatform())
    ? "⌘,"
    : "Ctrl ,";
}

export function useModeMenu(roomId?: string, directAgentActorId?: string) {
  const openTeachTask = useRoomTeachTask(roomId, directAgentActorId);
  const t = useT();
  const mode = useInterfaceMode();
  const [exploring, setExploring] = useState(false);

  // Expert Mode moves global entries (Interface mode, Pair Phone, Onboarding Guide)
  // to the bottom-left Account menu & Cmd+K, and Direct Agent teaching to the
  // topbar Agent identity capsule. Only Simple Mode keeps a compact 2-item
  // Mode & settings section here so Simple Mode stays strictly leaner than Expert.
  const simple = Boolean(mode?.simple);
  const items: ActionMenuItem[] = [];
  if (mode && simple) {
    const showExploreEntry = Boolean(mode.showExplore || exploring);
    items.push(
      {
        children: [
          ...(["simple", "expert"] as const).map((key) => {
            const isSelectedDefault =
              (mode.simple || mode.preview) === (key === "simple");
            return {
              checked: isSelectedDefault,
              id: `interface-mode:${key}`,
              label: t(m[key]),
              onSelect: () => mode.choose(key),
              trailing: isSelectedDefault ? (
                <Icon icon={Tick02Icon} size={14} />
              ) : undefined,
            };
          }),
          {
            id: showExploreEntry
              ? "interface-mode:explore"
              : "interface-mode:preview",
            label: t(showExploreEntry ? m.explore : m.preview),
            onSelect: () => mode.explore(),
            separatorBefore: true,
          },
        ],
        icon: <Icon icon={LayoutTwoColumnIcon} size={14} />,
        id: "mode-switch",
        label: t(m.mode),
      },
      {
        icon: <Icon icon={Settings01Icon} size={14} />,
        id: "mode-settings",
        label: t(m.settings),
        onSelect: mode.openSettings,
        shortcut: settingsShortcutBadge(),
      },
    );
  }

  // Group Rooms have no single Agent identity capsule on the left; keep
  // "Show Assistant How" reachable in Group Room conversation actions.
  const groupTeachAction: ActionMenuItem | undefined =
    !simple && !directAgentActorId && openTeachTask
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
    items,
    onOpenChange: (open: boolean) => {
      setExploring(open && Boolean(mode?.showExplore));
      if (open && mode?.showExplore) mode.markExplored();
    },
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
      label: t(mode.simple ? m.expert : m.simple),
      onSelect: () => mode.choose(mode.simple ? "expert" : "simple"),
    },
    ...(mode.openCrewOrganizer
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

export function SimpleNonChatBar() {
  const mode = useInterfaceMode();
  const t = useT();
  if (!mode?.simple || mode.inChat) return null;
  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/85 px-3 py-1.5 text-xs"
      data-desktop-no-drag=""
      data-testid="simple-non-chat-bar"
    >
      <Button
        onClick={mode.returnToChat}
        size="compact"
        tone="ghost"
        type="button"
      >
        <Icon icon={ArrowLeft01Icon} size={14} />
        <span>{t(m.backToChat)}</span>
      </Button>
      <Button
        onClick={() => mode.explore()}
        size="compact"
        tone="ghost"
        type="button"
      >
        {t(m.preview)}
      </Button>
    </div>
  );
}

export function PreviewBar() {
  const mode = useInterfaceMode();
  const t = useT();
  if (!mode?.preview) return null;
  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-border bg-card px-3 py-2 text-xs"
      data-desktop-no-drag=""
    >
      <span role="status" className="text-app-muted">
        {t(m.previewing)}
      </span>
      <Button size="compact" tone="ghost" onClick={mode.returnToChat}>
        {t(m.back)}
      </Button>
      <Button
        size="compact"
        tone="primary"
        onClick={() => mode.choose("expert")}
      >
        {t(m.persist)}
      </Button>
    </div>
  );
}

export function Invitation({ busy }: { busy: boolean }) {
  const mode = useInterfaceMode();
  const t = useT();
  const invite = mode?.invite;
  const safe = mode?.simple && !busy && !mode.busy;
  const eligible = safe && mode.reason;
  useEffect(() => {
    if (!eligible || !invite) return;
    function check() {
      if (
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"], [role="menu"], [aria-busy="true"], [data-approval-pending]',
        )
      )
        return;
      invite?.();
    }
    let timer = window.setTimeout(check, 2500);
    function postpone() {
      window.clearTimeout(timer);
      timer = window.setTimeout(check, 2500);
    }
    window.addEventListener("focus", postpone, true);
    window.addEventListener("keydown", postpone, true);
    window.addEventListener("pointerdown", postpone, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", postpone, true);
      window.removeEventListener("keydown", postpone, true);
      window.removeEventListener("pointerdown", postpone, true);
    };
  }, [eligible, invite]);
  if (!safe || !mode.invitation) return null;
  const reason = mode.invitation;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs">
      <Icon icon={Clock01Icon} size={15} />
      <span role="status" className="mr-auto">
        {t(
          reason === "routines"
            ? m.routineBenefit
            : reason === "terminals"
              ? m.terminalBenefit
              : m.teamBenefit,
        )}
      </span>
      <Button size="compact" tone="ghost" onClick={() => mode.choose("simple")}>
        {t(m.keep)}
      </Button>
      <Button size="compact" onClick={() => mode.explore(reason)}>
        {t(m.preview)}
      </Button>
      <Button
        size="compactIcon"
        tone="ghost"
        data-voice-close
        aria-label={t(commonMessages.close)}
        onClick={() => mode.choose("simple")}
      >
        <Icon icon={Cancel01Icon} size={14} />
      </Button>
    </div>
  );
}

export { ReplyRhythmToggle } from "./reply-rhythm-toggle";
