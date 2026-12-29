import { navigationScrollBehavior } from "@/app/scroll-behavior";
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

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(resetRoomTimelineReadingPositionsForTest);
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

const PROMPT_ANCHOR_TOP_MARGIN_PX = 24;
const NAV_SETTLE_MS = 180;
const NAV_DEADLINE_MS = 1_200;
const SCROLL_KEY_RE = /^(Arrow|Page)(Up|Down)$|^(Home|End| )$/;

export type ReadingFollowIntent = "follow_bottom" | "manual";

export interface ScrollToMessageResult {
  readonly jumped: boolean;
  readonly moved: boolean;
  readonly startScrollTop: number;
  readonly targetScrollTop: number;
}

export type ProgrammaticNavOutcome = "settled" | "interrupted" | "cancelled";

export interface ProgrammaticNavRequest {
  readonly behavior?: ScrollBehavior;
  readonly followBottom?: boolean;
  readonly minDisplacementPx?: number;
  readonly onSettled?: (outcome: ProgrammaticNavOutcome) => void;
  readonly resolveTop: (timeline: HTMLDivElement) => number | null;
}

interface ActiveProgrammaticNav {
  deadline: number | null;
  readonly follow: boolean;
  readonly onSettled?: (outcome: ProgrammaticNavOutcome) => void;
  readonly resolveTop: (timeline: HTMLDivElement) => number | null;
  target: number;
  timer: number | null;
}

interface ProgrammaticScrollGuard {
  readonly target: number;
  readonly tol: number;
  readonly until: number;
}

function oneShotGuard(target: number): ProgrammaticScrollGuard {
  return { target, tol: 2, until: 0 };
}

function saveReadingPosition(
  scopeKey: string | undefined,
  firstMessageId: string | undefined,
  scrollTop: number,
  atBottom: boolean,
) {
  if (!scopeKey) return;
  readingPositions.delete(scopeKey);
  readingPositions.set(scopeKey, { firstMessageId, scrollTop, atBottom });
  if (readingPositions.size > 50) {
    readingPositions.delete(readingPositions.keys().next().value!);
  }
}

function clearActiveNav(
  ref: { current: ActiveProgrammaticNav | null },
  guardRef?: { current: ProgrammaticScrollGuard | null },
  outcome: ProgrammaticNavOutcome | null = "cancelled",
) {
  if (guardRef) guardRef.current = null;
  const nav = ref.current;
  if (!nav) return;
  if (nav.timer !== null) window.clearTimeout(nav.timer);
  if (nav.deadline !== null) window.clearTimeout(nav.deadline);
  ref.current = null;
  if (outcome !== null) {
    nav.onSettled?.(outcome);
  }
}

function resolveNavTarget(
  timeline: HTMLDivElement,
  nav: ActiveProgrammaticNav,
): number | null {
  return nav.follow
    ? Math.max(0, timeline.scrollHeight - timeline.clientHeight)
    : nav.resolveTop(timeline);
}

function rebasePendingPrepend(
  pending: PendingPrepend | null,
  firstMessageId: string | undefined,
  timeline: HTMLDivElement,
) {
  if (pending && pending.firstMessageId === firstMessageId) {
    pending.anchor = readingAnchor(timeline);
    pending.scrollHeight = timeline.scrollHeight;
    pending.scrollTop = timeline.scrollTop;
  }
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
  messageId: string | null;
  offset: number;
  width: number;
}

interface PendingPrepend {
  anchor: ReadingAnchor | null;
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
  const firstMessageIdRef = useRef(firstMessageId);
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
  // Programmatic anchor jumps also emit async browser scroll events; guard
  // their expected scrollTop so they never trip top pagination or clear focus.
  const programmaticGuardRef = useRef<ProgrammaticScrollGuard | null>(null);
  const programmaticNavRef = useRef<ActiveProgrammaticNav | null>(null);

  const resetScrollFlags = useCallback(
    (followBottom: boolean, preservePrepend = false) => {
      clearActiveNav(programmaticNavRef, programmaticGuardRef);
      if (!preservePrepend) {
        pendingPrependRef.current = null;
      }
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      explicitBottomFollowRef.current = followBottom;
      shouldAutoFollowRef.current = followBottom;
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
    },
    [],
  );

  const settleNavPosition = useCallback(
    (timeline: HTMLDivElement, followBottom: boolean) => {
      lastScrollTopRef.current = timeline.scrollTop;
      explicitBottomFollowRef.current = followBottom;
      shouldAutoFollowRef.current = followBottom;
      pendingPromptAnchorRef.current = null;
      readingAnchorRef.current = followBottom ? null : readingAnchor(timeline);
      rebasePendingPrepend(
        pendingPrependRef.current,
        firstMessageIdRef.current,
        timeline,
      );
      setAwayFromLatest(!followBottom && !isNearTimelineBottom(timeline));
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      saveReadingPosition(
        scopeKey,
        firstMessageIdRef.current,
        timeline.scrollTop,
        followBottom,
      );
    },
    [scopeKey],
  );

