import {
  CancelCircleIcon,
  CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { cn } from "@/lib/cn";

import type { AgentSidebarGroupId } from "./agent-task-sidebar-model";

interface AgentTaskStatusIconProps {
  className?: string;
  group: AgentSidebarGroupId;
  muted?: boolean;
  resolution?: TeamHubWorkItem["resolution"];
}

/**
 * Semantic 12px–14px status indicator faithfully matching Orca Bot's sidebar:
 * - Needs you: crisp coral/rose dot
 * - In progress: warm amber right-half-filled circle
 * - Waiting: muted bottom-half-filled circle
 * - Planned: dashed hollow circle
 * - Closed: emerald check-circle (or muted cancel-circle for non-completed closures)
 */
export function AgentTaskStatusIcon({
  className,
  group,
  muted = false,
  resolution,
}: AgentTaskStatusIconProps) {
  switch (group) {
    case "needs_you":
      return (
        <span
          aria-hidden="true"
          className={cn(
            "inline-block size-2.5 shrink-0 rounded-full",
            muted
              ? "bg-muted-foreground/60"
              : "bg-[var(--app-danger)] ring-2 ring-[var(--app-danger)]/20",
            className,
          )}
          data-status-icon="needs_you"
        />
      );
    case "in_progress":
      return (
        <svg
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 overflow-visible",
            muted
              ? "text-muted-foreground/70"
              : "text-amber-500 dark:text-amber-400",
            className,
          )}
          data-status-icon="in_progress"
          fill="none"
          stroke="currentColor"
          strokeWidth={4.2}
          viewBox="0 0 24 24"
        >
          <circle cx="12" cy="12" r="9.5" />
          <path
            d="M12 4.4a7.6 7.6 0 0 1 0 15.2z"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );
    case "waiting":
      return (
        <svg
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 overflow-visible text-muted-foreground",
            className,
          )}
          data-status-icon="waiting"
          fill="none"
          stroke="currentColor"
          strokeWidth={4.2}
          viewBox="0 0 24 24"
        >
          <circle cx="12" cy="12" r="9.5" />
          <path
            d="M4.4 12a7.6 7.6 0 0 0 15.2 0z"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );
    case "planned":
      return (
        <span
          aria-hidden="true"
          className={cn(
            "inline-block size-3 shrink-0 rounded-full border-[1.75px] border-dashed border-muted-foreground/75",
            className,
          )}
          data-status-icon="planned"
        />
      );
    case "closed":
      if (resolution && resolution !== "completed") {
        return (
          <span
            aria-hidden="true"
            className={cn(
              "inline-flex size-3.5 shrink-0 items-center justify-center",
              resolution === "failed"
                ? "text-[var(--app-danger)]"
                : "text-muted-foreground",
              className,
            )}
            data-status-icon="closed_canceled"
          >
            <Icon icon={CancelCircleIcon} size={14} />
          </span>
        );
      }
      return (
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-3.5 shrink-0 items-center justify-center text-emerald-600 dark:text-emerald-400",
            className,
          )}
          data-status-icon="closed"
        >
          <Icon icon={CheckmarkCircle02Icon} size={14} />
        </span>
      );
  }
}
