import {
  memo,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import type { DocumentCardMetadata } from "../../files/document-card-metadata";
import type {
  ReadingFollowIntent,
  ScrollToMessageResult,
} from "../use-room-timeline-scroll";
import {
  HistoryRailCompactTrigger,
  HistoryRailReturnCapsule,
  HistoryRailTickStrip,
} from "./chat-history-rail-parts";
import { ChatHistoryRailPopover } from "./chat-history-rail-popover";
import {
  arePromptInputsEquivalent,
  buildRailTicks,
  extractPromptEntries,
  HISTORY_RAIL_MIN_PROMPTS,
  type PromptHistoryEntry,
} from "./prompt-projection";
import {
  historyRailShortcutLabel,
  isHistoryRailShortcut,
  isNearBottomMetrics,
  isTimelineSurfaceActive,
  MIN_RETURN_DISPLACEMENT_PX,
  type ReturnAnchorSnapshot,
  shouldAutoDismissReturnAnchor,
  stepHighlightedIndex,
} from "./rail-navigation-state";

const HOVER_OPEN_DELAY_MS = 140;
const HOVER_CLOSE_DELAY_MS = 220;
const SMOOTH_JUMP_SETTLE_GUARD_MS = 650;
const MOBILE_BREAKPOINT_QUERY = "(max-width: 767px)";
const NARROW_DESKTOP_PANE_WIDTH_PX = 720;

export interface ChatHistoryRailProps {
  readonly awayFromLatest: boolean;
  readonly documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
  readonly isAutoFollowingBottom?: () => boolean;
  readonly isProgrammaticNavActive?: () => boolean;
  readonly messages: readonly TeamHubMessage[];
  readonly onJumpToMessage: (messageId: string) => ScrollToMessageResult;
  readonly onReturnToPosition: (anchor: ReturnAnchorSnapshot) => void;
  readonly presentations?: Readonly<Record<string, TeamHubMessagePresentation>>;
  readonly roomId: string;
  readonly showUnreadJump?: boolean;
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

function readNarrowViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches;
  }
  return window.innerWidth < 768;
}

interface ReadingPositionSnapshot {
  readonly anchorMessageId: string | null;
  readonly anchorOffset: number | null;
  readonly followIntent: ReadingFollowIntent;
  readonly originScrollTop: number;
  readonly wasAtBottom: boolean;
}

function captureTimelineReadingPosition(
  timeline: HTMLDivElement,
  isAutoFollowingBottom?: () => boolean,
): ReadingPositionSnapshot {
  const maxScrollTop = Math.max(
    0,
    timeline.scrollHeight - timeline.clientHeight,
  );
  const hasScrollableGeometry = timeline.scrollHeight > timeline.clientHeight;
  const nearBottom = hasScrollableGeometry
    ? isNearBottomMetrics({
        clientHeight: timeline.clientHeight,
        scrollHeight: timeline.scrollHeight,
        scrollTop: timeline.scrollTop,
      })
    : true;
  const followIntent: ReadingFollowIntent = (
    isAutoFollowingBottom ? isAutoFollowingBottom() : nearBottom
  )
    ? "follow_bottom"
    : "manual";
  const rows = timeline.querySelectorAll<HTMLElement>(
    "[data-message-id], [data-receipt-message-ids]",
  );
  const timelineTop = timeline.getBoundingClientRect().top;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (rows[mid]!.getBoundingClientRect().bottom > timelineTop) high = mid;
    else low = mid + 1;
  }
  const anchorEl = rows[low] ?? null;
  const anchorMessageId = anchorEl
    ? (anchorEl.dataset.messageId ??
      anchorEl.dataset.receiptMessageIds?.split(",")[0] ??
      null)
    : null;
  return {
    anchorMessageId,
    anchorOffset: anchorEl
      ? anchorEl.getBoundingClientRect().top - timelineTop
      : null,
    followIntent,
    originScrollTop: hasScrollableGeometry
      ? Math.max(0, Math.min(timeline.scrollTop, maxScrollTop))
      : timeline.scrollTop,
    wasAtBottom: nearBottom,
  };
}

