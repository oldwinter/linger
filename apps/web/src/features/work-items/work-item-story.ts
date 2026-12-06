import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { workItemsMessages as m } from "./work-items.messages";

const stateMessage: Record<string, Message<string>> = {
  in_progress: m.storyStateInProgress,
  open: m.storyStateOpen,
  resolved: m.storyStateResolved,
  waiting: m.storyStateWaiting,
};

/** One line of a Work Item's story. Display only. */
export function workItemActivityText(
  activity: {
    actor: { display_name: string };
    from_state?: string;
    kind: string;
    to_state?: string;
  },
  t: Translate = translate,
): string {
  const name = activity.actor.display_name;
  switch (activity.kind) {
    case "created":
      return t(m.storyCreated, { name });
    case "state_transitioned": {
      const fromMsg = stateMessage[activity.from_state ?? ""];
      const toMsg = stateMessage[activity.to_state ?? ""];
      return t(m.storyStateTransitioned, {
        from: t(fromMsg ?? m.storyStateOther),
        name,
        to: t(toMsg ?? m.storyStateOther),
      });
    }
    case "work_room_created":
      return t(m.storyWorkRoomCreated, { name });
    case "mandate_recorded":
      return t(m.storyMandateRecorded, { name });
    case "assignment_added":
      return t(m.storyAssignmentAdded, { name });
    case "assignment_removed":
      return t(m.storyAssignmentRemoved, { name });
    case "archived":
      return t(m.storyArchived, { name });
    case "unarchived":
      return t(m.storyUnarchived, { name });
    case "comment_edited":
      return t(m.storyCommentEdited, { name });
    case "comment_deleted":
      return t(m.storyCommentDeleted, { name });
    default:
      return t(m.storyUpdated, { name });
  }
}

export function workItemStoryPath(tenantId: string, workItemId: string) {
  return `/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(workItemId)}`;
}

export function workRoomPath(tenantId: string, roomId: string) {
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`;
}
