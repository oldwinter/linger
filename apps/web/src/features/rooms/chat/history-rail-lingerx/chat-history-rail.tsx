import {
  ArrowTurnBackwardIcon,
  LeftToRightListBulletIcon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { DocumentCardMetadata } from "../../files/document-card-metadata";
import { chatHistoryRailMessages as m } from "./chat-history-rail.messages";
import { ChatHistoryRailPopover } from "./chat-history-rail-popover";
import {
  buildRailTicks,
  extractPromptEntries,
  HISTORY_RAIL_MIN_PROMPTS,
  type PromptHistoryEntry,
} from "./prompt-projection";
import {
  historyRailShortcutLabel,
  isHistoryRailShortcut,
  isNearBottomMetrics,
  type ReturnAnchorSnapshot,
  shouldAutoDismissReturnAnchor,
  stepHighlightedIndex,
} from "./rail-navigation-state";
import { useStableUserPrompts } from "./use-stable-user-prompts";

const HOVER_OPEN_DELAY_MS = 140;
const HOVER_CLOSE_DELAY_MS = 220;
const SMOOTH_JUMP_SETTLE_GUARD_MS = 650;
const MOBILE_BREAKPOINT_QUERY = "(max-width: 767px)";

export interface ChatHistoryRailProps {
  readonly awayFromLatest: boolean;
  readonly documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
  readonly messages: readonly TeamHubMessage[];
  readonly onJumpToMessage: (messageId: string) => boolean;
  readonly onReturnToPosition: (anchor: ReturnAnchorSnapshot) => void;
  readonly presentations?: Readonly<Record<string, TeamHubMessagePresentation>>;
  readonly roomId: string;
  readonly timelineElement: HTMLDivElement | null;
}

type OpenMode =
  | { readonly kind: "closed" }
  | { readonly kind: "hover" }
  | {
      readonly kind: "pinned";
      readonly source: "keyboard" | "click" | "sheet";
    };

function findActivePromptInViewport(
  timeline: HTMLDivElement,
  entries: readonly PromptHistoryEntry[],
): string | null {
  if (entries.length === 0) return null;
  const viewportRect = timeline.getBoundingClientRect();
  if (viewportRect.height <= 0) {
    return entries.at(-1)?.id ?? null;
  }
  if (
    timeline.scrollHeight > timeline.clientHeight &&
    isNearBottomMetrics({
      clientHeight: timeline.clientHeight,
      scrollHeight: timeline.scrollHeight,
      scrollTop: timeline.scrollTop,
    })
  ) {
    return entries.at(-1)?.id ?? null;
  }

  // Binary search the last user prompt whose top sits above the reading line
  // (55% down the viewport). Only O(log N) layout reads even on 200+ turns.
  const probeY = viewportRect.top + viewportRect.height * 0.55;
  const measured = new Map<number, DOMRect | null>();
  const getRect = (index: number): DOMRect | null => {
    if (measured.has(index)) return measured.get(index) ?? null;
    const id = entries[index]!.id;
    const node = timeline.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(id)}"]`,
    );
    const rect = node ? node.getBoundingClientRect() : null;
    measured.set(index, rect);
    return rect;
  };

  let low = 0;
  let high = entries.length - 1;
  let best = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const rect = getRect(mid);
    if (!rect) {
      // If this prompt isn't mounted, probe linearly nearby without throwing.
      high = mid - 1;
      continue;
    }
    if (rect.top <= probeY) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (best >= 0) return entries[best]!.id;
  return entries[0]!.id;
}

function findVisibleAnchorMessageId(timeline: HTMLDivElement): string | null {
  const rows = timeline.querySelectorAll<HTMLElement>("[data-message-id]");
  if (rows.length === 0) return null;
  const top = timeline.getBoundingClientRect().top;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (rows[mid]!.getBoundingClientRect().bottom > top) high = mid;
    else low = mid + 1;
  }
  return (
    rows[low]?.dataset.messageId ??
    rows[rows.length - 1]?.dataset.messageId ??
    null
  );
}

function isNarrowViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches;
  }
  return window.innerWidth < 768;
}

