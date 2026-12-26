import { memo, useLayoutEffect, useRef } from "react";
import {
  type NavigateFunction,
  useInRouterContext,
  useNavigate,
} from "react-router";

import { useT } from "@/i18n/use-translation";

import { formatRearviewClockOnly, type RearviewEntry } from "./rearview-client";
import {
  formatHumanRearviewChain,
  receiptBadgeClassName,
  receiptBadgeLabel,
} from "./rearview-labels";
import { rearviewMessages as m } from "./rearview.messages";
import type { AtRearviewMenuState } from "./use-at-rearview-mentions";

function AtRearviewRouterBridge({
  onRegister,
}: {
  readonly onRegister: (navigate: NavigateFunction | null) => void;
}) {
  const navigate = useNavigate();
  useLayoutEffect(() => {
    onRegister(navigate);
    return () => onRegister(null);
  }, [navigate, onRegister]);
  return null;
}

const RearviewOptionRow = memo(function RearviewOptionRow({
  active,
  entry,
  id,
  index,
  onSelect,
  onSelectionChange,
}: {
  readonly active: boolean;
  readonly entry: RearviewEntry;
  readonly id: string;
  readonly index: number;
  readonly onSelect: (entry: RearviewEntry) => void;
  readonly onSelectionChange: (index: number) => void;
}) {
  const t = useT();
  const humanChain = formatHumanRearviewChain(entry.c, t);
  const clock = formatRearviewClockOnly(entry.t);

  return (
    <button
      aria-label={`${entry.i} ${clock} ${receiptBadgeLabel(entry.m, t)} ${humanChain}`}
      aria-selected={active}
      className={`flex min-h-[44px] w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        active ? "bg-app-selected" : "hover:bg-app-hover"
      }`}
      data-testid={`at-rearview-option-${entry.i}`}
      id={id}
      onClick={() => onSelect(entry)}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => onSelectionChange(index)}
      role="option"
      tabIndex={-1}
      title={entry.c}
      type="button"
    >
      <span
        aria-hidden="true"
        className={`grid size-6 shrink-0 place-items-center rounded-md border font-mono text-xs font-semibold ${receiptBadgeClassName(entry.m)}`}
      >
        {entry.m}
      </span>
      <span className="min-w-0 flex-1 overflow-hidden">
        <span className="block truncate text-xs font-medium text-app-ink">
          {humanChain}
        </span>
        <span className="block truncate font-mono text-[11px] tabular-nums text-app-subtle">
          {entry.i} · {clock}
        </span>
      </span>
      <span className="shrink-0 rounded-[5px] bg-app-surface-soft px-1.5 py-0.5 text-[10px] leading-[14px] font-medium text-app-muted">
        {receiptBadgeLabel(entry.m, t)}
      </span>
    </button>
  );
});

/**
 * Renders local Rearview trail entries inside the composer `@` picker when the
 * user types `@\u8db3\u8ff9`, `@\u5012\u540e\u955c`, `@rearview`, or `@rv_*`.
 */
export function AtRearviewList({
  state,
}: {
  readonly state: AtRearviewMenuState;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const containerRef = useRef<HTMLDivElement>(null);

  const {
    activeIndex,
    desktopAvailable,
    entries,
    hasContent,
    isLoading,
    listId,
    offset,
    onSelectionChange,
    registerNavigate,
    selectEntry,
  } = state;

  useLayoutEffect(() => {
    if (activeIndex < offset || entries.length === 0) return;
    const container = containerRef.current;
    if (!container) return;
    const listbox = container.closest('[role="listbox"]');
    if (!(listbox instanceof HTMLElement)) return;
    const activeButton = container.querySelector<HTMLElement>(
      `#${CSS.escape(`${listId}-${activeIndex}`)}`,
    );
    if (!activeButton) return;
    const bounds = listbox.getBoundingClientRect();
    const selected = activeButton.getBoundingClientRect();
    if (selected.top < bounds.top) {
      listbox.scrollTop += selected.top - bounds.top;
    } else if (selected.bottom > bounds.bottom) {
      listbox.scrollTop += selected.bottom - bounds.bottom;
    }
  }, [activeIndex, entries.length, listId, offset]);

  const routerBridge = inRouter ? (
    <AtRearviewRouterBridge onRegister={registerNavigate} />
  ) : null;

  if (!hasContent) {
    return routerBridge;
  }

  return (
    <div
      className={
        offset > 0
          ? "mt-1.5 min-w-0 border-t border-app-border/60 pt-1.5"
          : "min-w-0"
      }
      data-testid="at-rearview-picker-section"
      ref={containerRef}
    >
      {routerBridge}
      <div className="flex items-center justify-between gap-2 px-2 py-1">
        <span className="truncate text-[11px] font-medium text-app-muted">
          {t(m.mentionSectionHeading)}
        </span>
        <span className="shrink-0 text-[10px] text-app-subtle">
          {t(m.mentionHint)}
        </span>
      </div>

      {!desktopAvailable ? (
        <p
          className="px-2.5 py-2 text-xs text-app-muted"
          data-testid="at-rearview-desktop-only"
          role="status"
        >
          {t(m.mentionDesktopOnly)}
        </p>
      ) : isLoading && entries.length === 0 ? (
        <p className="px-2.5 py-2 text-xs text-app-muted" role="status">
          {t(m.drawerLoadingMoreAction)}
        </p>
      ) : entries.length === 0 ? (
        <p className="px-2.5 py-2 text-xs text-app-muted" role="status">
          {t(m.mentionEmpty)}
        </p>
      ) : (
        <div className="flex flex-col gap-0.5">
          {entries.map((entry, index) => (
            <RearviewOptionRow
              active={offset + index === activeIndex}
              entry={entry}
              id={`${listId}-${offset + index}`}
              index={offset + index}
              key={entry.i}
              onSelect={selectEntry}
              onSelectionChange={onSelectionChange}
            />
          ))}
        </div>
      )}
    </div>
  );
}
