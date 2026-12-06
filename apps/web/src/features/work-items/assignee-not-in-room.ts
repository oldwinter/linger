import { translate, type Translate } from "@/i18n/language";

import { workItemsMessages as m } from "./work-items.messages";

export interface NamedActor {
  id: string;
  name: string;
}

/** Assignees whose actor is not a member of the room doing the work. */
export function assigneesMissingFromRoom(
  assignees: readonly NamedActor[],
  memberIds: ReadonlySet<string>,
): NamedActor[] {
  const missing: NamedActor[] = [];
  const seen = new Set<string>();
  for (const assignee of assignees) {
    if (memberIds.has(assignee.id) || seen.has(assignee.id)) continue;
    seen.add(assignee.id);
    missing.push(assignee);
  }
  return missing;
}

export function assigneesMissingFromRoomText(
  names: readonly string[],
  t: Translate = translate,
) {
  if (names.length === 0) return;
  if (names.length === 1) {
    return t(m.assigneeMissingFromRoomSingle, { name: names[0] ?? "" });
  }
  const listed =
    names.length === 2
      ? t(m.assigneeListTwo, {
          first: names[0] ?? "",
          second: names[1] ?? "",
        })
      : t(m.assigneeListMany, {
          initial: names.slice(0, -1).join(t(m.assigneeListSeparator)),
          last: names.at(-1) ?? "",
        });
  return t(m.assigneeMissingFromRoomMultiple, { names: listed });
}
