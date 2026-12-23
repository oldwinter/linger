import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { RoomDraftScope } from "../room-drafts";
import {
  type StreamingScrollMode,
  useStreamingScrollMode,
} from "./chat-ux-lingerx/chat-ux-preferences";

// Presentation-only, bounded to recently visited Rooms in this browser tab.
// No message content or durable event cursor lives here.
const readingPositions = new Map<
  string,
  {
    firstMessageId?: string;
    scrollTop: number;
    atBottom: boolean;
  }
>();

export function resetRoomTimelineReadingPositionsForTest() {
  readingPositions.clear();
}

/** Content changes this soon after the reader's own input are theirs to keep. */
const INPUT_SETTLE_MS = 1_000;

/**
 * Brief window after a source-jump scroll during which late layout growth
 * (images, cards, markdown above the target, or panel width changes under
 * `overflow-anchor: none`) keeps the target centered unless the user scrolls.
 */
const JUMP_SETTLE_MS = 800;

/**
 * Sitting still in an open room this long, with nothing new arriving, lets
 * the lane rest. The next message no longer pulls the view. This is longer
 * than the gap that starts a new conversation, and it is not leaving the room.
 */
export const QUIET_ROOM_MS = 15 * 60 * 1000;

/** Top breathing room when anchoring a sent prompt in `stay_at_prompt` mode, clear of the 24px timeline fade mask. */
const PROMPT_ANCHOR_TOP_MARGIN_PX = 24;
/** Minimum displacement for an in-timeline rail jump to register movement and return anchor. */
const MIN_RAIL_JUMP_DISPLACEMENT_PX = 64;
const PROGRAMMATIC_SCROLL_SETTLE_MS = 180;
const PROGRAMMATIC_SCROLL_DEADLINE_MS = 1_200;

export type ReadingFollowIntent = "follow_bottom" | "manual";

export interface ScrollToMessageResult {
  readonly jumped: boolean;
  readonly moved: boolean;
  readonly startScrollTop: number;
  readonly targetScrollTop: number;
}

interface ActiveProgrammaticNav {
  readonly anchorMessageId: string | null;
  readonly anchorOffset: number | null;
  deadlineTimer: number | null;
  readonly followBottomOnComplete: boolean;
  readonly kind: "jump" | "return";
  targetScrollTop: number;
  timer: number | null;
}

interface ScrollAfterSendOptions {
  readonly clientId?: string;
}

interface PendingPromptAnchor {
  aligned: boolean;
  readonly baselineLastMessageId: string | null;
  readonly baselineMessageCount: number;
  readonly baselineOwnElements: WeakSet<Element>;
  readonly targetClientId: string | null;
  targetElement: HTMLElement | null;
  targetMessageId: string | null;
  readonly token: number;
}

/** The first Message row in view, and where it sat when the lane was this wide. */
interface ReadingAnchor {
  element: Element;
  offset: number;
  width: number;
}

interface PendingPrepend {
  firstMessageId?: string;
  scrollHeight: number;
  scrollTop: number;
}

interface RoomTimelineScrollOptions {
  firstMessageId?: string;
  /** A question from yesterday that leads until it is cleared. */
  leadingMessageId?: string | null;
  /** Monotonic nonce bumped on repeated explicit source jumps to the same URL. */
  linkedJumpNonce?: number | null;
  linkedMessageId: string | null;
  linkedMessageReady?: boolean;
  messageCount: number;
  pendingMessageCount: number;
  progressVersion?: string;
  scope?: RoomDraftScope;
  /** Glide smoothly on auto-follow updates (enabled during active Voice Mode). */
  smoothAutoFollow?: boolean;
  /** Overrides the stored streaming scroll preference (defaults to browser preference). */
  streamingScrollMode?: StreamingScrollMode;
}

