import {
  Add01Icon,
  Cancel01Icon,
  ListFilterIcon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { suppressFollowUpClick as suppressMenuOutsideClick } from "@/components/ui/suppress-follow-up-click";
import { crewEntryMessages as cm } from "@/features/crew/crew-entry.messages";
import type { HelperSidebarGrouping } from "@/features/helpers/profile";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { roomListMessages as m } from "../room-list.messages";
import type { RoomFilterMode } from "../room-unread-filter";
import type { RoomSidebarSortMode } from "./sidebar-organization-storage";

export interface SidebarFilterCounts {
  readonly mentions: number;
  readonly running: number;
  readonly unread: number;
}

const FILTER_OPTIONS: readonly {
  readonly label:
    | typeof m.filterAll
    | typeof m.filterUnread
    | typeof m.filterMentions
    | typeof m.filterRunning;
  readonly mode: RoomFilterMode;
  readonly shortcut: "1" | "2" | "3" | "4";
  readonly title:
    | typeof m.showAllRooms
    | typeof m.showUnreadRooms
    | typeof m.showMentionRooms
    | typeof m.showRunningRooms;
}[] = [
  {
    label: m.filterAll,
    mode: "all",
    shortcut: "1",
    title: m.showAllRooms,
  },
  {
    label: m.filterUnread,
    mode: "unread",
    shortcut: "2",
    title: m.showUnreadRooms,
  },
  {
    label: m.filterMentions,
    mode: "mentions",
    shortcut: "3",
    title: m.showMentionRooms,
  },
  {
    label: m.filterRunning,
    mode: "running",
    shortcut: "4",
    title: m.showRunningRooms,
  },
];

const SORT_MODES: readonly {
  readonly label:
    | typeof m.sortModeDefault
    | typeof m.sortModeRunningFirst
    | typeof m.sortModeManual;
  readonly mode: RoomSidebarSortMode;
}[] = [
  { label: m.sortModeDefault, mode: "default" },
  { label: m.sortModeRunningFirst, mode: "running-first" },
  { label: m.sortModeManual, mode: "manual" },
];

const HELPER_GROUPINGS: readonly {
  readonly grouping: HelperSidebarGrouping;
  readonly label:
    | typeof helperUiMsg.groupByDefault
    | typeof helperUiMsg.groupByPurpose
    | typeof helperUiMsg.groupByComputer;
}[] = [
  { grouping: "default", label: helperUiMsg.groupByDefault },
  { grouping: "purpose", label: helperUiMsg.groupByPurpose },
  { grouping: "computer", label: helperUiMsg.groupByComputer },
];

const SHORTCUT_TO_FILTER: Readonly<Record<string, RoomFilterMode>> = {
  "1": "all",
  "2": "unread",
  "3": "mentions",
  "4": "running",
};

const ACTIVE_CHIP_TONE_CLASS: Readonly<Record<"info" | "running", string>> = {
  info: cn(
    "border-(--app-card-info-border)",
    "bg-(--app-card-info-surface)",
    "text-(--app-card-info-text)",
  ),
  running: cn(
    "border-(--app-status-success-border)",
    "bg-(--app-status-success-surface)",
    "text-(--app-status-success-text)",
  ),
};

const RUNNING_PULSE_DOT_CLASS =
  "size-1.5 shrink-0 rounded-full bg-app-success motion-safe:animate-pulse";

const MENU_GAP = 6;
const MENU_MARGIN = 8;
const DEFAULT_POPOVER_WIDTH = 236;

function formatCompactCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

function countForFilterMode(
  mode: RoomFilterMode,
  counts: SidebarFilterCounts,
): number {
  switch (mode) {
    case "unread":
      return counts.unread;
    case "mentions":
      return counts.mentions;
    case "running":
      return counts.running;
    case "all":
      return 0;
  }
}

function isViewportScrollTarget(target: EventTarget | null): boolean {
  return (
    target === window ||
    target === document ||
    target === document.documentElement ||
    target === document.body
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

function menuSize(menu: HTMLElement | null) {
  if (!menu) return undefined;
  const bounds = menu.getBoundingClientRect();
  return {
    height: menu.offsetHeight || bounds.height,
    width: menu.offsetWidth || bounds.width,
  };
}

function computePopoverPosition(
  triggerRect: DOMRect,
  popoverRect: Pick<DOMRect, "height" | "width"> | undefined,
  containerLeft?: number,
): { left: number; side: "bottom" | "top"; top: number } {
  const width = popoverRect?.width || DEFAULT_POPOVER_WIDTH;
  const height = popoverRect?.height || 0;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const maxLeft = Math.max(MENU_MARGIN, vw - width - MENU_MARGIN);
  const minLeft = Math.min(
    maxLeft,
    Math.max(
      MENU_MARGIN,
      containerLeft !== undefined ? Math.round(containerLeft) + 4 : MENU_MARGIN,
    ),
  );
  const left = Math.max(minLeft, Math.min(triggerRect.right - width, maxLeft));
  const below = triggerRect.bottom + MENU_GAP;
  const fitsBelow = height === 0 || below + height <= vh - MENU_MARGIN;
  const rawTop = fitsBelow
    ? below
    : Math.max(MENU_MARGIN, triggerRect.top - height - MENU_GAP);
  const top = Math.max(
    MENU_MARGIN,
    Math.min(rawTop, vh - height - MENU_MARGIN),
  );
  return {
    left,
    side: rawTop < triggerRect.top ? "top" : "bottom",
    top,
  };
}

function useFilterSortPopover({
  closeMenu,
  filterMode,
  menuRef,
  onSelectFilterShortcut,
  open,
  triggerRef,
}: {
  closeMenu: (options?: { restoreFocus?: boolean }) => void;
  filterMode: RoomFilterMode;
  menuRef: RefObject<HTMLDivElement | null>;
  onSelectFilterShortcut: (mode: RoomFilterMode) => void;
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const [menuSide, setMenuSide] = useState<"bottom" | "top">("bottom");

  const closeMenuFromListener = useEffectEvent(
    (options?: { restoreFocus?: boolean }) => closeMenu(options),
  );
  const selectFilterFromShortcut = useEffectEvent((mode: RoomFilterMode) => {
    onSelectFilterShortcut(mode);
  });

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const anchorRect = triggerRef.current?.getBoundingClientRect();
      if (!anchorRect) return;
      const sidebarNav = triggerRef.current?.closest("nav");
      const next = computePopoverPosition(
        anchorRect,
        menuSize(menuRef.current),
        sidebarNav?.getBoundingClientRect().left,
      );
      setPosition({ left: next.left, top: next.top });
      setMenuSide(next.side);
    };
    updatePosition();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(updatePosition);
    if (menuRef.current) observer?.observe(menuRef.current);
    return () => observer?.disconnect();
  }, [menuRef, open, triggerRef]);

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && menu.contains(active)) {
      return;
    }
    const target =
      menu.querySelector<HTMLButtonElement>(
        `[data-filter-mode="${filterMode}"]:not(:disabled)`,
      ) ??
      menu.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)',
      );
    target?.focus({ preventScroll: true });
  }, [filterMode, menuRef, open]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !triggerRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        if ((event.button ?? 0) === 0) suppressMenuOutsideClick(event);
        closeMenuFromListener();
      }
    };
    const closeOnViewportLayoutChange = (event?: Event) => {
      if (event?.type === "scroll" && !isViewportScrollTarget(event.target)) {
        return;
      }
      closeMenuFromListener();
    };
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (menuRef.current?.contains(event.target as Node)) return;
        event.preventDefault();
        closeMenuFromListener({ restoreFocus: true });
        return;
      }
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableTarget(event.target)
      ) {
        const shortcutFilter = SHORTCUT_TO_FILTER[event.key];
        if (shortcutFilter) {
          event.preventDefault();
          event.stopPropagation();
          selectFilterFromShortcut(shortcutFilter);
        }
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", handleDocumentKeyDown);
    window.addEventListener("resize", closeOnViewportLayoutChange);
    window.addEventListener("scroll", closeOnViewportLayoutChange, true);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", handleDocumentKeyDown);
      window.removeEventListener("resize", closeOnViewportLayoutChange);
      window.removeEventListener("scroll", closeOnViewportLayoutChange, true);
    };
  }, [menuRef, open, triggerRef]);

  return { menuSide, position };
}

