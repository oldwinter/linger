import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
} from "react";

import { cn } from "@/lib/cn";

export interface SegmentedTab<K extends string> {
  id: K;
  label: ReactNode;
  /** Wraps the tab, for example in a hint, without changing its behaviour. */
  wrap?: (tab: ReactElement) => ReactNode;
}

/** The muted track of a segmented control, shared by tabs and radio switches. */
export const segmentedTrackClassName =
  "inline-flex w-fit max-w-full shrink-0 items-center gap-0.5 self-start overflow-x-auto rounded-lg bg-muted p-[3px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

/**
 * Responsive segmented track for multi-tab surfaces: renders a 2-column grid
 * below the sm breakpoint so every tab stays visible without horizontal
 * clipping, then switches to a wrapping inline track on wider viewports.
 */
const responsiveSegmentedTrackClassName =
  "grid w-full max-w-full shrink-0 grid-cols-2 items-center gap-1 self-start rounded-lg bg-muted p-[3px] sm:inline-flex sm:w-fit sm:flex-wrap sm:gap-0.5";

/** One segment; the selected one is raised and nothing else about it changes, so labels never move. */
export function segmentedItemClassName(selected: boolean, responsive = false) {
  return cn(
    responsive
      ? "inline-flex h-7 w-full min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed motion-reduce:transition-none sm:w-auto sm:shrink-0 sm:px-3 sm:text-xs"
      : "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed motion-reduce:transition-none sm:px-3 sm:text-xs",
    selected
      ? "bg-card text-foreground shadow-sm"
      : "text-muted-foreground hover:text-foreground",
  );
}

/**
 * A few views of one surface as a segmented control: a muted track with the
 * selected tab raised. Left and Right move between tabs, as a tablist does.
 */
export function SegmentedTabs<K extends string>({
  className,
  disabled = false,
  items,
  label,
  layout = "scroll",
  marked,
  onChange,
  value,
}: {
  className?: string;
  disabled?: boolean;
  items: readonly SegmentedTab<K>[];
  label: string;
  /**
   * "scroll" keeps a single horizontally scrollable row; "responsive" switches
   * to a 2-column grid on narrow mobile viewports and wraps cleanly if squeezed.
   */
  layout?: "scroll" | "responsive";
  /**
   * The tab marked with a green dot, such as the source in use. While a tab is
   * marked every tab keeps room for the dot, so moving the mark never resizes
   * the tabs.
   */
  marked?: { id?: K; label: string };
  onChange: (id: K) => void;
  value: K;
}) {
  const responsive = layout === "responsive";
  const tablistRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const list = tablistRef.current;
    const activeIndex = items.findIndex((item) => item.id === value);
    const activeTab = activeIndex >= 0 ? tabRefs.current[activeIndex] : null;
    if (!list || !activeTab) return;
    if (list.scrollWidth <= list.clientWidth) return;
    activeTab.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [items, value]);
  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (disabled || items.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % items.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const next = items[nextIndex];
    if (!next) return;
    onChange(next.id);
    const tabs = event.currentTarget
      .closest('[role="tablist"]')
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  }

  // A mark on no listed tab (a source this control does not offer) reserves nothing.
  const markedId = items.some((item) => item.id === marked?.id)
    ? marked?.id
    : undefined;

  return (
    <div
      aria-label={label}
      className={cn(
        responsive
          ? responsiveSegmentedTrackClassName
          : segmentedTrackClassName,
        className,
      )}
      ref={tablistRef}
      role="tablist"
    >
      {items.map((item, index) => {
        const selected = item.id === value;
        const tab = (
          <button
            aria-selected={selected}
            className={segmentedItemClassName(selected, responsive)}
            disabled={disabled}
            onClick={() => {
              if (disabled) return;
              onChange(item.id);
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            role="tab"
            tabIndex={selected ? 0 : -1}
            type="button"
          >
            {marked && markedId ? (
              <span
                aria-hidden={item.id === markedId ? undefined : true}
                aria-label={item.id === markedId ? marked.label : undefined}
                className={cn(
                  "size-1.5 rounded-full bg-app-success",
                  item.id !== markedId && "invisible",
                )}
                role="img"
              />
            ) : null}
            {item.label}
          </button>
        );
        return (
          <span
            className={
              responsive
                ? "flex min-w-0 sm:inline-flex sm:shrink-0"
                : "inline-flex shrink-0"
            }
            key={item.id}
          >
            {item.wrap ? item.wrap(tab) : tab}
          </span>
        );
      })}
    </div>
  );
}
