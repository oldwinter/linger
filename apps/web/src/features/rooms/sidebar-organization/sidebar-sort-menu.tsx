import {
  Cancel01Icon,
  ListFilterIcon,
  Settings01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
} from "react";

import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { HelperSidebarGrouping } from "@/features/helpers/profile";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import { roomListMessages as m } from "../room-list.messages";
import type { RoomFilterMode } from "../room-unread-filter";
import { sidebarStreamMessages } from "../sidebar-stream-lingerx/sidebar-stream.messages";
import type { SidebarViewMode } from "../sidebar-stream-lingerx/sidebar-stream-storage";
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
  readonly title:
    | typeof m.showAllRooms
    | typeof m.showUnreadRooms
    | typeof m.showMentionRooms
    | typeof m.showRunningRooms;
}[] = [
  {
    label: m.filterAll,
    mode: "all",
    title: m.showAllRooms,
  },
  {
    label: m.filterUnread,
    mode: "unread",
    title: m.showUnreadRooms,
  },
  {
    label: m.filterMentions,
    mode: "mentions",
    title: m.showMentionRooms,
  },
  {
    label: m.filterRunning,
    mode: "running",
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

export function SidebarFilterSortMenu({
  counts,
  everyday = false,
  filterMode,
  helperGrouping = "default",
  hiddenSectionCount = 0,
  onChangeFilterMode,
  onChangeHelperGrouping,
  onChangeSortMode,
  onChangeViewMode,
  onOpenChange,
  onOpenCustomizeSections,
  open: controlledOpen,
  sortMode,
  viewMode = "default",
}: {
  counts: SidebarFilterCounts;
  everyday?: boolean;
  filterMode: RoomFilterMode;
  helperGrouping?: HelperSidebarGrouping;
  hiddenSectionCount?: number;
  onChangeFilterMode: (mode: RoomFilterMode) => void;
  onChangeHelperGrouping?: (grouping: HelperSidebarGrouping) => void;
  onChangeSortMode: (mode: RoomSidebarSortMode) => void;
  onChangeViewMode?: (mode: SidebarViewMode) => void;
  onOpenChange?: (open: boolean) => void;
  onOpenCustomizeSections?: () => void;
  open?: boolean;
  sortMode: RoomSidebarSortMode;
  viewMode?: SidebarViewMode;
}) {
  const t = useT();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    if (next !== open) onOpenChange?.(next);
  };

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
    helperGrouping !== "default" ||
    viewMode !== "default" ||
    hiddenSectionCount > 0;
  const signalDotTone: "running" | "unread" | null =
    filterMode === "all"
      ? counts.running > 0
        ? "running"
        : counts.unread > 0 || counts.mentions > 0
          ? "unread"
          : null
      : null;

  const visibleFilterOptions = useMemo(
    () =>
      (everyday
        ? FILTER_OPTIONS.filter((option) => option.mode !== "mentions")
        : FILTER_OPTIONS
      ).map((option, index) => ({
        ...option,
        shortcut: String(index + 1),
      })),
    [everyday],
  );
  const shortcutToFilter = useMemo<Readonly<Record<string, RoomFilterMode>>>(
    () =>
      Object.fromEntries(
        visibleFilterOptions.map((option) => [option.shortcut, option.mode]),
      ),
    [visibleFilterOptions],
  );

  const selectFilterShortcut = useEffectEvent((mode: RoomFilterMode) => {
    onChangeFilterMode(mode);
    setOpen(false);
  });

  useEffect(() => {
    if (!open) return;
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isEditableTarget(event.target)
      ) {
        return;
      }
      const shortcutFilter = shortcutToFilter[event.key];
      if (shortcutFilter) {
        event.preventDefault();
        event.stopPropagation();
        selectFilterShortcut(shortcutFilter);
      }
    };
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => document.removeEventListener("keydown", handleDocumentKeyDown);
  }, [open, shortcutToFilter]);

  function handleMenuKeyDown(
    event: KeyboardEvent<HTMLDivElement>,
    close: (restoreFocus?: boolean) => void,
  ): boolean | void {
    if (!event.metaKey && !event.ctrlKey && !event.altKey) {
      const shortcutFilter = shortcutToFilter[event.key];
      if (shortcutFilter) {
        event.preventDefault();
        event.stopPropagation();
        onChangeFilterMode(shortcutFilter);
        close(true);
        return true;
      }
    }
    return false;
  }

  const sections = useMemo<MenuSection[]>(() => {
    const filterItems: ActionMenuItem[] = visibleFilterOptions.map((option) => {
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
      return {
        ariaKeyShortcuts: option.shortcut,
        ariaLabel: accessibleName,
        checked: selected,
        className: selected ? "bg-foreground/[0.06] font-medium" : undefined,
        dataAttributes: { "data-filter-mode": option.mode },
        icon: selected ? <Icon icon={Tick02Icon} size={14} /> : null,
        id: `filter-${option.mode}`,
        label,
        onSelect: () => onChangeFilterMode(option.mode),
        title: t(option.title),
        trailing: (
          <span className="flex shrink-0 items-center gap-1.5">
            {showCount ? (
              option.mode === "running" ? (
                <span
                  aria-hidden="true"
                  className="inline-flex items-center gap-1 text-[11px] leading-none font-medium text-(--app-status-success-text) tabular-nums"
                  data-testid="filter-option-running-count"
                >
                  <CalmStatusDot tone="running" />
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
        ),
      };
    });

    const sortItems: ActionMenuItem[] = SORT_MODES.map((option) => {
      const selected = option.mode === sortMode;
      return {
        checked: selected,
        className: selected ? "bg-foreground/[0.06] font-medium" : undefined,
        dataAttributes: { "data-sort-mode": option.mode },
        icon: selected ? <Icon icon={Tick02Icon} size={14} /> : null,
        id: `sort-${option.mode}`,
        label: t(option.label),
        onSelect: () => onChangeSortMode(option.mode),
      };
    });

    const result: MenuSection[] = [
      { items: filterItems, label: t(m.filterSectionLabel) },
      ...(everyday ? [] : [{ items: sortItems, label: t(m.sortSectionLabel) }]),
    ];

    if (onChangeViewMode || onOpenCustomizeSections) {
      const viewItems: ActionMenuItem[] = [];
      if (onChangeViewMode) {
        const viewOptions: readonly {
          readonly label:
            | typeof sidebarStreamMessages.viewModeDefault
            | typeof sidebarStreamMessages.viewModeStatus;
          readonly mode: SidebarViewMode;
        }[] = [
          { label: sidebarStreamMessages.viewModeDefault, mode: "default" },
          { label: sidebarStreamMessages.viewModeStatus, mode: "status" },
        ];
        for (const option of viewOptions) {
          const selected = option.mode === viewMode;
          viewItems.push({
            checked: selected,
            className: selected
              ? "bg-foreground/[0.06] font-medium"
              : undefined,
            dataAttributes: { "data-view-mode": option.mode },
            icon: selected ? <Icon icon={Tick02Icon} size={14} /> : null,
            id: `view-mode-${option.mode}`,
            label: t(option.label),
            onSelect: () => onChangeViewMode(option.mode),
            testId: `sidebar-view-mode-${option.mode}`,
          });
        }
      }
      if (onOpenCustomizeSections) {
        viewItems.push({
          dataAttributes: { "data-sidebar-customize-sections": "true" },
          icon: <Icon icon={Settings01Icon} size={14} />,
          id: "customize-sidebar-sections",
          label:
            hiddenSectionCount > 0
              ? t(sidebarStreamMessages.customizeSectionsActionWithHidden, {
                  count: hiddenSectionCount,
                })
              : t(sidebarStreamMessages.customizeSectionsAction),
          onSelect: onOpenCustomizeSections,
          separatorBefore: viewItems.length > 0,
          testId: "sidebar-customize-sections-trigger",
        });
      }
      result.push({
        items: viewItems,
        label: t(sidebarStreamMessages.viewModeLabel),
      });
    }

    if (onChangeHelperGrouping) {
      const groupingItems: ActionMenuItem[] = HELPER_GROUPINGS.map((option) => {
        const selected = option.grouping === helperGrouping;
        return {
          checked: selected,
          className: selected ? "bg-foreground/[0.06] font-medium" : undefined,
          dataAttributes: { "data-helper-grouping": option.grouping },
          icon: selected ? <Icon icon={Tick02Icon} size={14} /> : null,
          id: `helper-grouping-${option.grouping}`,
          label: t(option.label),
          onSelect: () => onChangeHelperGrouping(option.grouping),
        };
      });
      result.push({
        items: groupingItems,
        label: t(helperUiMsg.viewGroupingLabel),
      });
    }

    return result;
  }, [
    counts,
    everyday,
    filterMode,
    helperGrouping,
    hiddenSectionCount,
    onChangeFilterMode,
    onChangeHelperGrouping,
    onChangeSortMode,
    onChangeViewMode,
    onOpenCustomizeSections,
    sortMode,
    t,
    viewMode,
    visibleFilterOptions,
  ]);

  return (
    <ActionMenu
      buttonClassName={buttonClassName({
        className: cn(
          "border-0",
          open || isModified ? "bg-app-hover text-app-ink" : "text-app-muted",
        ),
        size: "icon",
        tone: "ghost",
      })}
      buttonTitle={t(m.filterAndSort)}
      iconClassName="flex size-3.5 shrink-0 items-center justify-center text-foreground"
      initialFocusSelector={`[data-filter-mode="${filterMode}"]:not(:disabled)`}
      itemClassName="room-nav-action-item min-h-9"
      label={triggerLabel}
      menuClassName="room-nav-action-menu fixed z-[100] w-[236px]! max-w-[calc(100vw-16px)]"
      menuTestId="sidebar-filter-sort-popover"
      onMenuKeyDown={handleMenuKeyDown}
      onOpenChange={setOpen}
      open={open}
      placement="bottom-end"
      sections={sections}
      separatorClassName="-mx-1 my-1 border-t border-border/75"
      trigger={
        <>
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
        </>
      }
      triggerTestId="sidebar-filter-sort-trigger"
    />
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
          <CalmStatusDot
            data-testid="sidebar-active-filter-running-dot"
            tone="running"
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
