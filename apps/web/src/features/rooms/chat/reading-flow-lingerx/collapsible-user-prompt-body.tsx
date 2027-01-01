import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  resolvePromptFoldHeightPx,
  shouldFoldUserPromptByText,
  USER_PROMPT_FOLD_LINE_THRESHOLD,
  USER_PROMPT_FOLD_MAX_HEIGHT_PX,
} from "./reading-flow-mode";
import { readingFlowMessages as m } from "./reading-flow.messages";

const OVERFLOW_SLOP_PX = 8;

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

  return (
    <div
      className="reading-flow-prompt-root min-w-0"
      data-prompt-expanded={expanded ? "true" : "false"}
      data-prompt-foldable={overflows ? "true" : "false"}
    >
      <div
        className="reading-flow-prompt-viewport"
        data-clamped={clamped ? "true" : "false"}
        id={regionId}
        inert={clamped || undefined}
        style={clamped ? { maxHeight: `${measuredMaxHeight}px` } : undefined}
      >
        <div className="reading-flow-prompt-content" ref={innerRef}>
          {children}
        </div>
        {clamped ? (
          <div aria-hidden="true" className="reading-flow-prompt-fade" />
        ) : null}
      </div>
      {overflows ? (
        <button
          aria-controls={regionId}
          aria-expanded={expanded}
          aria-label={
            expanded ? t(m.collapsePromptAria) : t(m.expandPromptAria)
          }
          className="reading-flow-prompt-toggle"
          data-prompt-fold-toggle="true"
          onClick={() => setExpanded((current) => !current)}
          type="button"
        >
          <span>{expanded ? t(m.showLess) : t(m.showMore)}</span>
          <Icon
            className={cn(
              "reading-flow-prompt-toggle-chevron shrink-0",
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

export default MeasuredCollapsibleUserPrompt;