  const completeProgrammaticNav = useCallback(
    (timeline: HTMLDivElement, fromScrollEnd = false) => {
      const nav = programmaticNavRef.current;
      if (!nav) return;
      clearActiveNav(programmaticNavRef, undefined, null);
      const before = timeline.scrollTop;
      const desiredTop = resolveNavTarget(timeline, nav) ?? before;
      if (Math.abs(desiredTop - before) > 0.5) {
        timeline.scrollTop = desiredTop;
        correctedScrollTopRef.current = timeline.scrollTop;
      }
      programmaticGuardRef.current = {
        target: timeline.scrollTop,
        tol: Math.max(4, Math.abs(before - timeline.scrollTop) + 2),
        until: performance.now() + (fromScrollEnd ? 60 : NAV_SETTLE_MS),
      };
      settleNavPosition(timeline, nav.follow);
      nav.onSettled?.("settled");
    },
    [settleNavPosition],
  );

  const armNavSettle = useCallback(
    (timeline: HTMLDivElement, nav: ActiveProgrammaticNav) => {
      if (nav.timer !== null) window.clearTimeout(nav.timer);
      nav.timer = window.setTimeout(() => {
        if (programmaticNavRef.current === nav) {
          completeProgrammaticNav(timeline, false);
        }
      }, NAV_SETTLE_MS);
    },
    [completeProgrammaticNav],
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
    firstMessageIdRef.current = firstMessageId;
    hasConversationRef.current = hasConversation;
  }, [firstMessageId, hasConversation]);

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
      resetScrollFlags(true);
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
      if (programmaticNavRef.current) {
        pendingPrependRef.current = null;
        syncActiveNav(
          timeline,
          programmaticNavRef.current,
          unreadDividerRef.current,
          setAwayFromLatest,
          setUnreadDividerVisible,
        );
        return;
      }
      glidingRef.current = false;
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      const anchor = pendingPrepend.anchor;
      const anchorEl = anchor?.element.isConnected
        ? anchor.element
        : anchor?.messageId
          ? findTimelineMessageElement(timeline, anchor.messageId)
          : null;
      let nextTop =
        pendingPrepend.scrollTop +
        (timeline.scrollHeight - pendingPrepend.scrollHeight);
      if (anchor && anchorEl) {
        const tlRect = timeline.getBoundingClientRect();
        const rowRect = anchorEl.getBoundingClientRect();
        if (tlRect.height > 0 && rowRect.height > 0) {
          nextTop =
            timeline.scrollTop + rowRect.top - tlRect.top - anchor.offset;
        }
      }
      timeline.scrollTop = nextTop;
      lastScrollTopRef.current = timeline.scrollTop;
      pendingPrependRef.current = null;
      shouldAutoFollowRef.current = isNearTimelineBottom(timeline);
      readingAnchorRef.current = shouldAutoFollowRef.current
        ? null
        : readingAnchor(timeline);
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
      setAwayFromLatest(!isNearTimelineBottom(timeline));
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      saveReadingPosition(
        scopeKey,
        firstMessageId,
        timeline.scrollTop,
        shouldAutoFollowRef.current,
      );
      return;
    }
    if (pendingAnchor && anchorId) {
      const beforeScrollTop = timeline.scrollTop;
      clearActiveNav(programmaticNavRef, programmaticGuardRef);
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
      programmaticGuardRef.current =
        timeline.scrollTop !== beforeScrollTop
          ? oneShotGuard(timeline.scrollTop)
          : null;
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
      clearActiveNav(programmaticNavRef, programmaticGuardRef);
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
      syncActiveNav(
        timeline,
        activeNav,
        unreadDividerRef.current,
        setAwayFromLatest,
        setUnreadDividerVisible,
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
          programmaticGuardRef.current = oneShotGuard(timeline.scrollTop);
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
    resetScrollFlags,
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
    if (!timeline) {
      return;
    }
    let lastInputAt = -Infinity;
    const interruptNav = () => {
      programmaticGuardRef.current = null;
      if (!programmaticNavRef.current) return;
      const nav = programmaticNavRef.current;
      clearActiveNav(programmaticNavRef, undefined, null);
      const near = isNearTimelineBottom(timeline);
      shouldAutoFollowRef.current = near;
      readingAnchorRef.current = near ? null : readingAnchor(timeline);
      rebasePendingPrepend(
        pendingPrependRef.current,
        firstMessageIdRef.current,
        timeline,
      );
      saveReadingPosition(
        scopeKey,
        firstMessageIdRef.current,
        timeline.scrollTop,
        near,
      );
      nav.onSettled?.("interrupted");
    };
    const clearJumpPin = () => {
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      interruptNav();
    };
    const notePointer = () => {
      lastInputAt = performance.now();
      clearJumpPin();
    };
    const noteKey = (event: KeyboardEvent) => {
      lastInputAt = performance.now();
      pinnedJumpTargetRef.current = null;
      pendingPromptAnchorRef.current = null;
      if (SCROLL_KEY_RE.test(event.key)) interruptNav();
    };
    const onScrollEnd = () => {
      if (programmaticNavRef.current) completeProgrammaticNav(timeline, true);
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
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            if (!hasConversationRef.current) {
              setAwayFromLatest(false);
              return;
            }
            const activeNav = programmaticNavRef.current;
            if (activeNav !== null) {
              syncActiveNav(
                timeline,
                activeNav,
                unreadDividerRef.current,
                setAwayFromLatest,
                setUnreadDividerVisible,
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
                  const alignment = computePromptAnchorScrollTop(
                    timeline,
                    promptEl,
                  );
                  if (
                    alignment !== null &&
                    Math.abs(alignment.clampedTarget - timeline.scrollTop) > 0.5
                  ) {
                    correct(alignment.clampedTarget);
                    programmaticGuardRef.current = oneShotGuard(
                      timeline.scrollTop,
                    );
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
            const contentOnly = entries.every(
              (entry) => entry.target !== timeline,
            );
            if (
              contentOnly &&
              performance.now() - lastInputAt < INPUT_SETTLE_MS
            ) {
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
                if (
                  !glidingRef.current ||
                  lastGlideTargetRef.current !== target
                ) {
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
          })
        : null;

    if (observer) {
      observer.observe(timeline);
      // The timeline's content lane mounts with it and stays for its lifetime.
      for (const child of timeline.children) observer.observe(child);
    }
    timeline.addEventListener("pointerdown", notePointer, true);
    timeline.addEventListener("keydown", noteKey, true);
    timeline.addEventListener("wheel", clearJumpPin, {
      capture: true,
      passive: true,
    });
    timeline.addEventListener("touchstart", clearJumpPin, {
      capture: true,
      passive: true,
    });
    timeline.addEventListener("scrollend", onScrollEnd);
    return () => {
      observer?.disconnect();
      clearActiveNav(programmaticNavRef);
      timeline.removeEventListener("pointerdown", notePointer, true);
      timeline.removeEventListener("keydown", noteKey, true);
      timeline.removeEventListener("wheel", clearJumpPin, true);
      timeline.removeEventListener("touchstart", clearJumpPin, true);
      timeline.removeEventListener("scrollend", onScrollEnd);
    };
  }, [completeProgrammaticNav, scopeKey, timelineElement]);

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

    if (!timeline || programmaticNavRef.current !== null) {
      return;
    }
    pendingPrependRef.current = {
      anchor: readingAnchor(timeline),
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
        syncActiveNav(
          timeline,
          activeNav,
          unreadDividerRef.current,
          setAwayFromLatest,
          setUnreadDividerVisible,
        );
        armNavSettle(timeline, activeNav);
        return false;
      }

      const corrected = correctedScrollTopRef.current === timeline.scrollTop;
      correctedScrollTopRef.current = null;
      const guard = programmaticGuardRef.current;
      const programmatic =
        guard !== null &&
        Math.abs(timeline.scrollTop - guard.target) <= guard.tol &&
        (guard.until === 0 || performance.now() <= guard.until);
      if (!programmatic || guard.until === 0) {
        programmaticGuardRef.current = null;
      }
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
        rebasePendingPrepend(
          pendingPrependRef.current,
          firstMessageIdRef.current,
          timeline,
        );
      }
      setUnreadDividerVisible(
        unreadDividerIsInView(timeline, unreadDividerRef.current),
      );
      if (!corrected && !programmatic) {
        saveReadingPosition(
          scopeKey,
          firstMessageIdRef.current,
          timeline.scrollTop,
          shouldAutoFollowRef.current,
        );
      }
      return !corrected && !programmatic;
    },
    [armNavSettle, scopeKey],
  );

  const pinToLatest = useCallback(() => {
    resetScrollFlags(true);
  }, [resetScrollFlags]);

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
      clearActiveNav(programmaticNavRef, programmaticGuardRef);
      pinnedJumpTargetRef.current = null;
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
    [timelineElement],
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
        programmaticGuardRef.current = oneShotGuard(timeline.scrollTop);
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
    resetScrollFlags(false);
    divider.scrollIntoView({ block: "center", inline: "nearest" });
  }, [resetScrollFlags, timelineElement]);

  const isProgrammaticNavActive = useCallback(
    () => programmaticNavRef.current !== null,
    [],
  );

  /** Runs one programmatic jump or return leg while suppressing top pagination
   * and competing auto-follow/prepend adjustments until scroll settles. */
  const navigateProgrammatically = useCallback(
    (request: ProgrammaticNavRequest): ScrollToMessageResult => {
      const timeline = timelineElement;
      const startScrollTop = timeline?.scrollTop ?? 0;
      const result = (
        moved: boolean,
        targetScrollTop = startScrollTop,
      ): ScrollToMessageResult => ({
        jumped: moved,
        moved,
        startScrollTop,
        targetScrollTop,
      });
      if (!timeline) return result(false, 0);

      const followBottom = Boolean(
        request.followBottom &&
        streamingScrollModeRef.current === "follow_bottom",
      );
      const maxScrollTop = Math.max(
        0,
        timeline.scrollHeight - timeline.clientHeight,
      );
      const desiredTop = followBottom
        ? maxScrollTop
        : request.resolveTop(timeline);
      if (
        desiredTop === null ||
        (request.minDisplacementPx &&
          Math.abs(desiredTop - startScrollTop) < request.minDisplacementPx)
      ) {
        return result(false, desiredTop ?? startScrollTop);
      }

      const wantsSmooth =
        (request.behavior ?? "smooth") === "smooth" && canSmoothGlide(timeline);
      resetScrollFlags(false, !followBottom);
      if (wantsSmooth && Math.abs(desiredTop - startScrollTop) > 2) {
        const nav: ActiveProgrammaticNav = {
          deadline: null,
          follow: followBottom,
          onSettled: request.onSettled,
          resolveTop: request.resolveTop,
          target: desiredTop,
          timer: null,
        };
        programmaticNavRef.current = nav;
        armNavSettle(timeline, nav);
        nav.deadline = window.setTimeout(() => {
          if (programmaticNavRef.current === nav) {
            completeProgrammaticNav(timeline, false);
          }
        }, NAV_DEADLINE_MS * 3);
        timeline.scrollTo({ behavior: "smooth", top: desiredTop });
        setAwayFromLatest(!followBottom && maxScrollTop - desiredTop > 80);
      } else {
        timeline.scrollTop = desiredTop;
        programmaticGuardRef.current = oneShotGuard(timeline.scrollTop);
        settleNavPosition(timeline, followBottom);
        request.onSettled?.("settled");
      }
      return result(true, desiredTop);
    },
    [
      armNavSettle,
      completeProgrammaticNav,
      resetScrollFlags,
      settleNavPosition,
      timelineElement,
    ],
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
    saveReadingPosition(
      scopeKey,
      firstMessageIdRef.current,
      timeline.scrollTop,
      true,
    );
  }, [resetScrollFlags, scopeKey, timelineElement]);

  /** Whether the reader follows the newest Message rather than history. */
  const isFollowingLatest = useCallback(
    () =>
      timelineElement !== null &&
      pendingPrependRef.current === null &&
      shouldAutoFollowRef.current,
    [timelineElement],
  );

  return {
    awayFromLatest,
    bindSentPromptMessageId,
    cancelOlderMessagesIfUnchanged,
    initialScrollReady,
    isFollowingLatest,
    isProgrammaticNavActive,
    jumpToUnreadDivider,
    navigateProgrammatically,
    pinToLatest,
    prepareForOlderMessages,
    recordTimelineScroll,
    scrollAfterSend,
    scrollToLatest,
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

function syncActiveNav(
  timeline: HTMLDivElement,
  nav: ActiveProgrammaticNav,
  unreadDivider: HTMLDivElement | null,
  setAway: (value: boolean) => void,
  setUnread: (value: boolean) => void,
): void {
  const nextTarget = resolveNavTarget(timeline, nav);
  if (
    nextTarget !== null &&
    (nav.follow
      ? nextTarget > nav.target + 2
      : Math.abs(nextTarget - nav.target) > 2)
  ) {
    nav.target = nextTarget;
    if (canSmoothGlide(timeline)) {
      timeline.scrollTo({ behavior: "smooth", top: nextTarget });
    }
  }
  setAway(!nav.follow && !isNearTimelineBottom(timeline));
  setUnread(unreadDividerIsInView(timeline, unreadDivider));
}

export function findTimelineMessageElement(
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
        messageId: element.getAttribute("data-message-id"),
        offset: element.getBoundingClientRect().top - top,
        width: timeline.clientWidth,
      }
    : null;
}

function canSmoothGlide(timeline: HTMLDivElement) {
  const view = timeline.ownerDocument.defaultView;
  return (
    typeof timeline.scrollTo === "function" &&
    navigationScrollBehavior(view) === "smooth"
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
