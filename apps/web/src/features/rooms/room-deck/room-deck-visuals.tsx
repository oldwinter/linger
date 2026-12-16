import { AnimatePresence, m as motionElem } from "motion/react";
import type { ReactNode } from "react";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { roomDeckMessages as dm } from "./room-deck.messages";
import {
  INDEX_DECK_SPRING,
  INSTANT_TRANSITION,
  ORBITAL_SPRING,
  SPLIT_FLAP_TRANSITION,
} from "./room-deck-stage-motion";

const TOP_SHEEN_STYLE = {
  background: "linear-gradient(90deg, transparent, currentColor, transparent)",
  opacity: 0.14,
} as const;

/** Filmstrip edge sprocket perforations shared by Split-Flap cards and strips. */
export function SplitFlapPerforations({
  count = 5,
  insetY = 16,
  sides = "both",
  slotHeight = "h-2",
}: {
  count?: number;
  insetY?: number;
  sides?: "left" | "both";
  slotHeight?: "h-1.5" | "h-2";
}) {
  const slots = Array.from({ length: count }, (_, idx) => idx);
  return (
    <>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute flex flex-col justify-between opacity-60"
        style={{ bottom: insetY, left: 6, top: insetY }}
      >
        {slots.map((slot) => (
          <span
            className={cn(slotHeight, "w-1 rounded-sm bg-border-hover")}
            key={slot}
          />
        ))}
      </div>
      {sides === "both" ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute flex flex-col justify-between opacity-60"
          style={{ bottom: insetY, right: 6, top: insetY }}
        >
          {slots.map((slot) => (
            <span
              className={cn(slotHeight, "w-1 rounded-sm bg-border-hover")}
              key={slot}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

/**
 * 3-layer physical depth container for the default Index Deck aesthetic.
 * Displays 0–2 crisp peeking back-cards behind the active stage card so users
 * feel the physical weight of the pool or unread queue.
 */
export function IndexDeckStack({
  children,
  depth = 2,
  reducedMotion,
}: {
  children: ReactNode;
  /** Number of additional cards waiting behind the active one. */
  depth: number;
  reducedMotion: boolean;
}) {
  const showBack1 = depth >= 1;
  const showBack2 = depth >= 2;
  return (
    <div
      className={cn(
        "relative w-full",
        showBack2 ? "pb-4" : showBack1 ? "pb-2" : "",
      )}
    >
      {showBack2 ? (
        <motionElem.div
          animate={{ opacity: 0.52, scale: 0.935, y: 15 }}
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 bottom-4 rounded-2xl border border-border bg-muted"
          initial={false}
          transition={reducedMotion ? INSTANT_TRANSITION : INDEX_DECK_SPRING}
        />
      ) : null}
      {showBack1 ? (
        <motionElem.div
          animate={{ opacity: 0.85, scale: 0.968, y: 8 }}
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 bottom-2 rounded-2xl border border-border bg-card shadow-sm"
          initial={false}
          transition={reducedMotion ? INSTANT_TRANSITION : INDEX_DECK_SPRING}
        />
      ) : null}
      <div className="relative z-10">{children}</div>
    </div>
  );
}

const MAX_ORBITAL_DOTS = 24;

export function buildPlottedOrbitalCandidates(
  candidates: readonly TeamHubRoomListItem[],
  activeRoomId: string | undefined,
): {
  activePlottedIndex: number;
  activeRoom: TeamHubRoomListItem | undefined;
  plotted: TeamHubRoomListItem[];
} {
  const activeCandidateIndex = activeRoomId
    ? candidates.findIndex((room) => room.id === activeRoomId)
    : -1;
  const activeRoom =
    activeCandidateIndex >= 0 ? candidates[activeCandidateIndex] : undefined;

  if (candidates.length <= MAX_ORBITAL_DOTS) {
    return {
      activePlottedIndex: activeCandidateIndex >= 0 ? activeCandidateIndex : 0,
      activeRoom,
      plotted: [...candidates],
    };
  }

  const plotted: TeamHubRoomListItem[] = [];
  for (let slot = 0; slot < MAX_ORBITAL_DOTS; slot += 1) {
    const idx = Math.floor((slot * candidates.length) / MAX_ORBITAL_DOTS);
    plotted.push(candidates[idx]!);
  }

  let activePlottedIndex = 0;
  if (activeRoom) {
    const existingSlot = plotted.findIndex((room) => room.id === activeRoom.id);
    if (existingSlot >= 0) {
      activePlottedIndex = existingSlot;
    } else {
      const proportionalSlot = Math.min(
        MAX_ORBITAL_DOTS - 1,
        Math.floor(
          (activeCandidateIndex / candidates.length) * MAX_ORBITAL_DOTS,
        ),
      );
      plotted[proportionalSlot] = activeRoom;
      activePlottedIndex = proportionalSlot;
    }
  }

  return { activePlottedIndex, activeRoom, plotted };
}

/**
 * Compact astronomical hairline compass dial for the Orbital Dial style.
 * Carefully height-capped so it never crowds the Room snapshot card or Quick
 * Peek drawer on standard laptop viewports.
 */
export function OrbitalSurpriseDial({
  activeRoomId,
  activeRoomTitle,
  candidates,
  phase,
  reducedMotion,
  runningRoomIds,
  spinCycle,
}: {
  activeRoomId?: string;
  activeRoomTitle?: string;
  candidates: readonly TeamHubRoomListItem[];
  phase: "idle" | "spinning" | "landed";
  reducedMotion: boolean;
  runningRoomIds: ReadonlySet<string>;
  spinCycle: number;
}) {
  const t = useT();
  const { activePlottedIndex, activeRoom, plotted } =
    buildPlottedOrbitalCandidates(candidates, activeRoomId);
  const count = Math.max(plotted.length, 1);
  const targetAngle = (activePlottedIndex / count) * 360 - 90;
  const displayAngle =
    phase === "spinning"
      ? targetAngle + (spinCycle + 1) * 360 + 180
      : targetAngle + spinCycle * 360;
  const resolvedActiveTitle =
    (typeof activeRoomTitle === "string" && activeRoomTitle.trim()) ||
    (typeof activeRoom?.direct_peer?.display_name === "string" &&
      activeRoom.direct_peer.display_name.trim()) ||
    (typeof activeRoom?.name === "string" && activeRoom.name.trim()) ||
    t(dm.orbitalReady);

  return (
    <div
      className="relative flex w-full items-center justify-between gap-4 overflow-hidden rounded-2xl border border-border bg-card px-4 py-2 shadow-sm"
      data-deck-visual="orbital-dial"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px"
        style={TOP_SHEEN_STYLE}
      />
      <div
        className="relative flex shrink-0 items-center justify-center"
        style={{ height: 76, width: 76 }}
      >
        <svg
          aria-hidden="true"
          className="size-full overflow-visible"
          viewBox="-64 -64 128 128"
        >
          <circle
            className="stroke-border"
            cx="0"
            cy="0"
            fill="none"
            r="52"
            strokeWidth="1"
          />
          <circle
            className="stroke-border"
            cx="0"
            cy="0"
            fill="none"
            opacity="0.65"
            r="36"
            strokeDasharray="2 3"
            strokeWidth="1"
          />
          <circle
            className="stroke-border"
            cx="0"
            cy="0"
            fill="none"
            opacity="0.5"
            r="16"
            strokeWidth="1"
          />
          {plotted.map((room, index) => {
            const rad = ((index / count) * 360 - 90) * (Math.PI / 180);
            const x = Math.cos(rad) * 52;
            const y = Math.sin(rad) * 52;
            const isSelected = room.id === activeRoomId && phase !== "idle";
            const isBusy = runningRoomIds.has(room.id);
            const hasUnread =
              room.unread_message_count > 0 || room.unread_mention_count > 0;
            return (
              <circle
                className={cn(
                  isSelected
                    ? "fill-app-focus"
                    : isBusy
                      ? "fill-app-success"
                      : hasUnread
                        ? "fill-app-info"
                        : "fill-muted-foreground",
                )}
                cx={x}
                cy={y}
                data-orbital-room-id={room.id}
                data-orbital-selected={isSelected ? "true" : undefined}
                key={room.id}
                opacity={isSelected || isBusy || hasUnread ? 1 : 0.4}
                r={isSelected ? 4 : isBusy || hasUnread ? 2.5 : 1.75}
              />
            );
          })}
          <motionElem.g
            animate={{ rotate: displayAngle }}
            data-orbital-target-angle={String(targetAngle)}
            data-testid="orbital-dial-pointer"
            initial={false}
            style={{
              originX: "0px",
              originY: "0px",
              transformBox: "view-box",
              transformOrigin: "0px 0px",
            }}
            transition={
              reducedMotion
                ? INSTANT_TRANSITION
                : phase === "spinning"
                  ? { duration: 0.72, ease: [0.22, 1, 0.36, 1] }
                  : ORBITAL_SPRING
            }
          >
            <line
              className="stroke-app-focus"
              strokeLinecap="round"
              strokeWidth="1.5"
              x1="0"
              x2="46"
              y1="0"
              y2="0"
            />
            <circle className="fill-app-focus" cx="46" cy="0" r="2.5" />
          </motionElem.g>
          <circle
            className="fill-card stroke-border-hover"
            cx="0"
            cy="0"
            r="5"
            strokeWidth="1.5"
          />
        </svg>
      </div>

      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="font-mono text-2xs tracking-wide text-app-subtle tabular-nums">
          {t(dm.orbitalCandidateCount, { count: candidates.length })}
        </p>
        <p
          className="truncate text-base font-semibold tracking-tight text-foreground"
          data-testid="orbital-dial-title"
        >
          {phase === "idle" ? t(dm.orbitalReady) : resolvedActiveTitle}
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border pt-1 text-xs text-muted-foreground">
          <span>{t(dm.orbitalLegend)}</span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-1.5 rounded-full bg-app-info" />
            <span>{t(dm.modeActive)}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-1.5 rounded-full bg-app-success" />
            <span>{t(dm.badgeWorking)}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Compact radial progress instrument for Orbital Dial on Catch up.
 * Drains cleanly toward 0 as unread Rooms are cleared.
 */
export function OrbitalCatchUpGauge({
  completed,
  reducedMotion,
  total,
}: {
  completed: number;
  reducedMotion: boolean;
  total: number;
}) {
  const t = useT();
  const safeTotal = Math.max(total, 1);
  const remaining = Math.max(0, total - completed);
  const progress = Math.min(1, Math.max(0, completed / safeTotal));
  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - progress);

  return (
    <div
      className="relative flex items-center justify-between gap-4 overflow-hidden rounded-2xl border border-border bg-card px-4 py-2 shadow-sm"
      data-deck-visual="orbital-dial"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px"
        style={TOP_SHEEN_STYLE}
      />
      <div
        className="relative flex shrink-0 items-center justify-center"
        style={{ height: 64, width: 64 }}
      >
        <svg
          aria-hidden="true"
          className="size-full -rotate-90"
          viewBox="0 0 88 88"
        >
          <circle
            className="stroke-border"
            cx="44"
            cy="44"
            fill="none"
            r={radius}
            strokeWidth="2.5"
          />
          <motionElem.circle
            animate={{ strokeDashoffset: dashOffset }}
            className="stroke-app-focus"
            cx="44"
            cy="44"
            fill="none"
            initial={false}
            r={radius}
            strokeDasharray={circumference}
            strokeLinecap="round"
            strokeWidth="2.5"
            transition={reducedMotion ? INSTANT_TRANSITION : ORBITAL_SPRING}
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center leading-none">
          <span className="font-mono text-lg font-semibold text-foreground tabular-nums">
            {remaining}
          </span>
          <span className="mt-0.5 text-2xs text-app-subtle">/ {total}</span>
        </div>
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="font-mono text-2xs tracking-wide text-app-subtle tabular-nums">
          {t(dm.queueRemaining, { count: remaining })}
        </p>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <motionElem.div
            animate={{ width: `${Math.round(progress * 100)}%` }}
            className="h-full rounded-full bg-app-focus"
            initial={false}
            transition={reducedMotion ? INSTANT_TRANSITION : INDEX_DECK_SPRING}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Compact Braun/Solari split-flap mechanical plate header for the Split-Flap style.
 * Flips the entire plate cleanly on rotateX (avoiding CJK character vertical slicing).
 */
export function SplitFlapHeaderStrip({
  code,
  reducedMotion,
  subtitle,
  tag,
  title,
}: {
  code: string;
  reducedMotion: boolean;
  subtitle?: string;
  tag: string;
  title: string;
}) {
  return (
    <div
      className="relative overflow-hidden rounded-xl border border-border bg-card px-4 py-3 shadow-sm"
      data-deck-visual="split-flap"
    >
      <SplitFlapPerforations count={4} insetY={8} slotHeight="h-1.5" />

      <div className="flex flex-wrap items-center justify-between gap-3 px-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="inline-flex shrink-0 items-center rounded border border-border bg-muted px-2 py-1 font-mono text-2xs font-medium tracking-wider text-muted-foreground tabular-nums">
            {tag}
          </span>
          <div className="relative min-w-0 flex-1" style={{ perspective: 600 }}>
            <AnimatePresence initial={false} mode="popLayout">
              <motionElem.div
                animate={{ opacity: 1, rotateX: 0 }}
                className="relative rounded-md border border-border bg-muted px-3 py-1.5"
                exit={
                  reducedMotion ? { opacity: 0 } : { opacity: 0, rotateX: 60 }
                }
                initial={
                  reducedMotion
                    ? { opacity: 1 }
                    : { opacity: 0.9, rotateX: -60 }
                }
                key={title}
                transition={
                  reducedMotion ? INSTANT_TRANSITION : SPLIT_FLAP_TRANSITION
                }
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-border opacity-70"
                />
                <span className="relative block truncate text-sm font-semibold tracking-tight text-foreground">
                  {title}
                </span>
              </motionElem.div>
            </AnimatePresence>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {subtitle ? (
            <span className="hidden text-xs text-muted-foreground sm:inline">
              {subtitle}
            </span>
          ) : null}
          <span className="rounded border border-border bg-muted px-2 py-1 font-mono text-xs font-medium text-foreground tabular-nums">
            {code}
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Compact orbital constellation strip for Who is awake under the Orbital Dial style.
 */
export function AwakeConstellationDial({
  agents,
  reducedMotion,
}: {
  agents: ReadonlyArray<{
    actorId: string;
    name: string;
    online: boolean;
    working: boolean;
  }>;
  reducedMotion: boolean;
}) {
  const t = useT();
  const onlineCount = agents.filter((item) => item.online).length;
  const plotted = agents.slice(0, 20);
  const count = Math.max(plotted.length, 1);

  return (
    <div
      className="relative flex items-center justify-between gap-4 overflow-hidden rounded-2xl border border-border bg-card px-4 py-2 shadow-sm"
      data-deck-visual="orbital-dial"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px"
        style={TOP_SHEEN_STYLE}
      />
      <div
        className="relative flex shrink-0 items-center justify-center"
        style={{ height: 88, width: 88 }}
      >
        <svg
          aria-hidden="true"
          className="size-full overflow-visible"
          viewBox="-48 -48 96 96"
        >
          <circle
            className="stroke-border"
            cx="0"
            cy="0"
            fill="none"
            r="38"
            strokeWidth="1"
          />
          <circle
            className="stroke-border"
            cx="0"
            cy="0"
            fill="none"
            opacity="0.65"
            r="22"
            strokeDasharray="2 3"
            strokeWidth="1"
          />
          {plotted.map((agent, index) => {
            const rad = ((index / count) * 360 - 90) * (Math.PI / 180);
            const ring = agent.online ? 38 : 22;
            const x = Math.cos(rad) * ring;
            const y = Math.sin(rad) * ring;
            return (
              <motionElem.circle
                animate={
                  !reducedMotion && agent.working
                    ? { opacity: [0.65, 1, 0.65], scale: [1, 1.25, 1] }
                    : { opacity: agent.online ? 1 : 0.4, scale: 1 }
                }
                className={cn(
                  agent.working
                    ? "fill-app-warning"
                    : agent.online
                      ? "fill-app-success"
                      : "fill-muted-foreground",
                )}
                cx={x}
                cy={y}
                key={agent.actorId}
                r={agent.online ? 3.2 : 2}
                transition={
                  !reducedMotion && agent.working
                    ? { duration: 2.2, repeat: Infinity }
                    : INSTANT_TRANSITION
                }
              />
            );
          })}
          <circle
            className="fill-card stroke-border-hover"
            cx="0"
            cy="0"
            r="4"
            strokeWidth="1.25"
          />
        </svg>
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-mono text-2xs tracking-wide text-app-subtle tabular-nums">
          {t(dm.awakeConstellationOnline, {
            online: onlineCount,
            total: agents.length,
          })}
        </p>
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-1.5 rounded-full bg-app-success" />
            <span>{t(dm.badgeOnline)}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-1.5 rounded-full bg-app-warning" />
            <span>{t(dm.awakeFilterWorking)}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Restrained Town Inbox Zero celebration medallion: concentric 1px warm rings
 * echoing DESIGN.md §5.7 plus a single smooth stroke-dashoffset checkmark.
 */
export function InboxZeroMedallion({
  reducedMotion,
}: {
  reducedMotion: boolean;
}) {
  return (
    <div
      aria-hidden="true"
      className="relative flex size-16 items-center justify-center"
    >
      {!reducedMotion ? (
        <>
          <motionElem.span
            animate={{ opacity: [0.45, 0], scale: [0.78, 1.55] }}
            className="pointer-events-none absolute inset-0 rounded-full border border-border-hover"
            initial={{ opacity: 0.45, scale: 0.78 }}
            transition={{ duration: 0.85, ease: [0.16, 1, 0.3, 1] }}
          />
          <motionElem.span
            animate={{ opacity: [0.35, 0], scale: [0.78, 1.85] }}
            className="pointer-events-none absolute inset-0 rounded-full border border-border"
            initial={{ opacity: 0.35, scale: 0.78 }}
            transition={{
              delay: 0.12,
              duration: 0.95,
              ease: [0.16, 1, 0.3, 1],
            }}
          />
        </>
      ) : null}
      <span className="relative flex size-12 items-center justify-center rounded-full border border-border bg-app-status-success-surface shadow-sm">
        <svg className="size-6" fill="none" viewBox="0 0 24 24">
          <motionElem.path
            animate={{ pathLength: 1 }}
            className="stroke-app-success"
            d="M5.5 12.5L10 17L18.5 7.5"
            initial={{ pathLength: reducedMotion ? 1 : 0 }}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            transition={
              reducedMotion
                ? INSTANT_TRANSITION
                : { delay: 0.1, duration: 0.42, ease: [0.16, 1, 0.3, 1] }
            }
          />
        </svg>
      </span>
    </div>
  );
}
