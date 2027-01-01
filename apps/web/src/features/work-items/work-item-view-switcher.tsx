import {
  FactoryIcon,
  KanbanIcon,
  ListViewIcon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { WorkItemViewMode } from "./work-item-view-mode";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

export interface WorkItemViewSwitcherProps {
  readonly compact?: boolean;
  readonly onUpdateViewMode: (next: WorkItemViewMode) => void;
  readonly viewMode: WorkItemViewMode;
}

const VIEW_MODES = [
  { icon: ListViewIcon, id: "list", label: vm.viewList },
  { icon: KanbanIcon, id: "board", label: vm.viewBoard },
  { icon: FactoryIcon, id: "factory", label: vm.viewFactory },
] as const;

export function WorkItemViewSwitcher({
  compact = false,
  onUpdateViewMode,
  viewMode,
}: WorkItemViewSwitcherProps) {
  const t = useT();

  return (
    <div
      aria-label={t(vm.viewMode)}
      className={cn(
        "inline-flex items-center gap-0.5 rounded-lg bg-muted p-[3px]",
        compact && "h-9",
      )}
      role="group"
    >
      {VIEW_MODES.map((entry) => {
        const active = viewMode === entry.id;
        const label = t(entry.label);
        return (
          <button
            aria-label={compact ? label : undefined}
            aria-pressed={active}
            className={cn(
              "inline-flex items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              compact ? "size-7" : "h-7 gap-1.5 px-2.5 text-xs font-medium",
              active
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            key={entry.id}
            onClick={() => onUpdateViewMode(entry.id)}
            title={compact ? label : undefined}
            type="button"
          >
            <Icon icon={entry.icon} size={14} />
            {compact ? null : <span>{label}</span>}
          </button>
        );
      })}
    </div>
  );
}
