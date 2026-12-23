import { useRef } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { isUserPromptMessage } from "./prompt-projection";

function areUserPromptsEquivalent(
  previous: readonly TeamHubMessage[],
  next: readonly TeamHubMessage[],
): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    const a = previous[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      a.created_at !== b.created_at ||
      a.raw_message !== b.raw_message ||
      a.segments !== b.segments ||
      a.attachments !== b.attachments
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Extracts human user prompt messages while preserving array reference identity
 * across assistant streaming updates or non-user message mutations in long
 * (200+ message) conversations.
 */
export function useStableUserPrompts(
  messages: readonly TeamHubMessage[],
): readonly TeamHubMessage[] {
  const stableRef = useRef<readonly TeamHubMessage[]>([]);
  const next: TeamHubMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const candidate = messages[i];
    if (isUserPromptMessage(candidate)) {
      next.push(candidate);
    }
  }
  if (!areUserPromptsEquivalent(stableRef.current, next)) {
    stableRef.current = next;
  }
  return stableRef.current;
}
