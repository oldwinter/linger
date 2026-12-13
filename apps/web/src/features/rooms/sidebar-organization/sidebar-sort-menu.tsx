import {
  Add01Icon,
  Sorting05Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { HelperSidebarGrouping } from "@/features/helpers/helper-surface-lite";
import { helperSurfaceMessages as helpersMessages } from "@/features/helpers/helper-surface.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { roomListMessages as m } from "../room-list.messages";
import type { RoomSidebarSortMode } from "./sidebar-organization-storage";

const SORT_MODES: readonly {
  label:
    | typeof m.sortModeDefault
    | typeof m.sortModeRunningFirst
    | typeof m.sortModeManual;
  mode: RoomSidebarSortMode;
}[] = [
  { label: m.sortModeDefault, mode: "default" },
  { label: m.sortModeRunningFirst, mode: "running-first" },
  { label: m.sortModeManual, mode: "manual" },
];

const HELPER_GROUPINGS: readonly {
  grouping: HelperSidebarGrouping;
  label:
    | typeof helpersMessages.groupByDefault
    | typeof helpersMessages.groupByPurpose
    | typeof helpersMessages.groupByComputer;
}[] = [
  { grouping: "default", label: helpersMessages.groupByDefault },
  { grouping: "purpose", label: helpersMessages.groupByPurpose },
  { grouping: "computer", label: helpersMessages.groupByComputer },
];

export function SidebarSortMenu({
  helperGrouping = "default",
  onChangeHelperGrouping,
  onChangeSortMode,
  onCreateSection,
  sortMode,
}: {
  helperGrouping?: HelperSidebarGrouping;
  onChangeHelperGrouping?: (grouping: HelperSidebarGrouping) => void;
  onChangeSortMode: (mode: RoomSidebarSortMode) => void;
  onCreateSection: () => void;
  sortMode: RoomSidebarSortMode;
}) {
  const t = useT();
  const activeOption =
    SORT_MODES.find((option) => option.mode === sortMode) ?? SORT_MODES[0]!;
  const currentModeLabel = t(activeOption.label);
  const triggerLabel = t(m.sortRoomsCurrent, { mode: currentModeLabel });
  const isCustomSort = sortMode !== "default" || helperGrouping !== "default";

  const items: ActionMenuItem[] = [
    ...SORT_MODES.map((option) => ({
      icon:
        option.mode === sortMode ? (
          <Icon icon={Tick02Icon} size={14} />
        ) : (
          <span aria-hidden="true" className="size-3.5" />
        ),
      label: t(option.label),
      onSelect: () => onChangeSortMode(option.mode),
    })),
    ...(onChangeHelperGrouping
      ? HELPER_GROUPINGS.map((option, index) => ({
          icon:
            option.grouping === helperGrouping ? (
              <Icon icon={Tick02Icon} size={14} />
            ) : (
              <span aria-hidden="true" className="size-3.5" />
            ),
          label: t(option.label),
          onSelect: () => onChangeHelperGrouping(option.grouping),
          separatorBefore: index === 0,
        }))
      : []),
    {
      icon: <Icon icon={Add01Icon} size={14} />,
      label: t(m.newSection),
      onSelect: onCreateSection,
      separatorBefore: true,
    },
  ];

  return (
    <ActionMenu
      buttonClassName={buttonClassName({
        className: cn(
          "border-0",
          isCustomSort ? "bg-app-hover text-app-ink" : "text-app-muted",
        ),
        size: "icon",
        tone: "ghost",
      })}
      items={items}
      label={triggerLabel}
      placement="bottom-end"
      trigger={
        <span className="relative flex items-center justify-center">
          <Icon icon={Sorting05Icon} size={15} />
          {isCustomSort ? (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-app-ink"
            />
          ) : null}
        </span>
      }
    />
  );
}