export function SidebarFilterSortMenu({
  counts,
  filterMode,
  helperGrouping = "default",
  onChangeFilterMode,
  onChangeHelperGrouping,
  onChangeSortMode,
  onCreateSection,
  onOpenChange,
  onOrganizeCrew,
  open: controlledOpen,
  sortMode,
}: {
  counts: SidebarFilterCounts;
  filterMode: RoomFilterMode;
  helperGrouping?: HelperSidebarGrouping;
  onChangeFilterMode: (mode: RoomFilterMode) => void;
  onChangeHelperGrouping?: (grouping: HelperSidebarGrouping) => void;
  onChangeSortMode: (mode: RoomSidebarSortMode) => void;
  onCreateSection: () => void;
  onOpenChange?: (open: boolean) => void;
  onOrganizeCrew?: () => void;
  open?: boolean;
  sortMode: RoomSidebarSortMode;
}) {
  const t = useT();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean | ((current: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(open) : next;
    if (controlledOpen === undefined) setUncontrolledOpen(resolved);
    if (resolved !== open) onOpenChange?.(resolved);
  };

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const activeFilterOption =
    FILTER_OPTIONS.find((option) => option.mode === filterMode) ??
    FILTER_OPTIONS[0]!;
  const activeSortOption =
    SORT_MODES.find((option) => option.mode === sortMode) ?? SORT_MODES[0]!;
  const triggerLabel = t(m.filterAndSortCurrent, {
    filter: t(activeFilterOption.label),
    sort: t(activeSortOption.label),
  });
  const isModified =
    filterMode !== "all" ||
    sortMode !== "default" ||
    helperGrouping !== "default";
  const signalDotTone: "running" | "unread" | null =
    filterMode === "all"
      ? counts.running > 0
        ? "running"
        : counts.unread > 0 || counts.mentions > 0
          ? "unread"
          : null
      : null;

  function closeMenu(options?: { restoreFocus?: boolean }) {
    setOpen(false);
    if (options?.restoreFocus) {
      triggerRef.current?.focus();
    }
  }

  const { menuSide, position } = useFilterSortPopover({
    closeMenu,
    filterMode,
    menuRef,
    onSelectFilterShortcut: (mode) => {
      onChangeFilterMode(mode);
      closeMenu({ restoreFocus: true });
    },
    open,
    triggerRef,
  });

  function focusHoveredItem(target: HTMLButtonElement) {
    if (target.disabled) return;
    if (menuRef.current?.contains(document.activeElement)) {
      target.focus({ preventScroll: true });
    }
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu({ restoreFocus: true });
      return;
    }
    if (event.key === "Tab") {
      closeMenu();
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey) {
      const shortcutFilter = SHORTCUT_TO_FILTER[event.key];
      if (shortcutFilter) {
        event.preventDefault();
        event.stopPropagation();
        onChangeFilterMode(shortcutFilter);
        closeMenu({ restoreFocus: true });
        return;
      }
    }
    const direction =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const isHome = event.key === "Home";
    const isEnd = event.key === "End";
    if (!direction && !isHome && !isEnd) return;
    const menu = menuRef.current;
    if (!menu) return;
    const enabled = Array.from(
      menu.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)',
      ),
    );
    if (enabled.length === 0) return;
    event.preventDefault();
    if (isHome) {
      enabled[0]?.focus();
      return;
    }
    if (isEnd) {
      enabled[enabled.length - 1]?.focus();
      return;
    }
    const current = enabled.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    const next =
      current === -1
        ? direction > 0
          ? 0
          : enabled.length - 1
        : (current + direction + enabled.length) % enabled.length;
    enabled[next]?.focus();
  }

  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={triggerLabel}
        className={buttonClassName({
          className: cn(
            "border-0",
            open || isModified ? "bg-app-hover text-app-ink" : "text-app-muted",
          ),
          size: "icon",
          tone: "ghost",
        })}
        data-testid="sidebar-filter-sort-trigger"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setOpen((current) => !current);
        }}
        ref={triggerRef}
        title={t(m.filterAndSort)}
        type="button"
      >
        <Icon icon={ListFilterIcon} size={15} />
        {signalDotTone ? (
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute top-1.5 right-1.5 size-[5px] rounded-full ring-[1.5px] ring-card",
              signalDotTone === "running" ? "bg-app-success" : "bg-app-info",
            )}
            data-signal-tone={signalDotTone}
            data-testid="sidebar-filter-signal-dot"
          />
        ) : null}
      </button>
      {open
        ? createPortal(
            <>
              <div
                aria-hidden="true"
                className="app-menu-scrim"
                onPointerDown={() => closeMenu()}
              />
              {/* eslint-disable-next-line jsx-a11y/interactive-supports-focus -- composite menu widget: focus is managed on its child menu items */}
              <div
                aria-label={t(m.filterAndSort)}
                className="town-dropdown-enter room-nav-action-menu fixed z-[100] w-[236px]! max-w-[calc(100vw-16px)]"
                data-side={menuSide}
                data-testid="sidebar-filter-sort-popover"
                onKeyDown={handleMenuKeyDown}
                ref={menuRef}
                role="menu"
                style={position}
              >
                <SidebarFilterSortPopoverContent
                  counts={counts}
                  filterMode={filterMode}
                  helperGrouping={helperGrouping}
                  onCreateSection={() => {
                    closeMenu({ restoreFocus: true });
                    onCreateSection();
                  }}
                  onHoverFocus={focusHoveredItem}
                  onOrganizeCrew={
                    onOrganizeCrew
                      ? () => {
                          closeMenu({ restoreFocus: true });
                          onOrganizeCrew();
                        }
                      : undefined
                  }
                  onSelectFilter={(mode) => {
                    onChangeFilterMode(mode);
                    closeMenu({ restoreFocus: true });
                  }}
                  onSelectHelperGrouping={
                    onChangeHelperGrouping
                      ? (grouping) => {
                          onChangeHelperGrouping(grouping);
                          closeMenu({ restoreFocus: true });
                        }
                      : undefined
                  }
                  onSelectSort={(mode) => {
                    onChangeSortMode(mode);
                    closeMenu({ restoreFocus: true });
                  }}
                  sortMode={sortMode}
                />
              </div>
            </>,
            triggerRef.current?.closest("dialog[open]") ?? document.body,
          )
        : null}
    </>
  );
}

