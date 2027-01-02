import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  DEFAULT_LINE_HEIGHT_PX,
  FOLD_VERTICAL_BUFFER_PX,
  shouldFoldUserPromptByText,
  USER_PROMPT_FOLD_LINE_THRESHOLD,
  USER_PROMPT_FOLD_MAX_HEIGHT_PX,
} from "./reading-flow-mode";
import { readingFlowMessages as m } from "./reading-flow.messages";

const OVERFLOW_SLOP_PX = 8;

/**
 * Scales the collapsed prompt height threshold from the element's actual
 * computed `line-height` / `font-size` so larger accessibility text scales
 * still fold cleanly at ~6 rendered lines rather than cutting off mid-line.
 */
export function resolvePromptFoldHeightPx(
  node: HTMLElement,
  lineThreshold: number = USER_PROMPT_FOLD_LINE_THRESHOLD,
): number {
  if (
    typeof window === "undefined" ||
    typeof window.getComputedStyle !== "function"
  ) {
    return lineThreshold * DEFAULT_LINE_HEIGHT_PX + FOLD_VERTICAL_BUFFER_PX;
  }
  const style = window.getComputedStyle(node);
  const parsedLineHeight = Number.parseFloat(style.lineHeight);
  const parsedFontSize = Number.parseFloat(style.fontSize);
  const lineHeightPx =
    Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : Number.isFinite(parsedFontSize) && parsedFontSize > 0
        ? parsedFontSize * 1.5
        : DEFAULT_LINE_HEIGHT_PX;
  return Math.round(lineHeightPx * lineThreshold + FOLD_VERTICAL_BUFFER_PX);
}

export interface MeasuredCollapsibleUserPromptProps {
  readonly children: ReactNode;
  readonly maxHeight?: number;
  readonly plainText: string;
}

export function MeasuredCollapsibleUserPrompt({
  children,
  maxHeight,
  plainText,
}: MeasuredCollapsibleUserPromptProps) {
  const t = useT();
  const regionId = useId();
  const innerRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [measuredMaxHeight, setMeasuredMaxHeight] = useState(
    maxHeight ?? USER_PROMPT_FOLD_MAX_HEIGHT_PX,
  );
  const [overflows, setOverflows] = useState(() =>
    shouldFoldUserPromptByText(plainText),
  );

  useLayoutEffect(() => {
    const node = innerRef.current;
    if (!node) return;
    const measure = () => {
      const targetHeight =
        maxHeight ??
        resolvePromptFoldHeightPx(node, USER_PROMPT_FOLD_LINE_THRESHOLD);
      setMeasuredMaxHeight((prev) =>
        prev === targetHeight ? prev : targetHeight,
      );
      const domHeight = Math.max(
        node.scrollHeight,
        Math.ceil(node.getBoundingClientRect().height),
      );
      if (domHeight > 0) {
        setOverflows(domHeight > targetHeight + OVERFLOW_SLOP_PX);
      } else {
        setOverflows(shouldFoldUserPromptByText(plainText));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(node);
    return () => observer.disconnect();
  }, [maxHeight, plainText]);

  const clamped = overflows && !expanded;

  // Keyboard focus moving into the clipped tail reveals the full prompt.
  const revealFocusedTail = (event: FocusEvent<HTMLDivElement>) => {
    if (!clamped) return;
    const viewportBottom = event.currentTarget.getBoundingClientRect().bottom;
    if (event.target.getBoundingClientRect().bottom > viewportBottom) {
      setExpanded(true);
    }
  };

  return (
    <div
      className="reading-flow-prompt-root min-w-0"
      data-prompt-expanded={expanded ? "true" : "false"}
      data-prompt-foldable={overflows ? "true" : "false"}
    >
      <div
        className={cn("relative", clamped && "overflow-hidden")}
        data-clamped={clamped ? "true" : "false"}
        id={regionId}
        onFocus={revealFocusedTail}
        style={clamped ? { maxHeight: `${measuredMaxHeight}px` } : undefined}
      >
        <div className="reading-flow-prompt-content" ref={innerRef}>
          {children}
        </div>
        {clamped ? <PromptFoldFade /> : null}
      </div>
      {overflows ? (
        <button
          aria-controls={regionId}
          aria-expanded={expanded}
          aria-label={
            expanded ? t(m.collapsePromptAria) : t(m.expandPromptAria)
          }
          className="mt-1 -ml-1 inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium leading-[18px] opacity-80 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          data-prompt-fold-toggle="true"
          onClick={() => setExpanded((current) => !current)}
          type="button"
        >
          <span>{expanded ? t(m.showLess) : t(m.showMore)}</span>
          <Icon
            className={cn(
              "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
              expanded && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={13}
          />
        </button>
      ) : null}
    </div>
  );
}

/** Bottom fade over a folded prompt, blended into the bubble background. */
function PromptFoldFade() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-11"
      style={{
        background:
          "linear-gradient(to bottom, transparent, var(--room-bubble-background, var(--chat-own-bubble-bg)) 92%)",
      }}
    />
  );
}

export default MeasuredCollapsibleUserPrompt;
