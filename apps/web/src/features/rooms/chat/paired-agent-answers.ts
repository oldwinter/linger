import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { isRoomNotice } from "./message-grouping";

/** Maximum time gap between consecutive parallel Agent replies to the same message. */
export const PAIRED_AGENT_ANSWERS_MAX_GAP_MS = 15 * 60 * 1000;

/** Adjacent answers from different agents to the same message. */
export interface AgentAnswerPair {
  end: number;
  parentId: string;
  start: number;
}

export interface PairedAgentAnswersOptions {
  /** Break a run right before this index (for example, an unread divider). */
  breakBeforeIndex?: number;
}

/**
 * Agents that answer the same message within a bounded window sit together.
 * A run stops at a person, a notice, a different message, the same agent
 * speaking again, an unread boundary, or a gap exceeding the window.
 */
export function pairedAgentAnswers(
  messages: readonly TeamHubMessage[],
  options?: PairedAgentAnswersOptions,
): AgentAnswerPair[] {
  const breakBeforeIndex = options?.breakBeforeIndex;
  const pairs: AgentAnswerPair[] = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    const parentId = message?.reply_to_message_id;
    if (
      !message ||
      message.author.kind !== "agent" ||
      isRoomNotice(message) ||
      !parentId
    ) {
      index += 1;
      continue;
    }
    let end = index;
    while (end + 1 < messages.length) {
      if (breakBeforeIndex !== undefined && end + 1 === breakBeforeIndex) {
        break;
      }
      const next = messages[end + 1];
      const current = messages[end];
      if (
        !next ||
        !current ||
        next.author.kind !== "agent" ||
        isRoomNotice(next) ||
        next.author.id === current.author.id ||
        next.reply_to_message_id !== parentId
      ) {
        break;
      }
      const gap = Date.parse(next.created_at) - Date.parse(current.created_at);
      if (
        !Number.isFinite(gap) ||
        gap < 0 ||
        gap > PAIRED_AGENT_ANSWERS_MAX_GAP_MS
      ) {
        break;
      }
      end += 1;
    }
    if (end > index) {
      pairs.push({ end, parentId, start: index });
      index = end + 1;
    } else {
      index += 1;
    }
  }
  return pairs;
}