function SidebarPopoverRadioOption({
  dataAttr,
  label,
  onHoverFocus,
  onSelect,
  selected,
}: {
  dataAttr: Record<string, string>;
  label: string;
  onHoverFocus: (target: HTMLButtonElement) => void;
  onSelect: () => void;
  selected: boolean;
}) {
  return (
    <button
      aria-checked={selected}
      className={cn(
        "room-nav-action-item text-foreground",
        selected && "bg-foreground/[0.06] font-medium",
      )}
      {...dataAttr}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onSelect();
      }}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") {
          onHoverFocus(event.currentTarget);
        }
      }}
      role="menuitemradio"
      tabIndex={-1}
      type="button"
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center text-foreground">
        {selected ? (
          <Icon icon={Tick02Icon} size={14} />
        ) : (
          <span aria-hidden="true" className="size-3.5" />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

function SidebarFilterSortPopoverContent({
  counts,
  filterMode,
  helperGrouping,
  onCreateSection,
  onHoverFocus,
  onOrganizeCrew,
  onSelectFilter,
  onSelectHelperGrouping,
  onSelectSort,
  sortMode,
}: {
  counts: SidebarFilterCounts;
  filterMode: RoomFilterMode;
  helperGrouping: HelperSidebarGrouping;
  onCreateSection: () => void;
  onHoverFocus: (target: HTMLButtonElement) => void;
  onOrganizeCrew?: () => void;
  onSelectFilter: (mode: RoomFilterMode) => void;
  onSelectHelperGrouping?: (grouping: HelperSidebarGrouping) => void;
  onSelectSort: (mode: RoomSidebarSortMode) => void;
  sortMode: RoomSidebarSortMode;
}) {
  const t = useT();
  return (
    <div className="workspace-scrollbar max-h-[min(28rem,calc(100dvh-32px))] overflow-x-hidden overflow-y-auto overscroll-contain">
      <div
        aria-label={t(m.filterSectionLabel)}
        className="space-y-0.5"
        role="group"
      >
        <div
          aria-hidden="true"
          className="px-2.5 pt-1 pb-0.5 text-[11px] leading-4 font-medium tracking-[0.02em] text-app-muted select-none"
        >
          {t(m.filterSectionLabel)}
        </div>
        {FILTER_OPTIONS.map((option) => {
          const selected = option.mode === filterMode;
          const count = countForFilterMode(option.mode, counts);
          const showCount = option.mode !== "all" && count > 0;
          const label = t(option.label);
          const accessibleName = showCount
            ? option.mode === "unread"
              ? t(m.filterUnreadWithCount, { count })
              : option.mode === "mentions"
                ? t(m.filterMentionsWithCount, { count })
                : t(m.filterRunningWithCount, { count })
            : undefined;
          return (
            <button
              aria-checked={selected}
              aria-keyshortcuts={option.shortcut}
              aria-label={accessibleName}
              className={cn(
                "room-nav-action-item text-foreground",
                selected && "bg-foreground/[0.06] font-medium",
              )}
              data-filter-mode={option.mode}
              key={option.mode}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onSelectFilter(option.mode);
              }}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") {
                  onHoverFocus(event.currentTarget);
                }
              }}
              role="menuitemradio"
              tabIndex={-1}
              title={t(option.title)}
              type="button"
            >
              <span className="flex size-3.5 shrink-0 items-center justify-center text-foreground">
                {selected ? (
                  <Icon icon={Tick02Icon} size={14} />
                ) : (
                  <span aria-hidden="true" className="size-3.5" />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                {showCount ? (
                  option.mode === "running" ? (
                    <span
                      aria-hidden="true"
                      className="inline-flex items-center gap-1 text-[11px] leading-none font-medium text-(--app-status-success-text) tabular-nums"
                      data-testid="filter-option-running-count"
                    >
                      <span className={RUNNING_PULSE_DOT_CLASS} />
                      <span>{formatCompactCount(count)}</span>
                    </span>
                  ) : (
                    <span
                      aria-hidden="true"
                      className="text-[11px] leading-none font-medium text-app-muted tabular-nums"
                      data-testid={`filter-option-${option.mode}-count`}
                    >
                      {formatCompactCount(count)}
                    </span>
                  )
                ) : null}
                <kbd
                  aria-hidden="true"
                  className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[5px] border border-border/80 bg-muted/65 px-1 font-mono text-[10px] leading-none font-medium text-app-muted tabular-nums"
                >
                  {option.shortcut}
                </kbd>
              </span>
            </button>
          );
        })}
      </div>

      <hr className="-mx-1 my-1 border-0 border-t border-border/75" />

      <div
        aria-label={t(m.sortSectionLabel)}
        className="space-y-0.5"
        role="group"
      >
        <div
          aria-hidden="true"
          className="px-2.5 pt-0.5 pb-0.5 text-[11px] leading-4 font-medium tracking-[0.02em] text-app-muted select-none"
        >
          {t(m.sortSectionLabel)}
        </div>
        {SORT_MODES.map((option) => (
          <SidebarPopoverRadioOption
            dataAttr={{ "data-sort-mode": option.mode }}
            key={option.mode}
            label={t(option.label)}
            onHoverFocus={onHoverFocus}
            onSelect={() => onSelectSort(option.mode)}
            selected={option.mode === sortMode}
          />
        ))}
      </div>

      {onSelectHelperGrouping ? (
        <>
          <hr className="-mx-1 my-1 border-0 border-t border-border/75" />
          <div
            aria-label={t(helperUiMsg.viewGroupingLabel)}
            className="space-y-0.5"
            role="group"
          >
            {HELPER_GROUPINGS.map((option) => (
              <SidebarPopoverRadioOption
                dataAttr={{ "data-helper-grouping": option.grouping }}
                key={option.grouping}
                label={t(option.label)}
                onHoverFocus={onHoverFocus}
                onSelect={() => onSelectHelperGrouping(option.grouping)}
                selected={option.grouping === helperGrouping}
              />
            ))}
          </div>
        </>
      ) : null}

      <hr className="-mx-1 my-1 border-0 border-t border-border/75" />

      <button
        className="room-nav-action-item text-foreground"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCreateSection();
        }}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") {
            onHoverFocus(event.currentTarget);
          }
        }}
        role="menuitem"
        tabIndex={-1}
        type="button"
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          <Icon icon={Add01Icon} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate">{t(m.newSection)}</span>
      </button>
      {onOrganizeCrew ? (
        <button
          className="room-nav-action-item text-foreground"
          data-testid="sidebar-organize-crew-item"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onOrganizeCrew();
          }}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") {
              onHoverFocus(event.currentTarget);
            }
          }}
          role="menuitem"
          tabIndex={-1}
          type="button"
        >
          <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
            <Icon icon={SparklesIcon} size={14} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            {t(cm.organizeMyCrew)}
          </span>
        </button>
      ) : null}
    </div>
  );
}

