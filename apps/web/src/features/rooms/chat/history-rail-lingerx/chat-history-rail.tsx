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
  ProgrammaticNavRequest,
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
  claimHeaderPortalSlot,
  findRailTimelineMessageElement,
  historyRailShortcutLabel,
  isElementVisibleInDom,
  isHistoryRailShortcut,
  isNearBottomMetrics,
  isTimelineSurfaceActive,
  markRailActivated,
  MIN_RETURN_DISPLACEMENT_PX,
  registerRailInstance,
  releaseHeaderPortalSlot,
  resolvePromptJumpScrollTop,
  resolveReturnAnchorScrollTop,
  type ReturnAnchorSnapshot,
  shouldAutoDismissReturnAnchor,
  stepHighlightedIndex,
  unregisterRailInstance,
} from "./rail-navigation-state";

const HOVER_OPEN_DELAY_MS = 140;
const HOVER_CLOSE_DELAY_MS = 220;
const SMOOTH_JUMP_SETTLE_GUARD_MS = 650;
const MOBILE_BREAKPOINT_QUERY = "(max-width: 767px)";
// Aligns cleanly with Tailwind `md:` (768px) so every viewport/pane width from
// 390px through 1280px has either the mobile/compact trigger or >= 64px margin
// around `.room-readable` (max-width: 640px) for the right-edge tick rail.
const NARROW_DESKTOP_PANE_WIDTH_PX = 768;

export interface ChatHistoryRailTimelineHost {
  readonly isFollowingLatest: () => boolean;
  readonly isProgrammaticNavActive: () => boolean;
  readonly navigateProgrammatically: (
    request: ProgrammaticNavRequest,
  ) => ScrollToMessageResult;
  readonly timelineElement: HTMLDivElement | null;
}

export interface ChatHistoryRailProps {
  readonly awayFromLatest: boolean;
  readonly documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
  readonly isAutoFollowingBottom?: () => boolean;
  readonly isProgrammaticNavActive?: () => boolean;
  readonly latestJumpNonce?: number;
  readonly messages: readonly TeamHubMessage[];
  readonly navigateProgrammatically?: (
    request: ProgrammaticNavRequest,
  ) => ScrollToMessageResult;
  readonly onJumpToMessage?: (messageId: string) => ScrollToMessageResult;
  readonly onReturnToPosition?: (anchor: ReturnAnchorSnapshot) => void;
  readonly onSpotlightMessage?: (messageId: string) => void;
  readonly presentations?: Readonly<Record<string, TeamHubMessagePresentation>>;
  readonly roomId: string;
  readonly showUnreadJump?: boolean;
  readonly timeline?: ChatHistoryRailTimelineHost;
  readonly timelineElement?: HTMLDivElement | null;
}

type OpenMode =
  | { readonly kind: "closed" }
  | { readonly kind: "hover" }
  | {
      readonly kind: "pinned";
      readonly source: "keyboard" | "click" | "sheet";
    };

interface ReadingPositionSnapshot {
  readonly anchorMessageId: string | null;
  readonly anchorOffset: number | null;
  readonly followIntent: ReadingFollowIntent;
  readonly originScrollTop: number;
  readonly wasAtBottom: boolean;
}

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

