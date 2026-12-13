import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  FlashIcon,
  PinIcon,
  PinOffIcon,
  ShuffleIcon,
  SlashIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  domAnimation,
  LazyMotion,
  m as motionElem,
  useReducedMotion,
} from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { showToast } from "@/components/ui/toast-store";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { beginCatchUp } from "./catch-up";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import { RoomAvatar } from "./members/room-avatar";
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
import {
  resolveSurpriseReason,
  timeOfDayGreeting,
  type RoomDeckContextData,
} from "./room-deck/room-deck-reasons";
import {
  INDEX_DECK_SPRING,
  INSTANT_TRANSITION,
  prefersReducedMotion,
  shouldIgnoreDeckShortcut,
  SPLIT_FLAP_TRANSITION,
  SURPRISE_RIFFLE_DELAYS_MS,
} from "./room-deck/room-deck-stage-motion";
import {
  IndexDeckStack,
  OrbitalSurpriseDial,
  SplitFlapHeaderStrip,
} from "./room-deck/room-deck-visuals";
import { RoomSpotlightCard } from "./room-deck/room-spotlight-card";
import { useRoomDeckSound } from "./room-deck/use-room-deck-sound";
import { roomMarkReadCursor } from "./room-mark-read";
import { useRoomMarkRead, useRoomPin } from "./room-nav-actions";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "./room-queries";
import { roomChatPath } from "./room-routes";
import { roomSnoozedIds, useRoomSnooze } from "./room-snooze";
import {
  baseSurprisePool,
  buildRiffleFrames,
  countSurpriseModes,
  filterSurpriseRoomsByMode,
  nextSurprisePick,
  readSurpriseSeenIds,
  readSurpriseSkippedToday,
  roomsToSpin,
  surpriseRoomTitle,
  writeSurpriseSeenIds,
  writeSurpriseSkippedToday,
  type SurpriseFilterOptions,
  type SurpriseMode,
} from "./surprise-room";
import { useRoomActivity } from "./use-room-activity";
import { whoIsAwakePath } from "./who-is-awake";

const TRAIL_LIMIT = 5;

