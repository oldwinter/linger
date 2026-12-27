import {
  BubbleChatLockIcon,
  JudgeIcon,
  Layers01Icon,
  MagicWand01Icon,
} from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { showToast } from "@/components/ui/toast-store";
import { localJuryEntryMessages } from "@/features/local-jury/local-jury-entry.messages";
import { teachTaskEntryMessages } from "@/features/teach-task/teach-task-entry.messages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubActorRef,
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubRuntimeCommand,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import type { OpenBtwCabinInput } from "../../room-connectivity";
import {
  roomContextTelemetryQueryKey,
  roomMessagesQueryKey,
} from "../../room-queries";
import {
  createRoomSideChat,
  invalidateRoomSideChats,
} from "../../side-chat/side-chat-queries";
import { btwCabinShortcutLabel } from "../../side-chat/btw-side-cabin-shortcut";
import { btwSideCabinMessages } from "../../side-chat/btw-side-cabin.messages";
import { composerMessages } from "../composer.messages";
import { OPEN_COMPOSER_CONTEXT_GAUGE_EVENT } from "../composer-context-gauge";
import type { ComposerSlashCommand } from "../message-composer-references";
import {
  parseRuntimeSlashSubmission,
  type RuntimeSlashSubmissionResult,
} from "./parse-runtime-slash-submission";
import {
  buildLayer1RuntimeCatalog,
  buildSessionShortcutCommands,
  resolveLayer3GuidanceMessage,
  type Layer3GuidanceCategory,
} from "./runtime-slash-catalog";
import { runtimeSlashMessages as m } from "./runtime-slash.messages";

const COMPACT_SUPPORTED_RUNTIMES = new Set<string>([
  "pi",
  "claude",
  "codex",
  "antigravity",
]);

export type RuntimeSlashNotice =
  | {
      readonly kind: "info";
      readonly message: string;
      readonly settingsHref?: string;
    }
  | {
      readonly kind: "confirm_fresh_chat";
      readonly pending: boolean;
    };

export interface TargetRuntimeResolution {
  readonly agent?: TeamHubTenantAgent;
  readonly availableCommands?: readonly TeamHubRuntimeCommand[];
  readonly computerId?: string;
  readonly runtimeType?: TeamHubLocalRuntimeType;
}

type LocalComputerItem = TeamHubLocalComputerPage["items"][number];

/**
 * Resolves the target Agent's runtime type and dynamically advertised
 * `available_commands` from the cached `localComputers` inventory without
 * issuing any extra network requests or polling loops.
 */
export function resolveTargetAgentRuntime(input: {
  readonly agentRegistrations: ReadonlyMap<string, TeamHubTenantAgent>;
  readonly directAgentRegistration?: TeamHubTenantAgent;
  readonly localComputers?: readonly LocalComputerItem[];
  readonly mentionedAgents?: readonly TeamHubActorRef[];
  readonly roomMembers: readonly Pick<TeamHubRoomMember, "actor">[];
}): TargetRuntimeResolution {
  let targetAgent = input.directAgentRegistration;

  if (!targetAgent && input.mentionedAgents?.length) {
    const mentionedAgentActors = input.mentionedAgents.filter(
      (actor) => actor.kind === "agent",
    );
    if (mentionedAgentActors.length === 1) {
      targetAgent = input.agentRegistrations.get(mentionedAgentActors[0]!.id);
    }
  }

  if (!targetAgent) {
    const roomAgents = input.roomMembers
      .map((member) => member.actor)
      .filter((actor) => actor.kind === "agent");
    if (roomAgents.length === 1) {
      targetAgent = input.agentRegistrations.get(roomAgents[0]!.id);
    }
  }

  if (!targetAgent) return {};

  const placement = targetAgent.runtime?.placement;
  if (placement?.type !== "local") {
    return { agent: targetAgent };
  }

  const runtimeType = placement.runtime_type;
  const computerId = placement.computer_id;
  const computer = input.localComputers?.find(
    (item) => item.computer_id === computerId,
  );
  const runtimeInfo = computer?.runtimes?.find(
    (item) => item.type === runtimeType,
  );

  return {
    agent: targetAgent,
    availableCommands: runtimeInfo?.available_commands,
    computerId,
    runtimeType,
  };
}

