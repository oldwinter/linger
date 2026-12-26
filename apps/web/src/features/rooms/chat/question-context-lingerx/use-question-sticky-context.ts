import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import { isImeComposition } from "@/lib/ime";

import {
  captureTextareaSelection,
  computeQuestionPreviewHeightPx,
  hasStackedModalAbove,
  isScrolledPastQuestionStem,
  QUESTION_PREVIEW_MAX_HEIGHT_PX,
  restoreTextareaSelection,
  scrollContainerToTop,
  shouldHandleQuestionEscape,
  type BackToDraftSnapshot,
} from "./question-sticky-context";

const PROGRAMMATIC_SCROLL_TOP_TIMEOUT_MS = 800;
const PROGRAMMATIC_SCROLL_TOP_EPSILON_PX = 2;

interface ProgrammaticScrollTopGuard {
  active: boolean;
  lastScrollTop: number;
  timerId: ReturnType<typeof setTimeout> | null;
}

interface StickyContextState {
  readonly backToDraft: BackToDraftSnapshot | null;
  readonly expanded: boolean;
  readonly pastThreshold: boolean;
  readonly previewHeightPx: number;
  readonly scopeKey: string;
}

function initialState(scopeKey: string): StickyContextState {
  return {
    backToDraft: null,
    expanded: false,
    pastThreshold: false,
    previewHeightPx: QUESTION_PREVIEW_MAX_HEIGHT_PX,
    scopeKey,
  };
}

export interface UseQuestionStickyContextInput {
  readonly cardRootRef: RefObject<HTMLElement | null>;
  readonly enabled: boolean;
  readonly scopeKey: string;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly stemRef: RefObject<HTMLDivElement | null>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
}

export interface UseQuestionStickyContextResult {
  readonly backToDraftVisible: boolean;
  readonly collapsePreview: () => void;
  readonly expanded: boolean;
  readonly handleBackToDraft: () => void;
  readonly handleScroll: () => void;
  readonly handleStripClick: () => void;
  readonly previewHeightPx: number;
  readonly showStickyStrip: boolean;
}

/**
 * Manages the Question/Decision Card sticky context strip, bounded inline
 * question preview, ultra-short viewport (<148px) "Back to draft" fallback,
 * focus/selection preservation, and stacked-modal-aware Escape handling.
 *
 * Resets cleanly across card/room/tenant/step changes via scope-keyed state
 * with zero cascading `setState` in `useEffect`.
 */
