import { ArrowRight01Icon, HierarchyIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubWorkItem,
  TeamHubWorkItemHierarchyRef,
} from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";

import type { AgentSidebarGroupId } from "./agent-task-sidebar-model";
import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";
import { AgentTaskStatusIcon } from "./agent-task-status-icon";

interface AgentTaskHierarchySectionProps {
  item: TeamHubWorkItem;
  onOpenItem?: (workItemId: string) => void;
}

function groupForHierarchyState(
  state: TeamHubWorkItemHierarchyRef["state"],
): AgentSidebarGroupId {
  switch (state) {
    case "resolved":
      return "closed";
    case "in_progress":
      return "in_progress";
    case "waiting":
      return "waiting";
    default:
      return "planned";
  }
}

export function AgentTaskHierarchySection({
  item,
  onOpenItem,
}: AgentTaskHierarchySectionProps) {
  const { t } = useTranslation();
  const parentRef = item.parent_work_item;
  const parentId = parentRef?.id ?? item.parent_work_item_id;
  const children = item.child_work_items ?? [];

  if (!parentId && children.length === 0) {
    return null;
  }

  const completedChildren = children.filter(
    (child) => child.state === "resolved",
  ).length;

  return (
    <div
      className="flex flex-col gap-2.5"
      data-testid="agent-task-hierarchy-section"
    >
      {parentId ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t(m.parentItemLabel)}
          </span>
          <button
            className="flex items-center gap-2 rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-muted/40"
            disabled={!onOpenItem}
            onClick={() => onOpenItem?.(parentId)}
            type="button"
          >
            {parentRef ? (
              <AgentTaskStatusIcon
                group={groupForHierarchyState(parentRef.state)}
                resolution={parentRef.resolution}
              />
            ) : (
              <Icon
                className="shrink-0 text-muted-foreground"
                icon={HierarchyIcon}
                size={13}
              />
            )}
            {parentRef ? (
              <>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  #{parentRef.number}
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {parentRef.title}
                </span>
              </>
            ) : (
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
                {parentId}
              </span>
            )}
            {onOpenItem ? (
              <Icon
                className="shrink-0 text-muted-foreground"
                icon={ArrowRight01Icon}
                size={13}
              />
            ) : null}
          </button>
        </div>
      ) : null}

      {children.length > 0 ? (
        <section
          aria-label={t(m.subItemsHeading)}
          className="flex flex-col gap-1.5"
        >
          <div className="flex items-center justify-between gap-2 text-xs">
            <h3 className="font-medium text-muted-foreground">
              {t(m.subItemsHeading)}
            </h3>
            <span className="tabular-nums text-[11px] text-muted-foreground">
              {t(m.subItemsProgress, {
                done: completedChildren,
                total: children.length,
              })}
            </span>
          </div>
          <ul className="flex flex-col gap-1">
            {children.map((child) => (
              <li key={child.id}>
                <button
                  className="flex w-full items-center gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-card"
                  disabled={!onOpenItem}
                  onClick={() => onOpenItem?.(child.id)}
                  type="button"
                >
                  <AgentTaskStatusIcon
                    group={groupForHierarchyState(child.state)}
                    resolution={child.resolution}
                  />
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    #{child.number}
                  </span>
                  <span
                    className={
                      child.state === "resolved"
                        ? "min-w-0 flex-1 truncate text-muted-foreground line-through"
                        : "min-w-0 flex-1 truncate font-medium text-foreground"
                    }
                  >
                    {child.title}
                  </span>
                  {onOpenItem ? (
                    <Icon
                      className="shrink-0 text-muted-foreground"
                      icon={ArrowRight01Icon}
                      size={12}
                    />
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
