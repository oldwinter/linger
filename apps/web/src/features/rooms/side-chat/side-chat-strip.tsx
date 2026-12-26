import { archiveSideChats } from "../safe-cleanup-lingerx/archive-side-chats";
import { cleanupMessages } from "../safe-cleanup-lingerx/safe-cleanup.messages";
import { IdleSideChatsDialog } from "../safe-cleanup-lingerx/idle-side-chats-dialog";
import {
  Add01Icon,
  Archive02Icon,
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Clock04Icon,
  Download01Icon,
  Edit02Icon,
  GitBranchIcon,
  PinIcon,
  SentIcon,
  Tick02Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import {
  type InfiniteData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  lazy,
  type MouseEvent,
  Suspense,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  ContextRingGauge,
  hasValidExactContextOccupancy,
} from "@/components/ui/telemetry-viz";
import { showToast } from "@/components/ui/toast-store";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubCurrentIdentity,
  TeamHubMessagePage,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { b14aModelCalmExportMessages as b14a } from "@/i18n/b14a-model-calm-export.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  getClosedSideChatAuthEpoch,
  pushClosedSideChat,
  removeClosedSideChat,
} from "../archive-reopen-lingerx/closed-side-chat-stack";
import {
  SideChatStripOverflowMenu,
  useReopenClosedSideChat,
} from "../archive-reopen-lingerx/reopen-closed-side-chat-action";
import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { ActorAvatar } from "../members/actor-avatar";

import {
  roomContextTelemetryQueryOptions,
  roomMessagesQueryKey,
  teamHubIdentityQueryKey,
} from "../room-queries";
import { resolveSideChatDisplayTitle } from "./clarity-lingerx/side-chat-title-model";
import {
  SideChatContextMenu,
  type SideChatContextMenuItem,
} from "./side-chat-context-menu";
import { exportSideChatToMarkdown } from "./side-chat-markdown-export";
import { sideChatMessages } from "./side-chat.messages";
import { uxCoreChatW8bMessages as ux } from "../chat/ux-core-chat-w8b.messages";
import {
  invalidateRoomSideChats,
  recapRoomSideChat,
  roomSideChatsQueryOptions,
  updateRoomSideChat,
} from "./side-chat-queries";
import { sideChatShortcutLabel } from "./side-chat-shortcut";
import { resolveNextRoomIdAfterClose } from "./side-chat-strip-helpers";

const LazySideChatRecapPreviewPanel = lazy(async () => ({
  default: (await import("./clarity-lingerx/side-chat-recap-preview-panel"))
    .SideChatRecapPreviewPanel,
}));

const LazySideChatVerificationRollup = lazy(async () => ({
  default: (
    await import("../verification-rollup-lingerx/verification-rollup-mounts")
  ).SideChatVerificationRollup,
}));

interface SideChatStripProps {
  canCreate: boolean;
  creating: boolean;
  currentRoom: TeamHubRoom;
  directRoomId: string;
  mainChatLabel: string;
  onCreateSideChat: () => void;
  onCompareBranch?: () => void;
  parentMembers?: readonly TeamHubRoomMember[];
  parentRoomKind?: "direct" | "group";
  runningRoomIds: readonly string[];
  tenantId: string;
}

interface SideChatTarget {
  id: string;
  title: string;
}

type SideChatContextMenuState =
  | {
      anchor: HTMLElement | null;
      kind: "main";
      roomId: string;
      x: number;
      y: number;
    }
  | {
      anchor: HTMLElement | null;
      archived: boolean;
      item: TeamHubSideChatSummary;
      kind: "side-chat";
      roomId: string;
      x: number;
      y: number;
    };

interface RenameState {
  draft: string;
  roomId: string;
  target: SideChatTarget;
}

interface RecapState {
  archive: boolean;
  directRoomId: string;
  error: string | null;
  openedRoomId: string;
  summary: string;
  target: SideChatTarget;
}

interface StripUiState {
  archivedMenuRoomId: string | null;
  contextMenu: SideChatContextMenuState | null;
  recap: RecapState | null;
  rename: RenameState | null;
}

type StripUiAction =
  | { kind: "toggle-archived"; roomId: string }
  | { kind: "close-archived" }
  | { kind: "open-context-menu"; menu: SideChatContextMenuState }
  | { kind: "close-context-menu" }
  | {
      kind: "begin-rename";
      initialDraft?: string;
      roomId: string;
      target: SideChatTarget;
    }
  | { kind: "set-rename-draft"; draft: string }
  | { kind: "cancel-rename" }
  | { kind: "clear-rename-if-archived"; ids: ReadonlySet<string> }
  | {
      kind: "open-recap";
      directRoomId: string;
      openedRoomId: string;
      target: SideChatTarget;
    }
  | { kind: "set-recap-summary"; summary: string }
  | { kind: "set-recap-archive"; archive: boolean }
  | { kind: "set-recap-error"; error: string | null; sideChatId?: string }
  | { kind: "close-recap"; sideChatId?: string };

const INITIAL_STRIP_UI_STATE: StripUiState = {
  archivedMenuRoomId: null,
  contextMenu: null,
  recap: null,
  rename: null,
};

function stripUiReducer(
  state: StripUiState,
  action: StripUiAction,
): StripUiState {
  switch (action.kind) {
    case "toggle-archived":
      return {
        ...state,
        archivedMenuRoomId:
          state.archivedMenuRoomId === action.roomId ? null : action.roomId,
        contextMenu: null,
      };
    case "close-archived":
      return state.archivedMenuRoomId === null
        ? state
        : { ...state, archivedMenuRoomId: null };
    case "open-context-menu":
      return {
        ...state,
        archivedMenuRoomId: null,
        contextMenu: action.menu,
      };
    case "close-context-menu":
      return state.contextMenu === null
        ? state
        : { ...state, contextMenu: null };
    case "begin-rename":
      return {
        ...state,
        archivedMenuRoomId: null,
        contextMenu: null,
        rename: {
          draft:
            typeof action.initialDraft === "string"
              ? action.initialDraft
              : typeof action.target.title === "string"
                ? action.target.title
                : "",
          roomId: action.roomId,
          target: action.target,
        },
      };
    case "set-rename-draft":
      return state.rename
        ? { ...state, rename: { ...state.rename, draft: action.draft } }
        : state;
    case "cancel-rename":
      return state.rename === null ? state : { ...state, rename: null };
    case "clear-rename-if-archived":
      return state.rename && action.ids.has(state.rename.target.id)
        ? { ...state, rename: null }
        : state;
    case "open-recap":
      return {
        ...state,
        archivedMenuRoomId: null,
        contextMenu: null,
        recap: {
          archive: true,
          directRoomId: action.directRoomId,
          error: null,
          openedRoomId: action.openedRoomId,
          summary: "",
          target: action.target,
        },
      };
    case "set-recap-summary":
      return state.recap
        ? {
            ...state,
            recap: { ...state.recap, error: null, summary: action.summary },
          }
        : state;
    case "set-recap-archive":
      return state.recap
        ? { ...state, recap: { ...state.recap, archive: action.archive } }
        : state;
    case "set-recap-error":
      if (
        !state.recap ||
        (action.sideChatId && state.recap.target.id !== action.sideChatId)
      ) {
        return state;
      }
      return { ...state, recap: { ...state.recap, error: action.error } };
    case "close-recap":
      if (
        state.recap === null ||
        (action.sideChatId && state.recap.target.id !== action.sideChatId)
      ) {
        return state;
      }
      return { ...state, recap: null };
  }
}

