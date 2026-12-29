import {
  ArrowTurnBackwardIcon,
  LeftToRightListBulletIcon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  useEffect,
  useRef,
  useState,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import {
  primeHaptics,
  resetHistoryTickCadence,
  triggerConfirm,
  triggerHistoryTick,
} from "@/lib/haptics-lingerx";

import { chatHistoryRailMessages as m } from "./chat-history-rail.messages";
import type { RailTickSlot } from "./prompt-projection";

interface HistoryRailTickStripProps {
  readonly highlightedId: string | null;
  readonly isOpen: boolean;
  readonly onHoverTick: (messageId: string) => void;
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
  readonly onSelectPrompt: (messageId: string) => void;
  readonly onWheel: (event: ReactWheelEvent<HTMLElement>) => void;
  readonly railRef: RefObject<HTMLElement | null>;
  readonly shortcutLabel: string;
  readonly ticks: readonly RailTickSlot[];
}

/**
 * Quiet translucent vertical tick rail along the right edge of desktop chat
 * timelines. Uses native `<nav>` semantics and never crowds message bubbles.
 */
export const HistoryRailTickStrip = memo(function HistoryRailTickStrip({
  highlightedId,
  isOpen,
  onHoverTick,
  onPointerEnter,
  onPointerLeave,
  onSelectPrompt,
  onWheel,
  railRef,
  shortcutLabel,
  ticks,
}: HistoryRailTickStripProps) {
  const t = useT();
  const [hoveredTickId, setHoveredTickId] = useState<string | null>(null);
  const lastHapticTickIdRef = useRef<string | null>(null);

  useEffect(() => {
    primeHaptics();
  }, []);

  const handleRailLeave = () => {
    setHoveredTickId(null);
    lastHapticTickIdRef.current = null;
    resetHistoryTickCadence();
    onPointerLeave();
  };

  return (
    <nav
      aria-label={t(m.railAriaLabel)}
      className="pointer-events-auto absolute top-1/2 right-2.5 z-20 flex max-h-[52%] w-6 -translate-y-1/2 flex-col items-end justify-center py-2"
      data-open={isOpen}
      data-testid="chat-history-rail"
      onMouseEnter={onPointerEnter}
      onMouseLeave={handleRailLeave}
      onPointerEnter={onPointerEnter}
      onPointerLeave={handleRailLeave}
      onWheel={onWheel}
      ref={railRef}
    >
      <div
        className={cn(
          "flex flex-col items-end rounded-full py-1.5 pr-1 pl-1.5 transition-opacity duration-150 motion-reduce:transition-none",
          ticks.length > 18 ? "gap-1" : "gap-1.5",
          isOpen || hoveredTickId !== null
            ? "opacity-100"
            : "opacity-75 hover:opacity-100",
        )}
      >
        {ticks.map((tick, index) => {
          const isFirst = index === 0;
          const isLast = index === ticks.length - 1;
          const isHighlightedTick =
            hoveredTickId === tick.targetMessageId ||
            (isOpen && highlightedId === tick.targetMessageId);
          return (
            <button
              aria-current={tick.isActive ? "location" : undefined}
              aria-label={t(m.jumpToPromptAria, {
                index: tick.targetIndex,
                preview: tick.preview,
              })}
              className="group flex h-2 w-5 cursor-pointer items-center justify-end border-0 bg-transparent p-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              data-active={tick.isActive}
              data-highlighted={isHighlightedTick}
              data-tick-message-id={tick.targetMessageId}
              key={tick.key}
              onClick={() => {
                triggerConfirm();
                onSelectPrompt(tick.targetMessageId);
              }}
              onMouseEnter={() => {
                setHoveredTickId(tick.targetMessageId);
                onHoverTick(tick.targetMessageId);
                if (lastHapticTickIdRef.current !== tick.targetMessageId) {
                  lastHapticTickIdRef.current = tick.targetMessageId;
                  triggerHistoryTick(isFirst || isLast);
                }
              }}
              title={t(m.openButtonTooltip, { shortcut: shortcutLabel })}
              type="button"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "h-0.5 w-3.5 origin-right rounded-full transition-[background-color,scale] duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none",
                  tick.isActive
                    ? "scale-x-100 bg-foreground/85"
                    : isHighlightedTick
                      ? "scale-x-[0.857] bg-foreground/65"
                      : "scale-x-[0.571] bg-foreground/20 group-hover:scale-x-[0.857] group-hover:bg-foreground/45",
                )}
              />
            </button>
          );
        })}
      </div>
    </nav>
  );
});

