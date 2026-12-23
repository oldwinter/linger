import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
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
import { useTranslation } from "@/i18n/use-translation";

import { chatHistoryRailMessages as m } from "./chat-history-rail.messages";
import { HistoryRailList } from "./chat-history-rail-list";
import {
  filterPromptEntries,
  type PromptHistoryEntry,
} from "./prompt-projection";
import {
  COMPETING_SURFACE_SELECTOR,
  HISTORY_RAIL_OVERLAY_ATTR,
  HISTORY_RAIL_OWNER_ATTR,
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
  readonly onOverlayElementChange?: (element: HTMLElement | null) => void;
  readonly onPointerEnter?: () => void;
  readonly onPointerLeave?: () => void;
  readonly onSearchFocus?: () => void;
  readonly onSelectEntry: (messageId: string) => void;
  readonly openedByHover?: boolean;
  readonly ownerId?: string;
  readonly ownerTimeline?: HTMLElement | null;
  readonly variant: "popover" | "sheet";
}

const POPOVER_WIDTH_PX = 304;
const POPOVER_GAP_PX = 10;
const VIEWPORT_MARGIN_PX = 12;
const TOP_SAFE_MARGIN_PX = 64;
const OVERLAY_ATTR = { [HISTORY_RAIL_OVERLAY_ATTR]: "true" } as const;

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isImeComposingEvent(event: ReactKeyboardEvent): boolean {
  return Boolean(event.nativeEvent.isComposing || event.keyCode === 229);
}

/**
 * Raycast-restrained floating quick-preview popover (desktop) and modal bottom
 * sheet drawer (narrow/mobile < 768px) sharing one keyboard/search list.
 */
