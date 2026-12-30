import { useLayoutEffect, useRef, type RefObject } from "react";

import {
  clearComposerSafeSlotCompression,
  computeComposerViewportBudget,
  observeComposerViewportBudget,
  recordComposerUncompressedDockVarHeight,
  setCompactDockPadding,
} from "../composer-viewport-budget";

const minimumHeight = 18;
const maximumHeight = 160;
const heightTransition = "height 160ms ease-out";
const mirroredProperties = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "text-indent",
  "tab-size",
  "direction",
  "word-break",
  "overflow-wrap",
  "white-space",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
] as const;

/** Text remains immediate; only the visible editor's measured height transitions. */
export function useVoiceModeTextareaLayout({
  active,
  text,
  textareaRef,
}: {
  active: boolean;
  text: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const latestText = useRef(text);
  const measureRef = useRef<
    ((value: string, animate: boolean) => void) | undefined
  >(undefined);
  useLayoutEffect(() => {
    latestText.current = text;
  }, [text]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!active || !textarea) return;
    const document = textarea.ownerDocument;
    const view = document.defaultView;
    if (!view) return;
    const dock = textarea.closest<HTMLElement>(".room-composer-dock");
    const mirror = document.createElement("textarea");
    mirror.dataset.voiceModeMeasure = "true";
    mirror.setAttribute("aria-hidden", "true");
    mirror.tabIndex = -1;
    mirror.readOnly = true;
    mirror.rows = 1;
    Object.assign(mirror.style, {
      position: "fixed",
      left: "-10000px",
      top: "0",
      visibility: "hidden",
      pointerEvents: "none",
      height: "0px",
      minHeight: "0",
      maxHeight: "none",
      boxSizing: "border-box",
      border: "0",
      overflow: "hidden",
      resize: "none",
    });
    document.body.append(mirror);
    const previousStyle = {
      height: textarea.style.height,
      maxHeight: textarea.style.maxHeight,
      minHeight: textarea.style.minHeight,
      overflowY: textarea.style.overflowY,
      paddingBottom: textarea.style.paddingBottom,
      paddingTop: textarea.style.paddingTop,
      transition: textarea.style.transition,
    };
    const motion = view.matchMedia?.("(prefers-reduced-motion: reduce)");
    let frame: number | undefined;
    let initialized = false;
    let lastText: string | undefined;
    let lastWidth = -1;
    let lastMaxHeight = -1;
    let observedWidth = -1;
    let followLatest =
      textarea.scrollHeight - textarea.clientHeight - textarea.scrollTop <= 4;
    let retainedScrollTop = textarea.scrollTop;
    let automaticScrollTop: number | undefined;
    const follow = () => {
      if (!followLatest) return;
      textarea.scrollTop = Math.max(
        0,
        textarea.scrollHeight - textarea.clientHeight,
      );
      automaticScrollTop = textarea.scrollTop;
      retainedScrollTop = textarea.scrollTop;
    };
    const scroll = () => {
      if (
        automaticScrollTop !== undefined &&
        textarea.scrollTop === automaticScrollTop
      ) {
        automaticScrollTop = undefined;
        return;
      }
      automaticScrollTop = undefined;
      retainedScrollTop = textarea.scrollTop;
      followLatest =
        textarea.scrollHeight - textarea.clientHeight - textarea.scrollTop <= 4;
    };
    const measure = (value: string, animate: boolean) => {
      // Clear any stale inline min/max clamps (e.g. inherited from normal
      // composer mode before entering Voice Mode) and restore the base padding
      // recorded on mount before reading CSS dimensions and viewport budget.
      textarea.style.maxHeight = "";
      textarea.style.minHeight = "";
      textarea.style.paddingTop = previousStyle.paddingTop;
      textarea.style.paddingBottom = previousStyle.paddingBottom;

      const budget = computeComposerViewportBudget(textarea);
      if (dock) {
        setCompactDockPadding(
          dock,
          Boolean(budget?.allocation.compactDockPadding),
        );
      }

      const style = view.getComputedStyle(textarea);
      const pixels = (property: string) =>
        Number.parseFloat(style.getPropertyValue(property)) || 0;
      const cssMinHeight =
        pixels("min-height") || Number.parseFloat(style.minHeight) || 0;
      const borderHeight =
        pixels("border-top-width") + pixels("border-bottom-width");
      const borderWidth =
        pixels("border-left-width") + pixels("border-right-width");
      const width =
        textarea.clientWidth ||
        textarea.getBoundingClientRect().width - borderWidth;
      const cssMaxHeight = Number.parseFloat(style.maxHeight);
      const availableCap =
        budget !== null
          ? budget.availableHeight
          : Number.isFinite(cssMaxHeight) && cssMaxHeight > 0
            ? cssMaxHeight
            : maximumHeight;
      const effectiveMaxHeight = Math.max(
        minimumHeight,
        Math.min(maximumHeight, availableCap),
      );
      if (
        width <= 0 ||
        (animate &&
          value === lastText &&
          width === lastWidth &&
          effectiveMaxHeight === lastMaxHeight)
      ) {
        // Still keep inline max/min clamps aligned on skipped animate pass.
        if (effectiveMaxHeight < cssMinHeight) {
          textarea.style.minHeight = `${effectiveMaxHeight}px`;
          textarea.style.paddingTop = "2px";
          textarea.style.paddingBottom = "2px";
        }
        textarea.style.maxHeight = `${effectiveMaxHeight}px`;
        return;
      }

      if (effectiveMaxHeight < cssMinHeight) {
        textarea.style.minHeight = `${effectiveMaxHeight}px`;
        textarea.style.paddingTop = "2px";
        textarea.style.paddingBottom = "2px";
      }
      textarea.style.maxHeight = `${effectiveMaxHeight}px`;

      const effectiveStyle = view.getComputedStyle(textarea);
      for (const property of mirroredProperties)
        mirror.style.setProperty(
          property,
          effectiveStyle.getPropertyValue(property),
        );
      mirror.style.width = `${width}px`;
      mirror.value = value || " ";
      const contentHeight = mirror.scrollHeight + borderHeight;
      const height = Math.min(
        effectiveMaxHeight,
        Math.max(minimumHeight, contentHeight),
      );
      if (budget !== null) {
        const effectiveMaxWithoutSafeSlot = Math.max(
          minimumHeight,
          Math.min(maximumHeight, budget.availableHeightWithoutSafeSlot),
        );
        const heightWithoutSafeSlot = Math.min(
          effectiveMaxWithoutSafeSlot,
          Math.max(minimumHeight, contentHeight),
        );
        recordComposerUncompressedDockVarHeight(
          textarea,
          budget.allocationWithoutSafeSlot.previewOuterHeight +
            budget.allocationWithoutSafeSlot.alertOuterHeight +
            heightWithoutSafeSlot -
            budget.allocationWithoutSafeSlot.dockPaddingSaved,
        );
      } else {
        clearComposerSafeSlotCompression(textarea);
      }
      const contentBoxExtras =
        effectiveStyle.boxSizing === "border-box"
          ? 0
          : (Number.parseFloat(effectiveStyle.paddingTop) || 0) +
            (Number.parseFloat(effectiveStyle.paddingBottom) || 0) +
            borderHeight;
      textarea.style.transition =
        animate && initialized && !motion?.matches ? heightTransition : "none";
      // Never reset the live editor to auto/zero to measure its content.
      textarea.style.height = `${Math.max(0, height - contentBoxExtras)}px`;
      textarea.style.overflowY =
        contentHeight > effectiveMaxHeight ? "auto" : "hidden";
      if (!value) {
        followLatest = true;
        retainedScrollTop = 0;
      }
      if (followLatest) follow();
      else textarea.scrollTop = retainedScrollTop;
      lastText = value;
      lastWidth = width;
      lastMaxHeight = effectiveMaxHeight;
      if (frame !== undefined) view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(() => {
        initialized = true;
        textarea.style.transition = motion?.matches ? "none" : heightTransition;
        follow();
        frame = undefined;
      });
    };
    const resize = () => measure(latestText.current, false);
    const transitionEnd = (event: TransitionEvent) => {
      if (event.target === textarea && event.propertyName === "height")
        follow();
    };
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(([entry]) => {
            if (
              !entry ||
              Math.abs(entry.contentRect.width - observedWidth) < 0.5
            )
              return;
            observedWidth = entry.contentRect.width;
            resize();
          });
    const disconnectBudget = observeComposerViewportBudget(textarea, resize);
    const visualViewport = view.visualViewport;
    textarea.addEventListener("scroll", scroll, { passive: true });
    textarea.addEventListener("transitionend", transitionEnd);
    motion?.addEventListener("change", resize);
    view.addEventListener("resize", resize);
    visualViewport?.addEventListener("resize", resize);
    if (observer) observer.observe(textarea);
    measureRef.current = measure;
    measure(latestText.current, false);
    return () => {
      if (measureRef.current === measure) measureRef.current = undefined;
      if (frame !== undefined) view.cancelAnimationFrame(frame);
      disconnectBudget();
      observer?.disconnect();
      view.removeEventListener("resize", resize);
      visualViewport?.removeEventListener("resize", resize);
      textarea.removeEventListener("scroll", scroll);
      textarea.removeEventListener("transitionend", transitionEnd);
      motion?.removeEventListener("change", resize);
      clearComposerSafeSlotCompression(textarea);
      setCompactDockPadding(dock, false);
      mirror.remove();
      Object.assign(textarea.style, previousStyle);
    };
  }, [active, textareaRef]);

  useLayoutEffect(() => {
    if (active) measureRef.current?.(text, true);
  }, [active, text, textareaRef]);
}
