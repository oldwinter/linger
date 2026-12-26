import { isImeComposition } from "@/lib/ime";
import { getOpenModalDialogs } from "@/lib/modal-presence";

/** Below this scroll-container height, expanding an inline preview cannot keep
 * both the preview and ~3 lines of textarea comfortable, so clicking the strip
 * smoothly scrolls back to the real question stem with a "Back to draft" pill. */
export const QUESTION_SHORT_VIEWPORT_PX = 148;
export const QUESTION_PREVIEW_MIN_HEIGHT_PX = 36;
export const QUESTION_PREVIEW_MAX_HEIGHT_PX = 90;
export const QUESTION_PREVIEW_LINE_HEIGHT_PX = 18;
/** Space reserved for the 34px sticky strip + ~3 visible textarea lines + spacing. */
const QUESTION_PREVIEW_RESERVED_PX = 112;
const DEFAULT_SCROLL_PAST_THRESHOLD_PX = 28;
const MAX_STEM_HIDDEN_THRESHOLD_PX = 36;
const MIN_STEM_HIDDEN_THRESHOLD_PX = 20;

export interface TextareaSelectionSnapshot {
  readonly active: boolean;
  readonly selectionDirection: "forward" | "backward" | "none" | null;
  readonly selectionEnd: number;
  readonly selectionStart: number;
}

export interface BackToDraftSnapshot {
  readonly scrollTop: number;
  readonly selection: TextareaSelectionSnapshot | null;
}

/**
 * Computes the bounded in-place question preview height (`36px–90px`),
 * quantized to whole 18px lines so the reply textarea below retains at least
 * ~3 visible editing lines. Returns `null` when the container height is below
 * `148px` (ultra-short viewport fallback).
 */
export function computeQuestionPreviewHeightPx(
  viewportHeightPx: number,
): number | null {
  if (!Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) {
    return null;
  }
  if (viewportHeightPx < QUESTION_SHORT_VIEWPORT_PX) {
    return null;
  }
  const available = viewportHeightPx - QUESTION_PREVIEW_RESERVED_PX;
  if (available < QUESTION_PREVIEW_MIN_HEIGHT_PX) {
    return null;
  }
  const quantized =
    Math.floor(available / QUESTION_PREVIEW_LINE_HEIGHT_PX) *
    QUESTION_PREVIEW_LINE_HEIGHT_PX;
  return Math.max(
    QUESTION_PREVIEW_MIN_HEIGHT_PX,
    Math.min(QUESTION_PREVIEW_MAX_HEIGHT_PX, quantized),
  );
}

/**
 * Determines whether the card's internal scroll container has scrolled past the
 * visible question stem threshold. Prefers real DOM geometry when available and
 * falls back cleanly to `scrollTop` + `offsetHeight` in layout-free test DOMs.
 */
export function isScrolledPastQuestionStem(
  container: HTMLElement | null,
  stem: HTMLElement | null,
): boolean {
  if (!container) return false;
  const scrollTop = container.scrollTop;
  if (scrollTop <= 0) return false;

  if (stem) {
    const containerRect = container.getBoundingClientRect();
    const stemRect = stem.getBoundingClientRect();
    if (stemRect.height > 0 && containerRect.height > 0) {
      const hiddenAbovePx = containerRect.top - stemRect.top;
      const thresholdPx = Math.min(
        MAX_STEM_HIDDEN_THRESHOLD_PX,
        Math.max(MIN_STEM_HIDDEN_THRESHOLD_PX, stemRect.height * 0.5),
      );
      return hiddenAbovePx >= thresholdPx;
    }
    const stemHeight = stem.offsetHeight;
    if (stemHeight > 0) {
      return (
        scrollTop >=
        Math.min(
          MAX_STEM_HIDDEN_THRESHOLD_PX,
          Math.max(MIN_STEM_HIDDEN_THRESHOLD_PX, stemHeight * 0.5),
        )
      );
    }
  }
  return scrollTop >= DEFAULT_SCROLL_PAST_THRESHOLD_PX;
}

