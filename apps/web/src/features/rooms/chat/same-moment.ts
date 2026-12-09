import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { isRoomNotice } from "./message-grouping";

/** Two Agent messages this close, from different Agents, landed as one moment. */
export const SAME_MOMENT_MS = 3000;

/**
 * Indexes of Agent messages that share the next Agent message as one moment.
 * A third message that close starts a later moment instead of joining the pair.
 * Human messages are never paired alongside an Agent or another human, and a
 * pair never crosses an unread divider boundary.
 */
export function sameMomentStarts(
  messages: readonly TeamHubMessage[],
  excludedIndices?: ReadonlySet<number>,
  breakBeforeIndex?: number,
): number[] {
  const starts: number[] = [];
  let index = 0;
  while (index < messages.length - 1) {
    if (
      excludedIndices?.has(index) ||
      excludedIndices?.has(index + 1) ||
      (breakBeforeIndex !== undefined && index + 1 === breakBeforeIndex)
    ) {
      index += 1;
      continue;
    }
    const current = messages[index];
    const next = messages[index + 1];
    if (current && next && saidTogether(current, next)) {
      starts.push(index);
      index += 2;
      continue;
    }
    index += 1;
  }
  return starts;
}

function saidTogether(earlier: TeamHubMessage, later: TeamHubMessage): boolean {
  if (isRoomNotice(earlier) || isRoomNotice(later)) return false;
  if (earlier.author.kind !== "agent" || later.author.kind !== "agent") {
    return false;
  }
  if (earlier.author.id === later.author.id) return false;
  const gap =
    new Date(later.created_at).getTime() -
    new Date(earlier.created_at).getTime();
  return gap >= 0 && gap <= SAME_MOMENT_MS;
}