export function useQuestionStickyContext({
  cardRootRef,
  enabled,
  scopeKey,
  scrollContainerRef,
  stemRef,
  textareaRef,
}: UseQuestionStickyContextInput): UseQuestionStickyContextResult {
  const [state, setState] = useState<StickyContextState>(() =>
    initialState(scopeKey),
  );
  const activeState =
    state.scopeKey === scopeKey ? state : initialState(scopeKey);

  // Mirrors the committed threshold & scope so repeated scroll events on the
  // same side of the threshold bail out before touching React state.
  const committedRef = useRef<{
    backToDraft: BackToDraftSnapshot | null;
    expanded: boolean;
    pastThreshold: boolean;
    scopeKey: string;
  }>({
    backToDraft: null,
    expanded: false,
    pastThreshold: false,
    scopeKey,
  });

  useEffect(() => {
    committedRef.current = {
      backToDraft: activeState.backToDraft,
      expanded: activeState.expanded,
      pastThreshold: activeState.pastThreshold,
      scopeKey: activeState.scopeKey,
    };
  }, [
    activeState.backToDraft,
    activeState.expanded,
    activeState.pastThreshold,
    activeState.scopeKey,
  ]);

  const programmaticScrollTopRef = useRef<ProgrammaticScrollTopGuard | null>(
    null,
  );

  const clearProgrammaticScrollTopGuard = useCallback(() => {
    const guard = programmaticScrollTopRef.current;
    if (guard?.timerId !== null && guard?.timerId !== undefined) {
      clearTimeout(guard.timerId);
    }
    programmaticScrollTopRef.current = null;
  }, []);

  useEffect(() => {
    clearProgrammaticScrollTopGuard();
    return clearProgrammaticScrollTopGuard;
  }, [clearProgrammaticScrollTopGuard, enabled, scopeKey]);

  useEffect(() => {
    if (!enabled || activeState.backToDraft === null) return;
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl) return;

    const handleUserScrollInterrupt = () => {
      clearProgrammaticScrollTopGuard();
    };

    scrollEl.addEventListener("wheel", handleUserScrollInterrupt, {
      passive: true,
    });
    scrollEl.addEventListener("touchstart", handleUserScrollInterrupt, {
      passive: true,
    });
    scrollEl.addEventListener("pointerdown", handleUserScrollInterrupt, {
      passive: true,
    });
    return () => {
      scrollEl.removeEventListener("wheel", handleUserScrollInterrupt);
      scrollEl.removeEventListener("touchstart", handleUserScrollInterrupt);
      scrollEl.removeEventListener("pointerdown", handleUserScrollInterrupt);
    };
  }, [
    activeState.backToDraft,
    clearProgrammaticScrollTopGuard,
    enabled,
    scrollContainerRef,
  ]);

  const handleScroll = useCallback(() => {
    if (!enabled) return;
    const scrollEl = scrollContainerRef.current;
    const guard = programmaticScrollTopRef.current;
    if (guard?.active) {
      const currentScrollTop = scrollEl?.scrollTop ?? 0;
      if (currentScrollTop <= PROGRAMMATIC_SCROLL_TOP_EPSILON_PX) {
        clearProgrammaticScrollTopGuard();
        return;
      }
      if (currentScrollTop <= guard.lastScrollTop) {
        guard.lastScrollTop = currentScrollTop;
        return;
      }
      if (
        currentScrollTop >
        guard.lastScrollTop + PROGRAMMATIC_SCROLL_TOP_EPSILON_PX
      ) {
        clearProgrammaticScrollTopGuard();
      } else {
        return;
      }
    }

    const stemEl = stemRef.current;
    const past = isScrolledPastQuestionStem(scrollEl, stemEl);
    const prev = committedRef.current;

    // Deduplicate same-side threshold scroll events: zero redundant re-renders.
    if (prev.scopeKey === scopeKey && prev.pastThreshold === past) {
      if (!past || !prev.backToDraft) {
        return;
      }
    }

    committedRef.current = {
      ...prev,
      backToDraft: past ? null : prev.backToDraft,
      expanded: past ? prev.expanded : false,
      pastThreshold: past,
      scopeKey,
    };

    setState((current) => {
      const base =
        current.scopeKey === scopeKey ? current : initialState(scopeKey);
      const nextBackToDraft = past ? null : base.backToDraft;
      const nextExpanded = past ? base.expanded : false;
      if (
        base.scopeKey === current.scopeKey &&
        base.pastThreshold === past &&
        base.expanded === nextExpanded &&
        base.backToDraft === nextBackToDraft
      ) {
        return current;
      }
      return {
        ...base,
        backToDraft: nextBackToDraft,
        expanded: nextExpanded,
        pastThreshold: past,
        scopeKey,
      };
    });
  }, [
    clearProgrammaticScrollTopGuard,
    enabled,
    scopeKey,
    scrollContainerRef,
    stemRef,
  ]);

  const collapsePreview = useCallback(() => {
    const selection = captureTextareaSelection(textareaRef.current);
    setState((current) => {
      const base =
        current.scopeKey === scopeKey ? current : initialState(scopeKey);
      if (!base.expanded && current.scopeKey === scopeKey) return current;
      return { ...base, expanded: false, scopeKey };
    });
    restoreTextareaSelection(textareaRef.current, selection);
  }, [scopeKey, textareaRef]);

  const handleBackToDraft = useCallback(() => {
    clearProgrammaticScrollTopGuard();
    const snapshot = committedRef.current.backToDraft;
    if (!snapshot) return;
    const scrollEl = scrollContainerRef.current;
    if (scrollEl) {
      scrollEl.scrollTop = snapshot.scrollTop;
    }
    const past = isScrolledPastQuestionStem(scrollEl, stemRef.current);
    committedRef.current = {
      backToDraft: null,
      expanded: false,
      pastThreshold: past,
      scopeKey,
    };
    setState((current) => {
      const base =
        current.scopeKey === scopeKey ? current : initialState(scopeKey);
      return {
        ...base,
        backToDraft: null,
        expanded: false,
        pastThreshold: past,
        scopeKey,
      };
    });
    restoreTextareaSelection(textareaRef.current, snapshot.selection, {
      forceFocus: true,
    });
  }, [
    clearProgrammaticScrollTopGuard,
    scopeKey,
    scrollContainerRef,
    stemRef,
    textareaRef,
  ]);

  const handleStripClick = useCallback(() => {
    if (!enabled) return;
    const scrollEl = scrollContainerRef.current;
    const selection = captureTextareaSelection(textareaRef.current);
    const viewportHeight =
      scrollEl?.clientHeight || scrollEl?.getBoundingClientRect().height || 0;

    // When viewport height is known and < 148px, gracefully scroll back to the
    // real question stem and surface the "Back to draft" pill.
    const measuredHeight =
      viewportHeight > 0
        ? viewportHeight
        : QUESTION_PREVIEW_MAX_HEIGHT_PX + 120;
    const previewHeight = computeQuestionPreviewHeightPx(measuredHeight);

    if (previewHeight === null) {
      const currentScrollTop = scrollEl?.scrollTop ?? 0;
      const snapshot: BackToDraftSnapshot = {
        scrollTop: currentScrollTop,
        selection,
      };
      clearProgrammaticScrollTopGuard();
      if (scrollEl && currentScrollTop > PROGRAMMATIC_SCROLL_TOP_EPSILON_PX) {
        const timerId = setTimeout(() => {
          programmaticScrollTopRef.current = null;
        }, PROGRAMMATIC_SCROLL_TOP_TIMEOUT_MS);
        programmaticScrollTopRef.current = {
          active: true,
          lastScrollTop: currentScrollTop,
          timerId,
        };
      }
      committedRef.current = {
        backToDraft: snapshot,
        expanded: false,
        pastThreshold: false,
        scopeKey,
      };
      setState((current) => {
        const base =
          current.scopeKey === scopeKey ? current : initialState(scopeKey);
        return {
          ...base,
          backToDraft: snapshot,
          expanded: false,
          pastThreshold: false,
          scopeKey,
        };
      });
      scrollContainerToTop(scrollEl, true);
      if (
        scrollEl &&
        scrollEl.scrollTop <= PROGRAMMATIC_SCROLL_TOP_EPSILON_PX
      ) {
        clearProgrammaticScrollTopGuard();
      }
      return;
    }

    clearProgrammaticScrollTopGuard();
    const prev = committedRef.current;
    const nextExpanded = prev.scopeKey === scopeKey ? !prev.expanded : true;
    committedRef.current = {
      ...prev,
      backToDraft: null,
      expanded: nextExpanded,
      scopeKey,
    };
    setState((current) => {
      const base =
        current.scopeKey === scopeKey ? current : initialState(scopeKey);
      return {
        ...base,
        backToDraft: null,
        expanded: nextExpanded,
        previewHeightPx: previewHeight,
        scopeKey,
      };
    });
    restoreTextareaSelection(textareaRef.current, selection);
  }, [
    clearProgrammaticScrollTopGuard,
    enabled,
    scopeKey,
    scrollContainerRef,
    textareaRef,
  ]);

  // Escape collapses an expanded in-place preview (yielding to IME and any
  // stacked modal above), and Enter/Escape restores the saved draft position
  // when in the ultra-short viewport "Back to draft" state.
  useEffect(() => {
    if (!enabled) return;
    const hasExpandedPreview =
      activeState.pastThreshold && activeState.expanded;
    const hasBackToDraft = activeState.backToDraft !== null;
    if (!hasExpandedPreview && !hasBackToDraft) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposition(event)) return;
      if (
        hasExpandedPreview &&
        shouldHandleQuestionEscape(event, cardRootRef.current)
      ) {
        event.preventDefault();
        event.stopPropagation();
        collapsePreview();
        return;
      }
      if (hasBackToDraft && (event.key === "Escape" || event.key === "Enter")) {
        if (hasStackedModalAbove(cardRootRef.current)) return;
        const target = event.target;
        const cardRoot = cardRootRef.current;
        if (event.key === "Enter") {
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            event.shiftKey
          ) {
            return;
          }
          if (
            target instanceof Node &&
            cardRoot &&
            !cardRoot.contains(target)
          ) {
            return;
          }
          if (
            target instanceof Element &&
            target.closest(
              'button:not([data-testid="question-back-to-draft-button"]), a, input, select, [role="button"]',
            )
          ) {
            return;
          }
        }
        event.preventDefault();
        event.stopPropagation();
        handleBackToDraft();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [
    activeState.backToDraft,
    activeState.expanded,
    activeState.pastThreshold,
    cardRootRef,
    collapsePreview,
    enabled,
    handleBackToDraft,
  ]);

  return {
    backToDraftVisible: enabled && activeState.backToDraft !== null,
    collapsePreview,
    expanded: enabled && activeState.pastThreshold && activeState.expanded,
    handleBackToDraft,
    handleScroll,
    handleStripClick,
    previewHeightPx: activeState.previewHeightPx,
    showStickyStrip:
      enabled && activeState.pastThreshold && activeState.backToDraft === null,
  };
}