function restorePreviousFocus(target: HTMLElement | null): void {
  if (!target?.isConnected) return;
  window.requestAnimationFrame(() => {
    if (target.isConnected) {
      target.focus({ preventScroll: true });
    }
  });
}

function areHistoryRailPropsEqual(
  prev: ChatHistoryRailProps,
  next: ChatHistoryRailProps,
): boolean {
  if (
    prev.awayFromLatest !== next.awayFromLatest ||
    prev.isAutoFollowingBottom !== next.isAutoFollowingBottom ||
    prev.isProgrammaticNavActive !== next.isProgrammaticNavActive ||
    prev.onJumpToMessage !== next.onJumpToMessage ||
    prev.onReturnToPosition !== next.onReturnToPosition ||
    prev.roomId !== next.roomId ||
    prev.showUnreadJump !== next.showUnreadJump ||
    prev.timelineElement !== next.timelineElement
  ) {
    return false;
  }
  return arePromptInputsEquivalent(prev, next);
}

/**
 * Quiet right-edge Chat History Rail with hover/keyboard Raycast-style
 * quick-preview popover, mobile bottom sheet drawer, and return capsule.
 */
function ChatHistoryRailImpl({
  awayFromLatest,
  documentMetadata,
  isAutoFollowingBottom,
  isProgrammaticNavActive,
  messages,
  onJumpToMessage,
  onReturnToPosition,
  presentations,
  roomId,
  showUnreadJump = false,
  timelineElement,
}: ChatHistoryRailProps) {
  const { language, t } = useTranslation();
  const entries = useMemo(
    () =>
      extractPromptEntries(messages, {
        documentMetadata,
        language,
        presentations,
        t,
      }),
    [documentMetadata, language, messages, presentations, t],
  );

  const railRef = useRef<HTMLElement>(null);
  const overlayRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const openModeRef = useRef<OpenMode>({ kind: "closed" });
  const hopCounterRef = useRef(0);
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
  const [isNarrowViewport, setIsNarrowViewport] = useState(readNarrowViewport);
  const isNarrowViewportRef = useRef(isNarrowViewport);
  const [paneWidth, setPaneWidth] = useState<number>(0);
  const [portalSlots, setPortalSlots] = useState<{
    readonly mobileHeader: Element | null;
    readonly returnFooter: Element | null;
  }>({ mobileHeader: null, returnFooter: null });

  useEffect(() => {
    openModeRef.current = openMode;
  }, [openMode]);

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

  // Discover optional header & non-overlapping footer portal slots.
  useEffect(() => {
    const surface = timelineElement?.closest(".app-room-surface") ?? null;
    const viewportWrapper = timelineElement?.parentElement ?? null;
    const mobileHeader =
      surface?.querySelector("[data-history-rail-header-slot]") ?? null;
    const siblingReturnSlot = viewportWrapper?.nextElementSibling?.matches(
      "[data-history-rail-return-slot]",
    )
      ? viewportWrapper.nextElementSibling
      : null;
    const returnFooter =
      siblingReturnSlot ??
      viewportWrapper?.querySelector("[data-history-rail-return-slot]") ??
      null;
    const frame = window.requestAnimationFrame(() => {
      setPortalSlots((current) =>
        current.mobileHeader === mobileHeader &&
        current.returnFooter === returnFooter
          ? current
          : { mobileHeader, returnFooter },
      );
    });
    return () => window.cancelAnimationFrame(frame);
  }, [roomId, timelineElement]);

  // Close/unmount open popover or mobile sheet immediately when crossing
  // desktop <-> mobile breakpoint.
  useEffect(() => {
    isNarrowViewportRef.current = isNarrowViewport;
  }, [isNarrowViewport]);

  useEffect(() => {
    const syncBreakpoint = () => {
      const nextNarrow = readNarrowViewport();
      if (isNarrowViewportRef.current !== nextNarrow) {
        isNarrowViewportRef.current = nextNarrow;
        setIsNarrowViewport(nextNarrow);
        if (openModeRef.current.kind !== "closed") {
          clearHoverTimers();
          setOpenMode({ kind: "closed" });
        }
      }
    };

    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia(MOBILE_BREAKPOINT_QUERY)
        : null;
    mql?.addEventListener?.("change", syncBreakpoint);
    window.addEventListener("resize", syncBreakpoint);
    return () => {
      mql?.removeEventListener?.("change", syncBreakpoint);
      window.removeEventListener("resize", syncBreakpoint);
    };
  }, [clearHoverTimers]);

  // Track timeline pane width & surface visibility so narrow desktop panes
  // collapse gracefully and hidden rooms never keep a popover/sheet open.
  useEffect(() => {
    if (!timelineElement) return;
    let hadVisibleWidth = timelineElement.clientWidth > 0;

    const syncGeometry = () => {
      const width = timelineElement.clientWidth;
      setPaneWidth((prev) => (prev === width ? prev : width));
      if (width > 0) {
        hadVisibleWidth = true;
      } else if (hadVisibleWidth && openModeRef.current.kind !== "closed") {
        clearHoverTimers();
        setOpenMode({ kind: "closed" });
      }
    };

    const onVisibilityChange = () => {
      if (
        document.visibilityState === "hidden" &&
        openModeRef.current.kind !== "closed"
      ) {
        clearHoverTimers();
        setOpenMode({ kind: "closed" });
      }
    };

    const initFrame = window.requestAnimationFrame(syncGeometry);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncGeometry)
        : null;
    observer?.observe(timelineElement);
    window.addEventListener("resize", syncGeometry);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.cancelAnimationFrame(initFrame);
      observer?.disconnect();
      window.removeEventListener("resize", syncGeometry);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [clearHoverTimers, timelineElement]);

  // Sync active turn indicator while scrolling (rAF-coalesced O(log N)).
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

  // Per-hop return capsule auto-dismiss lifecycle.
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
        Math.abs(metrics.scrollTop - activeReturnAnchor.originScrollTop) >=
        MIN_RETURN_DISPLACEMENT_PX
      );
    };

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
      const programmaticActive = isProgrammaticNavActive?.() ?? false;
      const elapsed = performance.now() - activeReturnAnchor.jumpedAtMs;
      const movingTowardOrigin =
        activeReturnAnchor.direction === "up"
          ? currentTop > lastScrollTopRef.current + 4
          : currentTop < lastScrollTopRef.current - 4;
      lastScrollTopRef.current = currentTop;

      if (checkHasLeftOriginZone(metrics)) {
        leftOriginZoneRef.current = true;
      }

      if (
        !programmaticActive &&
        leftOriginZoneRef.current &&
        (elapsed >= SMOOTH_JUMP_SETTLE_GUARD_MS ||
          (userInteractedSinceJumpRef.current && movingTowardOrigin))
      ) {
        settledFromJumpRef.current = true;
      }

      if (
        shouldAutoDismissReturnAnchor(activeReturnAnchor, metrics, {
          hasLeftOriginZone: leftOriginZoneRef.current,
          hasSettledFromJump: settledFromJumpRef.current,
          programmaticNavActive: programmaticActive,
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
  }, [activeReturnAnchor, isProgrammaticNavActive, timelineElement]);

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
      if (options?.restoreFocus) {
        restorePreviousFocus(previousFocusRef.current);
      }
    },
    [clearHoverTimers],
  );

  const openWithSource = useCallback(
    (source: "keyboard" | "click" | "sheet") => {
      clearHoverTimers();
      capturePreviousFocus();
      setHighlightedId(activeInViewId ?? entries.at(-1)?.id ?? null);
      setOpenMode({ kind: "pinned", source });
    },
    [activeInViewId, capturePreviousFocus, clearHoverTimers, entries],
  );

  // Room keyboard shortcut (Cmd/Ctrl+Alt+P, or Alt+J outside editable fields).
  // Pure state transitions: side effects run directly in the event handler,
  // never inside a React state updater function.
  useEffect(() => {
    if (entries.length < HISTORY_RAIL_MIN_PROMPTS) return;

    function onKeyDown(event: KeyboardEvent) {
      if (
        !isHistoryRailShortcut(event, {
          ownOverlay: overlayRef.current,
          timelineElement,
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();

      if (openModeRef.current.kind !== "closed") {
        clearHoverTimers();
        setOpenMode({ kind: "closed" });
        restorePreviousFocus(previousFocusRef.current);
        return;
      }

      if (!isTimelineSurfaceActive(timelineElement, overlayRef.current)) {
        return;
      }

      clearHoverTimers();
      capturePreviousFocus();
      setHighlightedId(activeInViewId ?? entries.at(-1)?.id ?? null);
      setOpenMode({
        kind: "pinned",
        source: readNarrowViewport() ? "sheet" : "keyboard",
      });
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    activeInViewId,
    capturePreviousFocus,
    clearHoverTimers,
    entries,
    timelineElement,
  ]);

  const handleSelectPrompt = useCallback(
    (messageId: string) => {
      const originSnapshot =
        !activeReturnAnchor && timelineElement
          ? captureTimelineReadingPosition(
              timelineElement,
              isAutoFollowingBottom,
            )
          : null;

      const result = onJumpToMessage(messageId);
      closePopover({ restoreFocus: false });

      if (!result.jumped || !result.moved) {
        return;
      }

      setActiveInViewId(messageId);
      const nextHopId = hopCounterRef.current + 1;
      hopCounterRef.current = nextHopId;

      if (timelineElement) {
        const hasScrollableGeometry =
          timelineElement.scrollHeight > timelineElement.clientHeight;
        userInteractedSinceJumpRef.current = false;
        settledFromJumpRef.current = !hasScrollableGeometry;
        leftOriginZoneRef.current = !hasScrollableGeometry;
        lastScrollTopRef.current = timelineElement.scrollTop;

        if (activeReturnAnchor) {
          const backAtOrigin =
            hasScrollableGeometry &&
            (activeReturnAnchor.wasAtBottom
              ? isNearBottomMetrics({
                  clientHeight: timelineElement.clientHeight,
                  scrollHeight: timelineElement.scrollHeight,
                  scrollTop: result.targetScrollTop,
                })
              : Math.abs(
                  result.targetScrollTop - activeReturnAnchor.originScrollTop,
                ) < MIN_RETURN_DISPLACEMENT_PX);
          if (backAtOrigin) {
            setReturnAnchor(null);
            return;
          }
          // Multi-hop exploration: preserve original reading anchor while
          // resetting hop tracking so rapid consecutive hops never self-dismiss.
          setReturnAnchor({
            roomId,
            snapshot: {
              ...activeReturnAnchor,
              direction:
                result.targetScrollTop <= activeReturnAnchor.originScrollTop
                  ? "up"
                  : "down",
              hopId: nextHopId,
              jumpedAtMs: performance.now(),
              targetMessageId: messageId,
              targetScrollTop: result.targetScrollTop,
            },
          });
        } else if (originSnapshot) {
          setReturnAnchor({
            roomId,
            snapshot: {
              anchorMessageId: originSnapshot.anchorMessageId,
              anchorOffset: originSnapshot.anchorOffset,
              direction:
                result.targetScrollTop <= originSnapshot.originScrollTop
                  ? "up"
                  : "down",
              followIntent: originSnapshot.followIntent,
              hopId: nextHopId,
              jumpedAtMs: performance.now(),
              originScrollTop: originSnapshot.originScrollTop,
              targetMessageId: messageId,
              targetScrollTop: result.targetScrollTop,
              wasAtBottom: originSnapshot.wasAtBottom,
            },
          });
        }
      }
    },
    [
      activeReturnAnchor,
      closePopover,
      isAutoFollowingBottom,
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
    if (
      openModeRef.current.kind !== "closed" ||
      hoverOpenTimerRef.current !== null
    ) {
      return;
    }
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = null;
      if (openModeRef.current.kind !== "closed") return;
      capturePreviousFocus();
      setHighlightedId(
        (current) => current ?? activeInViewId ?? entries.at(-1)?.id ?? null,
      );
      setOpenMode({ kind: "hover" });
    }, HOVER_OPEN_DELAY_MS);
  }, [activeInViewId, capturePreviousFocus, entries]);

  const handleHoverLeave = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (
      openModeRef.current.kind !== "hover" ||
      hoverCloseTimerRef.current !== null
    ) {
      return;
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      if (openModeRef.current.kind === "hover") {
        setOpenMode({ kind: "closed" });
      }
    }, HOVER_CLOSE_DELAY_MS);
  }, []);

  const handlePopoverPointerEnter = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const handleSearchFocus = useCallback(() => {
    clearHoverTimers();
    if (openModeRef.current.kind === "hover") {
      setOpenMode({ kind: "pinned", source: "click" });
    }
  }, [clearHoverTimers]);

  const handleRailWheel = useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      if (openModeRef.current.kind === "closed" || entries.length === 0) return;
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
    [activeInViewId, entries, highlightedId],
  );

  const handleOverlayElementChange = useCallback(
    (element: HTMLElement | null) => {
      overlayRef.current = element;
    },
    [],
  );

  if (entries.length < HISTORY_RAIL_MIN_PROMPTS) {
    return null;
  }

  const isOpen = openMode.kind !== "closed";
  const isNarrowDesktopPane =
    !isNarrowViewport &&
    paneWidth > 0 &&
    paneWidth < NARROW_DESKTOP_PANE_WIDTH_PX;
  const showSheet =
    isOpen &&
    isNarrowViewport &&
    openMode.kind === "pinned" &&
    openMode.source === "sheet";
  const showDesktopPopover = isOpen && !isNarrowViewport;

  return (
    <>
      {!isNarrowViewport && !isNarrowDesktopPane ? (
        <HistoryRailTickStrip
          highlightedId={highlightedId}
          isOpen={isOpen}
          onHoverTick={setHighlightedId}
          onPointerEnter={handleRailPointerEnter}
          onPointerLeave={handleHoverLeave}
          onSelectPrompt={handleSelectPrompt}
          onWheel={handleRailWheel}
          railRef={railRef}
          shortcutLabel={shortcutLabel}
          ticks={ticks}
        />
      ) : null}

      {isNarrowViewport || isNarrowDesktopPane ? (
        <HistoryRailCompactTrigger
          compactTriggerMode={isNarrowViewport ? "mobile" : "narrow-pane"}
          count={entries.length}
          isOpen={isOpen}
          mobileHeaderSlot={portalSlots.mobileHeader}
          onOpen={() => openWithSource(isNarrowViewport ? "sheet" : "click")}
        />
      ) : null}

      {showSheet || showDesktopPopover ? (
        <ChatHistoryRailPopover
          activeInViewId={activeInViewId}
          anchorRef={railRef}
          autoFocusSearch={
            openMode.kind === "pinned" &&
            (openMode.source === "keyboard" ||
              openMode.source === "sheet" ||
              isNarrowDesktopPane)
          }
          entries={entries}
          highlightedId={highlightedId}
          onClose={closePopover}
          onHighlightChange={setHighlightedId}
          onOverlayElementChange={handleOverlayElementChange}
          onPointerEnter={handlePopoverPointerEnter}
          onPointerLeave={handleHoverLeave}
          onSearchFocus={handleSearchFocus}
          onSelectEntry={handleSelectPrompt}
          variant={showSheet ? "sheet" : "popover"}
        />
      ) : null}

      {activeReturnAnchor ? (
        <HistoryRailReturnCapsule
          awayFromLatest={awayFromLatest}
          onReturn={handleReturnClick}
          returnSlot={portalSlots.returnFooter}
          showUnreadJump={showUnreadJump}
        />
      ) : null}
    </>
  );
}

export const ChatHistoryRail = memo(
  ChatHistoryRailImpl,
  areHistoryRailPropsEqual,
);