export function SidebarActiveFilterChip({
  count,
  menuOpen,
  mode,
  onOpenMenu,
  onReset,
}: {
  count: number;
  menuOpen: boolean;
  mode: Exclude<RoomFilterMode, "all">;
  onOpenMenu: () => void;
  onReset: () => void;
}) {
  const t = useT();
  const label = t(
    mode === "unread"
      ? m.filterUnread
      : mode === "mentions"
        ? m.filterMentions
        : m.filterRunning,
  );
  const isRunning = mode === "running";

  return (
    <span
      className={cn(
        "inline-flex h-[22px] max-w-full min-w-0 items-center overflow-hidden rounded-full border text-[11px] leading-none font-medium transition-colors",
        ACTIVE_CHIP_TONE_CLASS[isRunning ? "running" : "info"],
      )}
      data-filter-mode={mode}
      data-testid="sidebar-active-filter-chip"
    >
      <button
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        aria-label={t(m.activeFilterChipLabel, { count, filter: label })}
        className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-hidden rounded-l-full pl-2 pr-1 text-left transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="sidebar-active-filter-trigger"
        onClick={(event) => {
          event.stopPropagation();
          onOpenMenu();
        }}
        title={t(m.filterAndSort)}
        type="button"
      >
        {isRunning ? (
          <span
            aria-hidden="true"
            className={RUNNING_PULSE_DOT_CLASS}
            data-testid="sidebar-active-filter-running-dot"
          />
        ) : null}
        <span className="min-w-0 truncate">{label}</span>
        <span
          aria-hidden="true"
          className="shrink-0 text-[10px] leading-none tabular-nums opacity-80"
          data-testid="sidebar-active-filter-count"
        >
          {formatCompactCount(count)}
        </span>
      </button>
      <button
        aria-label={t(m.clearFilter)}
        className="flex h-full w-5 shrink-0 items-center justify-center rounded-r-full pr-0.5 transition-colors hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="sidebar-active-filter-reset"
        onClick={(event) => {
          event.stopPropagation();
          onReset();
        }}
        title={t(m.showAllRooms)}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={10} />
      </button>
    </span>
  );
}
