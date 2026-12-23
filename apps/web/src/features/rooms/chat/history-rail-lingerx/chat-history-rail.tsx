import {
  memo,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { TeamHubMessagePresentation } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import type { DocumentCardMetadata } from "../../files/document-card-metadata";
import type {
  ProgrammaticNavOutcome,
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
  getPromptProjectionVersion,
  HISTORY_RAIL_MIN_PROMPTS,
  type PromptHistoryEntry,
} from "./prompt-projection";
import {
  claimHeaderPortalSlot,
  claimHistoryRailOverlay,
  findRailTimelineMessageElement,
  getHeaderPortalSlotOwner,
  getHistoryRailOverlayOwner,
  historyRailShortcutLabel,
  isElementVisibleInDom,
  isHistoryRailShortcut,
  isNearBottomMetrics,
  isTimelineSurfaceActive,
  markRailActivated,
  MIN_RETURN_DISPLACEMENT_PX,
  reconcileAllHeaderPortalSlots,
  registerRailInstance,
  releaseHeaderPortalSlot,
  releaseHistoryRailOverlay,
  resolvePromptJumpScrollTop,
  resolveReturnAnchorScrollTop,
  type ReturnAnchorSnapshot,
  shouldAutoDismissReturnAnchor,
  stepHighlightedIndex,
  subscribeHeaderPortalSlot,
  subscribeHistoryRailOverlayOwner,
  unregisterRailInstance,
} from "./rail-navigation-state";

const HOVER_OPEN_DELAY_MS = 140;
const HOVER_CLOSE_DELAY_MS = 220;
const SMOOTH_JUMP_SETTLE_GUARD_MS = 650;
const MOBILE_BREAKPOINT_QUERY = "(max-width: 767px)";
// Aligns cleanly with Tailwind `md:` (768px): panes below 768px portal the
// compact trigger into non-overlapping header/top chrome, while panes from
// 768px..859px reserve a real 36px right gutter for the 34px tick strip.
const NARROW_DESKTOP_PANE_WIDTH_PX = 768;
const AUTO_GUTTER_MAX_PANE_WIDTH_PX = 860;
const TICK_RAIL_GUTTER_PX = "36px";
const ORIGIN_SETTLE_TOLERANCE_PX = 40;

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

function observeSurfaceTargets(
  timelineElement: HTMLDivElement,
  mobileHeaderSlot: Element | null,
  mutationObserver: MutationObserver,
): void {
  const targets = new Map<
    Element,
    { attributes: boolean; childList: boolean }
  >();
  const addTarget = (
    el: Element | null | undefined,
    flag: "attributes" | "childList",
  ) => {
    if (!el) return;
    const entry = targets.get(el) ?? { attributes: false, childList: false };
    entry[flag] = true;
    targets.set(el, entry);
  };

  // 1. Visibility/inert attributes along the entire ancestor chain (no subtree).
  const surface = timelineElement.closest(".app-room-surface");
  let cursor: HTMLElement | null = timelineElement;
  while (cursor) {
    addTarget(cursor, "attributes");
    if (cursor === document.documentElement) break;
    cursor = cursor.parentElement;
  }

  // 2. Direct children of portal slot containers only (never `.room-timeline`).
  const viewportWrapper = timelineElement.parentElement;
  if (viewportWrapper && viewportWrapper !== timelineElement) {
    addTarget(viewportWrapper, "childList");
  }
  if (
    viewportWrapper?.parentElement &&
    viewportWrapper.parentElement !== timelineElement
  ) {
    addTarget(viewportWrapper.parentElement, "childList");
  }
  if (surface && surface !== timelineElement) {
    addTarget(surface, "childList");
    const header = surface.querySelector("header");
    if (header && header !== timelineElement) addTarget(header, "childList");
  }
  if (
    mobileHeaderSlot?.parentElement &&
    mobileHeaderSlot.parentElement !== timelineElement
  ) {
    addTarget(mobileHeaderSlot.parentElement, "childList");
  }

  // 3. Single merged observe() per element so childList never overwrites attributes.
  for (const [el, opts] of targets) {
    mutationObserver.observe(el, {
      ...(opts.attributes
        ? {
            attributeFilter: [
              "aria-hidden",
              "class",
              "hidden",
              "inert",
              "style",
            ],
            attributes: true,
          }
        : {}),
      ...(opts.childList ? { childList: true } : {}),
    });
  }
}

function observeTimelineLaneTargets(
  timelineElement: HTMLDivElement,
  resizeObserver: ResizeObserver,
  observed: Set<Element>,
): void {
  for (const child of timelineElement.children) {
    if (!observed.has(child)) {
      observed.add(child);
      resizeObserver.observe(child);
    }
  }
  const messageList = timelineElement.querySelector(".room-message-list");
  if (messageList && !observed.has(messageList)) {
    observed.add(messageList);
    resizeObserver.observe(messageList);
  }
}

function resolveLiveOriginScrollTop(
  timeline: HTMLDivElement,
  anchor: ReturnAnchorSnapshot,
): number {
  return resolveReturnAnchorScrollTop(timeline, {
    anchorMessageId: anchor.anchorMessageId,
    anchorOffset: anchor.anchorOffset,
    followIntent: "manual",
    originScrollTop: anchor.originScrollTop,
  });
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
  readonly topFallback: Element | null;
} {
  if (!timelineElement || !timelineElement.isConnected) {
    return { mobileHeader: null, returnFooter: null, topFallback: null };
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
  const siblingTopSlot = viewportWrapper?.previousElementSibling?.matches(
    "[data-history-rail-top-slot]",
  )
    ? viewportWrapper.previousElementSibling
    : null;
  const topCandidate =
    siblingTopSlot ??
    viewportWrapper?.parentElement?.querySelector(
      "[data-history-rail-top-slot]",
    ) ??
    null;
  return {
    mobileHeader: headerCandidate?.isConnected ? headerCandidate : null,
    returnFooter: returnCandidate?.isConnected ? returnCandidate : null,
    topFallback: topCandidate?.isConnected ? topCandidate : null,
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

// Tracks the latest skipped prompt snapshot per committed `prev` props object
// so React.memo bailouts on assistant-tail or assistant-presentation ticks
// never mask a subsequent same-array human edit when callbacks remain stable.
const lastAttemptedPromptSnapshot = new WeakMap<
  ChatHistoryRailProps,
  ChatHistoryRailProps
>();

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
  const promptBaseline = lastAttemptedPromptSnapshot.get(prev) ?? prev;
  const equivalent = arePromptInputsEquivalent(promptBaseline, next);
  if (equivalent) {
    lastAttemptedPromptSnapshot.set(prev, next);
  }
  return equivalent;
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
  const projectionVersion = getPromptProjectionVersion(messages, presentations);
  const entries = useMemo(
    () =>
      extractPromptEntries(messages, {
        documentMetadata,
        language,
        presentations,
        t,
      }),
    // projectionVersion intentionally invalidates memoized entries when a
    // cached human prompt was mutated in place on the same message/array ref,
    // ensuring close/reopen never reverts to stale previews.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [documentMetadata, language, messages, presentations, projectionVersion, t],
  );

  const [ownerToken] = useState(() => Symbol("chat-history-rail"));
  const ownerId = useId();
  const activeOverlayOwnerId = useSyncExternalStore(
    subscribeHistoryRailOverlayOwner,
    getHistoryRailOverlayOwner,
    () => null,
  );
  const timelineRef = useRef<HTMLDivElement | null>(timelineElement);
  const railRef = useRef<HTMLElement>(null);
  const overlayRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const openModeRef = useRef<OpenMode>({ kind: "closed" });
  const hopCounterRef = useRef(0);
  const inJumpDispatchRef = useRef(false);
  const pendingHopRef = useRef<{
    readonly hopId: number;
    readonly managedByHost: boolean;
    readonly startedFromCommitted: boolean;
    readonly targetScrollTop: number;
  } | null>(null);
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
  const activeReturnAnchorRef = useRef<ReturnAnchorSnapshot | null>(
    activeReturnAnchor,
  );
  useEffect(() => {
    activeReturnAnchorRef.current = activeReturnAnchor;
  }, [activeReturnAnchor]);

  useEffect(() => () => releaseHistoryRailOverlay(ownerId), [ownerId]);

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
        clearHoverTimers();
        if (openModeRef.current.kind !== "closed") {
          openModeRef.current = { kind: "closed" };
          releaseHistoryRailOverlay(ownerId);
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
  }, [clearHoverTimers, ownerId]);

  // Track timeline pane width, DOM visibility, and connected portal slots
  // WITHOUT observing `.room-timeline` subtree mutations so streaming `<span>`
  // insertions cause zero observer wakeups or rail re-renders.
  useEffect(() => {
    if (!timelineElement) return;
    let hadVisibleWidth = timelineElement.clientWidth > 0;
    const initialSlots = resolvePortalSlots(timelineElement);
    const prevState = {
      mobileHeader: initialSlots.mobileHeader,
      returnFooter: initialSlots.returnFooter,
      topFallback: initialSlots.topFallback,
      visible:
        document.visibilityState !== "hidden" &&
        isElementVisibleInDom(timelineElement),
      width: timelineElement.clientWidth,
    };

    const syncSurface = () => {
      const width = timelineElement.clientWidth;
      const visible =
        document.visibilityState !== "hidden" &&
        isElementVisibleInDom(timelineElement);
      if (width > 0) {
        hadVisibleWidth = true;
      }
      if (!visible || (hadVisibleWidth && width === 0)) {
        // Always cancel pending hover timers and release overlay ownership on
        // hidden/inert transitions even while openMode is still closed so a
        // queued hover timer can never claim ownership after becoming inert.
        clearHoverTimers();
        releaseHistoryRailOverlay(ownerId);
        if (openModeRef.current.kind !== "closed") {
          openModeRef.current = { kind: "closed" };
          setOpenMode({ kind: "closed" });
        }
      }
      const nextSlots = resolvePortalSlots(timelineElement);
      const visibilityChanged = visible !== prevState.visible;
      if (
        width !== prevState.width ||
        visibilityChanged ||
        nextSlots.mobileHeader !== prevState.mobileHeader ||
        nextSlots.returnFooter !== prevState.returnFooter ||
        nextSlots.topFallback !== prevState.topFallback
      ) {
        prevState.width = width;
        prevState.visible = visible;
        prevState.mobileHeader = nextSlots.mobileHeader;
        prevState.returnFooter = nextSlots.returnFooter;
        prevState.topFallback = nextSlots.topFallback;
        if (visibilityChanged) {
          reconcileAllHeaderPortalSlots();
        }
        setSurfaceRevision((version) => version + 1);
      }
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(syncSurface)
        : null;
    resizeObserver?.observe(timelineElement);

    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncSurface)
        : null;
    if (mutationObserver) {
      observeSurfaceTargets(
        timelineElement,
        initialSlots.mobileHeader,
        mutationObserver,
      );
    }

    window.addEventListener("resize", syncSurface);
    document.addEventListener("visibilitychange", syncSurface);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", syncSurface);
      document.removeEventListener("visibilitychange", syncSurface);
    };
  }, [clearHoverTimers, ownerId, roomId, timelineElement]);

  const isNarrowDesktopPane =
    !isNarrowViewport &&
    paneWidth > 0 &&
    paneWidth < NARROW_DESKTOP_PANE_WIDTH_PX;
  const showTickStrip = !isNarrowViewport && !isNarrowDesktopPane;
  const needsCompactTrigger = isNarrowViewport || isNarrowDesktopPane;

  // Reserve a genuine right gutter on desktop panes between 768px and 859px so
  // the 34px tick strip never overlaps message rows or right-edge avatars.
  const needsRightGutter =
    entries.length >= HISTORY_RAIL_MIN_PROMPTS &&
    isSurfaceVisible &&
    showTickStrip &&
    (paneWidth === 0 || paneWidth < AUTO_GUTTER_MAX_PANE_WIDTH_PX);

  useLayoutEffect(() => {
    if (!timelineElement || !needsRightGutter) return;
    const prevPaddingRight = timelineElement.style.paddingRight;
    timelineElement.style.paddingRight = TICK_RAIL_GUTTER_PX;
    return () => {
      timelineElement.style.paddingRight = prevPaddingRight;
    };
  }, [needsRightGutter, timelineElement]);

  // Reactively coordinate exclusive Room header portal ownership across mounted
  // rails so handoffs notify prior owners synchronously (at most one trigger).
  useEffect(() => {
    const slot = portalSlots.mobileHeader;
    const eligible =
      entries.length >= HISTORY_RAIL_MIN_PROMPTS &&
      isSurfaceVisible &&
      needsCompactTrigger;
    const syncOwner = () => {
      const nextOwned =
        eligible && getHeaderPortalSlotOwner(slot) === ownerToken;
      setOwnsHeaderSlot((prev) => (prev === nextOwned ? prev : nextOwned));
    };
    const unsubscribe = subscribeHeaderPortalSlot(slot, syncOwner);
    claimHeaderPortalSlot(slot, ownerToken, eligible);
    const frame = window.requestAnimationFrame(syncOwner);
    return () => {
      window.cancelAnimationFrame(frame);
      unsubscribe();
      releaseHeaderPortalSlot(slot, ownerToken);
    };
  }, [
    entries.length,
    isSurfaceVisible,
    needsCompactTrigger,
    ownerToken,
    portalSlots.mobileHeader,
  ]);

  // Sync active turn indicator on initial render, prompt mutations, message
  // lane resize (even when LinkedSourceMessagePanel sits as firstElementChild),
  // and scrolling (rAF-coalesced O(log N)).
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
    const observed = new Set<Element>();
    if (resizeObserver) {
      resizeObserver.observe(timelineElement);
      observeTimelineLaneTargets(timelineElement, resizeObserver, observed);
    }
    const childObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (resizeObserver) {
              observeTimelineLaneTargets(
                timelineElement,
                resizeObserver,
                observed,
              );
            }
            scheduleSync();
          })
        : null;
    childObserver?.observe(timelineElement, { childList: true });
    return () => {
      timelineElement.removeEventListener("scroll", scheduleSync);
      resizeObserver?.disconnect();
      childObserver?.disconnect();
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
        pendingHopRef.current = null;
        activeReturnAnchorRef.current = null;
        setReturnAnchor(null);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeReturnAnchor, awayFromLatest, isProgrammaticNavActive]);

  // Per-hop return capsule auto-dismiss lifecycle.
  useEffect(() => {
    if (!activeReturnAnchor || !timelineElement) return;

    const checkHasLeftOriginZone = (
      metrics: {
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
      },
      liveOriginTop: number,
    ): boolean => {
      if (metrics.scrollHeight <= metrics.clientHeight) {
        return true;
      }
      if (activeReturnAnchor.wasAtBottom) {
        return !isNearBottomMetrics(metrics);
      }
      return (
        Math.abs(metrics.scrollTop - liveOriginTop) >=
        MIN_RETURN_DISPLACEMENT_PX
      );
    };

    const initialLiveOriginTop = resolveLiveOriginScrollTop(
      timelineElement,
      activeReturnAnchor,
    );
    if (
      checkHasLeftOriginZone(
        {
          clientHeight: timelineElement.clientHeight,
          scrollHeight: timelineElement.scrollHeight,
          scrollTop: timelineElement.scrollTop,
        },
        initialLiveOriginTop,
      )
    ) {
      leftOriginZoneRef.current = true;
    }

    let inputCheckFrame: number | null = null;

    const evaluateDismiss = (forceSettled: boolean) => {
      const anchor = activeReturnAnchorRef.current;
      if (!anchor) return;
      // For host-managed programmatic jumps, handleNavSettled is the single
      // authoritative settlement path: never let the rail's separate scrollend
      // or scroll listener evaluate dismissal against a pre-settle direction
      // while pendingHopRef is still armed.
      if (inJumpDispatchRef.current || pendingHopRef.current?.managedByHost) {
        return;
      }
      const currentTop = timelineElement.scrollTop;
      const metrics = {
        clientHeight: timelineElement.clientHeight,
        scrollHeight: timelineElement.scrollHeight,
        scrollTop: currentTop,
      };
      const liveOriginTop = resolveLiveOriginScrollTop(timelineElement, anchor);
      const programmaticActive = isProgrammaticNavActive?.() ?? false;
      const elapsed = performance.now() - anchor.jumpedAtMs;
      const movingTowardOrigin =
        anchor.direction === "up"
          ? currentTop > lastScrollTopRef.current + 4
          : currentTop < lastScrollTopRef.current - 4;
      lastScrollTopRef.current = currentTop;

      if (checkHasLeftOriginZone(metrics, liveOriginTop)) {
        leftOriginZoneRef.current = true;
      }

      if (!programmaticActive) {
        // Reversing scroll back toward the bottom near the bottom zone counts
        // as returning even without a separate wheel/pointer event.
        if (
          movingTowardOrigin &&
          anchor.wasAtBottom &&
          metrics.scrollHeight > metrics.clientHeight &&
          isNearBottomMetrics(metrics)
        ) {
          userInteractedSinceJumpRef.current = true;
        }

        // If an unmanaged multi-hop jump settled on the opposite side of
        // origin, update the committed anchor direction synchronously before
        // any dismissal check can run.
        const pendingHop = pendingHopRef.current;
        if (
          pendingHop &&
          (forceSettled ||
            userInteractedSinceJumpRef.current ||
            elapsed >= SMOOTH_JUMP_SETTLE_GUARD_MS)
        ) {
          pendingHopRef.current = null;
          if (
            pendingHop.startedFromCommitted &&
            !anchor.wasAtBottom &&
            Math.abs(currentTop - liveOriginTop) > ORIGIN_SETTLE_TOLERANCE_PX
          ) {
            const actualDirection = currentTop <= liveOriginTop ? "up" : "down";
            if (actualDirection !== anchor.direction) {
              const updatedSnapshot: ReturnAnchorSnapshot = {
                ...anchor,
                direction: actualDirection,
              };
              activeReturnAnchorRef.current = updatedSnapshot;
              setReturnAnchor((prev) =>
                prev && prev.snapshot.hopId === anchor.hopId
                  ? { ...prev, snapshot: updatedSnapshot }
                  : prev,
              );
              return;
            }
          }
        }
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
        shouldAutoDismissReturnAnchor(anchor, metrics, {
          hasLeftOriginZone: leftOriginZoneRef.current,
          hasSettledFromJump: settledFromJumpRef.current,
          liveOriginScrollTop: liveOriginTop,
          programmaticNavActive: programmaticActive,
          userInteracted: userInteractedSinceJumpRef.current,
        })
      ) {
        pendingHopRef.current = null;
        activeReturnAnchorRef.current = null;
        setReturnAnchor(null);
      }
    };

    const markUserInput = () => {
      userInteractedSinceJumpRef.current = true;
      const navActive = isProgrammaticNavActive?.() ?? false;
      if (navActive) {
        // True mid-flight interruption: drop pendingHop so hop #2's unlanded
        // target never mutates hop #1's committed anchor direction.
        pendingHopRef.current = null;
      } else {
        evaluateDismiss(false);
      }
      if (inputCheckFrame !== null) {
        window.cancelAnimationFrame(inputCheckFrame);
      }
      inputCheckFrame = window.requestAnimationFrame(() => {
        inputCheckFrame = null;
        evaluateDismiss(false);
      });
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
        markUserInput();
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
      if (inputCheckFrame !== null) {
        window.cancelAnimationFrame(inputCheckFrame);
      }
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

  const forceClosedFromExternal = useCallback(() => {
    clearHoverTimers();
    openModeRef.current = { kind: "closed" };
    setOpenMode({ kind: "closed" });
  }, [clearHoverTimers]);

  const closePopover = useCallback(
    (options?: { readonly restoreFocus?: boolean }) => {
      clearHoverTimers();
      openModeRef.current = { kind: "closed" };
      releaseHistoryRailOverlay(ownerId);
      setOpenMode({ kind: "closed" });
      if (options?.restoreFocus) {
        restorePreviousFocus(previousFocusRef.current);
      }
    },
    [clearHoverTimers, ownerId],
  );

  const openWithSource = useCallback(
    (source: "keyboard" | "click" | "sheet") => {
      if (!isElementVisibleInDom(timelineRef.current)) return;
      clearHoverTimers();
      capturePreviousFocus();
      markRailActivated(ownerToken);
      if (
        !claimHistoryRailOverlay(
          ownerId,
          "pinned",
          forceClosedFromExternal,
          () => timelineRef.current,
        )
      ) {
        return;
      }
      setHighlightedId(resolvedActiveInViewId ?? entries.at(-1)?.id ?? null);
      const nextMode: OpenMode = { kind: "pinned", source };
      openModeRef.current = nextMode;
      setOpenMode(nextMode);
    },
    [
      capturePreviousFocus,
      clearHoverTimers,
      entries,
      forceClosedFromExternal,
      ownerId,
      ownerToken,
      resolvedActiveInViewId,
    ],
  );

  const handleNavSettled = useCallback(
    (hopId: number, outcome: ProgrammaticNavOutcome) => {
      const pendingHop = pendingHopRef.current;
      if (!pendingHop || pendingHop.hopId !== hopId) return;
      pendingHopRef.current = null;

      const timeline = timelineRef.current;
      const anchor = activeReturnAnchorRef.current;
      if (!timeline || !anchor) return;

      const currentTop = timeline.scrollTop;
      const liveOriginTop = resolveLiveOriginScrollTop(timeline, anchor);
      const metrics = {
        clientHeight: timeline.clientHeight,
        scrollHeight: timeline.scrollHeight,
        scrollTop: currentTop,
      };
      const hasScrollable = metrics.scrollHeight > metrics.clientHeight;
      const inOriginZone =
        (anchor.wasAtBottom && hasScrollable && isNearBottomMetrics(metrics)) ||
        (!anchor.wasAtBottom &&
          Math.abs(currentTop - liveOriginTop) <= ORIGIN_SETTLE_TOLERANCE_PX);

      if (outcome === "settled") {
        settledFromJumpRef.current = true;
        lastScrollTopRef.current = currentTop;
        if (!inOriginZone) {
          leftOriginZoneRef.current = true;
        }
        if (pendingHop.startedFromCommitted) {
          if (inOriginZone) {
            activeReturnAnchorRef.current = null;
            setReturnAnchor(null);
          } else if (!anchor.wasAtBottom) {
            const actualDirection = currentTop <= liveOriginTop ? "up" : "down";
            if (actualDirection !== anchor.direction) {
              // Update activeReturnAnchorRef synchronously BEFORE any same-tick
              // scrollend listener on the timeline can run evaluateDismiss.
              const updatedSnapshot: ReturnAnchorSnapshot = {
                ...anchor,
                direction: actualDirection,
              };
              activeReturnAnchorRef.current = updatedSnapshot;
              setReturnAnchor((prev) =>
                prev && prev.snapshot.hopId === hopId
                  ? { ...prev, snapshot: updatedSnapshot }
                  : prev,
              );
            }
          }
        }
        return;
      }

      if (outcome === "interrupted") {
        userInteractedSinceJumpRef.current = true;
        if (inOriginZone) {
          activeReturnAnchorRef.current = null;
          setReturnAnchor(null);
        }
      }
    },
    [],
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
          ownerId,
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
        openModeRef.current = { kind: "closed" };
        releaseHistoryRailOverlay(ownerId);
        setOpenMode({ kind: "closed" });
        restorePreviousFocus(previousFocusRef.current);
        return;
      }

      if (
        !isTimelineSurfaceActive(
          timelineElement,
          overlayRef.current,
          ownerToken,
          ownerId,
        )
      ) {
        return;
      }

      clearHoverTimers();
      capturePreviousFocus();
      markRailActivated(ownerToken);
      if (
        !claimHistoryRailOverlay(
          ownerId,
          "pinned",
          forceClosedFromExternal,
          () => timelineRef.current,
        )
      ) {
        return;
      }
      setHighlightedId(resolvedActiveInViewId ?? entries.at(-1)?.id ?? null);
      const nextMode: OpenMode = {
        kind: "pinned",
        source: readNarrowViewport() ? "sheet" : "keyboard",
      };
      openModeRef.current = nextMode;
      setOpenMode(nextMode);
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    capturePreviousFocus,
    clearHoverTimers,
    entries,
    forceClosedFromExternal,
    ownerId,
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
      const nextHopId = hopCounterRef.current + 1;

      let result: ScrollToMessageResult;
      inJumpDispatchRef.current = true;
      try {
        result = onJumpToMessage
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
                    onSettled: (outcome) =>
                      handleNavSettled(nextHopId, outcome),
                    resolveTop: (tl) => tl.scrollTop,
                  });
                }
                return navigateProgrammatically({
                  followBottom: false,
                  minDisplacementPx: MIN_RETURN_DISPLACEMENT_PX,
                  onSettled: (outcome) => handleNavSettled(nextHopId, outcome),
                  resolveTop: (tl) => resolvePromptJumpScrollTop(tl, messageId),
                });
              })()
            : {
                jumped: false,
                moved: false,
                startScrollTop: 0,
                targetScrollTop: 0,
              };
      } finally {
        inJumpDispatchRef.current = false;
      }
      closePopover({ restoreFocus: false });

      if (!result.jumped || !result.moved) {
        return;
      }

      onSpotlightMessage?.(messageId);

      setActiveInViewId(messageId);
      hopCounterRef.current = nextHopId;

      if (timelineElement) {
        const hasScrollableGeometry =
          timelineElement.scrollHeight > timelineElement.clientHeight;
        const managedByHost =
          !onJumpToMessage && Boolean(navigateProgrammatically);
        const navInFlight = isProgrammaticNavActive?.() ?? false;
        userInteractedSinceJumpRef.current = false;
        settledFromJumpRef.current = !navInFlight || !hasScrollableGeometry;
        lastScrollTopRef.current = timelineElement.scrollTop;

        if (activeReturnAnchor) {
          // Multi-hop exploration: keep the committed anchor's settled side
          // intact while the second hop is in flight so interrupting/canceling
          // hop #2 mid-flight NEVER falsely dismisses hop #1's return capsule.
          if (!navInFlight) {
            const currentTop = timelineElement.scrollTop;
            const liveOriginTop = resolveLiveOriginScrollTop(
              timelineElement,
              activeReturnAnchor,
            );
            const currentMetrics = {
              clientHeight: timelineElement.clientHeight,
              scrollHeight: timelineElement.scrollHeight,
              scrollTop: currentTop,
            };
            const landedAtOrigin =
              (activeReturnAnchor.wasAtBottom &&
                hasScrollableGeometry &&
                isNearBottomMetrics(currentMetrics)) ||
              (!activeReturnAnchor.wasAtBottom &&
                Math.abs(currentTop - liveOriginTop) <=
                  ORIGIN_SETTLE_TOLERANCE_PX);
            pendingHopRef.current = null;
            if (landedAtOrigin) {
              activeReturnAnchorRef.current = null;
              setReturnAnchor(null);
            } else {
              const nextSnapshot: ReturnAnchorSnapshot = {
                ...activeReturnAnchor,
                direction: activeReturnAnchor.wasAtBottom
                  ? activeReturnAnchor.direction
                  : currentTop <= liveOriginTop
                    ? "up"
                    : "down",
                hopId: nextHopId,
                jumpedAtMs: performance.now(),
                targetMessageId: messageId,
                targetScrollTop: result.targetScrollTop,
              };
              activeReturnAnchorRef.current = nextSnapshot;
              setReturnAnchor({
                latestJumpNonce,
                roomId,
                snapshot: nextSnapshot,
              });
            }
          } else {
            pendingHopRef.current = {
              hopId: nextHopId,
              managedByHost,
              startedFromCommitted: true,
              targetScrollTop: result.targetScrollTop,
            };
            const nextSnapshot: ReturnAnchorSnapshot = {
              ...activeReturnAnchor,
              hopId: nextHopId,
              jumpedAtMs: performance.now(),
              targetMessageId: messageId,
              targetScrollTop: result.targetScrollTop,
            };
            activeReturnAnchorRef.current = nextSnapshot;
            setReturnAnchor({
              latestJumpNonce,
              roomId,
              snapshot: nextSnapshot,
            });
          }
        } else if (originSnapshot) {
          leftOriginZoneRef.current = !navInFlight || !hasScrollableGeometry;
          pendingHopRef.current = navInFlight
            ? {
                hopId: nextHopId,
                managedByHost,
                startedFromCommitted: false,
                targetScrollTop: result.targetScrollTop,
              }
            : null;
          const nextSnapshot: ReturnAnchorSnapshot = {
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
          };
          activeReturnAnchorRef.current = nextSnapshot;
          setReturnAnchor({
            latestJumpNonce,
            roomId,
            snapshot: nextSnapshot,
          });
        }
      }
    },
    [
      activeReturnAnchor,
      closePopover,
      handleNavSettled,
      isAutoFollowingBottom,
      isProgrammaticNavActive,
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
    pendingHopRef.current = null;
    activeReturnAnchorRef.current = null;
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
    if (!isElementVisibleInDom(timelineRef.current)) return;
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
      if (!isElementVisibleInDom(timelineRef.current)) return;
      if (
        !claimHistoryRailOverlay(
          ownerId,
          "hover",
          forceClosedFromExternal,
          () => timelineRef.current,
        )
      ) {
        return;
      }
      capturePreviousFocus();
      markRailActivated(ownerToken);
      setHighlightedId(
        (current) =>
          current ?? resolvedActiveInViewId ?? entries.at(-1)?.id ?? null,
      );
      openModeRef.current = { kind: "hover" };
      setOpenMode({ kind: "hover" });
    }, HOVER_OPEN_DELAY_MS);
  }, [
    capturePreviousFocus,
    entries,
    forceClosedFromExternal,
    ownerId,
    ownerToken,
    resolvedActiveInViewId,
  ]);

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
        openModeRef.current = { kind: "closed" };
        releaseHistoryRailOverlay(ownerId);
        setOpenMode({ kind: "closed" });
      }
    }, HOVER_CLOSE_DELAY_MS);
  }, [ownerId]);

  const handlePopoverPointerEnter = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const handleSearchFocus = useCallback(() => {
    clearHoverTimers();
    if (openModeRef.current.kind === "hover") {
      if (
        !claimHistoryRailOverlay(
          ownerId,
          "pinned",
          forceClosedFromExternal,
          () => timelineRef.current,
        )
      ) {
        return;
      }
      openModeRef.current = { kind: "pinned", source: "click" };
      setOpenMode({ kind: "pinned", source: "click" });
    }
  }, [clearHoverTimers, forceClosedFromExternal, ownerId]);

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

  const isOpen = openMode.kind !== "closed" && activeOverlayOwnerId === ownerId;
  const showSheet =
    isOpen &&
    isNarrowViewport &&
    openMode.kind === "pinned" &&
    openMode.source === "sheet";
  const showDesktopPopover = isOpen && !isNarrowViewport;

  return (
    <>
      {showTickStrip ? (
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

      {needsCompactTrigger && (!portalSlots.mobileHeader || ownsHeaderSlot) ? (
        <HistoryRailCompactTrigger
          compactTriggerMode={isNarrowViewport ? "mobile" : "narrow-pane"}
          count={entries.length}
          isOpen={isOpen}
          mobileHeaderSlot={ownsHeaderSlot ? portalSlots.mobileHeader : null}
          onOpen={() => openWithSource(isNarrowViewport ? "sheet" : "click")}
          topFallbackSlot={portalSlots.topFallback}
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
          openedByHover={openMode.kind === "hover"}
          ownerId={ownerId}
          ownerTimeline={timelineElement}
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