function roomChatHref(tenantId: string, roomId: string) {
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`;
}

function roomIdFromPathname(pathname: string): string | null {
  const match = pathname.match(/^\/t\/[^/]+\/rooms\/([^/]+)(?:\/|$)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function SideChatStrip({
  canCreate,
  creating,
  currentRoom,
  directRoomId,
  mainChatLabel,
  onCreateSideChat,
  onCompareBranch,
  parentMembers,
  parentRoomKind = "direct",
  runningRoomIds,
  tenantId,
}: SideChatStripProps) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const t = useT();
  const isSideChat = Boolean(currentRoom.side_chat_of_room_id);
  const isGroup = parentRoomKind === "group";

  const sideChatsQuery = useQuery(
    roomSideChatsQueryOptions(client, tenantId, directRoomId, true),
  );
  const rawItems = Array.isArray(sideChatsQuery.data?.items)
    ? sideChatsQuery.data.items
    : [];
  const allItems = rawItems.filter((item) => item.side_chat_kind !== "btw");
  const activeItems = allItems.filter((item) => !item.archived_at);
  const archivedItems = allItems.filter((item) => Boolean(item.archived_at));
  const currentSideChat = isSideChat
    ? allItems.find((item) => item.id === currentRoom.id)
    : undefined;
  const currentIsArchived = Boolean(
    currentRoom.archived_at || currentSideChat?.archived_at,
  );

  const [cleanupParent, setCleanupParent] = useState<string>();
  const [exportingSideChatId, setExportingSideChatId] = useState<string | null>(
    null,
  );
  const [ui, dispatch] = useReducer(stripUiReducer, INITIAL_STRIP_UI_STATE);
  const exportAbortRef = useRef<AbortController | null>(null);
  const archivedMenuRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const recapTextareaRef = useRef<HTMLTextAreaElement>(null);
  const mountedRef = useRef(true);
  const currentRoomIdRef = useRef(currentRoom.id);
  const directRoomIdRef = useRef(directRoomId);
  const tenantIdRef = useRef(tenantId);
  const activeRecapTargetIdRef = useRef<string | null>(null);
  const currentPathnameRef = useRef(location.pathname);
  const activeItemsRef = useRef(activeItems);
  const allItemsRef = useRef(allItems);
  const renameSubmittingRef = useRef(false);

  const accountId =
    queryClient.getQueryData<TeamHubCurrentIdentity>(teamHubIdentityQueryKey)
      ?.account?.id ?? "";
  const defaultTabTitle = t(
    isGroup ? sideChatMessages.newGroupThread : sideChatMessages.newSideChat,
  );
  const archivedOpen = ui.archivedMenuRoomId === currentRoom.id;
  const activeRename = ui.rename?.roomId === currentRoom.id ? ui.rename : null;
  const activeContextMenu =
    ui.contextMenu?.roomId === currentRoom.id ? ui.contextMenu : null;
  const activeRecap =
    ui.recap?.directRoomId === directRoomId &&
    ui.recap.openedRoomId === currentRoom.id
      ? ui.recap
      : null;
  const renameTargetId = activeRename?.target.id ?? null;

  useLayoutEffect(() => {
    currentRoomIdRef.current = currentRoom.id;
    directRoomIdRef.current = directRoomId;
    tenantIdRef.current = tenantId;
    activeRecapTargetIdRef.current = activeRecap?.target.id ?? null;
    currentPathnameRef.current = location.pathname;
    activeItemsRef.current = activeItems;
    allItemsRef.current = allItems;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      setExportingSideChatId(null);
    };
  }, [currentRoom.id, directRoomId, tenantId]);

  useEffect(() => {
    dispatch({ kind: "close-recap" });
  }, [currentRoom.id, directRoomId]);

  function resolveLiveRoomId(): string | null {
    if (!mountedRef.current) return null;
    const pathname = currentPathnameRef.current;
    const fromPath = roomIdFromPathname(pathname);
    if (fromPath) return fromPath;
    if (pathname.startsWith("/t/")) return null;
    return currentRoomIdRef.current;
  }

  useEffect(() => {
    if (!renameTargetId) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renameTargetId]);

  useEffect(() => {
    if (!archivedOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (
        archivedMenuRef.current &&
        event.target instanceof Node &&
        !archivedMenuRef.current.contains(event.target)
      ) {
        dispatch({ kind: "close-archived" });
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        dispatch({ kind: "close-archived" });
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [archivedOpen]);

  const updateMutation = useMutation({
    mutationFn: async ({
      sideChatId,
      title,
      archived,
    }: {
      sideChatId: string;
      title?: string;
      archived?: boolean;
    }) => {
      const startEpoch = getClosedSideChatAuthEpoch();
      const updated = await updateRoomSideChat(
        client,
        directRoomId,
        sideChatId,
        {
          ...(title !== undefined ? { title } : {}),
          ...(archived !== undefined ? { archived } : {}),
        },
      );
      return { startEpoch, updated };
    },
    onSuccess: ({ startEpoch, updated }, variables) => {
      invalidateRoomSideChats(queryClient, tenantId, directRoomId, updated.id);
      if (variables.title !== undefined) {
        dispatch({ kind: "cancel-rename" });
      }
      if (variables.archived === true) {
        if (getClosedSideChatAuthEpoch() === startEpoch) {
          const closedItem = allItemsRef.current.find(
            (candidate) => candidate.id === updated.id,
          );
          pushClosedSideChat(
            {
              accountId,
              parentRoomId: directRoomId,
              tenantId,
            },
            {
              sideChatId: updated.id,
              title:
                updated.title?.trim() ||
                closedItem?.title?.trim() ||
                defaultTabTitle,
            },
          );
        }
        dispatch({
          kind: "clear-rename-if-archived",
          ids: new Set([updated.id]),
        });
        showToast({
          message: t(sideChatMessages.archivedNotice),
          tone: "neutral",
        });
        const liveRoomId = resolveLiveRoomId();
        const nextRoomId = liveRoomId
          ? resolveNextRoomIdAfterClose(
              activeItemsRef.current,
              new Set([updated.id]),
              liveRoomId,
              directRoomId,
            )
          : null;
        if (nextRoomId) {
          void navigate(roomChatHref(tenantId, nextRoomId));
        }
      } else if (variables.archived === false) {
        if (getClosedSideChatAuthEpoch() === startEpoch) {
          removeClosedSideChat(
            {
              accountId,
              parentRoomId: directRoomId,
              tenantId,
            },
            updated.id,
          );
        }
        showToast({
          message: t(sideChatMessages.restoredNotice),
          tone: "success",
        });
      }
    },
    onSettled: () => {
      renameSubmittingRef.current = false;
    },
    onError: () => {
      showToast({
        message: t(sideChatMessages.updateFailed),
        tone: "danger",
      });
    },
  });

  const batchArchiveMutation = useMutation({
    mutationFn: async (ids: readonly string[]) => {
      const startEpoch = getClosedSideChatAuthEpoch();
      const archivedIds = await archiveSideChats(
        client,
        queryClient,
        tenantId,
        directRoomId,
        ids,
      );
      return { archivedIds, startEpoch };
    },
    onSuccess: ({ archivedIds, startEpoch }) => {
      if (archivedIds.length > 0) {
        const archivedSet = new Set(archivedIds);
        if (getClosedSideChatAuthEpoch() === startEpoch) {
          const itemsById = new Map(
            allItemsRef.current.map((candidate) => [candidate.id, candidate]),
          );
          for (const closedId of archivedIds) {
            const closedItem = itemsById.get(closedId);
            pushClosedSideChat(
              {
                accountId,
                parentRoomId: directRoomId,
                tenantId,
              },
              {
                sideChatId: closedId,
                title: closedItem?.title?.trim() || defaultTabTitle,
              },
            );
          }
        }
        dispatch({ kind: "clear-rename-if-archived", ids: archivedSet });
        const liveRoomId = resolveLiveRoomId();
        const nextRoomId = liveRoomId
          ? resolveNextRoomIdAfterClose(
              activeItemsRef.current,
              archivedSet,
              liveRoomId,
              directRoomId,
            )
          : null;
        if (nextRoomId) {
          void navigate(roomChatHref(tenantId, nextRoomId));
        }
      }
    },
    onError: () => {
      showToast({
        message: t(sideChatMessages.updateFailed),
        tone: "danger",
      });
    },
  });

  const recapMutation = useMutation({
    mutationFn: async ({
      archive,
      directRoomId: requestDirectRoomId,
      sideChatId,
      summary,
    }: {
      archive: boolean;
      directRoomId: string;
      openedRoomId: string;
      sideChatId: string;
      summary: string;
    }) => {
      const startEpoch = getClosedSideChatAuthEpoch();
      const result = await recapRoomSideChat(
        client,
        requestDirectRoomId,
        sideChatId,
        {
          ...(summary.trim() ? { summary: summary.trim() } : {}),
          archive,
        },
      );
      return { result, startEpoch };
    },
    onSuccess: ({ result, startEpoch }, variables) => {
      if (
        mountedRef.current &&
        variables.directRoomId === directRoomIdRef.current &&
        variables.sideChatId === activeRecapTargetIdRef.current
      ) {
        dispatch({ kind: "close-recap", sideChatId: variables.sideChatId });
      }
      invalidateRoomSideChats(
        queryClient,
        tenantId,
        variables.directRoomId,
        variables.sideChatId,
      );
      void queryClient.invalidateQueries({
        queryKey: roomMessagesQueryKey(tenantId, variables.directRoomId),
      });
      showToast({
        message: t(sideChatMessages.recapSuccess),
        tone: "success",
      });
      if (
        result.side_chat.archived_at &&
        getClosedSideChatAuthEpoch() === startEpoch
      ) {
        pushClosedSideChat(
          {
            accountId,
            parentRoomId: variables.directRoomId,
            tenantId,
          },
          {
            sideChatId: result.side_chat.id,
            title: result.side_chat.title?.trim() || defaultTabTitle,
          },
        );
      }
      const liveRoomId = resolveLiveRoomId();
      if (
        result.side_chat.archived_at &&
        liveRoomId &&
        variables.sideChatId === liveRoomId
      ) {
        void navigate(roomChatHref(tenantId, variables.directRoomId));
      }
    },
    onError: (error, variables) => {
      if (
        !mountedRef.current ||
        variables.directRoomId !== directRoomIdRef.current ||
        variables.sideChatId !== activeRecapTargetIdRef.current
      ) {
        return;
      }
      if (error instanceof TeamHubError && error.code === "SIDE_CHAT_EMPTY") {
        dispatch({
          kind: "set-recap-error",
          error: t(sideChatMessages.recapEmptyError),
          sideChatId: variables.sideChatId,
        });
        return;
      }
      dispatch({
        kind: "set-recap-error",
        error: t(sideChatMessages.recapFailed),
        sideChatId: variables.sideChatId,
      });
    },
  });

  const mutationPending =
    updateMutation.isPending || batchArchiveMutation.isPending;
  const { closedStack, reopenClosedSideChat, reopenPending } =
    useReopenClosedSideChat({
      accountId,
      busy: mutationPending || creating,
      client,
      defaultSideChatTitle: defaultTabTitle,
      directRoomId,
      queryClient,
      tenantId,
    });

  if (closedStack.length === 0 && !isSideChat && activeItems.length === 0) {
    // Only direct chats have another restore menu in the Room header.
    const needsGroupArchiveMenu = isGroup && archivedItems.length > 0;
    if (!needsGroupArchiveMenu) return null;
  }

  function resolveSideChatTitle(
    item: Pick<TeamHubSideChatSummary, "id" | "latest_message" | "title">,
  ): string {
    const cachedMessages = queryClient.getQueryData<
      InfiniteData<TeamHubMessagePage>
    >(roomMessagesQueryKey(tenantId, item.id));
    return resolveSideChatDisplayTitle({
      cachedMessages,
      defaultTitle: defaultTabTitle,
      latestMessageText: item.latest_message?.raw_message,
      rawTitle: item.title,
    }).title;
  }
  const currentSideChatResolvedTitle = currentSideChat
    ? resolveSideChatTitle(currentSideChat)
    : resolveSideChatTitle({
        id: currentRoom.id,
        title: currentRoom.name,
      });
  const groupPreviewActors: TeamHubActorRef[] = isGroup
    ? [
        ...(parentMembers ?? [])
          .filter((member) => member.actor.kind === "agent")
          .map((member) => member.actor),
        ...(parentMembers ?? [])
          .filter((member) => member.actor.kind !== "agent")
          .map((member) => member.actor),
      ].slice(0, 2)
    : [];

  const mainChatRunning = runningRoomIds.includes(directRoomId);
  const mutating = mutationPending || reopenPending;

  function submitRename() {
    if (!activeRename || mutating || renameSubmittingRef.current) {
      return;
    }
    const trimmed = activeRename.draft.trim();
    if (!trimmed || trimmed === activeRename.target.title) {
      dispatch({ kind: "cancel-rename" });
      return;
    }
    renameSubmittingRef.current = true;
    updateMutation.mutate({
      sideChatId: activeRename.target.id,
      title: trimmed,
    });
  }

  function archiveSideChat(sideChatId: string) {
    if (mutating) return;
    updateMutation.mutate({ sideChatId, archived: true });
  }

  function restoreSideChat(sideChatId: string) {
    if (mutating) return;
    updateMutation.mutate({ sideChatId, archived: false });
  }

  function archiveMultipleSideChats(sideChatIds: readonly string[]) {
    if (mutating || sideChatIds.length === 0) return;
    batchArchiveMutation.mutate(sideChatIds);
  }

  async function handleExportSideChat(target: SideChatTarget) {
    if (exportingSideChatId === target.id) return;
    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const initiatedScope = {
      currentRoomId: currentRoom.id,
      directRoomId,
      tenantId,
    };
    const isExportStillCurrent = () =>
      mountedRef.current &&
      !controller.signal.aborted &&
      exportAbortRef.current === controller &&
      currentRoomIdRef.current === initiatedScope.currentRoomId &&
      directRoomIdRef.current === initiatedScope.directRoomId &&
      tenantIdRef.current === initiatedScope.tenantId;

    setExportingSideChatId(target.id);
    try {
      const result = await exportSideChatToMarkdown({
        client,
        fallbackStem: "side-chat",
        parentRoomLabel: mainChatLabel || t(sideChatMessages.mainChatTab),
        sideChatId: target.id,
        signal: controller.signal,
        t,
        tenantId: initiatedScope.tenantId,
        title: target.title,
      });
      if (!isExportStillCurrent()) return;
      if (result.status === "empty") {
        showToast({
          message: t(b14a.exportMarkdownEmptyNotice),
          tone: "neutral",
        });
      } else {
        showToast({
          message: t(b14a.exportMarkdownSuccessNotice, {
            filename: result.filename,
          }),
          tone: "success",
        });
      }
    } catch (error) {
      if (
        !isExportStillCurrent() ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return;
      }
      showToast({
        message: t(b14a.exportMarkdownFailedNotice),
        tone: "danger",
      });
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
        if (mountedRef.current) {
          setExportingSideChatId((current) =>
            current === target.id ? null : current,
          );
        }
      }
    }
  }

  function openMainContextMenu(event: MouseEvent<HTMLButtonElement>) {
    if (!canCreate && activeItems.length === 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    dispatch({
      kind: "open-context-menu",
      menu: {
        anchor: event.currentTarget,
        kind: "main",
        roomId: currentRoom.id,
        x: event.clientX,
        y: event.clientY,
      },
    });
  }

  function openSideChatContextMenu(
    event: MouseEvent<HTMLElement>,
    item: TeamHubSideChatSummary,
    archived: boolean,
  ) {
    event.preventDefault();
    event.stopPropagation();
    dispatch({
      kind: "open-context-menu",
      menu: {
        anchor: event.currentTarget,
        archived,
        item,
        kind: "side-chat",
        roomId: currentRoom.id,
        x: event.clientX,
        y: event.clientY,
      },
    });
  }

  function buildContextMenuItems(
    state: SideChatContextMenuState,
  ): SideChatContextMenuItem[] {
    const cleanup: SideChatContextMenuItem = {
      disabled: mutating || Boolean(currentRoom.archived_at),
      icon: Archive02Icon,
      id: "cleanup-idle",
      label: t(cleanupMessages.cleanup),
      onSelect: () => setCleanupParent(directRoomId),
      testId: "side-chat-context-cleanup",
      voiceRisk: "never",
    };
    if (state.kind === "main") {
      const items: SideChatContextMenuItem[] = [];
      if (canCreate) {
        items.push({
          disabled: creating,
          icon: Add01Icon,
          id: "new-side-chat",
          label: t(
            isGroup
              ? sideChatMessages.newGroupThreadAction
              : sideChatMessages.newSideChatAction,
          ),
          onSelect: onCreateSideChat,
          testId: "side-chat-context-new",
        });
      }
      if (activeItems.length >= 1) {
        items.push(cleanup);
        items.push({
          disabled: mutating,
          icon: Archive02Icon,
          id: "close-all",
          label: t(
            isGroup
              ? sideChatMessages.closeAllGroupThreads
              : sideChatMessages.closeAllSideChats,
          ),
          onSelect: () =>
            archiveMultipleSideChats(activeItems.map((item) => item.id)),
          separatorBefore: items.length > 0,
          testId: "side-chat-context-close-all",
          voiceClose: true,
          voiceRisk: "never",
        });
      }
      return items;
    }

    const { archived, item } = state;
    const resolvedItemTitle = resolveSideChatTitle(item);
    const rawItemTitle = typeof item.title === "string" ? item.title : "";
    const items: SideChatContextMenuItem[] = [
      {
        icon: Edit02Icon,
        id: "rename",
        label: t(sideChatMessages.renameAction),
        onSelect: () =>
          dispatch({
            initialDraft: resolvedItemTitle,
            kind: "begin-rename",
            roomId: currentRoom.id,
            target: {
              id: item.id,
              title: rawItemTitle,
            },
          }),
        testId: "side-chat-context-rename",
      },
      {
        disabled: currentRoom.direct_peer_active === false,
        icon: SentIcon,
        id: "recap",
        label: t(sideChatMessages.recapAction),
        onSelect: () =>
          dispatch({
            directRoomId,
            kind: "open-recap",
            openedRoomId: currentRoom.id,
            target: {
              id: item.id,
              title: resolvedItemTitle,
            },
          }),
        testId: "side-chat-context-recap",
      },
      {
        disabled: exportingSideChatId === item.id,
        icon: Download01Icon,
        id: "export-markdown",
        label: t(
          exportingSideChatId === item.id
            ? b14a.exportMarkdownExporting
            : b14a.exportMarkdownAction,
        ),
        onSelect: () => {
          void handleExportSideChat({
            id: item.id,
            title: resolvedItemTitle,
          });
        },
        testId: "side-chat-context-export",
      },
    ];

    if (archived) {
      items.push({
        disabled: mutating,
        icon: ArrowTurnBackwardIcon,
        id: "restore",
        label: t(sideChatMessages.restoreAction),
        onSelect: () => restoreSideChat(item.id),
        separatorBefore: true,
        testId: "side-chat-context-restore",
      });
    } else {
      items.push({
        disabled: mutating,
        icon: Archive02Icon,
        id: "close",
        label: t(sideChatMessages.closeAction),
        onSelect: () => archiveSideChat(item.id),
        separatorBefore: true,
        testId: "side-chat-context-close",
        voiceClose: true,
        voiceRisk: "never",
      });
      items.push(cleanup);
      if (activeItems.length >= 2) {
        const otherIds: string[] = [];
        for (const candidate of activeItems) {
          if (candidate.id !== item.id) {
            otherIds.push(candidate.id);
          }
        }
        items.push({
          disabled: mutating,
          icon: Archive02Icon,
          id: "close-others",
          label: t(
            isGroup
              ? sideChatMessages.closeOtherGroupThreads
              : sideChatMessages.closeOtherSideChats,
          ),
          onSelect: () => archiveMultipleSideChats(otherIds),
          testId: "side-chat-context-close-others",
          voiceClose: true,
          voiceRisk: "never",
        });
      }
    }
    return items;
  }

  const showRightActions = isSideChat || activeRename !== null;
  const recapSubmittingCurrent =
    Boolean(activeRecap) &&
    recapMutation.isPending &&
    recapMutation.variables?.sideChatId === activeRecap?.target.id &&
    recapMutation.variables?.directRoomId === directRoomId;
  const recapTargetItem = activeRecap
    ? allItems.find((item) => item.id === activeRecap.target.id)
    : undefined;

  const showVerificationRollup = allItems.length >= 2;

  return (
    <>
      <div
        aria-label={t(
          isGroup
            ? sideChatMessages.groupThreadsRegion
            : sideChatMessages.sideChatsRegion,
        )}
        className="@container flex w-full min-w-0 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-app-surface px-3 py-1.5"
        data-parent-room-kind={parentRoomKind}
        data-testid="side-chat-strip"
        role="region"
      >
        {cleanupParent === directRoomId && (
          <IdleSideChatsDialog
            activeRoomId={currentRoom.id}
            tenantId={tenantId}
            parentId={directRoomId}
            runningRoomIds={runningRoomIds}
            onClose={() => setCleanupParent(undefined)}
          />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5">
          <div
            className="sticky left-0 z-10 -my-0.5 flex shrink-0 items-center self-stretch bg-app-surface py-0.5 pr-1.5"
            data-testid="side-chat-main-pinned"
          >
            <button
              aria-current={!isSideChat ? "page" : undefined}
              className={cn(
                "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-7 pointer-coarse:h-9",
                !isSideChat
                  ? "bg-primary/12 text-foreground shadow-xs ring-1 ring-primary/25"
                  : "bg-transparent text-app-muted hover:bg-app-hover hover:text-foreground",
              )}
              data-pinned="true"
              data-testid="side-chat-tab-main"
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                }
              }}
              onClick={() => {
                if (isSideChat) {
                  void navigate(roomChatHref(tenantId, directRoomId));
                }
              }}
              onContextMenu={openMainContextMenu}
              onMouseDown={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                }
              }}
              title={t(
                isGroup
                  ? sideChatMessages.groupMainChatTitle
                  : sideChatMessages.pinnedMainChatTitle,
                {
                  name: mainChatLabel,
                },
              )}
              type="button"
            >
              {isGroup ? (
                <GroupTabMiniAvatars actors={groupPreviewActors} />
              ) : (
                <span
                  aria-hidden="true"
                  className="inline-flex shrink-0 text-app-muted/80"
                  data-testid="side-chat-main-pin-icon"
                >
                  <Icon icon={PinIcon} size={11} />
                </span>
              )}
              {!isGroup || mainChatRunning ? (
                <CalmStatusDot
                  halo={mainChatRunning}
                  size="xs"
                  srLabel={
                    mainChatRunning
                      ? t(sideChatMessages.runningStatus)
                      : t(sideChatMessages.idleStatus)
                  }
                  tone={mainChatRunning ? "running" : "idle"}
                />
              ) : null}
              <span className="max-w-36 truncate">
                {isGroup && mainChatLabel
                  ? mainChatLabel
                  : t(sideChatMessages.mainChatTab)}
              </span>
            </button>
            <span
              aria-hidden="true"
              className="ml-1.5 h-4 w-px shrink-0 bg-border/70"
              data-testid="side-chat-main-divider"
            />
          </div>

          {activeItems.map((item) => (
            <SideChatTabPill
              active={item.id === currentRoom.id}
              closing={mutating}
              directRoomId={directRoomId}
              displayTitle={resolveSideChatTitle(item)}
              groupPreviewActors={groupPreviewActors}
              isGroup={isGroup}
              item={item}
              key={item.id}
              onClose={() => archiveSideChat(item.id)}
              onContextMenu={(event) =>
                openSideChatContextMenu(event, item, false)
              }
              onSelect={() => {
                if (item.id !== currentRoom.id) {
                  void navigate(roomChatHref(tenantId, item.id));
                }
              }}
              renaming={renameTargetId === item.id}
              running={
                item.run_state === "running" || runningRoomIds.includes(item.id)
              }
              tenantId={tenantId}
            />
          ))}

          {isSideChat && currentIsArchived && currentSideChat ? (
            <SideChatTabPill
              active
              archived
              closing={mutating}
              directRoomId={directRoomId}
              displayTitle={resolveSideChatTitle(currentSideChat)}
              groupPreviewActors={groupPreviewActors}
              isGroup={isGroup}
              item={currentSideChat}
              onContextMenu={(event) =>
                openSideChatContextMenu(event, currentSideChat, true)
              }
              onSelect={() => undefined}
              renaming={renameTargetId === currentSideChat.id}
              running={
                currentSideChat.run_state === "running" ||
                runningRoomIds.includes(currentSideChat.id)
              }
              tenantId={tenantId}
            />
          ) : null}

          {canCreate ? (
            <button
              aria-label={t(
                isGroup
                  ? sideChatMessages.newGroupThreadAria
                  : sideChatMessages.newSideChatAria,
              )}
              className="inline-flex size-9 shrink-0 items-center justify-center rounded-full text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:size-7 pointer-coarse:size-9"
              data-testid="side-chat-strip-add"
              disabled={creating}
              onClick={onCreateSideChat}
              title={t(
                isGroup
                  ? sideChatMessages.newGroupThreadTooltip
                  : sideChatMessages.newSideChatTooltip,
                {
                  shortcut: sideChatShortcutLabel(),
                },
              )}
              type="button"
            >
              <Icon icon={Add01Icon} size={14} />
            </button>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {archivedItems.length > 0 ? (
            <div className="relative shrink-0" ref={archivedMenuRef}>
              <button
                aria-expanded={archivedOpen}
                className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2 text-xs text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="side-chat-archived-toggle"
                onClick={() =>
                  dispatch({ kind: "toggle-archived", roomId: currentRoom.id })
                }
                type="button"
              >
                <Icon icon={Clock04Icon} size={13} />
                <span>
                  {t(sideChatMessages.archivedToggle, {
                    count: archivedItems.length,
                  })}
                </span>
                <Icon icon={ArrowDown01Icon} size={12} />
              </button>
              {archivedOpen ? (
                <div
                  className="absolute right-0 top-full z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-1.5 shadow-lg"
                  data-testid="side-chat-archived-menu"
                >
                  {archivedItems.map((item) => {
                    const itemTitle = resolveSideChatTitle(item);
                    return (
                      <div
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-app-hover"
                        key={item.id}
                      >
                        <button
                          className="min-w-0 flex-1 truncate text-left text-foreground"
                          onClick={() => {
                            dispatch({ kind: "close-archived" });
                            void navigate(roomChatHref(tenantId, item.id));
                          }}
                          title={itemTitle}
                          type="button"
                        >
                          {itemTitle}
                        </button>
                        <Button
                          aria-label={t(ux.restoreArchivedSideChatTarget, {
                            title: itemTitle,
                          })}
                          className="!h-6 !rounded-md !px-2 text-2xs"
                          disabled={mutating}
                          onClick={() => {
                            dispatch({ kind: "close-archived" });
                            restoreSideChat(item.id);
                          }}
                          size="compact"
                          tone="ghost"
                        >
                          {t(sideChatMessages.restoreAction)}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {showRightActions ? (
            <div
              className="flex shrink-0 items-center gap-0.5 @2xl:gap-1"
              data-testid="side-chat-actions"
            >
              {activeRename ? (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    submitRename();
                  }}
                >
                  <input
                    aria-label={t(sideChatMessages.renameTitle)}
                    className="h-7 w-32 rounded-lg border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring @xl:w-40"
                    data-testid="side-chat-rename-input"
                    maxLength={120}
                    onChange={(event) =>
                      dispatch({
                        kind: "set-rename-draft",
                        draft: event.target.value,
                      })
                    }
                    onKeyDown={(event) => {
                      if (
                        event.nativeEvent.isComposing ||
                        event.keyCode === 229
                      ) {
                        if (event.key === "Enter") {
                          event.preventDefault();
                        }
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        dispatch({ kind: "cancel-rename" });
                      }
                    }}
                    placeholder={t(sideChatMessages.renamePlaceholder)}
                    ref={renameInputRef}
                    value={activeRename.draft}
                  />
                  <Button
                    aria-label={t(sideChatMessages.saveAction)}
                    className="!rounded-lg"
                    data-testid="side-chat-rename-save"
                    disabled={updateMutation.isPending}
                    size="compactIcon"
                    tone="primary"
                    type="submit"
                  >
                    <Icon icon={Tick02Icon} size={13} />
                  </Button>
                  <Button
                    aria-label={t(sideChatMessages.cancelAction)}
                    className="!rounded-lg"
                    onClick={() => dispatch({ kind: "cancel-rename" })}
                    size="compactIcon"
                    tone="ghost"
                  >
                    <Icon icon={Cancel01Icon} size={13} />
                  </Button>
                </form>
              ) : (
                <>
                  <Button
                    aria-label={t(ux.renameSideChatTarget, {
                      title: currentSideChatResolvedTitle,
                    })}
                    className="!h-7 !rounded-lg !px-1.5 text-xs @3xl:!px-2"
                    data-testid="side-chat-rename-button"
                    onClick={() =>
                      dispatch({
                        initialDraft: currentSideChatResolvedTitle,
                        kind: "begin-rename",
                        roomId: currentRoom.id,
                        target: {
                          id: currentRoom.id,
                          title: currentSideChat?.title ?? currentRoom.name,
                        },
                      })
                    }
                    size="compact"
                    title={t(sideChatMessages.renameAction)}
                    tone="ghost"
                  >
                    <Icon icon={Edit02Icon} size={13} />
                    <span className="hidden @3xl:inline">
                      {t(sideChatMessages.renameAction)}
                    </span>
                  </Button>
                  {onCompareBranch ? (
                    <Button
                      aria-label={t(sideChatMessages.compareBranch)}
                      className="!h-7 !rounded-lg !px-1.5 text-xs @2xl:!px-2"
                      onClick={onCompareBranch}
                      size="compact"
                      title={t(sideChatMessages.compareBranch)}
                      tone="subtle"
                    >
                      <Icon icon={GitBranchIcon} size={13} />
                      <span className="hidden @sm:inline">
                        {t(sideChatMessages.compareBranch)}
                      </span>
                    </Button>
                  ) : (
                    <Button
                      aria-label={t(ux.recapSideChatTarget, {
                        title: currentSideChatResolvedTitle,
                      })}
                      className="!h-7 !rounded-lg !px-1.5 text-xs @2xl:!px-2"
                      data-testid="side-chat-recap-button"
                      disabled={currentRoom.direct_peer_active === false}
                      onClick={() =>
                        dispatch({
                          directRoomId,
                          kind: "open-recap",
                          openedRoomId: currentRoom.id,
                          target: {
                            id: currentRoom.id,
                            title: currentSideChatResolvedTitle,
                          },
                        })
                      }
                      size="compact"
                      title={t(sideChatMessages.recapAction)}
                      tone="ghost"
                    >
                      <Icon icon={SentIcon} size={13} />
                      <span className="hidden @2xl:inline">
                        {t(sideChatMessages.recapAction)}
                      </span>
                    </Button>
                  )}
                  <Button
                    aria-label={
                      exportingSideChatId === currentRoom.id
                        ? t(b14a.exportMarkdownExporting)
                        : t(b14a.exportMarkdownAria, {
                            title: currentSideChatResolvedTitle,
                          })
                    }
                    className="!h-7 !rounded-lg !px-1.5 text-xs @3xl:!px-2"
                    data-testid="side-chat-export-button"
                    data-voice-readonly=""
                    disabled={exportingSideChatId === currentRoom.id}
                    onClick={() => {
                      void handleExportSideChat({
                        id: currentRoom.id,
                        title: currentSideChatResolvedTitle,
                      });
                    }}
                    size="compact"
                    title={t(
                      exportingSideChatId === currentRoom.id
                        ? b14a.exportMarkdownExporting
                        : b14a.exportMarkdownAction,
                    )}
                    tone="ghost"
                  >
                    <Icon icon={Download01Icon} size={13} />
                    <span className="hidden @3xl:inline">
                      {t(
                        exportingSideChatId === currentRoom.id
                          ? b14a.exportMarkdownExporting
                          : b14a.exportMarkdownAction,
                      )}
                    </span>
                  </Button>
                  {currentIsArchived ? (
                    <Button
                      aria-label={t(ux.restoreSideChatTarget, {
                        title: currentSideChatResolvedTitle,
                      })}
                      className="!h-7 !rounded-lg !px-1.5 text-xs @lg:!px-2"
                      data-testid="side-chat-restore-button"
                      disabled={mutating}
                      onClick={() => restoreSideChat(currentRoom.id)}
                      size="compact"
                      title={t(sideChatMessages.restoreAction)}
                      tone="subtle"
                    >
                      <Icon icon={ArrowTurnBackwardIcon} size={13} />
                      <span className="hidden @lg:inline">
                        {t(sideChatMessages.restoreAction)}
                      </span>
                    </Button>
                  ) : (
                    <Button
                      aria-label={t(ux.archiveSideChatTarget, {
                        title: currentSideChatResolvedTitle,
                      })}
                      className="!h-7 !rounded-lg !px-1.5 text-xs @3xl:!px-2"
                      data-testid="side-chat-archive-button"
                      data-voice-risk="never"
                      disabled={mutating}
                      onClick={() => archiveSideChat(currentRoom.id)}
                      size="compact"
                      title={t(sideChatMessages.archiveAction)}
                      tone="ghost"
                    >
                      <Icon icon={Archive02Icon} size={13} />
                      <span className="hidden @3xl:inline">
                        {t(sideChatMessages.archiveAction)}
                      </span>
                    </Button>
                  )}
                </>
              )}
            </div>
          ) : null}
          <SideChatStripOverflowMenu
            canCleanup={activeItems.length >= 1 && !currentRoom.archived_at}
            canCreate={canCreate}
            closedStack={closedStack}
            creating={creating}
            isGroup={isGroup}
            mutating={mutating}
            onCleanupIdle={() => setCleanupParent(directRoomId)}
            onCreateSideChat={onCreateSideChat}
            onReopenClosedSideChat={() => {
              void reopenClosedSideChat();
            }}
            reopenPending={reopenPending}
          />
        </div>

        {activeContextMenu ? (
          <SideChatContextMenu
            anchor={activeContextMenu.anchor}
            ariaLabel={
              activeContextMenu.kind === "main"
                ? t(sideChatMessages.mainContextMenuAria)
                : t(sideChatMessages.tabContextMenuAria)
            }
            items={buildContextMenuItems(activeContextMenu)}
            onClose={() => dispatch({ kind: "close-context-menu" })}
            x={activeContextMenu.x}
            y={activeContextMenu.y}
          />
        ) : null}

        {activeRecap ? (
          <ModalDialog
            description={t(sideChatMessages.recapDialogDescription)}
            footer={
              <div className="flex items-center justify-end gap-2">
                <Button
                  data-voice-close=""
                  disabled={recapSubmittingCurrent}
                  onClick={() => dispatch({ kind: "close-recap" })}
                  tone="secondary"
                >
                  {t(sideChatMessages.cancelAction)}
                </Button>
                <Button
                  data-testid="side-chat-recap-submit"
                  data-voice-risk="never"
                  disabled={recapSubmittingCurrent}
                  loading={recapSubmittingCurrent}
                  onClick={() => {
                    recapMutation.mutate({
                      archive: activeRecap.archive,
                      directRoomId: activeRecap.directRoomId,
                      openedRoomId: activeRecap.openedRoomId,
                      sideChatId: activeRecap.target.id,
                      summary: activeRecap.summary,
                    });
                  }}
                  tone="primary"
                >
                  {t(sideChatMessages.recapSubmit)}
                </Button>
              </div>
            }
            onClose={() => dispatch({ kind: "close-recap" })}
            size="sm"
            title={t(sideChatMessages.recapDialogTitle)}
          >
            <div className="flex flex-col gap-3 px-5 py-4">
              <p
                className="truncate text-xs font-medium text-app-muted"
                data-testid="side-chat-recap-target"
                title={activeRecap.target.title}
              >
                {activeRecap.target.title}
              </p>
              <Suspense fallback={null}>
                <LazySideChatRecapPreviewPanel
                  draftSummary={activeRecap.summary}
                  isPending={recapSubmittingCurrent}
                  latestMessage={recapTargetItem?.latest_message}
                  mainChatLabel={
                    mainChatLabel || t(sideChatMessages.mainChatTab)
                  }
                  onPrefillDraft={(draft) => {
                    dispatch({ kind: "set-recap-summary", summary: draft });
                    recapTextareaRef.current?.focus();
                  }}
                  sideChatId={activeRecap.target.id}
                  tenantId={tenantId}
                />
              </Suspense>
              <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
                <span>{t(sideChatMessages.recapSummaryLabel)}</span>
                <textarea
                  className="min-h-24 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
                  data-testid="side-chat-recap-textarea"
                  maxLength={10000}
                  onChange={(event) =>
                    dispatch({
                      kind: "set-recap-summary",
                      summary: event.target.value,
                    })
                  }
                  placeholder={t(sideChatMessages.recapSummaryPlaceholder)}
                  ref={recapTextareaRef}
                  value={activeRecap.summary}
                />
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  checked={activeRecap.archive}
                  className="size-4 rounded border-border accent-primary"
                  data-testid="side-chat-recap-archive-checkbox"
                  onChange={(event) =>
                    dispatch({
                      kind: "set-recap-archive",
                      archive: event.target.checked,
                    })
                  }
                  type="checkbox"
                />
                <span>{t(sideChatMessages.recapArchiveCheckbox)}</span>
              </label>
              {activeRecap.error ? (
                <p className="text-xs text-destructive" role="alert">
                  {activeRecap.error}
                </p>
              ) : null}
            </div>
          </ModalDialog>
        ) : null}
      </div>
      {showVerificationRollup ? (
        <Suspense fallback={null}>
          <LazySideChatVerificationRollup
            currentRoom={currentRoom}
            defaultSideChatTitle={defaultTabTitle}
            directRoomId={directRoomId}
            runningRoomIds={runningRoomIds}
            sideChats={allItems}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </>
  );
}

const SIDE_CHAT_CONTEXT_PRESSURE_THRESHOLD_PCT = 75;

function SideChatContextPressureRing({
  directRoomId,
  sideChatId,
  tenantId,
}: {
  readonly directRoomId: string;
  readonly sideChatId: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const query = useQuery({
    ...roomContextTelemetryQueryOptions(
      client,
      tenantId,
      directRoomId,
      sideChatId,
    ),
    enabled: Boolean(
      tenantId &&
      directRoomId &&
      sideChatId &&
      typeof client.api?.GET === "function",
    ),
  });
  const entry = Array.isArray(query.data?.items)
    ? query.data.items[0]
    : undefined;
  const occupancyPct = hasValidExactContextOccupancy(entry)
    ? (entry?.last_usage?.occupancy_pct ?? null)
    : null;
  if (
    occupancyPct == null ||
    occupancyPct < SIDE_CHAT_CONTEXT_PRESSURE_THRESHOLD_PCT
  ) {
    return null;
  }
  const rounded = Math.round(occupancyPct);
  const label = t(sideChatMessages.contextPressureTooltip, {
    percent: String(rounded),
  });
  return (
    <span
      aria-label={label}
      className="inline-flex shrink-0 items-center"
      data-testid={`side-chat-context-pressure-${sideChatId}`}
      title={label}
    >
      <ContextRingGauge
        percent={occupancyPct}
        size={8}
        state="exact"
        strokeWidth={1.5}
      />
    </span>
  );
}

function GroupTabMiniAvatars({
  actors,
}: {
  readonly actors: readonly TeamHubActorRef[];
}) {
  if (actors.length === 0) {
    return (
      <span
        aria-hidden="true"
        className="inline-flex shrink-0 text-app-muted/80"
      >
        <Icon icon={UserGroupIcon} size={12} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center -space-x-1"
    >
      {actors.map((actor) => (
        <span
          className="inline-flex rounded-full ring-1 ring-app-surface"
          key={actor.id}
        >
          <ActorAvatar
            actorId={actor.id}
            kind={actor.kind}
            name={actor.display_name}
            size="micro"
          />
        </span>
      ))}
    </span>
  );
}

function SideChatTabPill({
  active,
  archived = false,
  closing = false,
  directRoomId,
  displayTitle,
  groupPreviewActors = [],
  isGroup = false,
  item,
  onClose,
  onContextMenu,
  onSelect,
  renaming = false,
  running,
  tenantId,
}: {
  active: boolean;
  archived?: boolean;
  closing?: boolean;
  directRoomId: string;
  displayTitle: string;
  groupPreviewActors?: readonly TeamHubActorRef[];
  isGroup?: boolean;
  item: TeamHubSideChatSummary;
  onClose?: () => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  onSelect: () => void;
  renaming?: boolean;
  running: boolean;
  tenantId: string;
}) {
  const t = useT();
  const unread = !active ? (item.unread_message_count ?? 0) : 0;
  const canClose = !archived && Boolean(onClose);
  const pillRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active) return;
    pillRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [active]);

  return (
    <div
      ref={pillRef}
      className={cn(
        "group relative inline-flex h-9 shrink-0 items-center rounded-full text-xs font-medium transition-colors duration-150 sm:h-7 pointer-coarse:h-9",
        active
          ? "bg-primary/12 text-foreground shadow-xs ring-1 ring-primary/25"
          : "bg-muted/50 text-app-muted hover:bg-app-hover hover:text-foreground",
        renaming && "ring-1 ring-primary/60",
      )}
    >
      <button
        aria-current={active ? "page" : undefined}
        className={cn(
          "inline-flex h-full items-center gap-1.5 rounded-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          canClose ? "pl-2.5 pr-1" : "px-2.5",
        )}
        data-run-state={running ? "running" : "idle"}
        data-testid={`side-chat-tab-${item.id}`}
        onAuxClick={(event) => {
          if (event.button === 1 && canClose && !closing) {
            event.preventDefault();
            event.stopPropagation();
            onClose?.();
          }
        }}
        onClick={onSelect}
        onContextMenu={onContextMenu}
        onMouseDown={(event) => {
          if (event.button === 1 && canClose) {
            event.preventDefault();
          }
        }}
        title={displayTitle}
        type="button"
      >
        {isGroup ? <GroupTabMiniAvatars actors={groupPreviewActors} /> : null}
        {!isGroup || running ? (
          <CalmStatusDot
            halo={running}
            size="xs"
            srLabel={
              running
                ? t(sideChatMessages.runningStatus)
                : t(sideChatMessages.idleStatus)
            }
            tone={running ? "running" : "idle"}
          />
        ) : null}
        <span className="max-w-36 truncate">{displayTitle}</span>
        {!archived ? (
          <SideChatContextPressureRing
            directRoomId={directRoomId}
            sideChatId={item.id}
            tenantId={tenantId}
          />
        ) : null}
        {archived ? (
          <span className="rounded bg-muted px-1 py-0.5 text-2xs text-muted-foreground">
            {t(sideChatMessages.archivedBadge)}
          </span>
        ) : null}
        {unread > 0 ? (
          <span
            aria-label={t(sideChatMessages.unreadCount, { count: unread })}
            className="inline-flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-2xs font-semibold text-destructive-foreground"
            data-testid={`side-chat-unread-${item.id}`}
          >
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </button>

      {canClose ? (
        <button
          aria-label={t(sideChatMessages.closeTabAria, { title: displayTitle })}
          className={cn(
            "inline-flex size-9 shrink-0 items-center justify-center rounded-full text-app-muted transition-[opacity,background-color,color] duration-150 hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 sm:size-7 pointer-coarse:size-9",
            active
              ? "opacity-80 hover:opacity-100"
              : "opacity-80 sm:opacity-0 sm:group-hover:opacity-80 sm:group-focus-within:opacity-80 pointer-coarse:opacity-80 hover:!opacity-100",
          )}
          data-testid={`side-chat-tab-close-${item.id}`}
          data-voice-close=""
          data-voice-risk="never"
          disabled={closing}
          onClick={(event) => {
            event.stopPropagation();
            onClose?.();
          }}
          onContextMenu={onContextMenu}
          title={t(sideChatMessages.closeAction)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      ) : null}
    </div>
  );
}
