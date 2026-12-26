import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { workItemsMessages as m } from "./work-items.messages";

type WorkItemActor = TeamHubWorkItem["created_by"];

/**
 * Returns the executing specialist Agent when a Task was delegated by a
 * Coordinator Agent to a different Agent assignee. Returns undefined for
 * issues, human-created tasks, or self-delegated tasks so cards stay quiet.
 */
export function delegatedSpecialistAgent(
  item: Pick<TeamHubWorkItem, "assignees" | "created_by" | "kind">,
): WorkItemActor | undefined {
  if (item.kind !== "task" || item.created_by?.kind !== "agent") {
    return undefined;
  }
  const assignees = Array.isArray(item.assignees) ? item.assignees : [];
  const creatorId = item.created_by?.id;
  return assignees.find(
    ({ actor }) => actor.kind === "agent" && actor.id !== creatorId,
  )?.actor;
}

/**
 * Compact avatar chip identifying the executing specialist Agent on a
 * cross-Agent delegated Task. Renders pure phrasing content so it stays
 * valid inside anchor cards, table cells, and drawer headers.
 */
export function WorkItemSpecialistBadge({
  className,
  item,
}: {
  className?: string;
  item: Pick<TeamHubWorkItem, "assignees" | "created_by" | "kind">;
}) {
  const t = useT();
  const specialist = delegatedSpecialistAgent(item);
  if (!specialist) return null;

  return (
    <span
      className={cn(
        "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-(--app-mention-surface) bg-(--app-mention-surface) px-2 py-0.5 text-xs font-medium leading-4 text-(--app-mention-text)",
        className,
      )}
      data-delegated-specialist={specialist.id}
      title={t(m.delegatedSpecialistTitle, {
        coordinator: item.created_by
          ? actorDisplayName(item.created_by, t)
          : "",
        specialist: actorDisplayName(specialist, t),
      })}
    >
      <ActorAvatar
        actorId={specialist.id}
        kind={specialist.kind}
        name={actorDisplayName(specialist, t)}
        size="micro"
      />
      <span className="truncate">
        {t(m.executingAgent, {
          name: actorDisplayName(specialist, t),
        })}
      </span>
    </span>
  );
}
