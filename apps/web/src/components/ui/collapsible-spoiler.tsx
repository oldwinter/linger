import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export interface CollapsibleSpoilerProps {
  readonly children: ReactNode;
  readonly className?: string;
  readonly contentClassName?: string;
  readonly controlClassName?: string;
  readonly expanded?: boolean;
  readonly hideLabel: ReactNode;
  readonly maxHeight: number;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly showLabel: ReactNode;
}

/**
 * Zero-dependency expandable text clamp replacing Mantine `<Spoiler>` so
 * non-document routes never pull `mantine-vendor`. Preserves `data-has-spoiler`
 * on the root and `aria-expanded` / `aria-controls` on the toggle control.
 */
export function CollapsibleSpoiler({
  children,
  className,
  contentClassName,
  controlClassName,
  expanded: controlledExpanded,
  hideLabel,
  maxHeight,
  onExpandedChange,
  showLabel,
}: CollapsibleSpoilerProps) {
  const regionId = useId();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const [hasSpoiler, setHasSpoiler] = useState(false);

  const expanded = controlledExpanded ?? uncontrolledExpanded;

  const setExpanded = useCallback(
    (next: boolean) => {
      if (controlledExpanded === undefined) {
        setUncontrolledExpanded(next);
      }
      onExpandedChange?.(next);
    },
    [controlledExpanded, onExpandedChange],
  );

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    const measure = (observedHeight = 0) => {
      const domHeight = Math.max(
        node.scrollHeight,
        Math.ceil(node.getBoundingClientRect().height),
      );
      setHasSpoiler(Math.max(observedHeight, domHeight) > maxHeight);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const observedHeight = entries.reduce(
        (max, entry) =>
          Math.max(max, Math.ceil(entry.contentRect?.height ?? 0)),
        0,
      );
      measure(observedHeight);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [children, maxHeight]);

  return (
    <div
      className={className}
      data-has-spoiler={hasSpoiler ? "true" : undefined}
    >
      <div
        className={contentClassName}
        id={regionId}
        role="region"
        style={expanded ? undefined : { maxHeight: `${maxHeight / 16}rem` }}
      >
        <div ref={contentRef}>{children}</div>
      </div>
      {hasSpoiler ? (
        <button
          aria-controls={regionId}
          aria-expanded={expanded}
          className={controlClassName}
          onClick={() => setExpanded(!expanded)}
          type="button"
        >
          {expanded ? hideLabel : showLabel}
        </button>
      ) : null}
    </div>
  );
}