/**
 * Detects macOS so the multi-line answer hint shows `⌘+Enter` on macOS and
 * `Ctrl+Enter` on Windows/Linux.
 */
export function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } })
      .userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    "";
  return /mac|iphone|ipad|ipod/iu.test(platform);
}

export function formatSubmitShortcutLabel(
  applePlatform: boolean = isApplePlatform(),
): string {
  return applePlatform ? "\u2318+Enter" : "Ctrl+Enter";
}

/**
 * True when a keyboard event triggers cross-platform multi-line submission:
 * `⌘+Enter` on macOS or `Ctrl+Enter` on Windows/Linux, strictly guarded against
 * IME composition (`isComposing` / `keyCode === 229`), plain `Enter`, and key repeat.
 */
export function isQuestionTextareaSubmitShortcut(event: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly defaultPrevented: boolean;
  readonly key: string;
  readonly metaKey: boolean;
  readonly nativeEvent?: KeyboardEvent;
  readonly repeat: boolean;
}): boolean {
  if (event.defaultPrevented || event.repeat || event.key !== "Enter") {
    return false;
  }
  if (event.altKey) return false;
  const imeEvent = event.nativeEvent ?? (event as unknown as KeyboardEvent);
  if (isImeComposition(imeEvent)) return false;
  return event.metaKey || event.ctrlKey;
}

/**
 * Returns true if an open modal dialog sits above the question card, so that
 * `Escape` yields to the topmost stacked modal first.
 */
export function hasStackedModalAbove(cardRoot: Element | null): boolean {
  const openModals = getOpenModalDialogs();
  if (openModals.length === 0) return false;
  if (!cardRoot) return true;
  const topModal = openModals[openModals.length - 1];
  return Boolean(topModal && !topModal.contains(cardRoot));
}

export function shouldHandleQuestionEscape(
  event: KeyboardEvent,
  cardRoot: Element | null,
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  if (isImeComposition(event)) return false;
  if (hasStackedModalAbove(cardRoot)) return false;
  return true;
}

export function captureTextareaSelection(
  textarea: HTMLTextAreaElement | null,
): TextareaSelectionSnapshot | null {
  if (!textarea) return null;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  return {
    active:
      typeof document !== "undefined" && document.activeElement === textarea,
    selectionDirection: textarea.selectionDirection ?? "none",
    selectionEnd: end,
    selectionStart: start,
  };
}

export function restoreTextareaSelection(
  textarea: HTMLTextAreaElement | null,
  snapshot: TextareaSelectionSnapshot | null,
  options: { readonly forceFocus?: boolean } = {},
): void {
  if (!textarea || !snapshot) return;
  const shouldFocus = options.forceFocus || snapshot.active;
  if (shouldFocus && document.activeElement !== textarea) {
    try {
      textarea.focus({ preventScroll: true });
    } catch {
      textarea.focus();
    }
  }
  const max = textarea.value.length;
  const start = Math.max(0, Math.min(snapshot.selectionStart, max));
  const end = Math.max(start, Math.min(snapshot.selectionEnd, max));
  try {
    textarea.setSelectionRange(
      start,
      end,
      snapshot.selectionDirection ?? undefined,
    );
  } catch {
    // Some input types/browsers reject selection ranges on detached elements.
  }
}

export function scrollContainerToTop(
  container: HTMLElement | null,
  smooth: boolean,
): void {
  if (!container) return;
  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const behavior: ScrollBehavior = smooth && !reducedMotion ? "smooth" : "auto";
  if (typeof container.scrollTo === "function") {
    try {
      container.scrollTo({ behavior, top: 0 });
      // Keep jsdom scrollTop in sync when scrollTo is mocked or no-op.
      if (behavior === "auto" || container.scrollTop !== 0) {
        container.scrollTop = 0;
      }
      return;
    } catch {
      // Fallback below.
    }
  }
  container.scrollTop = 0;
}