export function useRoomTimelineScroll({
  firstMessageId,
  leadingMessageId = null,
  linkedJumpNonce = null,
  linkedMessageId,
  linkedMessageReady,
  messageCount,
  pendingMessageCount,
  progressVersion = "",
  scope,
  smoothAutoFollow = false,
  streamingScrollMode: streamingScrollModeOverride,
}: RoomTimelineScrollOptions) {
  const storedStreamingScrollMode = useStreamingScrollMode();
  const streamingScrollMode =
    streamingScrollModeOverride ?? storedStreamingScrollMode;
  const scopeKey = scope
    ? JSON.stringify([
        scope.accountId,
        scope.tenantId,
        scope.roomId,
        scope.threadId,
      ])
    : undefined;
  const [timelineElement, setTimelineElement] = useState<HTMLDivElement | null>(
    null,
  );
  const previousTimelineRef = useRef<HTMLDivElement | null>(null);
  const [initialScrollReady, setInitialScrollReady] = useState(false);
  const initialScrollReadyRef = useRef(false);
  const unreadDividerRef = useRef<HTMLDivElement | null>(null);
  const [unreadDividerVisible, setUnreadDividerVisible] = useState(true);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const shouldAutoFollowRef = useRef(true);
  const hasConversation = messageCount > 0 || pendingMessageCount > 0;
  const hasConversationRef = useRef(hasConversation);
  const smoothAutoFollowRef = useRef(smoothAutoFollow);
  const streamingScrollModeRef = useRef(streamingScrollMode);
  const promptAnchorTokenRef = useRef(0);
  const pendingPromptAnchorRef = useRef<PendingPromptAnchor | null>(null);
  const explicitBottomFollowRef = useRef(false);
  const previousProgressVersionRef = useRef(progressVersion);
  const glidingRef = useRef(false);
  const lastGlideTargetRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const pendingPrependRef = useRef<PendingPrepend | null>(null);
  const readingAnchorRef = useRef<ReadingAnchor | null>(null);
  // The scroll event of a resize correction arrives a frame late, after the
  // lane may have reflowed again; it must not count as the reader's choice.
  const correctedScrollTopRef = useRef<number | null>(null);
  // Programmatic anchor jumps also emit an async browser scroll event; mark
  // their expected scrollTop so they never trip top pagination or clear focus.
  const programmaticScrollTopRef = useRef<number | null>(null);
  const programmaticNavRef = useRef<ActiveProgrammaticNav | null>(null);

  const clearProgrammaticNav = useCallback(() => {
    const nav = programmaticNavRef.current;
    if (!nav) return;
    if (nav.timer !== null) window.clearTimeout(nav.timer);
    if (nav.deadlineTimer !== null) window.clearTimeout(nav.deadlineTimer);
    programmaticNavRef.current = null;
  }, []);

  const resetScrollFlags = useCallback(
    (followBottom: boolean) => {
      clearProgrammaticNav();
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      explicitBottomFollowRef.current = followBottom;
      programmaticScrollTopRef.current = null;
      shouldAutoFollowRef.current = followBottom;
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
    },
    [clearProgrammaticNav],
  );

  const completeProgrammaticNav = useCallback(
    (timeline: HTMLDivElement) => {
      const nav = programmaticNavRef.current;
      if (!nav) return;
      clearProgrammaticNav();

      const maxScrollTop = Math.max(
        0,
        timeline.scrollHeight - timeline.clientHeight,
      );
      const followBottom = nav.kind === "return" && nav.followBottomOnComplete;
      const desiredTop =
        nav.kind === "return"
          ? followBottom
            ? maxScrollTop
            : resolveReturnScrollTop(timeline, {
                anchorMessageId: nav.anchorMessageId,
                anchorOffset: nav.anchorOffset,
                followIntent: "manual",
                originScrollTop: nav.targetScrollTop,
              })
          : timeline.scrollTop;
      if (Math.abs(desiredTop - timeline.scrollTop) > 2) {
        timeline.scrollTop = desiredTop;
        correctedScrollTopRef.current = timeline.scrollTop;
      }
      lastScrollTopRef.current = timeline.scrollTop;
      programmaticScrollTopRef.current = timeline.scrollTop;
      explicitBottomFollowRef.current = followBottom;
      shouldAutoFollowRef.current = followBottom;
      pendingPromptAnchorRef.current = null;
      readingAnchorRef.current = followBottom ? null : readingAnchor(timeline);
      setAwayFromLatest(!followBottom && !isNearTimelineBottom(timeline));
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
    },
    [clearProgrammaticNav],
  );

  const scheduleProgrammaticNavSettle = useCallback(
    (timeline: HTMLDivElement, nav: ActiveProgrammaticNav) => {
      if (nav.timer !== null) window.clearTimeout(nav.timer);
      nav.timer = window.setTimeout(() => {
        if (programmaticNavRef.current === nav) {
          completeProgrammaticNav(timeline);
        }
      }, PROGRAMMATIC_SCROLL_SETTLE_MS);
    },
    [completeProgrammaticNav],
  );

  const startSmoothNav = useCallback(
    (
      timeline: HTMLDivElement,
      spec: Omit<ActiveProgrammaticNav, "deadlineTimer" | "timer">,
    ) => {
      const nav: ActiveProgrammaticNav = {
        ...spec,
        deadlineTimer: null,
        timer: null,
      };
      programmaticNavRef.current = nav;
      scheduleProgrammaticNavSettle(timeline, nav);
      nav.deadlineTimer = window.setTimeout(() => {
        if (programmaticNavRef.current === nav) {
          completeProgrammaticNav(timeline);
        }
      }, PROGRAMMATIC_SCROLL_DEADLINE_MS);
      timeline.scrollTo({ behavior: "smooth", top: nav.targetScrollTop });
    },
    [completeProgrammaticNav, scheduleProgrammaticNavSettle],
  );
  const pinnedJumpTargetRef = useRef<{
    element: HTMLElement;
    untilMs: number;
  } | null>(null);
  const linkedPositionRef = useRef<{
    key: string;
    positioned: boolean;
  } | null>(null);
  const anchoredRef = useRef(false);

  useLayoutEffect(() => {
    hasConversationRef.current = hasConversation;
  }, [hasConversation]);

  useLayoutEffect(() => {
    smoothAutoFollowRef.current = smoothAutoFollow;
    if (!smoothAutoFollow) {
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
    }
  }, [smoothAutoFollow]);

  useLayoutEffect(() => {
    const previousMode = streamingScrollModeRef.current;
    streamingScrollModeRef.current = streamingScrollMode;
    if (
      previousMode === "stay_at_prompt" &&
      streamingScrollMode === "follow_bottom"
    ) {
      const wasPromptAnchored = pendingPromptAnchorRef.current !== null;
      pendingPromptAnchorRef.current = null;
      explicitBottomFollowRef.current = true;
      const shouldResumeFollow =
        wasPromptAnchored ||
        (!anchoredRef.current &&
          !pinnedJumpTargetRef.current &&
          (pendingMessageCount > 0 ||
            progressVersion !== "" ||
            (timelineElement !== null &&
              isNearTimelineBottom(timelineElement))));
      if (shouldResumeFollow) {
        shouldAutoFollowRef.current = true;
      }
    } else if (
      previousMode === "follow_bottom" &&
      streamingScrollMode === "stay_at_prompt" &&
      !smoothAutoFollowRef.current
    ) {
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      shouldAutoFollowRef.current = false;
      explicitBottomFollowRef.current = false;
    }
  }, [
    pendingMessageCount,
    progressVersion,
    streamingScrollMode,
    timelineElement,
  ]);

  useLayoutEffect(() => {
    const timeline = timelineElement;

    if (!timeline) {
      return;
    }
    if (previousTimelineRef.current !== timeline) {
      previousTimelineRef.current = timeline;
      initialScrollReadyRef.current = false;
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      shouldAutoFollowRef.current = true;
      pendingPrependRef.current = null;
      programmaticScrollTopRef.current = null;
      clearProgrammaticNav();
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      explicitBottomFollowRef.current = false;
      readingAnchorRef.current = null;
      linkedPositionRef.current = null;
      anchoredRef.current = false;
      const position = scopeKey ? readingPositions.get(scopeKey) : undefined;
      if (
        !linkedMessageId &&
        !leadingMessageId &&
        position &&
        !position.atBottom &&
        position.firstMessageId === firstMessageId
      ) {
        timeline.scrollTop = position.scrollTop;
        shouldAutoFollowRef.current = false;
      }
      lastScrollTopRef.current = timeline.scrollTop;
    }
    const anchorId = linkedMessageId || leadingMessageId || null;
    const linkKey = JSON.stringify([
      scopeKey,
      linkedMessageId,
      leadingMessageId,
      linkedJumpNonce,
    ]);
    if (linkedPositionRef.current?.key !== linkKey) {
      linkedPositionRef.current = { key: linkKey, positioned: false };
    }

    const pendingAnchor = Boolean(
      anchorId && !linkedPositionRef.current.positioned,
    );
    const pendingPrepend = pendingPrependRef.current;
    if (
      !pendingAnchor &&
      pendingPrepend &&
      pendingPrepend.firstMessageId !== firstMessageId
    ) {
      glidingRef.current = false;
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      timeline.scrollTop =
        pendingPrepend.scrollTop +
        (timeline.scrollHeight - pendingPrepend.scrollHeight);
      lastScrollTopRef.current = timeline.scrollTop;
      pendingPrependRef.current = null;
      shouldAutoFollowRef.current = isNearTimelineBottom(timeline);
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      return;
    }
    if (pendingAnchor && anchorId) {
      const beforeScrollTop = timeline.scrollTop;
      glidingRef.current = false;
      pendingPrependRef.current = null;
      pendingPromptAnchorRef.current = null;
      explicitBottomFollowRef.current = false;
      readingAnchorRef.current = null;
      const target = findTimelineMessageElement(timeline, anchorId);
      if (target) {
        target.scrollIntoView({ block: "center", inline: "nearest" });
        linkedPositionRef.current.positioned = true;
        pinnedJumpTargetRef.current = {
          element: target,
          untilMs: performance.now() + JUMP_SETTLE_MS,
        };
      } else {
        timeline.scrollTop = 0;
        pinnedJumpTargetRef.current = null;
      }
      anchoredRef.current = true;
      lastScrollTopRef.current = timeline.scrollTop;
      programmaticScrollTopRef.current =
        timeline.scrollTop !== beforeScrollTop ? timeline.scrollTop : null;
      shouldAutoFollowRef.current = false;
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      return;
    }
    if (!anchorId && anchoredRef.current) {
      anchoredRef.current = false;
      pinnedJumpTargetRef.current = null;
      shouldAutoFollowRef.current = true;
    }

    if (!hasConversation) {
      // Empty rooms (including specialist Direct Room task overviews) start at
      // the top so the avatar, heading, and active tasks are never clipped
      // above the fold; auto-follow still engages once the first message lands.
      glidingRef.current = false;
      timeline.scrollTop = 0;
      lastScrollTopRef.current = 0;
      shouldAutoFollowRef.current = true;
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
      setAwayFromLatest(false);
      setUnreadDividerVisible(true);
      return;
    }

    const progressChanged =
      previousProgressVersionRef.current !== progressVersion;
    previousProgressVersionRef.current = progressVersion;

    const activeNav = programmaticNavRef.current;
    if (!pendingPrepend && activeNav !== null) {
      chaseProgrammaticBottom(timeline, activeNav);
      setAwayFromLatest(
        !(activeNav.kind === "return" && activeNav.followBottomOnComplete) &&
          !isNearTimelineBottom(timeline),
      );
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      return;
    }

    const pendingPromptAnchor = pendingPromptAnchorRef.current;
    if (
      !pendingPrepend &&
      streamingScrollMode === "stay_at_prompt" &&
      !smoothAutoFollow &&
      pendingPromptAnchor !== null
    ) {
      const promptEl = resolvePendingPromptElement(
        timeline,
        pendingPromptAnchor,
      );
      if (promptEl && !pendingPromptAnchor.aligned) {
        const alignment = computePromptAnchorScrollTop(timeline, promptEl);
        if (
          alignment !== null &&
          Math.abs(alignment.clampedTarget - timeline.scrollTop) > 0.5
        ) {
          timeline.scrollTop = alignment.clampedTarget;
          lastScrollTopRef.current = timeline.scrollTop;
          programmaticScrollTopRef.current = timeline.scrollTop;
          correctedScrollTopRef.current = timeline.scrollTop;
        }
        if (alignment !== null && alignment.reachedTop) {
          pendingPromptAnchor.aligned = true;
        }
      }
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      shouldAutoFollowRef.current = false;
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      return;
    }

    if (
      !pendingPrepend &&
      streamingScrollMode === "stay_at_prompt" &&
      !smoothAutoFollow &&
      progressChanged &&
      progressVersion !== "" &&
      initialScrollReadyRef.current &&
      !explicitBottomFollowRef.current
    ) {
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      shouldAutoFollowRef.current = false;
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      return;
    }

    if (!pendingPrepend && shouldAutoFollowRef.current) {
      const target = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      if (
        smoothAutoFollow &&
        initialScrollReadyRef.current &&
        canSmoothGlide(timeline)
      ) {
        if (target - timeline.scrollTop >= 1) {
          if (!glidingRef.current || lastGlideTargetRef.current !== target) {
            glidingRef.current = true;
            lastGlideTargetRef.current = target;
            timeline.scrollTo({ top: target, behavior: "smooth" });
          }
        } else {
          // Already at or past bottom (for example after a minor height shrink
          // during live handoff): stay settled without snapping scrollTop and
          // fighting any browser scroll momentum.
          glidingRef.current = false;
          lastGlideTargetRef.current = null;
          lastScrollTopRef.current = Math.min(timeline.scrollTop, target);
        }
      } else {
        glidingRef.current = false;
        lastGlideTargetRef.current = null;
        timeline.scrollTop = timeline.scrollHeight;
        lastScrollTopRef.current = Math.min(
          timeline.scrollTop,
          Math.max(0, timeline.scrollHeight - timeline.clientHeight),
        );
      }
    }

    if (
      !glidingRef.current &&
      !(
        streamingScrollMode === "stay_at_prompt" &&
        !smoothAutoFollow &&
        !explicitBottomFollowRef.current
      )
    ) {
      shouldAutoFollowRef.current = isNearTimelineBottom(timeline);
    }
    initialScrollReadyRef.current = true;
    setInitialScrollReady(true);
    setAwayFromLatest(!isNearTimelineBottom(timeline));
    setUnreadDividerVisible(
      unreadDividerIsInView(timeline, unreadDividerRef.current),
    );
  }, [
    clearProgrammaticNav,
    timelineElement,
    firstMessageId,
    hasConversation,
    leadingMessageId,
    linkedJumpNonce,
    linkedMessageId,
    linkedMessageReady,
    messageCount,
    pendingMessageCount,
    progressVersion,
    scopeKey,
    smoothAutoFollow,
    streamingScrollMode,
  ]);

  useLayoutEffect(() => {
    const timeline = timelineElement;
    if (!timeline || typeof ResizeObserver === "undefined") {
      return;
    }
    // The panel sidebar animates the chat lane narrower, and content that
    // finishes rendering after the Room opens (images, code, embedded HTML)
    // grows the timeline. Either reflow would otherwise lift a reader who sat
    // at the newest Message off the bottom for a frame before the next render
    // caught up; ResizeObserver re-pins before that frame is painted. Content
    // the reader just changed themselves (Show more, a toggle) stays where
    // they put it, so the control they pressed does not slide away.
    let lastInputAt = -Infinity;
    const noteInput = () => {
      lastInputAt = performance.now();
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
    };
    const clearJumpPin = () => {
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
    };
    const correct = (scrollTop: number) => {
      const before = timeline.scrollTop;
      timeline.scrollTop = scrollTop;
      lastScrollTopRef.current = timeline.scrollTop;
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      if (timeline.scrollTop !== before) {
        correctedScrollTopRef.current = timeline.scrollTop;
      }
    };
    const observer = new ResizeObserver((entries) => {
      if (!hasConversationRef.current) {
        setAwayFromLatest(false);
        return;
      }
      const activeNav = programmaticNavRef.current;
      if (activeNav !== null) {
        chaseProgrammaticBottom(timeline, activeNav);
        setUnreadDividerVisible(
          unreadDividerIsInView(timeline, unreadDividerRef.current),
        );
        return;
      }
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      const activePromptAnchor = pendingPromptAnchorRef.current;
      if (
        activePromptAnchor !== null &&
        streamingScrollModeRef.current === "stay_at_prompt" &&
        !smoothAutoFollowRef.current
      ) {
        if (!activePromptAnchor.aligned) {
          const promptEl = resolvePendingPromptElement(
            timeline,
            activePromptAnchor,
          );
          if (promptEl) {
            const alignment = computePromptAnchorScrollTop(timeline, promptEl);
            if (
              alignment !== null &&
              Math.abs(alignment.clampedTarget - timeline.scrollTop) > 0.5
            ) {
              correct(alignment.clampedTarget);
              programmaticScrollTopRef.current = timeline.scrollTop;
            }
            if (alignment !== null && alignment.reachedTop) {
              activePromptAnchor.aligned = true;
            }
          }
        }
        setUnreadDividerVisible(
          unreadDividerIsInView(timeline, unreadDividerRef.current),
        );
        return;
      }
      if (!shouldAutoFollowRef.current) {
        // Immediately after a source jump, keep the target centered while
        // late-sizing content (images, cards, or panel width transitions)
        // settles under overflow-anchor: none, until the user interacts.
        const pinned = pinnedJumpTargetRef.current;
        if (pinned) {
          if (
            pinned.element.isConnected &&
            performance.now() < pinned.untilMs
          ) {
            const targetRect = pinned.element.getBoundingClientRect();
            const timelineRect = timeline.getBoundingClientRect();
            if (timelineRect.height > 0 && targetRect.height > 0) {
              const desired = Math.max(
                0,
                timeline.scrollTop +
                  targetRect.top -
                  timelineRect.top -
                  (timelineRect.height - targetRect.height) / 2,
              );
              if (Math.abs(desired - timeline.scrollTop) > 1) {
                correct(desired);
              }
            }
            setUnreadDividerVisible(
              unreadDividerIsInView(timeline, unreadDividerRef.current),
            );
            return;
          }
          pinnedJumpTargetRef.current = null;
        }
        // A reader above the newest Message keeps the Message they were
        // reading in place while the lane narrows or widens and its text
        // rewraps; the timeline disables browser scroll anchoring.
        const anchor = readingAnchorRef.current;
        if (
          !anchor ||
          anchor.width === timeline.clientWidth ||
          !anchor.element.isConnected
        ) {
          return;
        }
        anchor.width = timeline.clientWidth;
        correct(
          timeline.scrollTop +
            anchor.element.getBoundingClientRect().top -
            timeline.getBoundingClientRect().top -
            anchor.offset,
        );
        setUnreadDividerVisible(
          unreadDividerIsInView(timeline, unreadDividerRef.current),
        );
        return;
      }
      const contentOnly = entries.every((entry) => entry.target !== timeline);
      if (contentOnly && performance.now() - lastInputAt < INPUT_SETTLE_MS) {
        return;
      }
      if (
        contentOnly &&
        smoothAutoFollowRef.current &&
        initialScrollReadyRef.current &&
        canSmoothGlide(timeline)
      ) {
        const target = Math.max(
          0,
          timeline.scrollHeight - timeline.clientHeight,
        );
        if (target - timeline.scrollTop >= 1) {
          if (!glidingRef.current || lastGlideTargetRef.current !== target) {
            glidingRef.current = true;
            lastGlideTargetRef.current = target;
            timeline.scrollTo({ top: target, behavior: "smooth" });
          }
        } else {
          glidingRef.current = false;
          lastGlideTargetRef.current = null;
          lastScrollTopRef.current = Math.min(timeline.scrollTop, target);
        }
        return;
      }
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      correct(timeline.scrollHeight);
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
    });

    observer.observe(timeline);
    // The timeline's content lane mounts with it and stays for its lifetime.
    for (const child of timeline.children) observer.observe(child);
    timeline.addEventListener("pointerdown", noteInput, true);
    timeline.addEventListener("keydown", noteInput, true);
    timeline.addEventListener("wheel", clearJumpPin, {
      capture: true,
      passive: true,
    });
    timeline.addEventListener("touchstart", clearJumpPin, {
      capture: true,
      passive: true,
    });
    return () => {
      observer.disconnect();
      timeline.removeEventListener("pointerdown", noteInput, true);
      timeline.removeEventListener("keydown", noteInput, true);
      timeline.removeEventListener("wheel", clearJumpPin, true);
      timeline.removeEventListener("touchstart", clearJumpPin, true);
    };
  }, [timelineElement]);

  useEffect(() => {
    const timeline = timelineElement;
    if (!timeline) return;
    const interrupt = () => {
      clearProgrammaticNav();
    };
    const onKeyInterrupt = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === " "
      ) {
        clearProgrammaticNav();
      }
    };
    const onScrollEnd = () => {
      if (programmaticNavRef.current) {
        completeProgrammaticNav(timeline);
      }
    };
    timeline.addEventListener("wheel", interrupt, {
      capture: true,
      passive: true,
    });
    timeline.addEventListener("touchstart", interrupt, {
      capture: true,
      passive: true,
    });
    timeline.addEventListener("pointerdown", interrupt, true);
    timeline.addEventListener("keydown", onKeyInterrupt, true);
    timeline.addEventListener("scrollend", onScrollEnd);
    return () => {
      clearProgrammaticNav();
      timeline.removeEventListener("wheel", interrupt, true);
      timeline.removeEventListener("touchstart", interrupt, true);
      timeline.removeEventListener("pointerdown", interrupt, true);
      timeline.removeEventListener("keydown", onKeyInterrupt, true);
      timeline.removeEventListener("scrollend", onScrollEnd);
    };
  }, [clearProgrammaticNav, completeProgrammaticNav, timelineElement]);

  useEffect(() => {
    if (!timelineElement) return;
    let timer = window.setTimeout(() => {
      shouldAutoFollowRef.current = false;
    }, QUIET_ROOM_MS);
    const wake = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        shouldAutoFollowRef.current = false;
      }, QUIET_ROOM_MS);
    };
    document.addEventListener("pointerdown", wake, true);
    document.addEventListener("keydown", wake, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", wake, true);
      document.removeEventListener("keydown", wake, true);
    };
  }, [messageCount, pendingMessageCount, timelineElement]);

  const prepareForOlderMessages = useCallback(() => {
    const timeline = timelineElement;

    if (!timeline) {
      return;
    }
    pendingPrependRef.current = {
      firstMessageId,
      scrollHeight: timeline.scrollHeight,
      scrollTop: timeline.scrollTop,
    };
  }, [firstMessageId, timelineElement]);

  const cancelOlderMessagesIfUnchanged = useCallback(
    (nextFirstMessageId?: string) => {
      if (nextFirstMessageId === pendingPrependRef.current?.firstMessageId) {
        pendingPrependRef.current = null;
      }
    },
    [],
  );

  const recordTimelineScroll = useCallback(
    (timeline: HTMLDivElement): boolean => {
      const activeNav = programmaticNavRef.current;
      if (activeNav !== null) {
        lastScrollTopRef.current = timeline.scrollTop;
        const nearBottom = isNearTimelineBottom(timeline);
        setAwayFromLatest(
          !(activeNav.kind === "return" && activeNav.followBottomOnComplete) &&
            !nearBottom,
        );
        setUnreadDividerVisible(
          unreadDividerIsInView(timeline, unreadDividerRef.current),
        );
        chaseProgrammaticBottom(timeline, activeNav);
        if (Math.abs(timeline.scrollTop - activeNav.targetScrollTop) <= 2) {
          completeProgrammaticNav(timeline);
        } else {
          scheduleProgrammaticNavSettle(timeline, activeNav);
        }
        return false;
      }

      const corrected = correctedScrollTopRef.current === timeline.scrollTop;
      correctedScrollTopRef.current = null;
      const programmaticTarget = programmaticScrollTopRef.current;
      const programmatic =
        programmaticTarget !== null &&
        Math.abs(timeline.scrollTop - programmaticTarget) <= 2;
      programmaticScrollTopRef.current = null;
      const nearBottom = isNearTimelineBottom(timeline);
      const movingUp = timeline.scrollTop < lastScrollTopRef.current;
      lastScrollTopRef.current = timeline.scrollTop;
      if (nearBottom) {
        glidingRef.current = false;
        lastGlideTargetRef.current = null;
      } else if (glidingRef.current && movingUp) {
        glidingRef.current = false;
        lastGlideTargetRef.current = null;
      }
      setAwayFromLatest(!nearBottom && !glidingRef.current);
      if (!corrected && !programmatic) {
        pinnedJumpTargetRef.current = null;
        pendingPromptAnchorRef.current = null;
        explicitBottomFollowRef.current = nearBottom;
      }
      if (!corrected && !programmatic && !glidingRef.current) {
        shouldAutoFollowRef.current = nearBottom;
        readingAnchorRef.current = shouldAutoFollowRef.current
          ? null
          : readingAnchor(timeline);
      }
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      if (scopeKey) {
        readingPositions.delete(scopeKey);
        readingPositions.set(scopeKey, {
          firstMessageId,
          scrollTop: timeline.scrollTop,
          atBottom: shouldAutoFollowRef.current,
        });
        if (readingPositions.size > 50) {
          readingPositions.delete(readingPositions.keys().next().value!);
        }
      }
      return !corrected && !programmatic;
    },
    [
      completeProgrammaticNav,
      firstMessageId,
      scheduleProgrammaticNavSettle,
      scopeKey,
    ],
  );

  const pinToLatest = useCallback(() => {
    clearProgrammaticNav();
    pinnedJumpTargetRef.current = null;
    pendingPromptAnchorRef.current = null;
    explicitBottomFollowRef.current = true;
    programmaticScrollTopRef.current = null;
    shouldAutoFollowRef.current = true;
  }, [clearProgrammaticNav]);

  /**
   * Positions the timeline after the user sends a message:
   * - In `follow_bottom` mode, jumps immediately to the bottom and keeps following.
   * - In `stay_at_prompt` mode, binds the anchor strictly to this send's
   *   `clientId` (and later committed `messageId` via `bindSentPromptMessageId`),
   *   falling back to newly-mounted own elements excluding pre-existing rows so
   *   historical failed pending rows can never hijack the prompt anchor.
   */
  const scrollAfterSend = useCallback(
    (options?: ScrollAfterSendOptions): number => {
      const token = promptAnchorTokenRef.current + 1;
      promptAnchorTokenRef.current = token;
      const timeline = timelineElement;
      clearProgrammaticNav();
      pinnedJumpTargetRef.current = null;
      programmaticScrollTopRef.current = null;
      glidingRef.current = false;
      lastGlideTargetRef.current = null;

      if (
        streamingScrollModeRef.current === "stay_at_prompt" &&
        !smoothAutoFollowRef.current
      ) {
        explicitBottomFollowRef.current = false;
        shouldAutoFollowRef.current = false;
        const baselineOwnElements = new WeakSet<Element>();
        let baselineLastMessageId: string | null = null;
        let baselineMessageCount = 0;
        if (timeline) {
          const ownRows = timeline.querySelectorAll(
            '[data-current-actor="true"]',
          );
          for (const row of ownRows) {
            baselineOwnElements.add(row);
          }
          const allRows = timeline.querySelectorAll("[data-message-id]");
          const lastMsg = allRows.item(allRows.length - 1);
          baselineLastMessageId =
            lastMsg?.getAttribute("data-message-id") ?? null;
          baselineMessageCount = allRows.length;
        }
        if (timeline || options?.clientId) {
          pendingPromptAnchorRef.current = {
            aligned: false,
            baselineLastMessageId,
            baselineMessageCount,
            baselineOwnElements,
            targetClientId: options?.clientId ?? null,
            targetElement: null,
            targetMessageId: null,
            token,
          };
        }
        return token;
      }

      pendingPromptAnchorRef.current = null;
      explicitBottomFollowRef.current = true;
      shouldAutoFollowRef.current = true;
      if (timeline) {
        timeline.scrollTop = timeline.scrollHeight;
        lastScrollTopRef.current = timeline.scrollTop;
        setAwayFromLatest(false);
      }
      return token;
    },
    [clearProgrammaticNav, timelineElement],
  );

  /**
   * Transitions an active `stay_at_prompt` anchor from its optimistic pending
   * `clientId` row to its authoritative committed server `messageId` row.
   */
  const bindSentPromptMessageId = useCallback(
    (token: number, messageId: string) => {
      const anchor = pendingPromptAnchorRef.current;
      if (!anchor || anchor.token !== token) return;
      anchor.targetMessageId = messageId;
      anchor.targetElement = null;
      anchor.aligned = false;
      const timeline = timelineElement;
      if (
        !timeline ||
        streamingScrollModeRef.current !== "stay_at_prompt" ||
        smoothAutoFollowRef.current
      ) {
        return;
      }
      const committedEl = findTimelineMessageElement(timeline, messageId);
      if (!committedEl) return;
      anchor.targetElement = committedEl;
      const alignment = computePromptAnchorScrollTop(timeline, committedEl);
      if (
        alignment !== null &&
        Math.abs(alignment.clampedTarget - timeline.scrollTop) > 0.5
      ) {
        timeline.scrollTop = alignment.clampedTarget;
        lastScrollTopRef.current = timeline.scrollTop;
        programmaticScrollTopRef.current = timeline.scrollTop;
        correctedScrollTopRef.current = timeline.scrollTop;
      }
      if (alignment !== null && alignment.reachedTop) {
        anchor.aligned = true;
      }
    },
    [timelineElement],
  );

  /** Returns to the "New messages" divider when it has scrolled out of view. */
  const jumpToUnreadDivider = useCallback(() => {
    const divider = unreadDividerRef.current;
    if (!divider || !timelineElement || isNearTimelineBottom(timelineElement)) {
      return;
    }
    // Going back to the divider is the reader's own move, so Messages that
    // arrive afterwards must not pull the lane to the bottom again.
    pinnedJumpTargetRef.current = null;
    pendingPromptAnchorRef.current = null;
    explicitBottomFollowRef.current = false;
    programmaticScrollTopRef.current = null;
    shouldAutoFollowRef.current = false;
    glidingRef.current = false;
    lastGlideTargetRef.current = null;
    divider.scrollIntoView({ block: "center", inline: "nearest" });
  }, [timelineElement]);

  const isAutoFollowingBottom = useCallback(
    () =>
      timelineElement !== null &&
      shouldAutoFollowRef.current &&
      streamingScrollModeRef.current === "follow_bottom" &&
      isNearTimelineBottom(timelineElement),
    [timelineElement],
  );

  const isProgrammaticNavActive = useCallback(
    () => programmaticNavRef.current !== null,
    [],
  );

  /** Smoothly scrolls an in-timeline Message into upper-center view while
   * disengaging bottom follow, stay-at-prompt anchoring, and top pagination. */
  const scrollToMessageId = useCallback(
    (
      messageId: string,
      options?: { readonly behavior?: ScrollBehavior },
    ): ScrollToMessageResult => {
      const timeline = timelineElement;
      if (!timeline) {
        return {
          jumped: false,
          moved: false,
          startScrollTop: 0,
          targetScrollTop: 0,
        };
      }
      const startScrollTop = timeline.scrollTop;
      const target = findTimelineMessageElement(timeline, messageId);
      if (!target) {
        return {
          jumped: false,
          moved: false,
          startScrollTop,
          targetScrollTop: startScrollTop,
        };
      }

      const wantsSmooth =
        (options?.behavior ?? "smooth") === "smooth" &&
        canSmoothGlide(timeline);
      const timelineRect = timeline.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const maxScrollTop = Math.max(
        0,
        timeline.scrollHeight - timeline.clientHeight,
      );

      if (timelineRect.height > 0 && targetRect.height > 0) {
        const targetTopInScroll =
          startScrollTop + (targetRect.top - timelineRect.top);
        const topLead = Math.max(
          PROMPT_ANCHOR_TOP_MARGIN_PX + 8,
          Math.round(timelineRect.height * 0.24),
        );
        const desiredTop = Math.max(
          0,
          Math.min(maxScrollTop, targetTopInScroll - topLead),
        );
        if (
          Math.abs(desiredTop - startScrollTop) < MIN_RAIL_JUMP_DISPLACEMENT_PX
        ) {
          return {
            jumped: false,
            moved: false,
            startScrollTop,
            targetScrollTop: desiredTop,
          };
        }

        resetScrollFlags(false);

        if (wantsSmooth) {
          startSmoothNav(timeline, {
            anchorMessageId: null,
            anchorOffset: null,
            followBottomOnComplete: false,
            kind: "jump",
            targetScrollTop: desiredTop,
          });
        } else {
          timeline.scrollTop = desiredTop;
          lastScrollTopRef.current = timeline.scrollTop;
          programmaticScrollTopRef.current = timeline.scrollTop;
          readingAnchorRef.current = readingAnchor(timeline);
        }
        setAwayFromLatest(maxScrollTop - desiredTop > 80);
        return {
          jumped: true,
          moved: true,
          startScrollTop,
          targetScrollTop: desiredTop,
        };
      }

      resetScrollFlags(false);

      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({
          behavior: wantsSmooth ? "smooth" : "auto",
          block: "center",
          inline: "nearest",
        });
      }
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      return {
        jumped: true,
        moved: true,
        startScrollTop,
        targetScrollTop: timeline.scrollTop,
      };
    },
    [resetScrollFlags, startSmoothNav, timelineElement],
  );

  /** Smoothly returns to a saved reading offset (or live bottom in follow_bottom mode). */
  const scrollToPosition = useCallback(
    (options: {
      readonly anchorMessageId?: string | null;
      readonly anchorOffset?: number | null;
      readonly behavior?: ScrollBehavior;
      readonly followIntent?: ReadingFollowIntent;
      readonly originScrollTop: number;
      readonly wasAtBottom?: boolean;
    }): void => {
      const timeline = timelineElement;
      if (!timeline) return;

      resetScrollFlags(false);

      const followBottom =
        options.followIntent === "follow_bottom" &&
        streamingScrollModeRef.current === "follow_bottom";
      const desiredTop = resolveReturnScrollTop(timeline, {
        ...options,
        followIntent: followBottom ? "follow_bottom" : "manual",
      });
      const maxScrollTop = Math.max(
        0,
        timeline.scrollHeight - timeline.clientHeight,
      );
      const wantsSmooth =
        (options.behavior ?? "smooth") === "smooth" &&
        canSmoothGlide(timeline) &&
        Math.abs(desiredTop - timeline.scrollTop) > 2;

      if (wantsSmooth) {
        startSmoothNav(timeline, {
          anchorMessageId: options.anchorMessageId ?? null,
          anchorOffset: options.anchorOffset ?? null,
          followBottomOnComplete: followBottom,
          kind: "return",
          targetScrollTop: desiredTop,
        });
      } else {
        timeline.scrollTop = desiredTop;
        lastScrollTopRef.current = timeline.scrollTop;
        programmaticScrollTopRef.current = timeline.scrollTop;
        explicitBottomFollowRef.current = followBottom;
        shouldAutoFollowRef.current = followBottom;
        readingAnchorRef.current = followBottom
          ? null
          : readingAnchor(timeline);
      }
      setAwayFromLatest(!followBottom && maxScrollTop - desiredTop > 80);
    },
    [resetScrollFlags, startSmoothNav, timelineElement],
  );

  const scrollToLatest = useCallback(() => {
    const timeline = timelineElement;
    if (!timeline) {
      return;
    }
    // An instant jump: a smooth scroll's intermediate scroll events would
    // switch following off and aim at a bottom that streaming has moved.
    resetScrollFlags(true);
    timeline.scrollTop = timeline.scrollHeight;
    lastScrollTopRef.current = timeline.scrollTop;
    setAwayFromLatest(false);
  }, [resetScrollFlags, timelineElement]);

  /** Whether the reader follows the newest Message rather than history. */
  function isFollowingLatest() {
    return (
      timelineElement !== null &&
      pendingPrependRef.current === null &&
      shouldAutoFollowRef.current
    );
  }

  return {
    awayFromLatest,
    bindSentPromptMessageId,
    cancelOlderMessagesIfUnchanged,
    initialScrollReady,
    isAutoFollowingBottom,
    isFollowingLatest,
    isProgrammaticNavActive,
    jumpToUnreadDivider,
    pinToLatest,
    prepareForOlderMessages,
    recordTimelineScroll,
    scrollAfterSend,
    scrollToLatest,
    scrollToMessageId,
    scrollToPosition,
    timelineElement,
    timelineRef: setTimelineElement,
    unreadDividerRef,
    unreadDividerVisible,
  };
}