export interface UseRoomRuntimeSlashCommandsInput {
  readonly activeSteerableAgentId: string | null;
  readonly agentRegistrations: ReadonlyMap<string, TeamHubTenantAgent>;
  readonly agentWorking: boolean;
  readonly client: TeamHubClient;
  readonly currentActorId?: string;
  readonly directAgentRegistration?: TeamHubTenantAgent;
  readonly focusComposer: () => void;
  readonly localComputers?: readonly LocalComputerItem[];
  readonly localJuryEnabled: boolean;
  readonly navigate: (
    to: string,
    options?: { state?: Record<string, unknown> },
  ) => void | Promise<void>;
  readonly openBtwCabin?: (input?: OpenBtwCabinInput) => void;
  readonly openJuryDialog: (seedTopic?: string) => void;
  readonly openManageSkills: () => void;
  readonly openModelSwitcher: () => void;
  readonly openTeachTaskFromComposer?:
    | ((source: "composer_slash") => void)
    | null;
  readonly queryClient: QueryClient;
  readonly room: TeamHubRoom;
  readonly roomId: string;
  readonly roomMembers: readonly Pick<TeamHubRoomMember, "actor">[];
  /** Optional scope discriminator (e.g. thread root ID) so switches reset state. */
  readonly scopeDiscriminator?: string;
  readonly simpleMode: boolean;
  readonly tenantId: string;
}