export const ChatHistoryRailPopover = memo(function ChatHistoryRailPopover({
  activeInViewId,
  anchorRef,
  autoFocusSearch,
  entries,
  highlightedId,
  onClose,
  onHighlightChange,
  onOverlayElementChange,
  onPointerEnter,
  onPointerLeave,
  onSearchFocus,
  onSelectEntry,
  openedByHover = false,
  ownerId,
  ownerTimeline = null,
  variant,
}: ChatHistoryRailPopoverProps) {
  const translation = useTranslation();
  const { t } = translation;
  const listboxId = useId();
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const shortcutLabel = useMemo(() => historyRailShortcutLabel(), []);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    onOverlayElementChange?.(dialogRef.current);
    return () => onOverlayElementChange?.(null);
  }, [onOverlayElementChange, variant]);

  // Open mobile bottom sheet via native `<dialog>.showModal()` (with graceful
  // fallback for test environments where showModal is absent).
  useLayoutEffect(() => {
    if (variant !== "sheet") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          dialog.setAttribute("open", "");
        }
      }
    } else {
      dialog.setAttribute("open", "");
    }
    return () => {
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    };
  }, [variant]);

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
    const panel = dialogRef.current;
    if (!panel) return;

    function updatePosition() {
      const currentPanel = dialogRef.current;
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

  useEffect(() => {
    if (!autoFocusSearch && variant !== "sheet") return;
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [autoFocusSearch, variant]);

  useEffect(() => {
    if (!effectiveHighlightedId || !listRef.current) return;
    const row = listRef.current.querySelector<HTMLElement>(
      `[data-prompt-id="${CSS.escape(effectiveHighlightedId)}"]`,
    );
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [effectiveHighlightedId]);

  // Outside pointer dismissal + mobile backdrop dismissal + Escape / Arrow /
  // mobile Tab focus containment. Intentionally NEVER hijacks Enter at document
  // level so focused buttons (Clear filter, prompt rows) activate natively.
  useEffect(() => {
    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (variant === "sheet") {
        if (target === dialogRef.current) {
          onClose({ restoreFocus: true });
        }
        return;
      }
      if (dialogRef.current?.contains(target)) return;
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
      if (variant === "sheet" && event.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = [
          ...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ];
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const focusEl = document.activeElement;
        const inOwnPanel = Boolean(
          (event.target instanceof Node &&
            dialogRef.current?.contains(event.target)) ||
          (focusEl instanceof Node && dialogRef.current?.contains(focusEl)),
        );
        if (!inOwnPanel) {
          const eventEl =
            event.target instanceof HTMLElement &&
            event.target !== document.body &&
            event.target !== document.documentElement
              ? event.target
              : null;
          const el =
            eventEl ?? (focusEl instanceof HTMLElement ? focusEl : null);
          if (el) {
            if (
              el.isContentEditable ||
              el.closest("input, textarea, select, .xterm") ||
              el.closest(COMPETING_SURFACE_SELECTOR)
            ) {
              return;
            }
            const ownColumn =
              ownerTimeline?.closest(".room-chat-column") ?? ownerTimeline;
            const targetColumn = el.closest(".room-chat-column");
            if (targetColumn && ownColumn && targetColumn !== ownColumn) {
              return;
            }
            const inAnchor = Boolean(anchorRef.current?.contains(el));
            if (
              openedByHover &&
              !inAnchor &&
              el !== document.body &&
              el !== document.documentElement &&
              el.matches(FOCUSABLE_SELECTOR)
            ) {
              return;
            }
          }
        }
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
          // Keep roving focus synchronized with visual highlight when focus is
          // inside the prompt list (outside the combobox search input) so
          // pressing Enter always activates the highlighted row.
          if (inOwnPanel && document.activeElement !== searchInputRef.current) {
            const nextRow = listRef.current?.querySelector<HTMLElement>(
              `[data-prompt-id="${CSS.escape(nextEntry.id)}"]`,
            );
            nextRow?.focus({ preventScroll: true });
          }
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
    filteredEntries,
    highlightedIndex,
    onClose,
    onHighlightChange,
    openedByHover,
    ownerTimeline,
    variant,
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
            data-voice-close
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
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-expanded="true"
            aria-label={t(m.searchAriaLabel)}
            autoComplete="off"
            className="h-8 w-full rounded-lg border border-border bg-muted/50 py-1 pr-7 pl-7 text-xs text-foreground placeholder:text-app-placeholder focus:border-ring focus:bg-background focus:outline-none"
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
            spellCheck={false}
            type="text"
            value={query}
          />
          {query.length > 0 ? (
            <button
              aria-label={t(m.clearSearchAria)}
              className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              data-testid="chat-history-rail-clear"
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

      <HistoryRailList
        activeInViewId={activeInViewId}
        effectiveHighlightedId={effectiveHighlightedId}
        filteredEntries={filteredEntries}
        headingId={headingId}
        listboxId={listboxId}
        listRef={listRef}
        nowMs={nowMs}
        onHighlightChange={onHighlightChange}
        onSelectEntry={onSelectEntry}
        onWheel={handleListWheel}
        query={query}
        translation={translation}
      />
    </>
  );

  if (typeof document === "undefined") {
    return null;
  }

  const ownerAttrs = ownerId
    ? { ...OVERLAY_ATTR, [HISTORY_RAIL_OWNER_ATTR]: ownerId }
    : OVERLAY_ATTR;

  if (variant === "sheet") {
    return createPortal(
      <dialog
        {...ownerAttrs}
        aria-labelledby={headingId}
        aria-modal="true"
        className="fixed inset-0 z-50 m-0 flex size-full max-h-none max-w-none flex-col justify-end border-0 bg-transparent p-0 backdrop:bg-black/35 backdrop:backdrop-blur-xs"
        data-testid="chat-history-rail-sheet-dialog"
        onCancel={(event) => {
          event.preventDefault();
          onClose({ restoreFocus: true });
        }}
        ref={dialogRef}
      >
        <div
          className="relative flex max-h-[72dvh] w-full flex-col rounded-t-2xl border-t border-border text-foreground shadow-xl outline-none"
          data-testid="chat-history-rail-sheet"
          style={{
            backgroundColor: "hsl(var(--town-popover) / 0.98)",
            paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))",
          }}
        >
          <div
            aria-hidden="true"
            className="mx-auto mt-2 mb-0.5 h-1 w-9 shrink-0 rounded-full bg-foreground/15"
          />
          {content}
        </div>
      </dialog>,
      document.body,
    );
  }

  return createPortal(
    <dialog
      {...ownerAttrs}
      aria-labelledby={headingId}
      className="app-floating-enter fixed z-50 m-0 flex flex-col rounded-xl border border-border p-0 text-foreground shadow-xl outline-none"
      data-testid="chat-history-rail-popover"
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      open
      ref={dialogRef}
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
    </dialog>,
    document.body,
  );
});