function findPendingClientElement(
  timeline: HTMLElement,
  clientId: string,
): HTMLElement | null {
  const wrapper = timeline.querySelector(
    `[data-pending-client-id="${CSS.escape(clientId)}"]`,
  );
  if (!(wrapper instanceof HTMLElement)) return null;
  // The wrapper uses `display: contents`; return its rendered PendingMessageRow
  // child so `getBoundingClientRect()` returns real row geometry.
  if (wrapper.firstElementChild instanceof HTMLElement) {
    return wrapper.firstElementChild;
  }
  return wrapper;
}

function resolvePendingPromptElement(
  timeline: HTMLElement,
  anchor: PendingPromptAnchor,
): HTMLElement | null {
  if (anchor.targetMessageId) {
    if (
      anchor.targetElement &&
      anchor.targetElement.isConnected &&
      anchor.targetElement.getAttribute("data-message-id") ===
        anchor.targetMessageId
    ) {
      return anchor.targetElement;
    }
    const byId = findTimelineMessageElement(timeline, anchor.targetMessageId);
    if (byId) {
      anchor.targetElement = byId;
      return byId;
    }
    // Strict binding: once committed to a specific messageId, wait for that
    // row rather than falling back to unrelated pending/failed rows.
    return null;
  }

  if (anchor.targetClientId) {
    if (anchor.targetElement && anchor.targetElement.isConnected) {
      return anchor.targetElement;
    }
    const byClient = findPendingClientElement(timeline, anchor.targetClientId);
    if (byClient) {
      anchor.targetElement = byClient;
      return byClient;
    }
    // Strict binding: never let an older failed pending row hijack a send with
    // an explicit clientId.
    return null;
  }

  if (anchor.targetElement && anchor.targetElement.isConnected) {
    return anchor.targetElement;
  }
  const ownRows = timeline.querySelectorAll('[data-current-actor="true"]');
  for (let index = ownRows.length - 1; index >= 0; index -= 1) {
    const candidate = ownRows.item(index);
    if (
      candidate instanceof HTMLElement &&
      !anchor.baselineOwnElements.has(candidate)
    ) {
      anchor.targetElement = candidate;
      anchor.targetMessageId = candidate.getAttribute("data-message-id");
      return candidate;
    }
  }
  if (ownRows.length === 0) {
    const rows = timeline.querySelectorAll("[data-message-id]");
    const lastRow = rows.item(rows.length - 1);
    if (lastRow instanceof HTMLElement) {
      const lastId = lastRow.getAttribute("data-message-id");
      const isNewRow =
        rows.length > anchor.baselineMessageCount ||
        (lastId !== null && lastId !== anchor.baselineLastMessageId);
      if (isNewRow) {
        anchor.targetElement = lastRow;
        anchor.targetMessageId = lastId;
        return lastRow;
      }
    }
  }
  return null;
}

