import {
  AlarmClockIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  Note01Icon,
  PinIcon,
  PinOffIcon,
  ShuffleIcon,
  Tick02Icon,
  TickDouble02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  domAnimation,
  LazyMotion,
  m as motionElem,
  useReducedMotion,
} from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { ActionMenu } from "@/components/ui/action-menu";
import { Button, buttonClassName } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { showToast } from "@/components/ui/toast-store";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  beginCatchUp,
  buildCatchUpEntries,
  catchUpAttention,
  catchUpNote,
  clearCatchUpWalk,
  countCatchUpScopes,
  filterCatchUpEntries,
  readCatchUpWalk,
  sortCatchUpEntries,
  writeCatchUpWalk,
  type CatchUpRoom,
  type CatchUpScopeFilter,
  type CatchUpSortMode,
  type CatchUpWalk,
} from "./catch-up";
import { keepCatchUpInPocket } from "./catch-up-note";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import { roomActionsMessages as m } from "./room-actions.messages";
import { roomDeckMessages as dm } from "./room-deck/room-deck.messages";
import {
  RoomDeckKbd,
  RoomDeckShortcutBar,
  RoomDeckStyleControls,
  RoomDeckSwitcher,
  type ShortcutLegendItem,
} from "./room-deck/room-deck-chrome";
import { useRoomDeckPreferences } from "./room-deck/room-deck-preferences";
import type { RoomDeckContextData } from "./room-deck/room-deck-reasons";
import {
  CARD_STACK_SPRING,
  INSTANT_TRANSITION,
  prefersReducedMotion,
  shouldIgnoreDeckShortcut,
  SPLIT_FLAP_TRANSITION,
} from "./room-deck/room-deck-stage-motion";
import {
  InboxZeroMedallion,
  IndexDeckStack,
  OrbitalCatchUpGauge,
  SplitFlapHeaderStrip,
} from "./room-deck/room-deck-visuals";
import { RoomSpotlightCard } from "./room-deck/room-spotlight-card";
import { useRoomDeckSound } from "./room-deck/use-room-deck-sound";
import { roomMarkReadCursor } from "./room-mark-read";
import {
  useMarkAllRoomsRead,
  useRoomMarkRead,
  useRoomPin,
} from "./room-nav-actions";
import {
  teamHubIdentityQueryOptions,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "./room-queries";
import { roomChatPath } from "./room-routes";
import {
  clearRoomSnooze,
  roomSnoozeUntil,
  setRoomSnooze,
  type RoomSnoozeChoice,
} from "./room-snooze";
import { surprisePath } from "./surprise-room";
import { useRoomActivity } from "./use-room-activity";

type ExitDirection = "mark-read" | "skip" | "prev";

interface UndoRecord {
  readonly previousIndex: number;
  readonly snoozedRoomId?: string;
}

function syntheticRoomForFrozen(
  frozen: CatchUpRoom,
  tenantId: string,
): TeamHubRoomListItem {
  const nowIso = new Date().toISOString();
  return {
    created_at: nowIso,
    created_by: {
      display_name: frozen.name,
      id: `actor-${frozen.id}`,
      kind: "human",
      tenant_id: tenantId,
    },
    id: frozen.id,
    kind: "room",
    latest_room_seq: 1,
    name: frozen.name,
    read_through_room_seq: 0,
    tenant_id: tenantId,
    unread_mention_count: frozen.unreadMentions,
    unread_message_count: frozen.unreadMessages,
    updated_at: nowIso,
  };
}

/**
 * Walks the chats that had new messages or mentions when Catch up started.
 * The list stays put after those badges clear, so opening one chat does not
 * lose the rest. Users can mark read in place, peek recent messages, snooze,
 * pin, undo, and finish with an Inbox Zero review.
 */
export function CatchUpPage() {
  const t = useT();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const interfaceMode = useInterfaceMode();
  const simpleMode = interfaceMode?.simple ?? false;
  const reducedMotionHook = useReducedMotion();
  const reducedMotion = Boolean(reducedMotionHook) || prefersReducedMotion();

  const canQuery = typeof client.api?.GET === "function";
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const rooms = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const agents = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: canQuery,
    retry: false,
  });
  const availability = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    enabled: canQuery,
    retry: false,
  });
  const activity = useRoomActivity(tenantId, canQuery);
  const accountId = identity.data?.account.id;
  const { preferences, updatePreferences } = useRoomDeckPreferences(accountId);

  const markReadMutation = useRoomMarkRead(tenantId);
  const markAllRead = useMarkAllRoomsRead(tenantId);
  const pinMutation = useRoomPin(tenantId);

  const [walk, setWalk] = useState<CatchUpWalk | undefined>();
  const [sortMode, setSortMode] = useState<CatchUpSortMode>("priority");
  const [scope, setScope] = useState<CatchUpScopeFilter>("all");
  const [peekOpen, setPeekOpen] = useState(false);
  const [exitDirection, setExitDirection] = useState<ExitDirection>("skip");
  const [clearedIds, setClearedIds] = useState<ReadonlySet<string>>(new Set());
  const [undoStack, setUndoStack] = useState<UndoRecord[]>([]);
  const [stats, setStats] = useState({ cleared: 0, opened: 0, snoozed: 0 });
  const [kept, setKept] = useState<"kept" | "already" | "failed" | undefined>();
  const [confirmMarkAllOpen, setConfirmMarkAllOpen] = useState(false);
  const [revealKey, setRevealKey] = useState(0);
  const started = useRef(false);
  const prevFinishedRef = useRef(false);

  const sound = useRoomDeckSound({
    enabled: preferences.soundEnabled,
    onForcedMute: () => updatePreferences({ soundEnabled: false }),
    reducedMotion,
  });

  const keep = useMutation({
    mutationFn: (note: string) =>
      keepCatchUpInPocket({ client, note, queryClient, tenantId }),
    onError: () => setKept("failed"),
    onSuccess: (result) => setKept(result),
  });

  useEffect(() => {
    if (started.current || !accountId || !rooms.data) return;
    started.current = true;
    const stored = readCatchUpWalk(accountId, tenantId);
    const fresh = beginCatchUp(rooms.data.items);
    const storedFinished =
      stored !== undefined && stored.index >= stored.rooms.length;
    const next =
      stored && !(storedFinished && fresh.rooms.length > 0) ? stored : fresh;
    if (next !== stored && next.rooms.length > 0) {
      writeCatchUpWalk(accountId, tenantId, next);
    }
    setWalk(next);
  }, [accountId, rooms.data, tenantId]);

  const allRooms = useMemo(
    () => (Array.isArray(rooms.data?.items) ? rooms.data.items : []),
    [rooms.data?.items],
  );
  const liveRoomsById = useMemo(
    () => new Map(allRooms.map((item) => [item.id, item] as const)),
    [allRooms],
  );

  const agentItems = useMemo(
    () => (Array.isArray(agents.data?.items) ? agents.data.items : []),
    [agents.data?.items],
  );
  const availabilityItems = useMemo(
    () =>
      Array.isArray(availability.data?.items) ? availability.data.items : [],
    [availability.data?.items],
  );

  const onlineAgentCount = useMemo(
    () =>
      availabilityItems.filter(
        (item) => item?.availability?.status === "online",
      ).length,
    [availabilityItems],
  );

  const context = useMemo<RoomDeckContextData>(
    () => ({
      agentByActorId: new Map(
        agentItems
          .filter((item) => Boolean(item?.actor?.id))
          .map((item) => [item.actor.id, item] as const),
      ),
      availabilityByActorId: new Map(
        availabilityItems
          .filter((item) => Boolean(item?.actor_id))
          .map((item) => [item.actor_id, item] as const),
      ),
      failedRoomsByRoomId: activity.failedRoomsByRoomId,
      runningRoomIds: new Set(activity.runningRoomIds),
      runningTasksByRoom: activity.runningTasksByRoom,
    }),
    [
      activity.failedRoomsByRoomId,
      activity.runningRoomIds,
      activity.runningTasksByRoom,
      agentItems,
      availabilityItems,
    ],
  );

  const replaceWalk = useCallback(
    (next: CatchUpWalk) => {
      if (!accountId) return;
      if (next.rooms.length === 0) clearCatchUpWalk(accountId, tenantId);
      else writeCatchUpWalk(accountId, tenantId, next);
      setWalk(next);
    },
    [accountId, tenantId],
  );

  const allEntries = useMemo(
    () =>
      buildCatchUpEntries(
        walk?.rooms ?? [],
        liveRoomsById,
        context.runningRoomIds,
        context.runningTasksByRoom,
        clearedIds,
      ),
    [
      clearedIds,
      context.runningRoomIds,
      context.runningTasksByRoom,
      liveRoomsById,
      walk?.rooms,
    ],
  );

  const scopeCounts = useMemo(
    () => countCatchUpScopes(allEntries),
    [allEntries],
  );

  const orderedEntries = useMemo(
    () => filterCatchUpEntries(sortCatchUpEntries(allEntries, sortMode), scope),
    [allEntries, scope, sortMode],
  );

  // When scope is "all", walk.index maps 1:1 to orderedEntries and persists in
  // sessionStorage across Room visits; narrowed slices keep an in-memory cursor.
  const [filteredIndex, setFilteredIndex] = useState(0);
  const usingNativeIndex = scope === "all";
  const activeIndex = usingNativeIndex
    ? (walk?.index ?? 0)
    : Math.min(filteredIndex, orderedEntries.length);

  const currentEntry = orderedEntries[activeIndex];
  const current = currentEntry?.frozen;
  const currentLiveRoom = currentEntry?.live;
  const cardRoom =
    currentLiveRoom ??
    (current ? syntheticRoomForFrozen(current, tenantId) : undefined);

  const isWalkFinished =
    Boolean(walk) &&
    (walk!.rooms.length === 0 ||
      (usingNativeIndex
        ? walk!.index >= walk!.rooms.length
        : orderedEntries.length > 0 && activeIndex >= orderedEntries.length));

  useEffect(() => {
    if (
      isWalkFinished &&
      !prevFinishedRef.current &&
      walk &&
      walk.rooms.length > 0
    ) {
      sound.playInboxZero();
    }
    prevFinishedRef.current = isWalkFinished;
  }, [isWalkFinished, sound, walk]);

  const setActiveIndex = useCallback(
    (nextIndex: number) => {
      setPeekOpen(false);
      setRevealKey((value) => value + 1);
      if (usingNativeIndex && walk) {
        replaceWalk({ ...walk, index: nextIndex });
      } else {
        setFilteredIndex(nextIndex);
      }
    },
    [replaceWalk, usingNativeIndex, walk],
  );

  const handleNext = useCallback(() => {
    if (!current) return;
    setExitDirection("skip");
    setUndoStack((stack) =>
      [...stack, { previousIndex: activeIndex }].slice(-12),
    );
    sound.playStep();
    setActiveIndex(activeIndex + 1);
  }, [activeIndex, current, setActiveIndex, sound]);

  const handlePrevious = useCallback(() => {
    if (activeIndex <= 0) return;
    setExitDirection("prev");
    sound.playStep();
    setActiveIndex(activeIndex - 1);
  }, [activeIndex, setActiveIndex, sound]);

  const handleUndo = useCallback(() => {
    const last = undoStack.at(-1);
    if (!last) return;
    setUndoStack((stack) => stack.slice(0, -1));
    if (last.snoozedRoomId && accountId) {
      clearRoomSnooze(accountId, last.snoozedRoomId, new Date());
      setStats((currentStats) => ({
        ...currentStats,
        snoozed: Math.max(0, currentStats.snoozed - 1),
      }));
    }
    setExitDirection("prev");
    sound.playStep();
    setActiveIndex(last.previousIndex);
  }, [accountId, setActiveIndex, sound, undoStack]);

  const markReadCursor = currentLiveRoom
    ? roomMarkReadCursor(currentLiveRoom)
    : undefined;

  const handleMarkReadAndNext = useCallback(() => {
    if (!current || !currentLiveRoom || markReadCursor === undefined) return;
    const targetId = current.id;
    const targetName = current.name;
    const previousIndex = activeIndex;

    setExitDirection("mark-read");
    setClearedIds((prev) => new Set([...prev, targetId]));
    setStats((currentStats) => ({
      ...currentStats,
      cleared: currentStats.cleared + 1,
    }));
    sound.playMarkRead();
    setActiveIndex(previousIndex + 1);

    markReadMutation.mutate(
      { roomId: targetId, throughRoomSeq: markReadCursor },
      {
        onError: () => {
          setClearedIds((prev) => {
            const copy = new Set(prev);
            copy.delete(targetId);
            return copy;
          });
          setStats((currentStats) => ({
            ...currentStats,
            cleared: Math.max(0, currentStats.cleared - 1),
          }));
          setExitDirection("prev");
          setActiveIndex(previousIndex);
          showToast({
            message: t(dm.markReadFailed, { title: targetName }),
            tone: "danger",
          });
        },
        onSuccess: () => {
          showToast({
            message: t(dm.markReadSuccess, { title: targetName }),
            tone: "success",
          });
        },
      },
    );
  }, [
    activeIndex,
    current,
    currentLiveRoom,
    markReadCursor,
    markReadMutation,
    setActiveIndex,
    sound,
    t,
  ]);

  const handleSnooze = useCallback(
    (choice: RoomSnoozeChoice) => {
      if (!current || !accountId) return;
      const now = new Date();
      setRoomSnooze(accountId, current.id, roomSnoozeUntil(choice, now), now);
      setUndoStack((stack) =>
        [
          ...stack,
          { previousIndex: activeIndex, snoozedRoomId: current.id },
        ].slice(-12),
      );
      setStats((currentStats) => ({
        ...currentStats,
        snoozed: currentStats.snoozed + 1,
      }));
      setExitDirection("skip");
      sound.playStep();
      setActiveIndex(activeIndex + 1);
      showToast({
        message: t(dm.snoozedToast, { title: current.name }),
        tone: "neutral",
      });
    },
    [accountId, activeIndex, current, setActiveIndex, sound, t],
  );

  const handleTogglePin = useCallback(() => {
    if (!current || !currentLiveRoom) return;
    const nextPinned = !currentLiveRoom.pinned_at;
    pinMutation.mutate(
      { pinned: nextPinned, roomId: current.id },
      {
        onError: () => showToast({ message: t(dm.pinFailed), tone: "danger" }),
        onSuccess: () =>
          showToast({
            message: t(nextPinned ? dm.pinnedToast : dm.unpinnedToast, {
              title: current.name,
            }),
            tone: "success",
          }),
      },
    );
  }, [current, currentLiveRoom, pinMutation, t]);

  const startOver = useCallback(() => {
    if (!rooms.data) return;
    setKept(undefined);
    setScope("all");
    setSortMode("priority");
    setFilteredIndex(0);
    setClearedIds(new Set());
    setUndoStack([]);
    setStats({ cleared: 0, opened: 0, snoozed: 0 });
    setPeekOpen(false);
    replaceWalk(beginCatchUp(rooms.data.items));
  }, [replaceWalk, rooms.data]);

  const unreadLiveRooms = useMemo(
    () =>
      allRooms.filter(
        (room) =>
          room.kind !== "thread" &&
          !room.archived_at &&
          room.participation !== "left" &&
          roomMarkReadCursor(room) !== undefined,
      ),
    [allRooms],
  );

  const handleConfirmMarkAllRead = useCallback(async () => {
    if (unreadLiveRooms.length === 0) {
      setConfirmMarkAllOpen(false);
      return;
    }
    const count = unreadLiveRooms.length;
    await markAllRead.markAll(unreadLiveRooms);
    setConfirmMarkAllOpen(false);
    setClearedIds(
      (prev) => new Set([...prev, ...unreadLiveRooms.map((r) => r.id)]),
    );
    setStats((currentStats) => ({
      ...currentStats,
      cleared: currentStats.cleared + count,
    }));
    if (walk) {
      replaceWalk({ ...walk, index: walk.rooms.length });
    }
    setFilteredIndex(orderedEntries.length);
    sound.playInboxZero();
    showToast({
      message: t(dm.markAllReadDone, { count }),
      tone: "success",
    });
  }, [
    markAllRead,
    orderedEntries.length,
    replaceWalk,
    sound,
    t,
    unreadLiveRooms,
    walk,
  ]);

  const chatsPath = `/t/${encodeURIComponent(tenantId)}/rooms`;
  const activeChatHref = current
    ? roomChatPath(tenantId, current.id)
    : undefined;

  // Global keyboard workflow for triage (E, Enter/O, ArrowRight/J, ArrowLeft/K, P, F, Z, M, Esc)
  const shortcutRef = useRef({
    activeChatHref,
    canMarkRead: markReadCursor !== undefined,
    canPrev: activeIndex > 0,
    canUndo: undoStack.length > 0,
    chatsPath,
    handleMarkReadAndNext,
    handleNext,
    handlePrevious,
    handleTogglePin,
    handleUndo,
    hasCurrent: Boolean(current),
    onOpenCurrent: () =>
      setStats((currentStats) => ({
        ...currentStats,
        opened: currentStats.opened + 1,
      })),
    togglePeek: () => setPeekOpen((open) => !open),
    toggleSound: () =>
      updatePreferences((curr) => ({
        ...curr,
        soundEnabled: !curr.soundEnabled,
      })),
  });
  shortcutRef.current = {
    activeChatHref,
    canMarkRead: markReadCursor !== undefined,
    canPrev: activeIndex > 0,
    canUndo: undoStack.length > 0,
    chatsPath,
    handleMarkReadAndNext,
    handleNext,
    handlePrevious,
    handleTogglePin,
    handleUndo,
    hasCurrent: Boolean(current),
    onOpenCurrent: () =>
      setStats((currentStats) => ({
        ...currentStats,
        opened: currentStats.opened + 1,
      })),
    togglePeek: () => setPeekOpen((open) => !open),
    toggleSound: () =>
      updatePreferences((curr) => ({
        ...curr,
        soundEnabled: !curr.soundEnabled,
      })),
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreDeckShortcut(event)) return;
      const handlers = shortcutRef.current;
      const lower = event.key.toLowerCase();

      if (event.key === "Escape") {
        event.preventDefault();
        void navigate(handlers.chatsPath);
        return;
      }
      if (lower === "m") {
        event.preventDefault();
        handlers.toggleSound();
        return;
      }
      if (lower === "z" && handlers.canUndo) {
        event.preventDefault();
        handlers.handleUndo();
        return;
      }
      if (!handlers.hasCurrent) return;

      if (lower === "e" && handlers.canMarkRead) {
        event.preventDefault();
        handlers.handleMarkReadAndNext();
        return;
      }
      if (event.key === "ArrowRight" || lower === "j") {
        event.preventDefault();
        handlers.handleNext();
        return;
      }
      if ((event.key === "ArrowLeft" || lower === "k") && handlers.canPrev) {
        event.preventDefault();
        handlers.handlePrevious();
        return;
      }
      if (lower === "p") {
        event.preventDefault();
        handlers.togglePeek();
        return;
      }
      if (lower === "f") {
        event.preventDefault();
        handlers.handleTogglePin();
        return;
      }
      if ((event.key === "Enter" || lower === "o") && handlers.activeChatHref) {
        const activeTag = (document.activeElement as HTMLElement | null)
          ?.tagName;
        if (
          event.key === "Enter" &&
          (activeTag === "BUTTON" || activeTag === "A")
        ) {
          return;
        }
        event.preventDefault();
        handlers.onOpenCurrent();
        void navigate(handlers.activeChatHref);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  const remainingAfterCurrent = Math.max(
    0,
    orderedEntries.length - activeIndex - 1,
  );
  const completedCount = Math.min(activeIndex, orderedEntries.length);

  const scopeItems: Array<{
    id: CatchUpScopeFilter;
    label: string;
    count: number;
  }> = [
    { count: scopeCounts.all, id: "all", label: t(dm.scopeAll) },
    { count: scopeCounts.mentions, id: "mentions", label: t(dm.scopeMentions) },
    { count: scopeCounts.direct, id: "direct", label: t(dm.scopeDirect) },
    { count: scopeCounts.groups, id: "groups", label: t(dm.scopeGroups) },
  ];

  const shortcutItems: ShortcutLegendItem[] = [
    ...(markReadCursor !== undefined
      ? [{ keys: ["E"], label: t(dm.shortcutMarkRead) }]
      : []),
    { keys: ["↵"], label: t(dm.shortcutOpen) },
    { keys: ["←", "→"], label: t(dm.shortcutNext) },
    { keys: ["P"], label: t(dm.shortcutPeek) },
    { keys: ["F"], label: t(dm.shortcutPin) },
    ...(undoStack.length > 0
      ? [{ keys: ["Z"], label: t(dm.shortcutUndo) }]
      : []),
    { keys: ["M"], label: t(dm.shortcutSound) },
    { keys: ["Esc"], label: t(dm.shortcutBack) },
  ];

  const cardEnterInitial = reducedMotion
    ? false
    : exitDirection === "prev"
      ? { opacity: 0.92, x: -24 }
      : exitDirection === "mark-read"
        ? { opacity: 0.92, scale: 0.975, y: 12 }
        : { opacity: 0.92, scale: 0.98, x: 20 };

  return (
    <LazyMotion features={domAnimation}>
      <main
        className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-app-canvas px-4 py-5 sm:px-6 sm:py-6"
        data-deck-style={preferences.style}
      >
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <SubpageHeader
            backLabel={t(m.backToChats)}
            backTo={chatsPath}
            description={t(dm.catchUpDescription)}
            title={t(m.catchUpTitle)}
          />

          <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2">
            <RoomDeckSwitcher
              active="catch-up"
              awakeCount={onlineAgentCount}
              tenantId={tenantId}
              unreadCount={unreadLiveRooms.length}
            />
            <RoomDeckStyleControls
              onChangeStyle={(nextStyle) =>
                updatePreferences({ style: nextStyle })
              }
              onToggleSound={() =>
                updatePreferences((curr) => ({
                  ...curr,
                  soundEnabled: !curr.soundEnabled,
                }))
              }
              soundEnabled={preferences.soundEnabled}
              style={preferences.style}
            />
          </div>

          {identity.isError || rooms.isError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-app-danger-border bg-app-status-danger-surface px-5 py-4 text-sm text-app-danger"
              role="alert"
            >
              <span>{t(m.catchUpLoadFailed)}</span>
              <Button
                onClick={() => {
                  void identity.refetch();
                  void rooms.refetch();
                }}
                size="compact"
                tone="ghost"
              >
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : !walk ? (
            <div
              className="flex items-center gap-2.5 rounded-2xl border border-border bg-card px-5 py-6 text-sm text-app-muted shadow-sm"
              role="status"
            >
              <Spinner size={15} />
              <span>{t(m.catchUpLoading)}</span>
            </div>
          ) : walk.rooms.length > 0 && !isWalkFinished ? (
            <>
              {/* Scope filters, sort order, and Mark All Read escape hatch */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div
                  aria-label={t(dm.scopeGroupLabel)}
                  className="flex flex-wrap items-center gap-1.5"
                  role="tablist"
                >
                  {scopeItems.map((item) => {
                    const selected = item.id === scope;
                    return (
                      <button
                        aria-selected={selected}
                        className={cn(
                          "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                          selected
                            ? "border-app-focus bg-card text-foreground shadow-sm"
                            : "border-border bg-muted text-muted-foreground hover:text-foreground",
                        )}
                        key={item.id}
                        onClick={() => {
                          setScope(item.id);
                          setFilteredIndex(0);
                          setPeekOpen(false);
                        }}
                        role="tab"
                        type="button"
                      >
                        <span>{item.label}</span>
                        <span className="font-mono text-2xs opacity-75 tabular-nums">
                          {item.count}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!simpleMode ? (
                    <div
                      aria-label={t(dm.sortGroupLabel)}
                      className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5"
                      role="radiogroup"
                    >
                      {(
                        [
                          { id: "priority", label: t(dm.sortPriority) },
                          { id: "list", label: t(dm.sortOriginal) },
                        ] as const
                      ).map((option) => {
                        const checked = sortMode === option.id;
                        return (
                          <button
                            aria-checked={checked}
                            className={cn(
                              "h-7 rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                              checked
                                ? "bg-card text-foreground shadow-sm"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                            key={option.id}
                            onClick={() => {
                              setSortMode(option.id);
                              setFilteredIndex(0);
                              setPeekOpen(false);
                            }}
                            role="radio"
                            type="button"
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {unreadLiveRooms.length > 0 ? (
                    <Button
                      loading={markAllRead.running}
                      onClick={() => setConfirmMarkAllOpen(true)}
                      size="compact"
                      tone="ghost"
                    >
                      <Icon icon={TickDouble02Icon} size={13} />
                      <span>{t(dm.markAllReadAction)}</span>
                    </Button>
                  ) : null}
                </div>
              </div>

              {orderedEntries.length === 0 ? (
                <section className="flex flex-col items-start gap-3 rounded-2xl border border-border bg-card p-6 shadow-sm">
                  <h2 className="text-base font-semibold text-foreground">
                    {t(dm.scopeEmptyTitle)}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    {t(dm.scopeEmptyBody)}
                  </p>
                  <Button
                    onClick={() => {
                      setScope("all");
                      setFilteredIndex(0);
                    }}
                    size="compact"
                    tone="secondary"
                  >
                    {t(dm.scopeReset)}
                  </Button>
                </section>
              ) : current && cardRoom ? (
                <section
                  aria-label={current.name}
                  className="flex flex-col gap-3.5"
                >
                  {/* Style-specific queue progress instrument */}
                  {preferences.style === "orbital-dial" ? (
                    <OrbitalCatchUpGauge
                      completed={completedCount}
                      reducedMotion={reducedMotion}
                      total={orderedEntries.length}
                    />
                  ) : preferences.style === "split-flap" ? (
                    <SplitFlapHeaderStrip
                      code={`${String(activeIndex + 1).padStart(2, "0")}/${String(orderedEntries.length).padStart(2, "0")}`}
                      reducedMotion={reducedMotion}
                      subtitle={t(dm.queueRemaining, {
                        count: remainingAfterCurrent + 1,
                      })}
                      tag={t(dm.flapQueueTag)}
                      title={current.name}
                    />
                  ) : (
                    <div className="flex items-center gap-3 px-0.5">
                      <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                        <motionElem.div
                          animate={{
                            width: `${Math.round(((activeIndex + 1) / Math.max(orderedEntries.length, 1)) * 100)}%`,
                          }}
                          className="h-full rounded-full bg-app-focus"
                          initial={false}
                          transition={
                            reducedMotion
                              ? INSTANT_TRANSITION
                              : CARD_STACK_SPRING
                          }
                        />
                      </div>
                      <span className="font-mono text-2xs text-app-subtle tabular-nums">
                        {t(dm.queueRemaining, {
                          count: remainingAfterCurrent + 1,
                        })}
                      </span>
                    </div>
                  )}

                  {/* Active triage card stage */}
                  {(() => {
                    const cardNode = (
                      <motionElem.div
                        animate={{
                          opacity: 1,
                          rotate: 0,
                          scale: 1,
                          x: 0,
                          y: 0,
                        }}
                        initial={cardEnterInitial}
                        key={`${current.id}-${activeIndex}-${revealKey}`}
                        transition={
                          reducedMotion
                            ? INSTANT_TRANSITION
                            : preferences.style === "split-flap"
                              ? SPLIT_FLAP_TRANSITION
                              : CARD_STACK_SPRING
                        }
                      >
                        <RoomSpotlightCard
                          actions={
                            <>
                              <div className="flex flex-wrap items-center gap-2">
                                {activeIndex > 0 ? (
                                  <Button
                                    onClick={handlePrevious}
                                    size="compact"
                                    tone="secondary"
                                  >
                                    <Icon icon={ArrowLeft01Icon} size={13} />
                                    <span>{t(m.previous)}</span>
                                  </Button>
                                ) : null}

                                {activeChatHref ? (
                                  <Link
                                    className={buttonClassName({
                                      size: "compact",
                                      tone: "primary",
                                    })}
                                    onClick={() =>
                                      setStats((curr) => ({
                                        ...curr,
                                        opened: curr.opened + 1,
                                      }))
                                    }
                                    to={activeChatHref}
                                  >
                                    <span>{t(commonMessages.open)}</span>
                                    <Icon icon={ArrowUpRight01Icon} size={13} />
                                    <RoomDeckKbd
                                      className="hidden sm:inline-flex"
                                      onAction
                                    >
                                      ↵
                                    </RoomDeckKbd>
                                  </Link>
                                ) : null}

                                <Button
                                  disabled={
                                    markReadCursor === undefined ||
                                    markReadMutation.isPending
                                  }
                                  onClick={handleMarkReadAndNext}
                                  size="compact"
                                  title={
                                    markReadCursor === undefined
                                      ? t(dm.markReadUnavailable)
                                      : undefined
                                  }
                                  tone="secondary"
                                >
                                  <Icon icon={Tick02Icon} size={13} />
                                  <span>{t(dm.markReadAndNext)}</span>
                                  <RoomDeckKbd className="hidden sm:inline-flex">
                                    E
                                  </RoomDeckKbd>
                                </Button>

                                <Button
                                  onClick={handleNext}
                                  size="compact"
                                  tone="secondary"
                                >
                                  <span>
                                    {t(
                                      activeIndex + 1 === orderedEntries.length
                                        ? m.finish
                                        : m.next,
                                    )}
                                  </span>
                                  <Icon icon={ArrowRight01Icon} size={13} />
                                </Button>
                              </div>

                              {!simpleMode ? (
                                <div className="flex flex-wrap items-center gap-1">
                                  {accountId ? (
                                    <ActionMenu
                                      buttonClassName={buttonClassName({
                                        size: "compact",
                                        tone: "ghost",
                                      })}
                                      items={[
                                        {
                                          icon: (
                                            <Icon
                                              icon={AlarmClockIcon}
                                              size={13}
                                            />
                                          ),
                                          label: t(dm.snoozeHour),
                                          onSelect: () => handleSnooze("hour"),
                                        },
                                        {
                                          icon: (
                                            <Icon
                                              icon={AlarmClockIcon}
                                              size={13}
                                            />
                                          ),
                                          label: t(dm.snoozeMorning),
                                          onSelect: () =>
                                            handleSnooze("morning"),
                                        },
                                      ]}
                                      label={t(dm.snoozeAction)}
                                      trigger={
                                        <span className="inline-flex items-center gap-1">
                                          <Icon
                                            icon={AlarmClockIcon}
                                            size={13}
                                          />
                                          <span>{t(dm.snoozeAction)}</span>
                                        </span>
                                      }
                                    />
                                  ) : null}

                                  {currentLiveRoom ? (
                                    <Button
                                      loading={pinMutation.isPending}
                                      onClick={handleTogglePin}
                                      size="compact"
                                      tone="ghost"
                                    >
                                      <Icon
                                        icon={
                                          currentLiveRoom.pinned_at
                                            ? PinOffIcon
                                            : PinIcon
                                        }
                                        size={13}
                                      />
                                      <span>
                                        {currentLiveRoom.pinned_at
                                          ? t(dm.unpinAction)
                                          : t(dm.pinAction)}
                                      </span>
                                    </Button>
                                  ) : null}

                                  {undoStack.length > 0 ? (
                                    <Button
                                      onClick={handleUndo}
                                      size="compact"
                                      tone="ghost"
                                    >
                                      <Icon
                                        icon={ArrowTurnBackwardIcon}
                                        size={13}
                                      />
                                      <span>{t(dm.undoAction)}</span>
                                    </Button>
                                  ) : null}
                                </div>
                              ) : null}
                            </>
                          }
                          context={context}
                          eyebrow={
                            <span className="font-mono text-2xs font-medium text-muted-foreground tabular-nums">
                              {t(m.catchUpProgress, {
                                current: activeIndex + 1,
                                total: orderedEntries.length,
                              })}
                            </span>
                          }
                          fallbackPreview={current.preview}
                          headerMeta={
                            currentEntry.cleared ? (
                              <StatusPill tone="success">
                                {t(dm.badgeCleared)}
                              </StatusPill>
                            ) : undefined
                          }
                          onTogglePeek={() => setPeekOpen((open) => !open)}
                          peekOpen={peekOpen}
                          reasonLine={catchUpAttention(current, t)}
                          reducedMotion={reducedMotion}
                          revealKey={revealKey}
                          room={cardRoom}
                          simpleMode={simpleMode}
                          style={preferences.style}
                          tenantId={tenantId}
                        />
                      </motionElem.div>
                    );

                    return preferences.style === "index-deck" ? (
                      <IndexDeckStack
                        depth={Math.min(2, remainingAfterCurrent)}
                        reducedMotion={reducedMotion}
                      >
                        {cardNode}
                      </IndexDeckStack>
                    ) : (
                      cardNode
                    );
                  })()}

                  <RoomDeckShortcutBar items={shortcutItems} />
                </section>
              ) : null}
            </>
          ) : (
            /* Inbox Zero completion stage */
            <motionElem.section
              animate={{ opacity: 1, scale: 1, y: 0 }}
              className={cn(
                "relative overflow-hidden border border-border bg-card p-6 shadow-md sm:p-7",
                preferences.style === "split-flap"
                  ? "rounded-xl"
                  : "rounded-2xl",
              )}
              data-testid="catch-up-inbox-zero"
              initial={
                reducedMotion ? false : { opacity: 0.92, scale: 0.985, y: 6 }
              }
              transition={
                reducedMotion ? INSTANT_TRANSITION : CARD_STACK_SPRING
              }
            >
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 h-px"
                style={{
                  background:
                    "linear-gradient(90deg, transparent, currentColor, transparent)",
                  opacity: 0.14,
                }}
              />
              <div className="flex flex-col gap-5">
                <div className="flex items-start gap-4">
                  <InboxZeroMedallion reducedMotion={reducedMotion} />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <h2 className="text-xl font-semibold tracking-tight text-app-ink">
                      {t(m.catchUpDoneTitle)}
                    </h2>
                    <p className="text-sm leading-6 text-app-muted">
                      {walk.rooms.length === 0
                        ? t(m.catchUpNothingNew)
                        : t(m.catchUpWalkedChats, { count: walk.rooms.length })}
                    </p>
                    {walk.rooms.length > 0 ? (
                      <p className="text-xs text-muted-foreground">
                        {t(dm.inboxZeroSubtitle)}
                      </p>
                    ) : null}
                  </div>
                </div>

                {walk.rooms.length > 0 &&
                (stats.cleared > 0 || stats.opened > 0 || stats.snoozed > 0) ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {stats.cleared > 0 ? (
                      <StatusPill tone="success">
                        {t(dm.inboxZeroClearedStat, { count: stats.cleared })}
                      </StatusPill>
                    ) : null}
                    {stats.opened > 0 ? (
                      <StatusPill tone="info">
                        {t(dm.inboxZeroOpenedStat, { count: stats.opened })}
                      </StatusPill>
                    ) : null}
                    {stats.snoozed > 0 ? (
                      <StatusPill tone="neutral">
                        {t(dm.inboxZeroSnoozedStat, { count: stats.snoozed })}
                      </StatusPill>
                    ) : null}
                  </div>
                ) : null}

                {walk.rooms.length > 0 ? (
                  <ul className="divide-y divide-border rounded-xl border border-border bg-muted px-3.5 py-1 text-sm text-app-ink">
                    {walk.rooms.map((room) => (
                      <li
                        className="flex items-center justify-between gap-2 py-2"
                        key={room.id}
                      >
                        <span className="truncate font-medium">
                          {room.name}
                        </span>
                        {clearedIds.has(room.id) ? (
                          <span className="shrink-0 text-xs text-app-success">
                            {t(dm.badgeCleared)}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}

                <div className="flex flex-wrap items-center gap-2.5 border-t border-border pt-4">
                  {walk.rooms.length === 0 ? (
                    <>
                      <Link
                        className={buttonClassName({
                          size: "compact",
                          tone: "secondary",
                        })}
                        to={chatsPath}
                      >
                        {t(m.backToChats)}
                      </Link>
                      <Link
                        className={buttonClassName({
                          size: "compact",
                          tone: "primary",
                        })}
                        to={surprisePath(tenantId)}
                      >
                        <Icon icon={ShuffleIcon} size={13} />
                        <span>{t(dm.inboxZeroGoSurprise)}</span>
                      </Link>
                    </>
                  ) : (
                    <>
                      {kept !== "kept" && kept !== "already" ? (
                        <Button
                          loading={keep.isPending}
                          onClick={() => {
                            const note = catchUpNote(walk.rooms, t);
                            if (note) keep.mutate(note);
                          }}
                          size="compact"
                          tone="primary"
                        >
                          <Icon icon={Note01Icon} size={13} />
                          <span>{t(m.catchUpKeepInNote)}</span>
                        </Button>
                      ) : null}
                      <Link
                        className={buttonClassName({
                          size: "compact",
                          tone: "secondary",
                        })}
                        to={surprisePath(tenantId)}
                      >
                        <Icon icon={ShuffleIcon} size={13} />
                        <span>{t(dm.inboxZeroGoSurprise)}</span>
                      </Link>
                      <Button onClick={startOver} size="compact" tone="ghost">
                        {t(m.catchUpStartOver)}
                      </Button>
                    </>
                  )}
                </div>

                {kept === "kept" || kept === "already" ? (
                  <p className="text-sm text-app-success" role="status">
                    {t(m.catchUpKeptInNote)}
                  </p>
                ) : null}
                {kept === "failed" ? (
                  <p className="text-sm text-app-danger" role="alert">
                    {t(m.catchUpSaveFailed)}
                  </p>
                ) : null}
              </div>
            </motionElem.section>
          )}
        </div>

        {confirmMarkAllOpen ? (
          <ConfirmDialog
            confirmLabel={t(dm.markAllReadConfirmButton)}
            confirmTone="primary"
            description={t(dm.markAllReadConfirmBody, {
              count: unreadLiveRooms.length,
            })}
            onCancel={() => setConfirmMarkAllOpen(false)}
            onConfirm={() => void handleConfirmMarkAllRead()}
            pending={markAllRead.running}
            title={t(dm.markAllReadConfirmTitle)}
          />
        ) : null}
      </main>
    </LazyMotion>
  );
}
