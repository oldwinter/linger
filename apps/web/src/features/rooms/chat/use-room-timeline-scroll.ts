import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { RoomDraftScope } from "../room-drafts";
import type { StreamingScrollMode } from "./composer-ux-lingerx/composer-ux-preferences";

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

/** Breathing room above an anchored user prompt, clear of the 24px timeline fade mask. */
const PROMPT_TOP_PADDING_PX = 24;

/** Smooth scroll completion budget for aligning a newly sent prompt. */
const PROMPT_SCROLL_SETTLE_MS = 700;

interface PendingPromptAnchor {
  aligned: boolean;
  readonly baselineMessageCount: number;
  readonly baselineOwnCount: number;
  lastAlignedTarget: number | null;
  targetElement: HTMLElement | null;
}

interface ProgrammaticPromptScroll {
  readonly expiresAtMs: number;
  readonly startScrollTop: number;
  readonly targetScrollTop: number;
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
  /** Streaming reply scroll preference: follow bottom (default) or stay at sent prompt. */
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
  streamingScrollMode = "follow_bottom",
}: RoomTimelineScrollOptions) {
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
  const streamingScrollModeRef =
    useRef<StreamingScrollMode>(streamingScrollMode);
  const pendingPromptAnchorRef = useRef<PendingPromptAnchor | null>(null);
  const programmaticPromptScrollRef = useRef<ProgrammaticPromptScroll | null>(
    null,
  );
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
    if (streamingScrollMode === "follow_bottom") {
      pendingPromptAnchorRef.current = null;
      programmaticPromptScrollRef.current = null;
    } else if (
      previousMode === "follow_bottom" &&
      streamingScrollMode === "stay_at_prompt" &&
      !smoothAutoFollowRef.current
    ) {
      // Stop auto-pulling when switching to stay-at-prompt mid-stream.
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      shouldAutoFollowRef.current = false;
    }
  }, [streamingScrollMode]);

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
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      programmaticPromptScrollRef.current = null;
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

    const pendingPromptAnchor = pendingPromptAnchorRef.current;
    if (!pendingPrepend && pendingPromptAnchor) {
      const targetElement = resolvePendingPromptElement(
        timeline,
        pendingPromptAnchor,
      );
      if (targetElement && !pendingPromptAnchor.aligned) {
        alignPromptElementToTop(
          timeline,
          targetElement,
          pendingPromptAnchor,
          programmaticScrollTopRef,
          programmaticPromptScrollRef,
          lastScrollTopRef,
        );
      }
      shouldAutoFollowRef.current = false;
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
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

    if (!glidingRef.current) {
      shouldAutoFollowRef.current = isNearTimelineBottom(timeline);
    }
    initialScrollReadyRef.current = true;
    setInitialScrollReady(true);
    setAwayFromLatest(!isNearTimelineBottom(timeline));
    setUnreadDividerVisible(
      unreadDividerIsInView(timeline, unreadDividerRef.current),
    );
  }, [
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
      programmaticPromptScrollRef.current = null;
    };
    const clearJumpPin = () => {
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      programmaticPromptScrollRef.current = null;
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
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      if (!shouldAutoFollowRef.current) {
        const promptAnchor = pendingPromptAnchorRef.current;
        if (promptAnchor && !promptAnchor.aligned) {
          const promptEl = resolvePendingPromptElement(timeline, promptAnchor);
          if (promptEl) {
            alignPromptElementToTop(
              timeline,
              promptEl,
              promptAnchor,
              programmaticScrollTopRef,
              programmaticPromptScrollRef,
              lastScrollTopRef,
              correctedScrollTopRef,
            );
            setAwayFromLatest(!isNearTimelineBottom(timeline));
            setUnreadDividerVisible(
              unreadDividerIsInView(timeline, unreadDividerRef.current),
            );
            return;
          }
        }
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
      const corrected = correctedScrollTopRef.current === timeline.scrollTop;
      correctedScrollTopRef.current = null;
      const programmaticTarget = programmaticScrollTopRef.current;
      const programmaticDirect =
        programmaticTarget !== null &&
        Math.abs(timeline.scrollTop - programmaticTarget) <= 2;
      programmaticScrollTopRef.current = null;
      const activePromptScroll = programmaticPromptScrollRef.current;
      let programmaticSmoothPrompt = false;
      if (activePromptScroll) {
        const now = performance.now();
        const minBound =
          Math.min(
            activePromptScroll.startScrollTop,
            activePromptScroll.targetScrollTop,
          ) - 4;
        const maxBound =
          Math.max(
            activePromptScroll.startScrollTop,
            activePromptScroll.targetScrollTop,
          ) + 4;
        const withinSmoothEnvelope =
          timeline.scrollTop >= minBound && timeline.scrollTop <= maxBound;
        if (now <= activePromptScroll.expiresAtMs && withinSmoothEnvelope) {
          programmaticSmoothPrompt = true;
        } else {
          programmaticPromptScrollRef.current = null;
        }
      }
      const promptAnchor = pendingPromptAnchorRef.current;
      const settledAtPromptTarget =
        promptAnchor !== null &&
        promptAnchor.lastAlignedTarget !== null &&
        Math.abs(timeline.scrollTop - promptAnchor.lastAlignedTarget) <= 4;
      const programmatic =
        programmaticDirect || programmaticSmoothPrompt || settledAtPromptTarget;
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
    [firstMessageId, scopeKey],
  );

  const pinToLatest = useCallback(() => {
    pinnedJumpTargetRef.current = null;
    pendingPromptAnchorRef.current = null;
    programmaticScrollTopRef.current = null;
    programmaticPromptScrollRef.current = null;
    shouldAutoFollowRef.current = true;
  }, []);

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
    programmaticScrollTopRef.current = null;
    programmaticPromptScrollRef.current = null;
    shouldAutoFollowRef.current = false;
    glidingRef.current = false;
    lastGlideTargetRef.current = null;
    divider.scrollIntoView({ block: "center", inline: "nearest" });
  }, [timelineElement]);

  const scrollToLatest = useCallback(() => {
    const timeline = timelineElement;
    if (!timeline) {
      return;
    }
    // An instant jump: a smooth scroll's intermediate scroll events would
    // switch following off and aim at a bottom that streaming has moved.
    pinnedJumpTargetRef.current = null;
    pendingPromptAnchorRef.current = null;
    programmaticScrollTopRef.current = null;
    programmaticPromptScrollRef.current = null;
    shouldAutoFollowRef.current = true;
    glidingRef.current = false;
    lastGlideTargetRef.current = null;
    timeline.scrollTop = timeline.scrollHeight;
    lastScrollTopRef.current = timeline.scrollTop;
    setAwayFromLatest(false);
  }, [timelineElement]);

  /**
   * Called when the user commits a new message. In `follow_bottom` mode (or
   * active Voice Mode) this snaps to the newest edge; in `stay_at_prompt` mode
   * it arms prompt-top alignment and stops auto-pulling as the reply streams.
   */
  const handleUserMessageSent = useCallback(() => {
    if (
      streamingScrollModeRef.current !== "stay_at_prompt" ||
      smoothAutoFollowRef.current
    ) {
      scrollToLatest();
      return;
    }
    const timeline = timelineElement;
    pinnedJumpTargetRef.current = null;
    programmaticScrollTopRef.current = null;
    programmaticPromptScrollRef.current = null;
    glidingRef.current = false;
    lastGlideTargetRef.current = null;
    shouldAutoFollowRef.current = false;
    if (!timeline) return;
    pendingPromptAnchorRef.current = {
      aligned: false,
      baselineMessageCount:
        timeline.querySelectorAll("[data-message-id]").length,
      baselineOwnCount: timeline.querySelectorAll('[data-current-actor="true"]')
        .length,
      lastAlignedTarget: null,
      targetElement: null,
    };
  }, [scrollToLatest, timelineElement]);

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
    cancelOlderMessagesIfUnchanged,
    handleUserMessageSent,
    initialScrollReady,
    isFollowingLatest,
    jumpToUnreadDivider,
    pinToLatest,
    prepareForOlderMessages,
    recordTimelineScroll,
    scrollToLatest,
    timelineElement,
    timelineRef: setTimelineElement,
    unreadDividerRef,
    unreadDividerVisible,
  };
}