function computePromptAnchorScrollTop(
  timeline: HTMLDivElement,
  element: HTMLElement,
): { readonly clampedTarget: number; readonly reachedTop: boolean } | null {
  const timelineRect = timeline.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const maxScrollTop = Math.max(
    0,
    timeline.scrollHeight - timeline.clientHeight,
  );
  const hasGeometry =
    timelineRect.height > 0 || elementRect.top !== 0 || elementRect.height > 0;
  if (!hasGeometry) {
    return {
      clampedTarget: Math.min(timeline.scrollTop, maxScrollTop),
      reachedTop: false,
    };
  }
  const promptTopInScroll =
    timeline.scrollTop + (elementRect.top - timelineRect.top);
  const desiredTop = Math.max(
    0,
    promptTopInScroll - PROMPT_ANCHOR_TOP_MARGIN_PX,
  );
  const clampedTarget = Math.min(maxScrollTop, desiredTop);
  return {
    clampedTarget,
    reachedTop: desiredTop <= maxScrollTop + 1,
  };
}

function chaseProgrammaticBottom(
  timeline: HTMLDivElement,
  nav: ActiveProgrammaticNav,
): void {
  if (nav.kind !== "return" || !nav.followBottomOnComplete) return;
  const liveBottom = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
  if (liveBottom > nav.targetScrollTop + 2) {
    nav.targetScrollTop = liveBottom;
    if (canSmoothGlide(timeline)) {
      timeline.scrollTo({ behavior: "smooth", top: liveBottom });
    }
  }
}

