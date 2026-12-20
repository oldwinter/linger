import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

export function WorkItemMoreMenu({
  children,
  count,
  dialogAction,
}: {
  children: ReactNode;
  count: number;
  dialogAction?: { label: string; open: () => void };
}) {
  const t = useT();
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreFiltersOpen) return;
    function handlePointerDown(event: PointerEvent) {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (moreMenuRef.current?.contains(target)) return;
      if (target.closest("[role='listbox']")) return;
      setMoreFiltersOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (document.querySelector("[role='listbox']")) return;
      event.preventDefault();
      setMoreFiltersOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [moreFiltersOpen]);

  return (
    <div className="relative inline-flex" ref={moreMenuRef}>
      <button
        aria-expanded={moreFiltersOpen}
        aria-haspopup="dialog"
        className={cn(
          "select-pill",
          count > 0 && "border-app-focus/50 bg-app-selected/60 text-app-ink",
        )}
        onClick={() => setMoreFiltersOpen((open) => !open)}
        type="button"
      >
        <span>
          {count > 0 ? t(vm.moreFiltersCount, { count }) : t(vm.moreFilters)}
        </span>
        <Icon icon={ArrowDown01Icon} size={14} />
      </button>
      {moreFiltersOpen ? (
        <div
          aria-label={t(vm.moreFiltersPanel)}
          className="app-popover-card absolute left-0 top-full z-40 mt-1.5 w-60 space-y-3 p-3 sm:left-auto sm:right-0"
          role="dialog"
        >
          {dialogAction && (
            <Button
              className="w-full"
              size="compact"
              aria-haspopup="dialog"
              onClick={() => {
                setMoreFiltersOpen(false);
                dialogAction.open();
              }}
            >
              {dialogAction.label}
            </Button>
          )}
          {children}
        </div>
      ) : null}
    </div>
  );
}