function resolvePendingPromptElement(
  timeline: HTMLDivElement,
  anchor: PendingPromptAnchor,
): HTMLElement | null {
  if (anchor.targetElement && anchor.targetElement.isConnected) {
    return anchor.targetElement;
  }
  const ownRows = timeline.querySelectorAll<HTMLElement>(
    '[data-current-actor="true"]',
  );
  if (ownRows.length > anchor.baselineOwnCount) {
    const latestOwn = ownRows[ownRows.length - 1] ?? null;
    anchor.targetElement = latestOwn;
    return latestOwn;
  }
  if (ownRows.length === 0) {
    const messageRows =
      timeline.querySelectorAll<HTMLElement>("[data-message-id]");
    if (messageRows.length > anchor.baselineMessageCount) {
      const latestMessage = messageRows[messageRows.length - 1] ?? null;
      anchor.targetElement = latestMessage;
      return latestMessage;
    }
  }
  return null;
}

function alignPromptElementToTop(
  timeline: HTMLDivElement,
  targetElement: HTMLElement,
  anchor: PendingPromptAnchor,
  programmaticScrollTopRef: { current: number | null },
  programmaticPromptScrollRef: { current: ProgrammaticPromptScroll | null },
  lastScrollTopRef: { current: number },
  correctedScrollTopRef?: { current: number | null },
): void {
  const timelineRect = timeline.getBoundingClientRect();
  const targetRect = targetElement.getBoundingClientRect();
  const desiredTop = Math.max(
    0,
    timeline.scrollTop +
      targetRect.top -
      timelineRect.top -
      PROMPT_TOP_PADDING_PX,
  );
  const maxScrollTop = Math.max(
    0,
    timeline.scrollHeight - timeline.clientHeight,
  );
  const clampedTarget = Math.min(desiredTop, maxScrollTop);
  anchor.lastAlignedTarget = clampedTarget;

  if (Math.abs(clampedTarget - timeline.scrollTop) > 1) {
    if (canSmoothGlide(timeline)) {
      programmaticPromptScrollRef.current = {
        expiresAtMs: performance.now() + PROMPT_SCROLL_SETTLE_MS,
        startScrollTop: timeline.scrollTop,
        targetScrollTop: clampedTarget,
      };
      timeline.scrollTo({ behavior: "smooth", top: clampedTarget });
    } else {
      const before = timeline.scrollTop;
      timeline.scrollTop = clampedTarget;
      lastScrollTopRef.current = timeline.scrollTop;
      if (timeline.scrollTop !== before) {
        programmaticScrollTopRef.current = timeline.scrollTop;
        if (correctedScrollTopRef) {
          correctedScrollTopRef.current = timeline.scrollTop;
        }
      }
    }
  }

  if (desiredTop <= maxScrollTop + 1) {
    anchor.aligned = true;
  }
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
