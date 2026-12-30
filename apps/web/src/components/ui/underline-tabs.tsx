import "@/app/library-surface.css";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { useTabIndicator } from "@/components/ui/tab-indicator";
import { cn } from "@/lib/cn";

/** Page-level views as a row of tabs with a sliding underline. */
export function UnderlineTabs<K extends string>({
  className,
  items,
  label,
  onChange,
  value,
}: {
  className?: string;
  items: readonly { id: K; label: string }[];
  label: string;
  onChange: (id: K) => void;
  value: K;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [maskImage, setMaskImage] = useState<string>();
  const [marginLeft, setMarginLeft] = useState<number>();
  const selectedIndex = items.findIndex((item) => item.id === value);
  const hasSelected = selectedIndex >= 0;

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const updateMask = () => {
      const fadePx = Math.min(24, Math.floor(row.clientWidth / 3));
      const left = row.scrollLeft > 1;
      const right = row.scrollWidth - row.clientWidth - row.scrollLeft > 1;
      const start = left ? `transparent, black ${fadePx}px` : "black";
      const end = right
        ? `black ${row.clientWidth - fadePx}px, transparent`
        : "black";
      setMaskImage(
        left || right
          ? `linear-gradient(to right, ${start}, ${end})`
          : undefined,
      );
    };
    const measure = () => {
      const first = buttonRefs.current[0];
      const padding = first
        ? Number.parseFloat(getComputedStyle(first).paddingLeft)
        : 0;
      setMarginLeft(padding > 0 ? -padding : undefined);
      updateMask();
    };
    measure();
    row.addEventListener("scroll", updateMask, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(row);
    for (const button of buttonRefs.current) {
      if (button) observer?.observe(button);
    }
    return () => {
      row.removeEventListener("scroll", updateMask);
      observer?.disconnect();
    };
  }, [items]);

  const { tabRef, indicator } = useTabIndicator(value);

  useEffect(() => {
    if (selectedIndex < 0) return;
    buttonRefs.current[selectedIndex]?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [selectedIndex, items.length]);

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (items.length === 0) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % items.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = items[nextIndex];
    if (!target) return;
    buttonRefs.current[nextIndex]?.focus();
    onChange(target.id);
  }

  return (
    <div
      aria-label={label}
      className={cn(
        // Tabs that do not fit scroll sideways; the bar under them would read
        // as part of the underline, so it stays hidden.
        "workspace-file-tabs relative flex max-w-full overflow-x-auto sm:gap-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        className,
      )}
      ref={rowRef}
      role="tablist"
      style={{
        marginLeft,
        maskImage,
        WebkitMaskImage: maskImage,
        scrollPaddingInline: 24,
      }}
    >
      {items.map((item, index) => {
        const selected = item.id === value;
        const bindIndicator = tabRef(item.id);
        return (
          <button
            aria-selected={selected}
            className="workspace-view-tab inline-flex min-h-10 min-w-8 shrink-0 items-center gap-1.5 whitespace-nowrap px-1.5 text-[13px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:h-9 sm:px-3 sm:text-sm"
            key={item.id}
            onClick={() => onChange(item.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            ref={(node) => {
              buttonRefs.current[index] = node;
              bindIndicator(node);
            }}
            role="tab"
            tabIndex={selected || (!hasSelected && index === 0) ? 0 : -1}
            type="button"
          >
            {item.label}
          </button>
        );
      })}
      {indicator}
    </div>
  );
}