/**
 * Quiet right-edge Chat History Rail with hover/keyboard Raycast-style
 * quick-preview popover, mobile bottom sheet drawer, and return capsule.
 */
export const ChatHistoryRail = memo(function ChatHistoryRail({
  awayFromLatest,
  documentMetadata,
  messages,
  onJumpToMessage,
  onReturnToPosition,
  presentations,
  roomId,
  timelineElement,
}: ChatHistoryRailProps) {
  const t = useT();
  const stableUserPrompts = useStableUserPrompts(messages);
  const entries = useMemo(
    () =>
      extractPromptEntries(stableUserPrompts, {
        documentMetadata,
        presentations,
        t,
      }),
    [documentMetadata, presentations, stableUserPrompts, t],
  );

  const railRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const userInteractedSinceJumpRef = useRef(false);
  const settledFromJumpRef = useRef(false);
  const leftOriginZoneRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  const [openMode, setOpenMode] = useState<OpenMode>({ kind: "closed" });
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [activeInViewId, setActiveInViewId] = useState<string | null>(
    () => entries.at(-1)?.id ?? null,
  );
  const [returnAnchor, setReturnAnchor] = useState<{
    readonly roomId: string;
    readonly snapshot: ReturnAnchorSnapshot;
  } | null>(null);
  const [mobileHeaderSlot, setMobileHeaderSlot] = useState<Element | null>(
    null,
  );

  const activeReturnAnchor =
    returnAnchor?.roomId === roomId ? returnAnchor.snapshot : null;

  const shortcutLabel = useMemo(() => historyRailShortcutLabel(), []);
  const ticks = useMemo(
    () => buildRailTicks(entries, activeInViewId),
    [activeInViewId, entries],
  );

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimers, [clearHoverTimers]);

  // Discover the optional mobile header portal slot inside the active RoomSurface.
  useEffect(() => {
    const surface = timelineElement?.closest(".app-room-surface") ?? null;
    const slot =
      surface?.querySelector("[data-history-rail-header-slot]") ?? null;
    const frame = window.requestAnimationFrame(() => {
      setMobileHeaderSlot((current) => (current === slot ? current : slot));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [roomId, timelineElement]);

  // Keep active turn synced with timeline scrolling via rAF coalescing.
  useEffect(() => {
    if (!timelineElement || entries.length < HISTORY_RAIL_MIN_PROMPTS) return;
    let rafId: number | null = null;

    const syncActiveTurn = () => {
      rafId = null;
      const nextId = findActivePromptInViewport(timelineElement, entries);
      setActiveInViewId((current) => (current === nextId ? current : nextId));
    };

    rafId = window.requestAnimationFrame(syncActiveTurn);

    const onScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncActiveTurn);
    };

    timelineElement.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      timelineElement.removeEventListener("scroll", onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [entries, timelineElement]);

  // Auto-dismiss the return capsule once the user scrolls back to bottom or
  // back past their pre-jump reading anchor.
  useEffect(() => {
    if (!activeReturnAnchor || !timelineElement) return;

    const checkHasLeftOriginZone = (metrics: {
      clientHeight: number;
      scrollHeight: number;
      scrollTop: number;
    }): boolean => {
      if (metrics.scrollHeight <= metrics.clientHeight) {
        return true;
      }
      if (activeReturnAnchor.wasAtBottom) {
        return !isNearBottomMetrics(metrics);
      }
      return (
        Math.abs(metrics.scrollTop - activeReturnAnchor.originScrollTop) > 120
      );
    };

    // Synchronous jumps (instant / reduced-motion / jsdom) may have already
    // left the origin zone before this effect attaches.
    if (
      checkHasLeftOriginZone({
        clientHeight: timelineElement.clientHeight,
        scrollHeight: timelineElement.scrollHeight,
        scrollTop: timelineElement.scrollTop,
      })
    ) {
      leftOriginZoneRef.current = true;
    }

    const markUserInput = () => {
      userInteractedSinceJumpRef.current = true;
    };

    const onScroll = () => {
      const currentTop = timelineElement.scrollTop;
      const metrics = {
        clientHeight: timelineElement.clientHeight,
        scrollHeight: timelineElement.scrollHeight,
        scrollTop: currentTop,
      };
      const elapsed = performance.now() - activeReturnAnchor.jumpedAtMs;
      const movedBackTowardOrigin = currentTop > lastScrollTopRef.current + 4;
      lastScrollTopRef.current = currentTop;

      if (checkHasLeftOriginZone(metrics)) {
        leftOriginZoneRef.current = true;
      }

      if (
        leftOriginZoneRef.current &&
        (elapsed >= SMOOTH_JUMP_SETTLE_GUARD_MS || movedBackTowardOrigin)
      ) {
        settledFromJumpRef.current = true;
      }

      if (
        shouldAutoDismissReturnAnchor(activeReturnAnchor, metrics, {
          hasLeftOriginZone: leftOriginZoneRef.current,
          hasSettledFromJump: settledFromJumpRef.current,
          userInteracted: userInteractedSinceJumpRef.current,
        })
      ) {
        setReturnAnchor(null);
      }
    };

    timelineElement.addEventListener("scroll", onScroll, { passive: true });
    timelineElement.addEventListener("wheel", markUserInput, { passive: true });
    timelineElement.addEventListener("touchstart", markUserInput, {
      passive: true,
    });
    timelineElement.addEventListener("pointerdown", markUserInput, {
      passive: true,
    });
    return () => {
      timelineElement.removeEventListener("scroll", onScroll);
      timelineElement.removeEventListener("wheel", markUserInput);
      timelineElement.removeEventListener("touchstart", markUserInput);
      timelineElement.removeEventListener("pointerdown", markUserInput);
    };
  }, [activeReturnAnchor, timelineElement]);

  const capturePreviousFocus = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      previousFocusRef.current = active;
    }
  }, []);

  const closePopover = useCallback(
    (options?: { readonly restoreFocus?: boolean }) => {
      clearHoverTimers();
      setOpenMode({ kind: "closed" });
      if (options?.restoreFocus && previousFocusRef.current?.isConnected) {
        const target = previousFocusRef.current;
        window.requestAnimationFrame(() => {
          if (target.isConnected) {
            target.focus({ preventScroll: true });
          }
        });
      }
    },
    [clearHoverTimers],
  );

  const openWithKeyboardOrClick = useCallback(
    (source: "keyboard" | "click" | "sheet") => {
      clearHoverTimers();
      capturePreviousFocus();
      setHighlightedId(activeInViewId ?? entries.at(-1)?.id ?? null);
      setOpenMode({ kind: "pinned", source });
    },
    [activeInViewId, capturePreviousFocus, clearHoverTimers, entries],
  );

  // Register Room keyboard shortcut (Cmd/Ctrl+Alt+H, or Alt+J outside editable fields).
  useEffect(() => {
    if (entries.length < HISTORY_RAIL_MIN_PROMPTS) return;

    function onKeyDown(event: KeyboardEvent) {
      if (!isHistoryRailShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpenMode((current) => {
        if (current.kind !== "closed") {
          clearHoverTimers();
          if (previousFocusRef.current?.isConnected) {
            const target = previousFocusRef.current;
            window.requestAnimationFrame(() => {
              if (target.isConnected) target.focus({ preventScroll: true });
            });
          }
          return { kind: "closed" };
        }
        capturePreviousFocus();
        setHighlightedId(activeInViewId ?? entries.at(-1)?.id ?? null);
        return {
          kind: "pinned",
          source: isNarrowViewport() ? "sheet" : "keyboard",
        };
      });
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeInViewId, capturePreviousFocus, clearHoverTimers, entries]);

  const handleSelectPrompt = useCallback(
    (messageId: string) => {
      // Preserve the original reading anchor across multi-hop explorations.
      if (!activeReturnAnchor && timelineElement) {
        const metrics = {
          clientHeight: timelineElement.clientHeight,
          scrollHeight: timelineElement.scrollHeight,
          scrollTop: timelineElement.scrollTop,
        };
        const hasScrollableGeometry =
          metrics.scrollHeight > metrics.clientHeight;
        const wasAtBottom = hasScrollableGeometry
          ? isNearBottomMetrics(metrics)
          : activeInViewId === entries.at(-1)?.id;
        const shouldCaptureAnchor =
          messageId !== activeInViewId || wasAtBottom || metrics.scrollTop > 0;

        if (shouldCaptureAnchor) {
          userInteractedSinceJumpRef.current = false;
          settledFromJumpRef.current = !hasScrollableGeometry;
          leftOriginZoneRef.current = !hasScrollableGeometry;
          lastScrollTopRef.current = metrics.scrollTop;
          setReturnAnchor({
            roomId,
            snapshot: {
              anchorMessageId: findVisibleAnchorMessageId(timelineElement),
              jumpedAtMs: performance.now(),
              originScrollTop: metrics.scrollTop,
              targetMessageId: messageId,
              wasAtBottom,
            },
          });
        }
      }

      onJumpToMessage(messageId);
      setActiveInViewId(messageId);
      closePopover({ restoreFocus: false });
    },
    [
      activeInViewId,
      activeReturnAnchor,
      closePopover,
      entries,
      onJumpToMessage,
      roomId,
      timelineElement,
    ],
  );

  const handleReturnClick = useCallback(() => {
    if (!activeReturnAnchor) return;
    const snapshot = activeReturnAnchor;
    setReturnAnchor(null);
    onReturnToPosition(snapshot);
  }, [activeReturnAnchor, onReturnToPosition]);

  const handleRailPointerEnter = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
    if (openMode.kind !== "closed" || hoverOpenTimerRef.current !== null) {
      return;
    }
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = null;
      capturePreviousFocus();
      setHighlightedId(
        (current) => current ?? activeInViewId ?? entries.at(-1)?.id ?? null,
      );
      setOpenMode((current) =>
        current.kind === "closed" ? { kind: "hover" } : current,
      );
    }, HOVER_OPEN_DELAY_MS);
  }, [activeInViewId, capturePreviousFocus, entries, openMode.kind]);

  const handleHoverLeave = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (openMode.kind !== "hover" || hoverCloseTimerRef.current !== null) {
      return;
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setOpenMode((current) =>
        current.kind === "hover" ? { kind: "closed" } : current,
      );
    }, HOVER_CLOSE_DELAY_MS);
  }, [openMode.kind]);

  const handlePopoverPointerEnter = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const handleSearchFocus = useCallback(() => {
    clearHoverTimers();
    setOpenMode((current) =>
      current.kind === "hover" ? { kind: "pinned", source: "click" } : current,
    );
  }, [clearHoverTimers]);

  const handleRailWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (openMode.kind === "closed" || entries.length === 0) return;
      if (Math.abs(event.deltaY) < 4) return;
      event.preventDefault();
      const currentIdx = entries.findIndex(
        (entry) => entry.id === (highlightedId ?? activeInViewId),
      );
      const nextIdx = stepHighlightedIndex(
        currentIdx,
        event.deltaY > 0 ? 1 : -1,
        entries.length,
      );
      const next = entries[nextIdx];
      if (next) setHighlightedId(next.id);
    },
    [activeInViewId, entries, highlightedId, openMode.kind],
  );

  if (entries.length < HISTORY_RAIL_MIN_PROMPTS) {
    return null;
  }

  const isOpen = openMode.kind !== "closed";
  const isMobileSheet =
    openMode.kind === "pinned" && openMode.source === "sheet";
  const popoverVariant = isMobileSheet ? "sheet" : "popover";

  const mobileTriggerButton = (
    <button
      aria-expanded={isOpen}
      aria-haspopup="dialog"
      aria-label={t(m.openButtonAria, { count: entries.length })}
      className={cn(
        "inline-flex items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        mobileHeaderSlot
          ? "size-8 border-0 bg-transparent"
          : "h-7 gap-1 rounded-full border border-border bg-popover/95 px-2.5 text-2xs font-medium text-foreground shadow-sm",
      )}
      data-testid="chat-history-rail-mobile-trigger"
      onClick={() => openWithKeyboardOrClick("sheet")}
      title={t(m.heading)}
      type="button"
    >
      <Icon
        icon={LeftToRightListBulletIcon}
        size={mobileHeaderSlot ? 16 : 13}
      />
      {mobileHeaderSlot ? null : <span>{t(m.heading)}</span>}
    </button>
  );

  return (
    <>
      {/* Desktop quiet right-edge tick rail (>= 768px) */}
      <div
        aria-label={t(m.railAriaLabel)}
        className="pointer-events-auto absolute top-1/2 right-3 z-20 hidden max-h-[52%] w-6 -translate-y-1/2 flex-col items-end justify-center py-2 md:flex"
        data-open={isOpen}
        data-testid="chat-history-rail"
        onMouseEnter={handleRailPointerEnter}
        onMouseLeave={handleHoverLeave}
        onPointerEnter={handleRailPointerEnter}
        onPointerLeave={handleHoverLeave}
        onWheel={handleRailWheel}
        ref={railRef}
        role="navigation"
      >
        <div
          className={cn(
            "flex flex-col items-end rounded-full py-1.5 pr-1 pl-1.5 transition-opacity duration-150 motion-reduce:transition-none",
            ticks.length > 18 ? "gap-1" : "gap-1.5",
            isOpen ? "opacity-100" : "opacity-75 hover:opacity-100",
          )}
        >
          {ticks.map((tick) => {
            const isHighlightedTick =
              isOpen && highlightedId === tick.targetMessageId;
            return (
              <button
                aria-current={tick.isActive ? "location" : undefined}
                aria-label={t(m.jumpToPromptAria, {
                  index: tick.targetIndex,
                  preview: tick.preview,
                })}
                className="group flex h-2 w-5 cursor-pointer items-center justify-end border-0 bg-transparent p-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                data-active={tick.isActive}
                data-tick-message-id={tick.targetMessageId}
                key={tick.key}
                onClick={() => handleSelectPrompt(tick.targetMessageId)}
                onMouseEnter={() => setHighlightedId(tick.targetMessageId)}
                title={t(m.openButtonTooltip, { shortcut: shortcutLabel })}
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "rounded-full transition-all duration-150 motion-reduce:transition-none",
                    tick.isActive
                      ? "h-0.5 w-3.5 bg-foreground/80"
                      : isHighlightedTick
                        ? "h-0.5 w-3 bg-foreground/55"
                        : "h-0.5 w-2 bg-foreground/20 group-hover:w-3 group-hover:bg-foreground/45",
                  )}
                />
              </button>
            );
          })}
        </div>
      </div>

      {/* Mobile / narrow (< 768px) lightweight trigger */}
      {mobileHeaderSlot ? (
        createPortal(mobileTriggerButton, mobileHeaderSlot)
      ) : (
        <div className="pointer-events-auto absolute top-2 right-3 z-20 md:hidden">
          {mobileTriggerButton}
        </div>
      )}

      {/* Floating quick-preview popover (desktop) or bottom sheet (mobile) */}
      {isOpen ? (
        <ChatHistoryRailPopover
          activeInViewId={activeInViewId}
          anchorRef={railRef}
          autoFocusSearch={
            openMode.kind === "pinned" &&
            (openMode.source === "keyboard" || openMode.source === "sheet")
          }
          entries={entries}
          highlightedId={highlightedId}
          onClose={closePopover}
          onHighlightChange={setHighlightedId}
          onPointerEnter={handlePopoverPointerEnter}
          onPointerLeave={handleHoverLeave}
          onSearchFocus={handleSearchFocus}
          onSelectEntry={handleSelectPrompt}
          variant={popoverVariant}
        />
      ) : null}

      {/* Quiet return capsule ("Back to where you were") */}
      {activeReturnAnchor ? (
        <button
          aria-label={t(m.returnToPreviousAria)}
          className={cn(
            "app-floating-enter absolute z-20 inline-flex max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-xs font-medium text-foreground shadow-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            awayFromLatest
              ? "right-3 bottom-14 md:right-5 md:bottom-3"
              : "right-3 bottom-3 md:right-5",
          )}
          data-testid="chat-history-rail-return"
          onClick={handleReturnClick}
          style={{
            WebkitBackdropFilter: "blur(14px) saturate(1.2)",
            backdropFilter: "blur(14px) saturate(1.2)",
            backgroundColor: "hsl(var(--town-popover) / 0.94)",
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
      ) : null}
    </>
  );
});