function resolveReturnScrollTop(
  timeline: HTMLDivElement,
  options: {
    readonly anchorMessageId?: string | null;
    readonly anchorOffset?: number | null;
    readonly followIntent?: ReadingFollowIntent;
    readonly originScrollTop: number;
  },
): number {
  const maxScrollTop = Math.max(
    0,
    timeline.scrollHeight - timeline.clientHeight,
  );
  if (options.followIntent === "follow_bottom") {
    return maxScrollTop;
  }
  if (options.anchorMessageId) {
    const anchorEl = findTimelineMessageElement(
      timeline,
      options.anchorMessageId,
    );
    if (anchorEl) {
      const timelineRect = timeline.getBoundingClientRect();
      const anchorRect = anchorEl.getBoundingClientRect();
      if (timelineRect.height > 0 && anchorRect.height > 0) {
        const anchorDocTop =
          timeline.scrollTop + (anchorRect.top - timelineRect.top);
        return Math.max(
          0,
          Math.min(maxScrollTop, anchorDocTop - (options.anchorOffset ?? 0)),
        );
      }
    }
  }
  return Math.max(0, Math.min(maxScrollTop, options.originScrollTop));
}

function findTimelineMessageElement(
  timeline: HTMLElement,
  messageId: string,
): HTMLElement | null {
  const direct = timeline.querySelector(
    `[data-message-id="${CSS.escape(messageId)}"]`,
  );
  if (direct instanceof HTMLElement) return direct;
  for (const candidate of timeline.querySelectorAll(
    "[data-receipt-message-ids]",
  )) {
    if (!(candidate instanceof HTMLElement)) continue;
    const ids = candidate.dataset.receiptMessageIds?.split(",");
    if (ids?.includes(messageId)) return candidate;
  }
  return null;
}

