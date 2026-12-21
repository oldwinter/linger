import { useEffect, useRef } from "react";

import { useT } from "@/i18n/use-translation";

import { libraryMessages as m } from "./library.messages";

export type LibraryQuickFilter = "large" | "assistant" | "unlinked";

export const LARGE_FILE_THRESHOLD_BYTES = 5 * 1024 * 1024;

export function LibraryQuickFilterPills({
  activeFilters,
  onToggleFilter,
  showAssistantFilter,
}: {
  activeFilters: ReadonlySet<LibraryQuickFilter>;
  onToggleFilter: (filter: LibraryQuickFilter) => void;
  showAssistantFilter: boolean;
}) {
  const t = useT();
  const pills: Array<{ id: LibraryQuickFilter; label: string }> = [
    { id: "large", label: t(m.filterLargeFiles) },
    ...(showAssistantFilter
      ? [{ id: "assistant" as const, label: t(m.filterAssistantOutputs) }]
      : []),
    { id: "unlinked", label: t(m.filterUnlinked) },
  ];

  return (
    <div
      aria-label={t(m.quickFilters)}
      className="flex flex-wrap items-center gap-1.5"
      role="group"
    >
      {pills.map((pill) => {
        const active = activeFilters.has(pill.id);
        return (
          <button
            aria-pressed={active}
            className={
              active
                ? "inline-flex h-7 items-center rounded-full border border-foreground/30 bg-foreground px-2.5 text-xs font-medium text-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                : "inline-flex h-7 items-center rounded-full border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            }
            key={pill.id}
            onClick={() => onToggleFilter(pill.id)}
            type="button"
          >
            {pill.label}
          </button>
        );
      })}
    </div>
  );
}

export function LibrarySelectAllBar({
  onToggleAll,
  selectAllState,
  selectedCount,
  totalSelectable,
}: {
  onToggleAll: () => void;
  selectAllState: "none" | "some" | "all";
  selectedCount: number;
  totalSelectable: number;
}) {
  const t = useT();
  const checkboxRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (checkboxRef.current) {
      checkboxRef.current.indeterminate = selectAllState === "some";
    }
  }, [selectAllState]);

  if (totalSelectable === 0) return null;

  return (
    <div className="library-select-all-bar mb-1.5 flex items-center gap-3 px-3 py-1 text-xs text-app-muted">
      <label className="inline-flex cursor-pointer items-center gap-2.5 select-none hover:text-app-ink">
        <input
          aria-label={
            selectAllState === "all" ? t(m.deselectAll) : t(m.selectAll)
          }
          checked={selectAllState === "all"}
          className="size-4 shrink-0 accent-primary"
          onChange={onToggleAll}
          ref={checkboxRef}
          type="checkbox"
        />
        <span>
          {selectedCount > 0
            ? t(m.selectedCount, { count: selectedCount })
            : t(m.selectAll)}
        </span>
      </label>
    </div>
  );
}