interface HistoryRailTriggerProps {
  readonly compactTriggerMode: "mobile" | "narrow-pane";
  readonly count: number;
  readonly isOpen: boolean;
  readonly mobileHeaderSlot: Element | null;
  readonly onOpen: () => void;
  readonly topFallbackSlot?: Element | null;
}

/**
 * Lightweight trigger portaled into the Room header on mobile (< 768px) or
 * narrow desktop panes (< 768px), falling back to a dedicated non-overlapping
 * top bar slot when no Room header exists so message rows are never covered.
 */
export const HistoryRailCompactTrigger = memo(
  function HistoryRailCompactTrigger({
    compactTriggerMode,
    count,
    isOpen,
    mobileHeaderSlot,
    onOpen,
    topFallbackSlot = null,
  }: HistoryRailTriggerProps) {
    const t = useT();
    const connectedHeaderSlot = mobileHeaderSlot?.isConnected
      ? mobileHeaderSlot
      : null;
    const connectedTopSlot = topFallbackSlot?.isConnected
      ? topFallbackSlot
      : null;
    const useHeaderPortal = Boolean(connectedHeaderSlot);

    const triggerButton = (
      <button
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label={t(m.openButtonAria, { count })}
        className={cn(
          "inline-flex items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          useHeaderPortal
            ? "size-8 border-0 bg-transparent"
            : "h-7 gap-1 rounded-full border border-border bg-popover/95 px-2.5 text-2xs font-medium text-foreground shadow-xs",
        )}
        data-compact-mode={compactTriggerMode}
        data-testid="chat-history-rail-mobile-trigger"
        onClick={onOpen}
        title={t(m.heading)}
        type="button"
      >
        <Icon
          icon={LeftToRightListBulletIcon}
          size={useHeaderPortal ? 16 : 13}
        />
        {useHeaderPortal ? null : <span>{t(m.heading)}</span>}
      </button>
    );

    if (connectedHeaderSlot) {
      return createPortal(triggerButton, connectedHeaderSlot);
    }

    if (connectedTopSlot) {
      return createPortal(
        <div className="flex w-full items-center justify-end px-4 pt-1.5 pb-1">
          {triggerButton}
        </div>,
        connectedTopSlot,
      );
    }

    return (
      <div className="flex w-full justify-end px-4 pt-1.5 pb-1">
        {triggerButton}
      </div>
    );
  },
);

interface HistoryRailReturnCapsuleProps {
  readonly awayFromLatest: boolean;
  readonly onReturn: () => void;
  readonly returnSlot: Element | null;
  readonly showUnreadJump: boolean;
}

/**
 * Quiet return pill ("Back to where you were"). Portals into the dedicated
 * non-overlapping footer slot below the scroll container so message text,
 * `RoomUnreadJump`, and `JumpToLatestButton` are never occluded.
 */
export const HistoryRailReturnCapsule = memo(function HistoryRailReturnCapsule({
  awayFromLatest,
  onReturn,
  returnSlot,
  showUnreadJump,
}: HistoryRailReturnCapsuleProps) {
  const t = useT();

  const connectedReturnSlot = returnSlot?.isConnected ? returnSlot : null;

  const pillButton = (
    <button
      aria-label={t(m.returnToPreviousAria)}
      className={cn(
        "app-floating-enter inline-flex max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        connectedReturnSlot
          ? ""
          : cn(
              "absolute right-3 z-20 md:right-5",
              showUnreadJump && awayFromLatest
                ? "bottom-24 md:bottom-3"
                : showUnreadJump || awayFromLatest
                  ? "bottom-14 md:bottom-3"
                  : "bottom-3",
            ),
      )}
      data-testid="chat-history-rail-return"
      onClick={onReturn}
      style={{
        WebkitBackdropFilter: "blur(14px) saturate(1.2)",
        backdropFilter: "blur(14px) saturate(1.2)",
        backgroundColor: "hsl(var(--town-popover) / 0.95)",
      }}
      type="button"
    >
      <Icon
        className="shrink-0 text-muted-foreground"
        icon={ArrowTurnBackwardIcon}
        size={13}
      />
      <span className="truncate">{t(m.returnToPrevious)}</span>
    </button>
  );

  if (connectedReturnSlot) {
    return createPortal(
      <div className="flex w-full items-center justify-end px-4 pt-1 pb-1.5 md:px-6">
        {pillButton}
      </div>,
      connectedReturnSlot,
    );
  }

  return pillButton;
});
