import type { TeamHubNeedsYouDecisionItem } from "../../teamhub/teamhub-types";
import { homeId, type Plan, type Slot } from "../plan";

// The enclosing view is keyed by tenant. Keep only immutable identifiers across
// the trip. A slot key, floor, label or array position can all change mid-show.
export function deskIdentity({ id, room, target, task, decision, work }: Slot) {
  return { id, room, target, task, decision, work };
}
export type Desk = ReturnType<typeof deskIdentity>;

export function findDesk(plan: Plan, origin: Desk) {
  const matches = plan.slots.filter(
    (s) =>
      s.id === origin.id &&
      s.room === origin.room &&
      s.target === origin.target &&
      (!origin.task || origin.task === s.task) &&
      (!origin.decision || origin.decision === s.decision) &&
      (!origin.work || origin.work === s.work),
  );
  const match = matches.length === 1 ? matches[0] : undefined;
  if (
    !origin.decision &&
    ((match?.work && plan.multiDecisionWorkIds?.has(match.work)) ||
      (match?.decision && plan.unverifiedDecisionIds?.has(match.decision)))
  )
    return;
  return match;
}

export function pendingFor(
  slot: Slot,
  decisions: readonly TeamHubNeedsYouDecisionItem[],
) {
  if (!slot.decision) return;
  const matches = decisions.filter(
    (d) => d?.decision_id === slot.decision && d.card?.status === "pending",
  );
  const item = matches[0];
  if (!item || matches.length !== 1 || !item.room_id) return;
  const requester = item.card.requester;
  if (requester?.id && requester.id !== slot.id) return;
  if (slot.room === homeId && item.room_id !== slot.target) return;
  if (item.alter_ego_task_id && item.alter_ego_task_id !== slot.task) return;
  return item;
}