/** Spins the rooms you belong to with tactile motion, modes, and inline preview. */
export function SurpriseRoomPage() {
  const t = useT();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const interfaceMode = useInterfaceMode();
  const simpleMode = interfaceMode?.simple ?? false;
  const reducedMotionHook = useReducedMotion();
  const reducedMotion = Boolean(reducedMotionHook) || prefersReducedMotion();

  const canQuery = typeof client.api?.GET === "function";
  const identity = useQuery({
    ...teamHubIdentityQueryOptions(client),
    enabled: canQuery,
    retry: false,
  });
  const accountId = identity.data?.account.id;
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
  const anotherMe = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled: canQuery,
    retry: false,
  });
  const activity = useRoomActivity(tenantId, canQuery);
  const snoozeMap = useRoomSnooze(accountId);
  const { preferences, updatePreferences } = useRoomDeckPreferences(accountId);

  const pinMutation = useRoomPin(tenantId);
  const markReadMutation = useRoomMarkRead(tenantId);

  const [mode, setMode] = useState<SurpriseMode>("all");
  const [phase, setPhase] = useState<"idle" | "spinning" | "landed">("idle");
  const [shownId, setShownId] = useState<string>();
  const [trailIds, setTrailIds] = useState<string[]>([]);
  const [peekOpen, setPeekOpen] = useState(false);
  const [cheerTick, setCheerTick] = useState(0);
  const [revealKey, setRevealKey] = useState(0);
  const [spinCycle, setSpinCycle] = useState(0);
  const [skippedIds, setSkippedIds] = useState<string[]>(() =>
    readSurpriseSkippedToday(tenantId),
  );

  const spinRunIdRef = useRef(0);
  const spinTimerRef = useRef<number | undefined>(undefined);
  const targetRoomRef = useRef<TeamHubRoomListItem | undefined>(undefined);

  const sound = useRoomDeckSound({
    enabled: preferences.soundEnabled,
    onForcedMute: () => updatePreferences({ soundEnabled: false }),
    reducedMotion,
  });

  useEffect(() => {
    setSkippedIds(readSurpriseSkippedToday(tenantId));
  }, [tenantId]);

  useEffect(() => {
    return () => {
      if (spinTimerRef.current !== undefined) {
        window.clearTimeout(spinTimerRef.current);
      }
    };
  }, []);

  const allRooms = useMemo(
    () => (Array.isArray(rooms.data?.items) ? rooms.data.items : []),
    [rooms.data?.items],
  );
  const spinableRooms = useMemo(() => roomsToSpin(allRooms), [allRooms]);
  const roomsById = useMemo(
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

  const context = useMemo<RoomDeckContextData>(() => {
    return {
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
    };
  }, [
    activity.failedRoomsByRoomId,
    activity.runningRoomIds,
    activity.runningTasksByRoom,
    agentItems,
    availabilityItems,
  ]);

  const onlineAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of availabilityItems) {
      if (item?.availability?.status === "online") ids.add(item.actor_id);
    }
    return ids;
  }, [availabilityItems]);

  const snoozedIdSet = useMemo(
    () => roomSnoozedIds(snoozeMap, new Date()),
    [snoozeMap],
  );
  const skippedIdSet = useMemo(() => new Set(skippedIds), [skippedIds]);
  const anotherMeRoomId = anotherMe.data?.room_id;

  const filterOptions = useMemo<SurpriseFilterOptions>(
    () => ({
      anotherMeRoomId,
      excludeAnotherMe: preferences.excludeAnotherMe,
      excludeChannels: preferences.excludeChannels,
      failedRoomIds: new Set(activity.failedRoomIds),
      onlineAgentIds,
      runningRoomIds: context.runningRoomIds,
      skippedIds: skippedIdSet,
      snoozedIds: snoozedIdSet,
    }),
    [
      activity.failedRoomIds,
      anotherMeRoomId,
      context.runningRoomIds,
      onlineAgentIds,
      preferences.excludeAnotherMe,
      preferences.excludeChannels,
      skippedIdSet,
      snoozedIdSet,
    ],
  );

  const basePool = useMemo(
    () => baseSurprisePool(allRooms, filterOptions),
    [allRooms, filterOptions],
  );
  const modeCounts = useMemo(
    () => countSurpriseModes(basePool, filterOptions),
    [basePool, filterOptions],
  );
  const modeCandidates = useMemo(
    () => filterSurpriseRoomsByMode(basePool, mode, filterOptions),
    [basePool, filterOptions, mode],
  );

  const hasChannelsInSpace = useMemo(
    () => spinableRooms.some((room) => Boolean(room.channel)),
    [spinableRooms],
  );
  const hasAnotherMeInSpace = useMemo(
    () =>
      Boolean(
        anotherMeRoomId &&
        spinableRooms.some((room) => room.id === anotherMeRoomId),
      ),
    [anotherMeRoomId, spinableRooms],
  );

  const unreadTotal = useMemo(
    () => beginCatchUp(allRooms).rooms.length,
    [allRooms],
  );

  const shownRoom = shownId ? roomsById.get(shownId) : undefined;
  const shownTitle = shownRoom ? surpriseRoomTitle(shownRoom) : undefined;
  const trailRooms = useMemo(
    () =>
      trailIds
        .map((id) => roomsById.get(id))
        .filter((room): room is TeamHubRoomListItem => Boolean(room)),
    [roomsById, trailIds],
  );

  const clearPendingSpinTimer = useCallback(() => {
    if (spinTimerRef.current !== undefined) {
      window.clearTimeout(spinTimerRef.current);
      spinTimerRef.current = undefined;
    }
  }, []);

  const commitLanding = useCallback(
    (target: TeamHubRoomListItem) => {
      clearPendingSpinTimer();
      targetRoomRef.current = target;
      setShownId(target.id);
      setPhase("landed");
      setPeekOpen(false);
      setRevealKey((value) => value + 1);
      if (target.kind === "direct" && target.direct_peer?.kind === "agent") {
        setCheerTick((value) => value + 1);
      }
      setTrailIds((current) =>
        [target.id, ...current.filter((id) => id !== target.id)].slice(
          0,
          TRAIL_LIMIT,
        ),
      );
      sound.playLand();
    },
    [clearPendingSpinTimer, sound],
  );

  const spin = useCallback(() => {
    if (phase === "spinning" && targetRoomRef.current) {
      // Pressing Space or clicking mid-spin snaps cleanly to the target.
      spinRunIdRef.current += 1;
      commitLanding(targetRoomRef.current);
      return;
    }

    if (modeCandidates.length === 0) return;

    const seen = readSurpriseSeenIds(tenantId, mode);
    const result = nextSurprisePick(
      modeCandidates,
      seen,
      mode,
      filterOptions,
      Math.random,
    );
    if (!result) return;

    writeSurpriseSeenIds(tenantId, mode, result.seenIds);
    const target = result.room;
    targetRoomRef.current = target;
    setPeekOpen(false);

    const immediate =
      prefersReducedMotion() || reducedMotion || modeCandidates.length <= 1;
    if (immediate) {
      commitLanding(target);
      return;
    }

    clearPendingSpinTimer();
    const runId = spinRunIdRef.current + 1;
    spinRunIdRef.current = runId;
    setSpinCycle((value) => value + 1);
    setPhase("spinning");

    const frames = buildRiffleFrames(
      modeCandidates,
      target,
      SURPRISE_RIFFLE_DELAYS_MS.length,
      Math.random,
    );

    if (frames.length === 0) {
      commitLanding(target);
      return;
    }

    const step = (index: number) => {
      if (spinRunIdRef.current !== runId) return;
      if (index >= frames.length) {
        commitLanding(target);
        return;
      }
      const previewRoom = frames[index]!;
      setShownId(previewRoom.id);
      sound.playTick(index / Math.max(frames.length - 1, 1));
      const delay = SURPRISE_RIFFLE_DELAYS_MS[index] ?? 180;
      spinTimerRef.current = window.setTimeout(() => step(index + 1), delay);
    };

    step(0);
  }, [
    clearPendingSpinTimer,
    commitLanding,
    filterOptions,
    mode,
    modeCandidates,
    phase,
    reducedMotion,
    sound,
    tenantId,
  ]);

  const handleSelectMode = useCallback(
    (nextMode: SurpriseMode) => {
      if (nextMode === mode) return;
      clearPendingSpinTimer();
      spinRunIdRef.current += 1;
      setMode(nextMode);
      setPhase("idle");
      setShownId(undefined);
      setPeekOpen(false);
    },
    [clearPendingSpinTimer, mode],
  );

  const handleSelectFromTrail = useCallback(
    (room: TeamHubRoomListItem) => {
      clearPendingSpinTimer();
      spinRunIdRef.current += 1;
      targetRoomRef.current = room;
      setShownId(room.id);
      setPhase("landed");
      setPeekOpen(false);
      setRevealKey((value) => value + 1);
      sound.playStep();
    },
    [clearPendingSpinTimer, sound],
  );

  const handleSkipToday = useCallback(() => {
    if (!shownRoom || phase !== "landed") return;
    const nextSkipped = [...new Set([...skippedIds, shownRoom.id])];
    setSkippedIds(nextSkipped);
    writeSurpriseSkippedToday(tenantId, nextSkipped);
    showToast({
      message: t(dm.skippedTodayToast, {
        title: surpriseRoomTitle(shownRoom),
      }),
      tone: "neutral",
    });
    const remaining = modeCandidates.filter((item) => item.id !== shownRoom.id);
    if (remaining.length === 0) {
      setShownId(undefined);
      setPhase("idle");
      return;
    }
    const seen = readSurpriseSeenIds(tenantId, mode);
    const next = nextSurprisePick(
      remaining,
      seen,
      mode,
      filterOptions,
      Math.random,
    );
    if (next) {
      writeSurpriseSeenIds(tenantId, mode, next.seenIds);
      commitLanding(next.room);
    }
  }, [
    commitLanding,
    filterOptions,
    mode,
    modeCandidates,
    phase,
    shownRoom,
    skippedIds,
    t,
    tenantId,
  ]);

  const handleResetSkipped = useCallback(() => {
    setSkippedIds([]);
    writeSurpriseSkippedToday(tenantId, []);
  }, [tenantId]);

  const handleTogglePin = useCallback(() => {
    if (!shownRoom || phase !== "landed") return;
    const nextPinned = !shownRoom.pinned_at;
    const title = surpriseRoomTitle(shownRoom);
    pinMutation.mutate(
      { pinned: nextPinned, roomId: shownRoom.id },
      {
        onError: () => {
          showToast({ message: t(dm.pinFailed), tone: "danger" });
        },
        onSuccess: () => {
          showToast({
            message: t(nextPinned ? dm.pinnedToast : dm.unpinnedToast, {
              title,
            }),
            tone: "success",
          });
        },
      },
    );
  }, [phase, pinMutation, shownRoom, t]);

  const markReadCursor = shownRoom ? roomMarkReadCursor(shownRoom) : undefined;

  const handleMarkRead = useCallback(() => {
    if (!shownRoom || markReadCursor === undefined || phase !== "landed") {
      return;
    }
    const title = surpriseRoomTitle(shownRoom);
    markReadMutation.mutate(
      { roomId: shownRoom.id, throughRoomSeq: markReadCursor },
      {
        onError: () => {
          showToast({
            message: t(dm.markReadFailed, { title }),
            tone: "danger",
          });
        },
        onSuccess: () => {
          sound.playMarkRead();
          showToast({
            message: t(dm.markReadSuccess, { title }),
            tone: "success",
          });
        },
      },
    );
  }, [markReadCursor, markReadMutation, phase, shownRoom, sound, t]);

  const chatsPath = `/t/${encodeURIComponent(tenantId)}/rooms`;
  const activeChatHref = shownRoom
    ? roomChatPath(tenantId, shownRoom.id)
    : undefined;

  // Global keyboard workflow (Space, Enter, P, E, F, X, M, Esc)
  const shortcutHandlersRef = useRef({
    activeChatHref,
    chatsPath,
    handleMarkRead,
    handleSkipToday,
    handleTogglePin,
    markReadAvailable: markReadCursor !== undefined,
    phase,
    spin,
    togglePeek: () => setPeekOpen((open) => !open),
    toggleSound: () =>
      updatePreferences((current) => ({
        ...current,
        soundEnabled: !current.soundEnabled,
      })),
  });
  shortcutHandlersRef.current = {
    activeChatHref,
    chatsPath,
    handleMarkRead,
    handleSkipToday,
    handleTogglePin,
    markReadAvailable: markReadCursor !== undefined,
    phase,
    spin,
    togglePeek: () => setPeekOpen((open) => !open),
    toggleSound: () =>
      updatePreferences((current) => ({
        ...current,
        soundEnabled: !current.soundEnabled,
      })),
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreDeckShortcut(event)) return;
      const handlers = shortcutHandlersRef.current;
      const lower = event.key.toLowerCase();

      if (event.code === "Space" || event.key === " ") {
        event.preventDefault();
        handlers.spin();
        return;
      }
      if (
        event.key === "Enter" &&
        handlers.phase === "landed" &&
        handlers.activeChatHref
      ) {
        const activeTag = (document.activeElement as HTMLElement | null)
          ?.tagName;
        if (activeTag === "BUTTON" || activeTag === "A") return;
        event.preventDefault();
        void navigate(handlers.activeChatHref);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        void navigate(handlers.chatsPath);
        return;
      }
      if (lower === "p" && handlers.phase === "landed") {
        event.preventDefault();
        handlers.togglePeek();
        return;
      }
      if (lower === "f" && handlers.phase === "landed") {
        event.preventDefault();
        handlers.handleTogglePin();
        return;
      }
      if (
        lower === "e" &&
        handlers.phase === "landed" &&
        handlers.markReadAvailable
      ) {
        event.preventDefault();
        handlers.handleMarkRead();
        return;
      }
      if (lower === "x" && handlers.phase === "landed") {
        event.preventDefault();
        handlers.handleSkipToday();
        return;
      }
      if (lower === "m") {
        event.preventDefault();
        handlers.toggleSound();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  const modeItems: Array<{ id: SurpriseMode; label: string; count: number }> = [
    { count: modeCounts.all, id: "all", label: t(dm.modeAll) },
    { count: modeCounts.active, id: "active", label: t(dm.modeActive) },
    { count: modeCounts.revisit, id: "revisit", label: t(dm.modeRevisit) },
    { count: modeCounts.agents, id: "agents", label: t(dm.modeAgents) },
    ...(modeCounts.pinned >= 2
      ? [
          {
            count: modeCounts.pinned,
            id: "pinned" as const,
            label: t(dm.modePinned),
          },
        ]
      : []),
  ];

  const shortcutItems: ShortcutLegendItem[] = [
    { keys: ["Space"], label: t(dm.shortcutSpin) },
    ...(phase === "landed"
      ? [
          { keys: ["↵"], label: t(dm.shortcutOpen) },
          { keys: ["P"], label: t(dm.shortcutPeek) },
          ...(markReadCursor !== undefined
            ? [{ keys: ["E"], label: t(dm.shortcutMarkRead) }]
            : []),
          { keys: ["F"], label: t(dm.shortcutPin) },
          { keys: ["X"], label: t(dm.shortcutSkipToday) },
        ]
      : []),
    { keys: ["M"], label: t(dm.shortcutSound) },
    { keys: ["Esc"], label: t(dm.shortcutBack) },
  ];

  const statusHeadline =
    phase === "idle"
      ? t(m.surpriseReady)
      : phase === "spinning"
        ? (shownTitle ?? t(m.surpriseSpinning))
        : t(m.surpriseLanded, { title: shownTitle ?? "" });

  const currentModeLabel =
    modeItems.find((item) => item.id === mode)?.label ?? t(dm.modeAll);

  const stageCard = shownRoom ? (
    <motionElem.div
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={
        reducedMotion
          ? { opacity: 0 }
          : preferences.style === "split-flap"
            ? { opacity: 0, x: -24 }
            : { opacity: 0, scale: 0.97, y: -14 }
      }
      initial={
        reducedMotion
          ? false
          : preferences.style === "split-flap"
            ? { opacity: 0.92, x: 20 }
            : { opacity: 0.92, scale: 0.985, y: 12 }
      }
      key={
        phase === "spinning"
          ? `spin-${shownRoom.id}`
          : `landed-${shownRoom.id}-${revealKey}`
      }
      transition={
        reducedMotion
          ? INSTANT_TRANSITION
          : preferences.style === "split-flap"
            ? SPLIT_FLAP_TRANSITION
            : INDEX_DECK_SPRING
      }
    >
      <RoomSpotlightCard
        actions={
          phase === "landed" && activeChatHref ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  className={buttonClassName({ tone: "primary" })}
                  to={activeChatHref}
                >
                  <span>{t(m.surpriseGoTo, { title: shownTitle ?? "" })}</span>
                  <Icon icon={ArrowUpRight01Icon} size={14} />
                  <RoomDeckKbd className="hidden sm:inline-flex" onAction>
                    ↵
                  </RoomDeckKbd>
                </Link>
                <Button onClick={spin} tone="secondary" type="button">
                  <Icon icon={ShuffleIcon} size={14} />
                  <span>{t(m.surpriseSpinAgain)}</span>
                  <RoomDeckKbd className="hidden sm:inline-flex">
                    Space
                  </RoomDeckKbd>
                </Button>
              </div>

              {!simpleMode ? (
                <div className="flex flex-wrap items-center gap-1">
                  {markReadCursor !== undefined ? (
                    <Button
                      loading={markReadMutation.isPending}
                      onClick={handleMarkRead}
                      size="compact"
                      tone="ghost"
                    >
                      <Icon icon={Tick02Icon} size={13} />
                      <span>{t(dm.shortcutMarkRead)}</span>
                    </Button>
                  ) : null}
                  <Button
                    loading={pinMutation.isPending}
                    onClick={handleTogglePin}
                    size="compact"
                    tone="ghost"
                  >
                    <Icon
                      icon={shownRoom.pinned_at ? PinOffIcon : PinIcon}
                      size={13}
                    />
                    <span>
                      {shownRoom.pinned_at
                        ? t(dm.unpinAction)
                        : t(dm.pinAction)}
                    </span>
                  </Button>
                  <Button onClick={handleSkipToday} size="compact" tone="ghost">
                    <Icon icon={SlashIcon} size={13} />
                    <span>{t(dm.skipTodayAction)}</span>
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="flex w-full items-center justify-between gap-2">
              <Button onClick={spin} tone="secondary" type="button">
                <Spinner size={13} />
                <span>{t(m.surpriseSpinning)}</span>
              </Button>
              <span className="text-xs text-muted-foreground">
                {t(dm.spinFastForwardHint)}
              </span>
            </div>
          )
        }
        cheerTick={cheerTick}
        context={context}
        isSpinning={phase === "spinning"}
        onCardClick={spin}
        onTogglePeek={() => setPeekOpen((open) => !open)}
        peekOpen={peekOpen}
        reasonLine={
          modeCandidates.length === 1 && phase === "landed"
            ? t(dm.singleRoomNote)
            : resolveSurpriseReason(shownRoom, context, t)
        }
        reducedMotion={reducedMotion}
        revealKey={revealKey}
        room={shownRoom}
        simpleMode={simpleMode}
        style={preferences.style}
        tenantId={tenantId}
      />
    </motionElem.div>
  ) : (
    /* Idle ready stage card */
    <div
      className={cn(
        "relative overflow-hidden border border-border bg-card p-6 shadow-md sm:p-7",
        preferences.style === "split-flap" ? "rounded-xl" : "rounded-2xl",
      )}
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
      <div className="flex flex-col items-start gap-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex size-9 items-center justify-center rounded-xl border border-border bg-muted text-foreground">
              <Icon icon={ShuffleIcon} size={17} />
            </span>
            <p className="text-lg font-semibold tracking-tight text-foreground">
              {t(m.surpriseReady)}
            </p>
          </div>
          <p className="max-w-md text-sm leading-6 text-muted-foreground">
            {t(m.surpriseDescription)}
          </p>
        </div>

        <Button
          className="shrink-0"
          onClick={spin}
          size="large"
          tone="primary"
          type="button"
        >
          <Icon icon={ShuffleIcon} size={15} />
          <span>{t(m.surpriseSpin)}</span>
          <RoomDeckKbd className="hidden sm:inline-flex" onAction>
            Space
          </RoomDeckKbd>
        </Button>
      </div>
    </div>
  );

  return (
    <LazyMotion features={domAnimation}>
      <main
        className="min-h-0 flex-1 overflow-y-auto bg-app-canvas px-4 py-5 sm:px-6 sm:py-6"
        data-deck-style={preferences.style}
      >
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <SubpageHeader
            backLabel={t(m.backToChats)}
            backTo={chatsPath}
            description={timeOfDayGreeting(t)}
            title={t(m.surpriseTitle)}
          />

          <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2">
            <RoomDeckSwitcher
              active="surprise"
              awakeCount={onlineAgentIds.size}
              tenantId={tenantId}
              unreadCount={unreadTotal}
            />
            <RoomDeckStyleControls
              onChangeStyle={(nextStyle) =>
                updatePreferences({ style: nextStyle })
              }
              onToggleSound={() =>
                updatePreferences((current) => ({
                  ...current,
                  soundEnabled: !current.soundEnabled,
                }))
              }
              soundEnabled={preferences.soundEnabled}
              style={preferences.style}
            />
          </div>

          {rooms.isPending ? (
            <div
              className="flex items-center gap-2.5 rounded-2xl border border-border bg-card px-5 py-6 text-sm text-muted-foreground shadow-sm"
              role="status"
            >
              <Spinner size={15} />
              <span>{t(m.surpriseLoading)}</span>
            </div>
          ) : rooms.isError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-app-danger-border bg-app-status-danger-surface px-5 py-4 text-sm text-destructive"
              role="alert"
            >
              <span>{t(m.surpriseLoadFailed)}</span>
              <Button
                onClick={() => void rooms.refetch()}
                size="compact"
                tone="ghost"
              >
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : spinableRooms.length === 0 ? (
            <section className="flex flex-col items-start gap-4 rounded-2xl border border-border bg-card p-6 shadow-sm">
              <p className="text-sm text-muted-foreground" role="status">
                {t(m.surpriseEmpty)}
              </p>
              <div className="flex flex-wrap items-center gap-2.5">
                {interfaceMode?.createRoom ? (
                  <Button
                    onClick={() => interfaceMode.createRoom()}
                    size="compact"
                    tone="primary"
                  >
                    {t(dm.emptyCreateRoom)}
                  </Button>
                ) : null}
                <Link
                  className={buttonClassName({
                    size: "compact",
                    tone: "secondary",
                  })}
                  to={whoIsAwakePath(tenantId)}
                >
                  <Icon icon={FlashIcon} size={13} />
                  <span>{t(dm.emptyBrowseAwake)}</span>
                </Link>
              </div>
            </section>
          ) : (
            <>
              {/* Mode filter chips & optional scope toggles */}
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div
                  aria-label={t(dm.modeGroupLabel)}
                  className="flex flex-wrap items-center gap-1.5"
                  role="tablist"
                >
                  {modeItems.map((item) => {
                    const selected = item.id === mode;
                    const empty = item.count === 0;
                    return (
                      <button
                        aria-selected={selected}
                        className={cn(
                          "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                          selected
                            ? "border-app-focus bg-card text-foreground shadow-sm"
                            : empty
                              ? "border-border bg-muted text-muted-foreground opacity-60 hover:opacity-80"
                              : "border-border bg-muted text-muted-foreground hover:text-foreground",
                        )}
                        data-surprise-mode={item.id}
                        key={item.id}
                        onClick={() => handleSelectMode(item.id)}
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

                {!simpleMode &&
                (hasChannelsInSpace ||
                  hasAnotherMeInSpace ||
                  skippedIds.length > 0) ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {hasChannelsInSpace ? (
                      <button
                        aria-pressed={preferences.excludeChannels}
                        className={cn(
                          "inline-flex h-7 items-center rounded-md border px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          preferences.excludeChannels
                            ? "border-border-hover bg-card text-foreground"
                            : "border-transparent bg-muted text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() =>
                          updatePreferences((current) => ({
                            ...current,
                            excludeChannels: !current.excludeChannels,
                          }))
                        }
                        type="button"
                      >
                        {t(dm.filterExcludeChannels)}
                      </button>
                    ) : null}
                    {hasAnotherMeInSpace ? (
                      <button
                        aria-pressed={preferences.excludeAnotherMe}
                        className={cn(
                          "inline-flex h-7 items-center rounded-md border px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          preferences.excludeAnotherMe
                            ? "border-border-hover bg-card text-foreground"
                            : "border-transparent bg-muted text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() =>
                          updatePreferences((current) => ({
                            ...current,
                            excludeAnotherMe: !current.excludeAnotherMe,
                          }))
                        }
                        type="button"
                      >
                        {t(dm.filterExcludeAnotherMe)}
                      </button>
                    ) : null}
                    {skippedIds.length > 0 ? (
                      <button
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-muted px-2 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={handleResetSkipped}
                        type="button"
                      >
                        <Icon icon={Cancel01Icon} size={11} />
                        <span>
                          {t(dm.skippedTodayReset, {
                            count: skippedIds.length,
                          })}
                        </span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Accessible status announcement */}
              <p
                className={cn(
                  "text-sm font-medium text-muted-foreground",
                  phase === "landed" && "text-foreground",
                )}
                role="status"
              >
                {statusHeadline}
              </p>

              {/* Empty mode state */}
              {modeCandidates.length === 0 ? (
                <section className="flex flex-col items-start gap-3 rounded-2xl border border-border bg-card p-6 shadow-sm">
                  <h2 className="text-base font-semibold text-foreground">
                    {t(dm.modeEmptyTitle)}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    {t(dm.modeEmptyBody)}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {mode !== "all" ? (
                      <Button
                        onClick={() => handleSelectMode("all")}
                        size="compact"
                        tone="primary"
                      >
                        {t(dm.modeEmptyReset)}
                      </Button>
                    ) : null}
                    {skippedIds.length > 0 ? (
                      <Button
                        onClick={handleResetSkipped}
                        size="compact"
                        tone="secondary"
                      >
                        {t(dm.skippedTodayReset, { count: skippedIds.length })}
                      </Button>
                    ) : null}
                  </div>
                </section>
              ) : (
                <div className="flex flex-col gap-3.5">
                  {/* Style-specific top visual instrument */}
                  {preferences.style === "orbital-dial" ? (
                    <OrbitalSurpriseDial
                      activeRoomId={shownRoom?.id}
                      candidates={modeCandidates}
                      phase={phase}
                      reducedMotion={reducedMotion}
                      runningRoomIds={context.runningRoomIds}
                      spinCycle={spinCycle}
                    />
                  ) : preferences.style === "split-flap" ? (
                    <SplitFlapHeaderStrip
                      code={`${String(modeCandidates.length).padStart(2, "0")} RM`}
                      reducedMotion={reducedMotion}
                      subtitle={currentModeLabel}
                      tag={t(dm.flapModeTag)}
                      title={
                        phase === "idle"
                          ? t(m.surpriseReady)
                          : (shownTitle ?? t(m.surpriseSpinning))
                      }
                    />
                  ) : null}

                  {/* Main card stage */}
                  {preferences.style === "index-deck" ? (
                    <IndexDeckStack
                      depth={Math.min(
                        2,
                        Math.max(0, modeCandidates.length - 1),
                      )}
                      reducedMotion={reducedMotion}
                    >
                      {stageCard}
                    </IndexDeckStack>
                  ) : (
                    stageCard
                  )}
                </div>
              )}

              {/* Recent trail strip so fast re-spins never lose a good pick */}
              {trailRooms.length > 0 ? (
                <section
                  aria-label={t(dm.trailLabel)}
                  className="flex flex-wrap items-center gap-2 pt-1"
                  data-testid="surprise-recent-trail"
                >
                  <span className="text-xs font-medium text-app-subtle">
                    {t(dm.trailLabel)}
                  </span>
                  {trailRooms.map((item) => {
                    const active =
                      item.id === shownRoom?.id && phase === "landed";
                    const name = surpriseRoomTitle(item);
                    const members = Array.isArray(item.member_preview)
                      ? item.member_preview
                      : item.direct_peer
                        ? [item.direct_peer]
                        : [];
                    return (
                      <button
                        className={cn(
                          "inline-flex max-w-44 items-center gap-1.5 rounded-lg border px-2 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          active
                            ? "border-app-focus bg-card text-foreground shadow-sm"
                            : "border-border bg-muted text-muted-foreground hover:bg-card hover:text-foreground",
                        )}
                        key={item.id}
                        onClick={() => handleSelectFromTrail(item)}
                        title={name}
                        type="button"
                      >
                        <span
                          className="shrink-0"
                          style={{ transform: "scale(0.75)" }}
                        >
                          <RoomAvatar members={members} size="nav" />
                        </span>
                        <span className="truncate">{name}</span>
                      </button>
                    );
                  })}
                </section>
              ) : null}

              <RoomDeckShortcutBar items={shortcutItems} />
            </>
          )}
        </div>
      </main>
    </LazyMotion>
  );
}