function readingAnchor(timeline: HTMLDivElement): ReadingAnchor | null {
  const rows = timeline.querySelectorAll(
    "[data-message-id], [data-receipt-message-ids]",
  );
  const top = timeline.getBoundingClientRect().top;
  // Rows are in reading order, so the first one still in view is found in
  // a few layout reads even in a long history.
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.getBoundingClientRect().bottom > top) high = middle;
    else low = middle + 1;
  }
  const element = rows[low];
  return element
    ? {
        element,
        offset: element.getBoundingClientRect().top - top,
        width: timeline.clientWidth,
      }
    : null;
}

function canSmoothGlide(timeline: HTMLDivElement) {
  const view = timeline.ownerDocument.defaultView;
  return (
    typeof timeline.scrollTo === "function" &&
    !view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  );
}

function isNearTimelineBottom(timeline: HTMLDivElement) {
  return (
    timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 80
  );
}

/** Whether the divider is inside the viewport, not merely mounted above it. */
function unreadDividerIsInView(
  timeline: HTMLDivElement,
  divider: HTMLDivElement | null,
) {
  if (!divider) return true;
  const dividerRect = divider.getBoundingClientRect();
  const timelineRect = timeline.getBoundingClientRect();
  return (
    dividerRect.bottom > timelineRect.top &&
    dividerRect.top < timelineRect.bottom
  );
}