export function useRoomRuntimeSlashCommands({
  activeSteerableAgentId,
  agentRegistrations,
  agentWorking,
  client,
  currentActorId,
  directAgentRegistration,
  focusComposer,
  localComputers,
  localJuryEnabled,
  navigate,
  openBtwCabin,
  openJuryDialog,
  openManageSkills,
  openModelSwitcher,
  openTeachTaskFromComposer,
  queryClient,
  room,
  roomId,
  roomMembers,
  scopeDiscriminator = "",
  simpleMode,
  tenantId,
}: UseRoomRuntimeSlashCommandsInput) {
  const t = useT();
  const [notice, setNotice] = useState<RuntimeSlashNotice | null>(null);
  const mountedRef = useRef(true);
  const scopeEpochRef = useRef(0);
  const activeScopeRef = useRef({ roomId, scopeDiscriminator, tenantId });
  const compactInFlightRef = useRef(false);
  const freshChatInFlightRef = useRef(false);

  // Track mount lifecycle (StrictMode-safe) and invalidate in-flight scopes on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
    };
  }, []);

  // Reset scope epoch, in-flight locks, and notices whenever tenant, room, or thread changes.
  useEffect(() => {
    const prev = activeScopeRef.current;
    if (
      prev.tenantId !== tenantId ||
      prev.roomId !== roomId ||
      prev.scopeDiscriminator !== scopeDiscriminator
    ) {
      activeScopeRef.current = { roomId, scopeDiscriminator, tenantId };
      scopeEpochRef.current += 1;
      compactInFlightRef.current = false;
      freshChatInFlightRef.current = false;
      setNotice(null);
    }
  }, [roomId, scopeDiscriminator, tenantId]);

  const targetRuntime = useMemo(
    () =>
      resolveTargetAgentRuntime({
        agentRegistrations,
        directAgentRegistration,
        localComputers,
        roomMembers,
      }),
    [agentRegistrations, directAgentRegistration, localComputers, roomMembers],
  );

  const clearNotice = useCallback(() => {
    setNotice(null);
  }, []);

  const dismissNotice = useCallback(() => {
    setNotice(null);
    focusComposer();
  }, [focusComposer]);

  const canManageDirectModel = Boolean(
    directAgentRegistration &&
    currentActorId &&
    directAgentRegistration.created_by?.id === currentActorId,
  );

  const canStartFreshChat =
    room.participation !== "left" && !room.archived_at && !room.channel;
  const freshChatParentRoomId =
    room.side_chat_of_room_id ?? room.parent_room_id ?? roomId;

  const handleCompact = useCallback(() => {
    if (compactInFlightRef.current) return;
    if (agentWorking) {
      setNotice({ kind: "info", message: t(m.compactBusy) });
      return;
    }
    const targetAgent = targetRuntime.agent;
    const runtimeType = targetRuntime.runtimeType;
    if (
      !targetAgent ||
      !runtimeType ||
      !COMPACT_SUPPORTED_RUNTIMES.has(runtimeType)
    ) {
      setNotice({ kind: "info", message: t(m.compactUnavailable) });
      return;
    }
    const originTenantId = tenantId;
    const originRoomId = roomId;
    const originScopeDiscriminator = scopeDiscriminator;
    const originEpoch = scopeEpochRef.current;
    const isScopeCurrent = () =>
      mountedRef.current &&
      scopeEpochRef.current === originEpoch &&
      activeScopeRef.current.tenantId === originTenantId &&
      activeScopeRef.current.roomId === originRoomId &&
      activeScopeRef.current.scopeDiscriminator === originScopeDiscriminator;

    compactInFlightRef.current = true;
    showToast({ message: t(m.compactStarted), tone: "neutral" });
    void teamHubData(
      client.api.POST("/v0/rooms/{roomId}/context-compact", {
        params: { path: { roomId: originRoomId } },
        body: {
          action: "compact",
          agent_actor_id: targetAgent.actor.id,
        },
      }),
    )
      .then(async (result) => {
        if (result.status === "compacted") {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: roomContextTelemetryQueryKey(
                originTenantId,
                originRoomId,
              ),
            }),
            queryClient.invalidateQueries({
              queryKey: roomMessagesQueryKey(originTenantId, originRoomId),
            }),
          ]);
          if (!isScopeCurrent()) return;
          setNotice(null);
          showToast({ message: t(m.compactDone), tone: "success" });
        } else if (result.status === "nothing_to_compact") {
          if (!isScopeCurrent()) return;
          setNotice({ kind: "info", message: t(m.compactNothing) });
        } else if (result.status === "busy") {
          if (!isScopeCurrent()) return;
          setNotice({ kind: "info", message: t(m.compactBusy) });
        } else {
          if (!isScopeCurrent()) return;
          setNotice({ kind: "info", message: t(m.compactUnavailable) });
        }
      })
      .catch((error) => {
        if (!isScopeCurrent()) return;
        const message =
          error instanceof TeamHubError && error.message.trim()
            ? error.message
            : t(m.compactFailed);
        setNotice({ kind: "info", message });
      })
      .finally(() => {
        if (scopeEpochRef.current === originEpoch) {
          compactInFlightRef.current = false;
        }
      });
  }, [
    agentWorking,
    client,
    queryClient,
    roomId,
    scopeDiscriminator,
    t,
    targetRuntime.agent,
    targetRuntime.runtimeType,
    tenantId,
  ]);

  const handleOpenContext = useCallback(() => {
    const gaugeExists =
      typeof document !== "undefined" &&
      Boolean(document.querySelector('[data-testid="composer-context-gauge"]'));
    window.dispatchEvent(
      new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
        detail: { roomId },
      }),
    );
    if (!gaugeExists) {
      setNotice({ kind: "info", message: t(m.contextPanelUnavailable) });
    } else {
      setNotice(null);
    }
  }, [roomId, t]);

  const handleOpenUsage = useCallback(() => {
    const gaugeExists =
      typeof document !== "undefined" &&
      Boolean(document.querySelector('[data-testid="composer-context-gauge"]'));
    window.dispatchEvent(
      new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
        detail: { roomId },
      }),
    );
    if (!gaugeExists) {
      setNotice({
        kind: "info",
        message: t(m.layer3UsageQuota, { command: "usage" }),
        settingsHref: `/t/${encodeURIComponent(tenantId)}/settings/models`,
      });
    } else {
      setNotice(null);
    }
  }, [roomId, t, tenantId]);

  const handleOpenModel = useCallback(() => {
    if (!canManageDirectModel) {
      setNotice({ kind: "info", message: t(m.modelSwitcherUnavailable) });
      return;
    }
    setNotice(null);
    openModelSwitcher();
  }, [canManageDirectModel, openModelSwitcher, t]);

  const handleOpenEffort = useCallback(() => {
    if (!canManageDirectModel) {
      setNotice({ kind: "info", message: t(m.modelSwitcherUnavailable) });
      return;
    }
    setNotice(null);
    if (typeof document !== "undefined") {
      const capsule = document.querySelector(
        '[data-testid="agent-model-switch-capsule"]',
      );
      const effortTrigger = capsule?.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="menu"]',
      );
      if (effortTrigger) {
        effortTrigger.click();
        return;
      }
    }
    openModelSwitcher();
  }, [canManageDirectModel, openModelSwitcher, t]);

  const handleOpenDiff = useCallback(() => {
    if (typeof document !== "undefined") {
      const toggles = document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="herdr-turn-diff-toggle"]',
      );
      const latestToggle =
        toggles.length > 0 ? toggles[toggles.length - 1] : null;
      if (latestToggle) {
        setNotice(null);
        latestToggle.scrollIntoView?.({ block: "nearest" });
        latestToggle.click();
        return;
      }
    }
    setNotice({ kind: "info", message: t(m.diffUnavailable) });
  }, [t]);

  const handleRequestFreshChat = useCallback(() => {
    if (!canStartFreshChat) {
      setNotice({ kind: "info", message: t(m.freshChatUnavailable) });
      return;
    }
    setNotice({ kind: "confirm_fresh_chat", pending: false });
  }, [canStartFreshChat, t]);

  const confirmFreshChat = useCallback(() => {
    if (!canStartFreshChat || freshChatInFlightRef.current) return;
    const originTenantId = tenantId;
    const originRoomId = roomId;
    const originScopeDiscriminator = scopeDiscriminator;
    const originParentRoomId = freshChatParentRoomId;
    const originEpoch = scopeEpochRef.current;
    const isScopeCurrent = () =>
      mountedRef.current &&
      scopeEpochRef.current === originEpoch &&
      activeScopeRef.current.tenantId === originTenantId &&
      activeScopeRef.current.roomId === originRoomId &&
      activeScopeRef.current.scopeDiscriminator === originScopeDiscriminator;

    freshChatInFlightRef.current = true;
    setNotice({ kind: "confirm_fresh_chat", pending: true });
    void createRoomSideChat(client, originParentRoomId)
      .then((created) => {
        invalidateRoomSideChats(
          queryClient,
          originTenantId,
          originParentRoomId,
        );
        if (!isScopeCurrent()) return;
        setNotice(null);
        void navigate(
          `/t/${encodeURIComponent(originTenantId)}/rooms/${encodeURIComponent(created.id)}/chat`,
          { state: { focusComposer: true } },
        );
      })
      .catch(() => {
        if (!isScopeCurrent()) return;
        setNotice({ kind: "info", message: t(m.freshChatFailed) });
      })
      .finally(() => {
        if (scopeEpochRef.current === originEpoch) {
          freshChatInFlightRef.current = false;
        }
      });
  }, [
    canStartFreshChat,
    client,
    freshChatParentRoomId,
    navigate,
    queryClient,
    roomId,
    scopeDiscriminator,
    t,
    tenantId,
  ]);

  const showLayer3Guidance = useCallback(
    (command: string, category: Layer3GuidanceCategory) => {
      const settingsHref =
        category === "settings"
          ? `/t/${encodeURIComponent(tenantId)}/settings/general`
          : category === "integrations"
            ? `/t/${encodeURIComponent(tenantId)}/settings/skills`
            : category === "usageQuota"
              ? `/t/${encodeURIComponent(tenantId)}/settings/models`
              : undefined;
      setNotice({
        kind: "info",
        message: t(resolveLayer3GuidanceMessage(category), { command }),
        ...(settingsHref ? { settingsHref } : {}),
      });
    },
    [t, tenantId],
  );

  const layer1 = useMemo(
    () =>
      buildLayer1RuntimeCatalog({
        availableCommands: targetRuntime.availableCommands,
        runtimeType: targetRuntime.runtimeType,
        simpleMode,
        t,
      }),
    [simpleMode, t, targetRuntime.availableCommands, targetRuntime.runtimeType],
  );

  const btwShortcut = btwCabinShortcutLabel();
  const roomActions = useMemo<readonly ComposerSlashCommand[]>(
    () => [
      ...(openBtwCabin
        ? [
            {
              id: "btw",
              command: t(btwSideCabinMessages.slashCommand),
              title: t(btwSideCabinMessages.slashTitle),
              description: t(btwSideCabinMessages.slashDescription),
              hint: t(btwSideCabinMessages.slashHint, {
                shortcut: btwShortcut,
              }),
              icon: BubbleChatLockIcon,
              shortcut: btwShortcut,
              keywords: [
                "btw",
                "side",
                "cabin",
                "private",
                "stealth",
                "whisper",
              ],
              mode: "action" as const,
              section: "room" as const,
              onSelect: (remainder: string) =>
                openBtwCabin({
                  ...(remainder ? { initialPrompt: remainder } : {}),
                  ...(activeSteerableAgentId
                    ? { targetAgentActorId: activeSteerableAgentId }
                    : {}),
                }),
            },
          ]
        : []),
      ...(localJuryEnabled
        ? [
            {
              id: "jury",
              command: t(localJuryEntryMessages.slashJuryCommand),
              title: t(localJuryEntryMessages.slashJuryTitle),
              description: t(localJuryEntryMessages.slashJuryDescription),
              hint: t(localJuryEntryMessages.slashJuryHint),
              icon: JudgeIcon,
              keywords: ["jury", "debate", "vote", "verdict", "arena"],
              mode: "action" as const,
              section: "room" as const,
              onSelect: (remainder: string) => openJuryDialog(remainder),
            },
          ]
        : []),
      ...(openTeachTaskFromComposer
        ? [
            {
              id: "teach",
              command: t(teachTaskEntryMessages.slashCommand),
              title: t(teachTaskEntryMessages.slashTitle),
              description: t(teachTaskEntryMessages.slashDescription),
              hint: t(teachTaskEntryMessages.slashHint),
              icon: MagicWand01Icon,
              keywords: [
                "teach",
                "record",
                "demo",
                "show",
                "skill",
                "automation",
                "workflow",
              ],
              mode: "action" as const,
              section: "room" as const,
              onSelect: () => openTeachTaskFromComposer("composer_slash"),
            },
          ]
        : []),
      {
        id: "skills",
        command: t(composerMessages.slashSkillsCommand),
        title: t(composerMessages.slashSkillsTitle),
        description: t(composerMessages.slashSkillsDescription),
        hint: t(composerMessages.slashSkillsHint),
        icon: Layers01Icon,
        keywords: ["skills", "skill", "manage", "upload", "library", "install"],
        mode: "action" as const,
        section: "room" as const,
        onSelect: () => openManageSkills(),
      },
    ],
    [
      activeSteerableAgentId,
      btwShortcut,
      localJuryEnabled,
      openBtwCabin,
      openJuryDialog,
      openManageSkills,
      openTeachTaskFromComposer,
      t,
    ],
  );

  const sessionShortcuts = useMemo(
    () =>
      buildSessionShortcutCommands({
        handlers: {
          onClear: handleRequestFreshChat,
          onCompact: handleCompact,
          onContext: handleOpenContext,
          onDiff: handleOpenDiff,
          onEffort: handleOpenEffort,
          onModel: handleOpenModel,
          onNew: handleRequestFreshChat,
          onUsage: handleOpenUsage,
        },
        includeCompactInSession: !layer1.supportsLayer1Compact,
        simpleMode,
        t,
      }),
    [
      handleCompact,
      handleOpenContext,
      handleOpenDiff,
      handleOpenEffort,
      handleOpenModel,
      handleOpenUsage,
      handleRequestFreshChat,
      layer1.supportsLayer1Compact,
      simpleMode,
      t,
    ],
  );

  const slashCommands = useMemo<readonly ComposerSlashCommand[]>(
    () => [...layer1.menuCommands, ...roomActions, ...sessionShortcuts],
    [layer1.menuCommands, roomActions, sessionShortcuts],
  );

  const enabledRoomActions = useMemo(() => {
    const enabled = new Set<string>(["skills"]);
    if (openBtwCabin) enabled.add("btw");
    if (localJuryEnabled) enabled.add("jury");
    if (openTeachTaskFromComposer) enabled.add("teach");
    return enabled;
  }, [localJuryEnabled, openBtwCabin, openTeachTaskFromComposer]);

  const executeLayer2Action = useCallback(
    (command: string, remainder: string) => {
      switch (command) {
        case "btw":
          openBtwCabin?.({
            ...(remainder ? { initialPrompt: remainder } : {}),
            ...(activeSteerableAgentId
              ? { targetAgentActorId: activeSteerableAgentId }
              : {}),
          });
          return true;
        case "jury":
          if (!localJuryEnabled) return false;
          openJuryDialog(remainder);
          return true;
        case "teach":
          if (!openTeachTaskFromComposer) return false;
          openTeachTaskFromComposer("composer_slash");
          return true;
        case "skills":
          openManageSkills();
          return true;
        case "compact":
          handleCompact();
          return true;
        case "context":
          handleOpenContext();
          return true;
        case "model":
          handleOpenModel();
          return true;
        case "effort":
          handleOpenEffort();
          return true;
        case "usage":
          handleOpenUsage();
          return true;
        case "diff":
          handleOpenDiff();
          return true;
        case "clear":
        case "new":
          handleRequestFreshChat();
          return true;
        default:
          return false;
      }
    },
    [
      activeSteerableAgentId,
      handleCompact,
      handleOpenContext,
      handleOpenDiff,
      handleOpenEffort,
      handleOpenModel,
      handleOpenUsage,
      handleRequestFreshChat,
      localJuryEnabled,
      openBtwCabin,
      openJuryDialog,
      openManageSkills,
      openTeachTaskFromComposer,
    ],
  );

  const resolveSubmission = useCallback(
    (
      body: string,
      mentions?: readonly TeamHubActorRef[],
    ): RuntimeSlashSubmissionResult => {
      const submissionTarget =
        !directAgentRegistration && mentions?.length
          ? resolveTargetAgentRuntime({
              agentRegistrations,
              directAgentRegistration,
              localComputers,
              mentionedAgents: mentions,
              roomMembers,
            })
          : targetRuntime;

      const allowedCommands =
        submissionTarget.runtimeType === targetRuntime.runtimeType &&
        submissionTarget.availableCommands === targetRuntime.availableCommands
          ? layer1.allowedNames
          : buildLayer1RuntimeCatalog({
              availableCommands: submissionTarget.availableCommands,
              runtimeType: submissionTarget.runtimeType,
              simpleMode,
              t,
            }).allowedNames;

      return parseRuntimeSlashSubmission({
        allowedLayer1Commands: allowedCommands,
        body,
        enabledRoomActions,
        targetRuntime: submissionTarget.runtimeType,
      });
    },
    [
      agentRegistrations,
      directAgentRegistration,
      enabledRoomActions,
      layer1.allowedNames,
      localComputers,
      roomMembers,
      simpleMode,
      t,
      targetRuntime,
    ],
  );

  return {
    clearNotice,
    confirmFreshChat,
    dismissNotice,
    executeLayer2Action,
    notice,
    resolveSubmission,
    showLayer3Guidance,
    slashCommands,
    targetRuntime,
  };
}