function resolvePortalSlots(timelineElement: HTMLDivElement | null): {
  readonly mobileHeader: Element | null;
  readonly returnFooter: Element | null;
} {
  if (!timelineElement || !timelineElement.isConnected) {
    return { mobileHeader: null, returnFooter: null };
  }
  const surface = timelineElement.closest(".app-room-surface") ?? null;
  const viewportWrapper = timelineElement.parentElement ?? null;
  const headerCandidate =
    surface?.querySelector("[data-history-rail-header-slot]") ?? null;
  const siblingReturnSlot = viewportWrapper?.nextElementSibling?.matches(
    "[data-history-rail-return-slot]",
  )
    ? viewportWrapper.nextElementSibling
    : null;
  const returnCandidate =
    siblingReturnSlot ??
    viewportWrapper?.querySelector("[data-history-rail-return-slot]") ??
    null;
  return {
    mobileHeader: headerCandidate?.isConnected ? headerCandidate : null,
    returnFooter: returnCandidate?.isConnected ? returnCandidate : null,
  };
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
  const prevEl = prev.timelineElement ?? prev.timeline?.timelineElement ?? null;
  const nextEl = next.timelineElement ?? next.timeline?.timelineElement ?? null;
  const prevNav =
    prev.navigateProgrammatically ?? prev.timeline?.navigateProgrammatically;
  const nextNav =
    next.navigateProgrammatically ?? next.timeline?.navigateProgrammatically;
  const prevNavActive =
    prev.isProgrammaticNavActive ?? prev.timeline?.isProgrammaticNavActive;
  const nextNavActive =
    next.isProgrammaticNavActive ?? next.timeline?.isProgrammaticNavActive;
  const prevFollow =
    prev.isAutoFollowingBottom ?? prev.timeline?.isFollowingLatest;
  const nextFollow =
    next.isAutoFollowingBottom ?? next.timeline?.isFollowingLatest;
  if (
    prev.awayFromLatest !== next.awayFromLatest ||
    prevFollow !== nextFollow ||
    prevNavActive !== nextNavActive ||
    prev.latestJumpNonce !== next.latestJumpNonce ||
    prevNav !== nextNav ||
    prev.onJumpToMessage !== next.onJumpToMessage ||
    prev.onReturnToPosition !== next.onReturnToPosition ||
    prev.onSpotlightMessage !== next.onSpotlightMessage ||
    prev.roomId !== next.roomId ||
    prev.showUnreadJump !== next.showUnreadJump ||
    prevEl !== nextEl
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
  isAutoFollowingBottom: isAutoFollowingBottomProp,
  isProgrammaticNavActive: isProgrammaticNavActiveProp,
  latestJumpNonce = 0,
  messages,
  navigateProgrammatically: navigateProgrammaticallyProp,
  onJumpToMessage,
  onReturnToPosition,
  onSpotlightMessage,
  presentations,
  roomId,
  showUnreadJump = false,
  timeline,
  timelineElement: timelineElementProp,
}: ChatHistoryRailProps) {
  const timelineElement =
    timelineElementProp ?? timeline?.timelineElement ?? null;
  const isAutoFollowingBottom =
    isAutoFollowingBottomProp ?? timeline?.isFollowingLatest;
  const isProgrammaticNavActive =
    isProgrammaticNavActiveProp ?? timeline?.isProgrammaticNavActive;
  const navigateProgrammatically =
    navigateProgrammaticallyProp ?? timeline?.navigateProgrammatically;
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

  const [ownerToken] = useState(() => Symbol("chat-history-rail"));
  const timelineRef = useRef<HTMLDivElement | null>(timelineElement);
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
  const sawAwayFromLatestRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  const [openMode, setOpenMode] = useState<OpenMode>({ kind: "closed" });
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [activeInViewId, setActiveInViewId] = useState<string | null>(
    () => entries.at(-1)?.id ?? null,
  );
  const [returnAnchor, setReturnAnchor] = useState<{
    readonly latestJumpNonce: number;
    readonly roomId: string;
    readonly snapshot: ReturnAnchorSnapshot;
  } | null>(null);
  const [isNarrowViewport, setIsNarrowViewport] = useState(readNarrowViewport);
  const isNarrowViewportRef = useRef(isNarrowViewport);
  const [, setSurfaceRevision] = useState(0);
  const [ownsHeaderSlot, setOwnsHeaderSlot] = useState(false);

  const paneWidth = timelineElement?.clientWidth ?? 0;
  const isSurfaceVisible =
    (typeof document === "undefined" ||
      document.visibilityState !== "hidden") &&
    isElementVisibleInDom(timelineElement);
  const portalSlots = resolvePortalSlots(timelineElement);

  useEffect(() => {
    timelineRef.current = timelineElement;
  }, [timelineElement]);

  useEffect(() => {
    openModeRef.current = openMode;
  }, [openMode]);

  // Register this rail instance so at most one visible rail claims shortcuts
  // and shared mobile header portals when multiple rooms stay mounted.
  useEffect(() => {
    registerRailInstance(ownerToken, () => timelineRef.current);
    const scopeRoot =
      timelineElement?.closest(".room-chat-column, .app-room-surface") ??
      timelineElement;
    const onActivate = () => markRailActivated(ownerToken);
    scopeRoot?.addEventListener("focusin", onActivate, true);
    scopeRoot?.addEventListener("pointerdown", onActivate, true);
    return () => {
      scopeRoot?.removeEventListener("focusin", onActivate, true);
      scopeRoot?.removeEventListener("pointerdown", onActivate, true);
      unregisterRailInstance(ownerToken);
    };
  }, [ownerToken, timelineElement]);

  // Dismiss return capsule immediately when the user clicks "Jump to latest"
  // (latestJumpNonce advances past the nonce captured when the hop started).
  const activeReturnAnchor =
    returnAnchor &&
    returnAnchor.roomId === roomId &&
    returnAnchor.latestJumpNonce === latestJumpNonce
      ? returnAnchor.snapshot
      : null;

  // Keep activeInViewId always pointing at an existing entry even before the
  // first rAF or scroll event fires after prompt additions/switches.
  const resolvedActiveInViewId = useMemo(() => {
    if (
      activeInViewId &&
      entries.some((entry) => entry.id === activeInViewId)
    ) {
      return activeInViewId;
    }
    return entries.at(-1)?.id ?? null;
  }, [activeInViewId, entries]);

  const shortcutLabel = useMemo(() => historyRailShortcutLabel(), []);
  const ticks = useMemo(
    () => buildRailTicks(entries, resolvedActiveInViewId),
    [entries, resolvedActiveInViewId],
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

  // Track timeline pane width, DOM visibility, and connected portal slots so
  // detached/remounted slots recover automatically and hidden rooms never
  // keep popovers or duplicate header portals mounted.
  useEffect(() => {
    if (!timelineElement) return;
    let hadVisibleWidth = timelineElement.clientWidth > 0;

    const syncSurface = () => {
      const width = timelineElement.clientWidth;
      const visible =
        document.visibilityState !== "hidden" &&
        isElementVisibleInDom(timelineElement);
      if (width > 0) {
        hadVisibleWidth = true;
      }
      if (
        (!visible || (hadVisibleWidth && width === 0)) &&
        openModeRef.current.kind !== "closed"
      ) {
        clearHoverTimers();
        setOpenMode({ kind: "closed" });
      }
      setSurfaceRevision((version) => version + 1);
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncSurface)
        : null;
    resizeObserver?.observe(timelineElement);

    const observeRoot =
      timelineElement.closest(".app-room-surface") ??
      timelineElement.parentElement?.parentElement ??
      timelineElement.parentElement;
    const mutationObserver =
      observeRoot && typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncSurface)
        : null;
    mutationObserver?.observe(observeRoot!, {
      attributeFilter: ["aria-hidden", "class", "hidden", "inert", "style"],
      attributes: true,
      childList: true,
      subtree: true,
    });

    window.addEventListener("resize", syncSurface);
    document.addEventListener("visibilitychange", syncSurface);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", syncSurface);
      document.removeEventListener("visibilitychange", syncSurface);
    };
  }, [clearHoverTimers, roomId, timelineElement]);

  // Coordinate exclusive mobile header portal ownership across mounted rails.
  useEffect(() => {
    const slot = portalSlots.mobileHeader;
    const eligible =
      entries.length >= HISTORY_RAIL_MIN_PROMPTS &&
      isSurfaceVisible &&
      isNarrowViewport;
    const claimed = claimHeaderPortalSlot(slot, ownerToken, eligible);
    const frame = window.requestAnimationFrame(() => {
      setOwnsHeaderSlot((prev) => (prev === claimed ? prev : claimed));
    });
    return () => {
      window.cancelAnimationFrame(frame);
      releaseHeaderPortalSlot(slot, ownerToken);
    };
  }, [
    entries.length,
    isNarrowViewport,
    isSurfaceVisible,
    ownerToken,
    portalSlots.mobileHeader,
  ]);

  // Sync active turn indicator on initial render, prompt mutations, content
  // resize, and scrolling (rAF-coalesced O(log N)).
  useEffect(() => {
    if (!timelineElement || entries.length < HISTORY_RAIL_MIN_PROMPTS) return;
    let rafId: number | null = null;

    const syncActiveTurn = () => {
      rafId = null;
      const nextId = findActivePromptInViewport(timelineElement, entries);
      setActiveInViewId((current) => (current === nextId ? current : nextId));
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncActiveTurn);
    };

    scheduleSync();
    timelineElement.addEventListener("scroll", scheduleSync, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleSync)
        : null;
    if (resizeObserver) {
      resizeObserver.observe(timelineElement);
      if (timelineElement.firstElementChild) {
        resizeObserver.observe(timelineElement.firstElementChild);
      }
    }
    return () => {
      timelineElement.removeEventListener("scroll", scheduleSync);
      resizeObserver?.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [entries, timelineElement]);

  // Dismiss return capsule promptly when awayFromLatest transitions from true
  // back to false after leaving the origin zone (e.g. rapid arrival at bottom).
  useEffect(() => {
    if (!activeReturnAnchor) {
      sawAwayFromLatestRef.current = false;
      return;
    }
    if (awayFromLatest) {
      sawAwayFromLatestRef.current = true;
      return;
    }
    if (!sawAwayFromLatestRef.current || !leftOriginZoneRef.current) return;
    if (isProgrammaticNavActive?.()) return;
    const frame = window.requestAnimationFrame(() => {
      if (
        !isProgrammaticNavActive?.() &&
        sawAwayFromLatestRef.current &&
        leftOriginZoneRef.current
      ) {
        setReturnAnchor(null);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeReturnAnchor, awayFromLatest, isProgrammaticNavActive]);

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

    const onKeyInput = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === " "
      ) {
        userInteractedSinceJumpRef.current = true;
      }
    };

    const evaluateDismiss = (forceSettled: boolean) => {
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
        (forceSettled ||
          movingTowardOrigin ||
          elapsed >= SMOOTH_JUMP_SETTLE_GUARD_MS ||
          userInteractedSinceJumpRef.current)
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

    const onScroll = () => evaluateDismiss(false);
    const onScrollEnd = () => evaluateDismiss(true);

    timelineElement.addEventListener("scroll", onScroll, { passive: true });
    timelineElement.addEventListener("scrollend", onScrollEnd);
    timelineElement.addEventListener("wheel", markUserInput, { passive: true });
    timelineElement.addEventListener("touchstart", markUserInput, {
      passive: true,
    });
    timelineElement.addEventListener("pointerdown", markUserInput, {
      passive: true,
    });
    timelineElement.addEventListener("keydown", onKeyInput, true);
    return () => {
      timelineElement.removeEventListener("scroll", onScroll);
      timelineElement.removeEventListener("scrollend", onScrollEnd);
      timelineElement.removeEventListener("wheel", markUserInput);
      timelineElement.removeEventListener("touchstart", markUserInput);
      timelineElement.removeEventListener("pointerdown", markUserInput);
      timelineElement.removeEventListener("keydown", onKeyInput, true);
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
      markRailActivated(ownerToken);
      setHighlightedId(resolvedActiveInViewId ?? entries.at(-1)?.id ?? null);
      setOpenMode({ kind: "pinned", source });
    },
    [
      capturePreviousFocus,
      clearHoverTimers,
      entries,
      ownerToken,
      resolvedActiveInViewId,
    ],
  );

  // Room keyboard shortcut (Cmd/Ctrl+Alt+O, or Alt+J outside editable fields).
  // Pure state transitions: side effects run directly in the event handler,
  // never inside a React state updater function.
  useEffect(() => {
    if (entries.length < HISTORY_RAIL_MIN_PROMPTS) return;

    function onKeyDown(event: KeyboardEvent) {
      if (
        !isHistoryRailShortcut(event, {
          ownOverlay: overlayRef.current,
          ownerToken,
          timelineElement,
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (openModeRef.current.kind !== "closed") {
        clearHoverTimers();
        setOpenMode({ kind: "closed" });
        restorePreviousFocus(previousFocusRef.current);
        return;
      }

      if (
        !isTimelineSurfaceActive(
          timelineElement,
          overlayRef.current,
          ownerToken,
        )
      ) {
        return;
      }

      clearHoverTimers();
      capturePreviousFocus();
      markRailActivated(ownerToken);
      setHighlightedId(resolvedActiveInViewId ?? entries.at(-1)?.id ?? null);
      setOpenMode({
        kind: "pinned",
        source: readNarrowViewport() ? "sheet" : "keyboard",
      });
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    capturePreviousFocus,
    clearHoverTimers,
    entries,
    ownerToken,
    resolvedActiveInViewId,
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

      const result: ScrollToMessageResult = onJumpToMessage
        ? onJumpToMessage(messageId)
        : navigateProgrammatically && timelineElement
          ? (() => {
              const target = findRailTimelineMessageElement(
                timelineElement,
                messageId,
              );
              if (!target) {
                return {
                  jumped: false,
                  moved: false,
                  startScrollTop: timelineElement.scrollTop,
                  targetScrollTop: timelineElement.scrollTop,
                };
              }
              const hasGeometry =
                timelineElement.getBoundingClientRect().height > 0 &&
                target.getBoundingClientRect().height > 0;
              if (!hasGeometry) {
                target.scrollIntoView?.({
                  behavior: "auto",
                  block: "center",
                  inline: "nearest",
                });
                return navigateProgrammatically({
                  behavior: "auto",
                  followBottom: false,
                  resolveTop: (tl) => tl.scrollTop,
                });
              }
              return navigateProgrammatically({
                followBottom: false,
                minDisplacementPx: MIN_RETURN_DISPLACEMENT_PX,
                resolveTop: (tl) => resolvePromptJumpScrollTop(tl, messageId),
              });
            })()
          : {
              jumped: false,
              moved: false,
              startScrollTop: 0,
              targetScrollTop: 0,
            };
      closePopover({ restoreFocus: false });

      if (!result.jumped || !result.moved) {
        return;
      }

      onSpotlightMessage?.(messageId);

      setActiveInViewId(messageId);
      const nextHopId = hopCounterRef.current + 1;
      hopCounterRef.current = nextHopId;

      if (timelineElement) {
        const hasScrollableGeometry =
          timelineElement.scrollHeight > timelineElement.clientHeight;
        userInteractedSinceJumpRef.current = false;
        settledFromJumpRef.current = !hasScrollableGeometry;
        lastScrollTopRef.current = timelineElement.scrollTop;

        if (activeReturnAnchor) {
          // Multi-hop exploration: preserve original reading anchor until the
          // viewport actually lands back at origin (never drop eagerly before
          // a smooth second hop finishes in case the user cancels it mid-flight).
          setReturnAnchor({
            latestJumpNonce,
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
          leftOriginZoneRef.current = !hasScrollableGeometry;
          setReturnAnchor({
            latestJumpNonce,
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
      latestJumpNonce,
      navigateProgrammatically,
      onJumpToMessage,
      onSpotlightMessage,
      roomId,
      timelineElement,
    ],
  );

  const handleReturnClick = useCallback(() => {
    if (!activeReturnAnchor) return;
    const snapshot = activeReturnAnchor;
    setReturnAnchor(null);
    if (onReturnToPosition) {
      onReturnToPosition(snapshot);
    } else if (navigateProgrammatically) {
      navigateProgrammatically({
        followBottom: snapshot.followIntent === "follow_bottom",
        resolveTop: (tl) =>
          resolveReturnAnchorScrollTop(tl, {
            ...snapshot,
            followIntent: "manual",
          }),
      });
    }
  }, [activeReturnAnchor, navigateProgrammatically, onReturnToPosition]);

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
      markRailActivated(ownerToken);
      setHighlightedId(
        (current) =>
          current ?? resolvedActiveInViewId ?? entries.at(-1)?.id ?? null,
      );
      setOpenMode({ kind: "hover" });
    }, HOVER_OPEN_DELAY_MS);
  }, [capturePreviousFocus, entries, ownerToken, resolvedActiveInViewId]);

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
        (entry) => entry.id === (highlightedId ?? resolvedActiveInViewId),
      );
      const nextIdx = stepHighlightedIndex(
        currentIdx,
        event.deltaY > 0 ? 1 : -1,
        entries.length,
      );
      const next = entries[nextIdx];
      if (next) setHighlightedId(next.id);
    },
    [entries, highlightedId, resolvedActiveInViewId],
  );

  const handleOverlayElementChange = useCallback(
    (element: HTMLElement | null) => {
      overlayRef.current = element;
    },
    [],
  );

  if (entries.length < HISTORY_RAIL_MIN_PROMPTS || !isSurfaceVisible) {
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
          mobileHeaderSlot={ownsHeaderSlot ? portalSlots.mobileHeader : null}
          onOpen={() => openWithSource(isNarrowViewport ? "sheet" : "click")}
        />
      ) : null}

      {showSheet || showDesktopPopover ? (
        <ChatHistoryRailPopover
          activeInViewId={resolvedActiveInViewId}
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
