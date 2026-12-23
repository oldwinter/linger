import {
  Attachment01Icon,
  Cancel01Icon,
  Image01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { HighlightedText } from "@/features/search/search-highlight";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { chatHistoryRailMessages as m } from "./chat-history-rail.messages";
import {
  filterPromptEntries,
  formatPromptRelativeTime,
  type PromptHistoryEntry,
} from "./prompt-projection";
import {
  historyRailShortcutLabel,
  stepHighlightedIndex,
} from "./rail-navigation-state";

export interface ChatHistoryRailPopoverProps {
  readonly activeInViewId: string | null;
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly autoFocusSearch: boolean;
  readonly entries: readonly PromptHistoryEntry[];
  readonly highlightedId: string | null;
  readonly onClose: (options?: { readonly restoreFocus?: boolean }) => void;
  readonly onHighlightChange: (messageId: string | null) => void;
  readonly onPointerEnter?: () => void;
  readonly onPointerLeave?: () => void;
  readonly onSearchFocus?: () => void;
  readonly onSelectEntry: (messageId: string) => void;
  readonly variant: "popover" | "sheet";
}

const POPOVER_WIDTH_PX = 304;
const POPOVER_GAP_PX = 10;
const VIEWPORT_MARGIN_PX = 12;
const TOP_SAFE_MARGIN_PX = 64;

function isImeComposingEvent(event: ReactKeyboardEvent): boolean {
  return Boolean(event.nativeEvent.isComposing || event.keyCode === 229);
}

/**
 * Raycast-restrained floating quick-preview popover (desktop) and responsive
 * bottom sheet drawer (narrow/mobile < 768px) sharing one keyboard/search list.
 */
export const ChatHistoryRailPopover = memo(function ChatHistoryRailPopover({
  activeInViewId,
  anchorRef,
  autoFocusSearch,
  entries,
  highlightedId,
  onClose,
  onHighlightChange,
  onPointerEnter,
  onPointerLeave,
  onSearchFocus,
  onSelectEntry,
  variant,
}: ChatHistoryRailPopoverProps) {
  const translation = useTranslation();
  const { t } = translation;
  const listboxId = useId();
  const headingId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const shortcutLabel = useMemo(() => historyRailShortcutLabel(), []);

  // Keep relative timestamps fresh while the popover remains open.
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const filteredEntries = useMemo(
    () => filterPromptEntries(entries, query),
    [entries, query],
  );

  const effectiveHighlightedId = useMemo(() => {
    if (filteredEntries.length === 0) return null;
    if (
      highlightedId &&
      filteredEntries.some((entry) => entry.id === highlightedId)
    ) {
      return highlightedId;
    }
    if (
      activeInViewId &&
      filteredEntries.some((entry) => entry.id === activeInViewId)
    ) {
      return activeInViewId;
    }
    return filteredEntries[0]!.id;
  }, [activeInViewId, filteredEntries, highlightedId]);

  const highlightedIndex = useMemo(
    () =>
      effectiveHighlightedId
        ? filteredEntries.findIndex(
            (entry) => entry.id === effectiveHighlightedId,
          )
        : -1,
    [effectiveHighlightedId, filteredEntries],
  );

  // Position desktop popover cleanly to the left of the right-edge tick rail.
  useLayoutEffect(() => {
    if (variant !== "popover") return;
    const panel = panelRef.current;
    if (!panel) return;

    function updatePosition() {
      const currentPanel = panelRef.current;
      if (!currentPanel) return;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const anchorRect = anchorRef.current?.getBoundingClientRect();
      const width = Math.min(
        POPOVER_WIDTH_PX,
        Math.max(240, viewportWidth - VIEWPORT_MARGIN_PX * 2),
      );
      currentPanel.style.width = `${width}px`;
      const maxHeight = Math.max(
        220,
        Math.min(420, viewportHeight - TOP_SAFE_MARGIN_PX - VIEWPORT_MARGIN_PX),
      );
      currentPanel.style.maxHeight = `${maxHeight}px`;

      const measuredHeight = Math.min(
        currentPanel.getBoundingClientRect().height || maxHeight,
        maxHeight,
      );
      const rawLeft = anchorRect
        ? anchorRect.left - width - POPOVER_GAP_PX
        : viewportWidth - width - 36;
      const left = Math.max(
        VIEWPORT_MARGIN_PX,
        Math.min(rawLeft, viewportWidth - width - VIEWPORT_MARGIN_PX),
      );
      const anchorMidY = anchorRect
        ? anchorRect.top + anchorRect.height / 2
        : viewportHeight / 2;
      const rawTop = anchorMidY - measuredHeight / 2;
      const top = Math.max(
        TOP_SAFE_MARGIN_PX,
        Math.min(rawTop, viewportHeight - measuredHeight - VIEWPORT_MARGIN_PX),
      );
      currentPanel.style.left = `${Math.round(left)}px`;
      currentPanel.style.top = `${Math.round(top)}px`;
    }

    updatePosition();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(updatePosition)
        : null;
    if (observer) {
      observer.observe(panel);
      if (anchorRef.current) observer.observe(anchorRef.current);
    }
    window.addEventListener("resize", updatePosition);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
    };
  }, [anchorRef, filteredEntries.length, variant]);

  // Focus search input when opened via keyboard shortcut or mobile sheet.
  useEffect(() => {
    if (!autoFocusSearch && variant !== "sheet") return;
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [autoFocusSearch, variant]);

  // Keep keyboard-selected row scrolled into view inside the popover list.
  useEffect(() => {
    if (!effectiveHighlightedId || !listRef.current) return;
    const row = listRef.current.querySelector<HTMLElement>(
      `[data-prompt-id="${CSS.escape(effectiveHighlightedId)}"]`,
    );
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [effectiveHighlightedId]);

  // Close on outside click or global Escape while open.
  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose({ restoreFocus: false });
    }

    function onDocumentKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose({ restoreFocus: true });
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        // Handle arrows when popover is hovered/open even before search input
        // receives focus, unless focus sits inside another unrelated input.
        const target = event.target;
        const inOwnPanel =
          target instanceof Node && Boolean(panelRef.current?.contains(target));
        const inOtherField =
          !inOwnPanel &&
          target instanceof HTMLElement &&
          (target.isContentEditable ||
            Boolean(target.closest("input, textarea, select, .xterm")));
        if (inOtherField) return;
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIdx = stepHighlightedIndex(
          highlightedIndex,
          delta,
          filteredEntries.length,
        );
        const nextEntry = filteredEntries[nextIdx];
        if (nextEntry) {
          onHighlightChange(nextEntry.id);
        }
        return;
      }
      if (event.key === "Enter") {
        const target = event.target;
        const inOwnPanel =
          target instanceof Node && Boolean(panelRef.current?.contains(target));
        if (!inOwnPanel) return;
        if (effectiveHighlightedId) {
          event.preventDefault();
          event.stopPropagation();
          onSelectEntry(effectiveHighlightedId);
        }
      }
    }

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onDocumentKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onDocumentKeyDown, true);
    };
  }, [
    anchorRef,
    effectiveHighlightedId,
    filteredEntries,
    highlightedIndex,
    onClose,
    onHighlightChange,
    onSelectEntry,
  ]);

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEvent(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIdx = stepHighlightedIndex(
        highlightedIndex,
        delta,
        filteredEntries.length,
      );
      const nextEntry = filteredEntries[nextIdx];
      if (nextEntry) {
        onHighlightChange(nextEntry.id);
      }
    } else if (event.key === "Enter") {
      if (effectiveHighlightedId) {
        event.preventDefault();
        event.stopPropagation();
        onSelectEntry(effectiveHighlightedId);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose({ restoreFocus: true });
    }
  };

  const handleListWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const list = listRef.current;
    if (!list || filteredEntries.length <= 1) return;
    // When the list fits without a scrollbar, wheeling steps the active highlight.
    if (
      list.scrollHeight <= list.clientHeight + 2 &&
      Math.abs(event.deltaY) >= 4
    ) {
      event.preventDefault();
      const nextIdx = stepHighlightedIndex(
        highlightedIndex,
        event.deltaY > 0 ? 1 : -1,
        filteredEntries.length,
      );
      const nextEntry = filteredEntries[nextIdx];
      if (nextEntry) onHighlightChange(nextEntry.id);
    }
  };

  const isFiltering = query.trim().length > 0;
  const activeOptionDomId = effectiveHighlightedId
    ? `${listboxId}-opt-${effectiveHighlightedId}`
    : undefined;

  const content = (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2
            className="truncate text-xs font-medium text-foreground"
            id={headingId}
          >
            {t(m.heading)}
          </h2>
          <span
            aria-live="polite"
            className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground tabular-nums"
            data-testid="chat-history-rail-count"
          >
            {isFiltering
              ? t(m.countFiltered, {
                  shown: filteredEntries.length,
                  total: entries.length,
                })
              : entries.length}
          </span>
        </div>
        {variant === "popover" ? (
          <kbd className="shrink-0 rounded border border-border bg-muted/70 px-1.5 py-0.5 font-sans text-2xs text-muted-foreground">
            {shortcutLabel}
          </kbd>
        ) : (
          <button
            aria-label={t(m.closeButtonAria)}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            onClick={() => onClose({ restoreFocus: true })}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={15} />
          </button>
        )}
      </div>

      <div className="shrink-0 px-2.5 pb-2">
        <div className="relative flex items-center">
          <Icon
            className="pointer-events-none absolute left-2.5 text-muted-foreground"
            icon={Search01Icon}
            size={13}
          />
          <input
            aria-activedescendant={activeOptionDomId}
            aria-controls={listboxId}
            aria-label={t(m.searchAriaLabel)}
            autoComplete="off"
            className="h-8 w-full rounded-lg border border-border bg-muted/50 py-1 pr-7 pl-7 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:bg-background focus:outline-none"
            data-testid="chat-history-rail-search"
            onChange={(event) => {
              setQuery(event.target.value);
              onSearchFocus?.();
            }}
            onFocus={() => onSearchFocus?.()}
            onKeyDown={handleSearchKeyDown}
            placeholder={t(m.searchPlaceholder)}
            ref={searchInputRef}
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            spellCheck={false}
            type="text"
            value={query}
          />
          {query.length > 0 ? (
            <button
              aria-label={t(m.clearSearchAria)}
              className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground motion-reduce:transition-none"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus({ preventScroll: true });
              }}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </div>
      </div>

      <div
        aria-labelledby={headingId}
        className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2"
        id={listboxId}
        onWheel={handleListWheel}
        ref={listRef}
        role="listbox"
      >
        {filteredEntries.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center gap-1 px-3 py-6 text-center"
            data-testid="chat-history-rail-empty"
          >
            <p className="text-xs font-medium text-foreground">
              {t(m.emptyMatches)}
            </p>
            <p className="text-2xs text-muted-foreground">
              {t(m.emptyMatchesHint)}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {filteredEntries.map((entry) => {
              const isHighlighted = entry.id === effectiveHighlightedId;
              const isInView = entry.id === activeInViewId;
              const relativeTime = isHighlighted
                ? formatPromptRelativeTime(entry.createdAt, nowMs, translation)
                : "";
              return (
                <button
                  aria-label={t(m.jumpToPromptAria, {
                    index: entry.index,
                    preview: entry.preview,
                  })}
                  aria-selected={isHighlighted}
                  className={cn(
                    "group flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                    isHighlighted
                      ? "bg-accent text-foreground"
                      : "text-foreground/85 hover:bg-accent/70 hover:text-foreground",
                  )}
                  data-active-in-view={isInView}
                  data-highlighted={isHighlighted}
                  data-prompt-id={entry.id}
                  id={`${listboxId}-opt-${entry.id}`}
                  key={entry.id}
                  onClick={() => onSelectEntry(entry.id)}
                  onMouseEnter={() => onHighlightChange(entry.id)}
                  role="option"
                  type="button"
                >
                  <span className="mt-1 flex w-4 shrink-0 items-center justify-center">
                    {isInView ? (
                      <span
                        aria-label={t(m.currentInViewLabel)}
                        className="size-1.5 rounded-full bg-foreground/80"
                        data-testid="chat-history-rail-in-view-dot"
                      />
                    ) : (
                      <span className="text-2xs leading-none text-muted-foreground tabular-nums">
                        {entry.index}
                      </span>
                    )}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="flex items-start justify-between gap-2">
                      <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-5 break-words">
                        {entry.kind === "image" ? (
                          <Icon
                            className="mr-1 inline-block align-[-2px] text-muted-foreground"
                            icon={Image01Icon}
                            size={12}
                          />
                        ) : entry.kind === "attachment" ? (
                          <Icon
                            className="mr-1 inline-block align-[-2px] text-muted-foreground"
                            icon={Attachment01Icon}
                            size={12}
                          />
                        ) : null}
                        <HighlightedText query={query} text={entry.preview} />
                      </span>
                      {relativeTime ? (
                        <time
                          className="mt-0.5 shrink-0 whitespace-nowrap text-2xs text-muted-foreground tabular-nums"
                          data-testid="chat-history-rail-timestamp"
                          dateTime={entry.createdAt}
                        >
                          {relativeTime}
                        </time>
                      ) : null}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </>
  );

  if (typeof document === "undefined") {
    return null;
  }

  if (variant === "sheet") {
    return createPortal(
      <div
        className="fixed inset-0 z-50 flex flex-col justify-end md:hidden"
        data-testid="chat-history-rail-sheet-backdrop"
      >
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-black/35 backdrop-blur-xs"
          onClick={() => onClose({ restoreFocus: true })}
        />
        <div
          aria-labelledby={headingId}
          aria-modal="true"
          className="relative z-10 flex max-h-[72dvh] w-full flex-col rounded-t-2xl border-t border-border text-foreground shadow-xl outline-none"
          data-testid="chat-history-rail-sheet"
          ref={panelRef}
          role="dialog"
          style={{
            backgroundColor: "hsl(var(--town-popover) / 0.98)",
            paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))",
          }}
          tabIndex={-1}
        >
          <div
            aria-hidden="true"
            className="mx-auto mt-2 mb-0.5 h-1 w-9 shrink-0 rounded-full bg-foreground/15"
          />
          {content}
        </div>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      aria-labelledby={headingId}
      className="app-floating-enter fixed z-50 flex flex-col rounded-xl border border-border text-foreground shadow-xl outline-none"
      data-testid="chat-history-rail-popover"
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      ref={panelRef}
      role="dialog"
      style={{
        WebkitBackdropFilter: "blur(18px) saturate(1.25)",
        backdropFilter: "blur(18px) saturate(1.25)",
        backgroundColor: "hsl(var(--town-popover) / 0.96)",
      }}
      tabIndex={-1}
    >
      {/* Invisible pointer bridge connecting popover's right edge to the rail */}
      <span
        aria-hidden="true"
        className="pointer-events-auto absolute top-0 -right-4 bottom-0 w-4"
        data-testid="chat-history-rail-hover-bridge"
        onMouseEnter={onPointerEnter}
        onPointerEnter={onPointerEnter}
      />
      {content}
    </div>,
    document.body,
  );
});
