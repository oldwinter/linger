import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

export type MessageReadingMode = "direct-borderless" | "group-bubble";

/** Line threshold above which outgoing user prompts auto-fold with a gradient fade. */
export const USER_PROMPT_FOLD_LINE_THRESHOLD = 6;

/** Collapsed height budget matching roughly six lines of 15px / 22px prose. */
export const USER_PROMPT_FOLD_MAX_HEIGHT_PX = 144;

/** Conservative single-line width estimate used when DOM layout metrics are absent (e.g. jsdom). */
export const USER_PROMPT_FOLD_ESTIMATED_CHARS_PER_LINE = 72;

/** Short messages below both bounds cannot exceed six lines even on narrow viewports. */
const FAST_PATH_SHORT_CHARS = 100;
const FAST_PATH_SHORT_NEWLINES = 5;

/**
 * Determines whether a message uses the 1:1 Direct Room borderless prose column
 * or preserves a distinct speaker bubble (multi-participant Group Rooms, own
 * messages, human peers, and typed decision/delivery cards).
 */
export function resolveMessageReadingMode(input: {
  readonly authorKind: "agent" | "human";
  readonly directAgentPeer?: Pick<TeamHubActorRef, "id" | "kind">;
  readonly hasCard: boolean;
  readonly isOwn: boolean;
}): MessageReadingMode {
  if (
    input.directAgentPeer?.kind === "agent" &&
    input.authorKind === "agent" &&
    !input.isOwn &&
    !input.hasCard
  ) {
    return "direct-borderless";
  }
  return "group-bubble";
}

/**
 * Fast-path eligibility check avoiding ResizeObserver allocation on ordinary
 * short user messages while never skipping messages that could wrap past 6 lines.
 */
export function canUserPromptOverflow(plainText: string): boolean {
  if (!plainText) return false;
  if (plainText.length >= FAST_PATH_SHORT_CHARS) return true;
  let newlines = 0;
  for (let index = 0; index < plainText.length; index += 1) {
    if (plainText.charCodeAt(index) === 10) {
      newlines += 1;
      if (newlines >= FAST_PATH_SHORT_NEWLINES) return true;
    }
  }
  return false;
}

/**
 * Pure O(n) line-count heuristic used as fallback when DOM layout measurement
 * reports zero height (for example inside non-layout test environments).
 */
export function shouldFoldUserPromptByText(
  plainText: string,
  lineThreshold: number = USER_PROMPT_FOLD_LINE_THRESHOLD,
  charsPerLine: number = USER_PROMPT_FOLD_ESTIMATED_CHARS_PER_LINE,
): boolean {
  const normalized = plainText.trim();
  if (!normalized) return false;
  const paragraphs = normalized.split("\n");
  let estimatedLines = 0;
  for (const paragraph of paragraphs) {
    const length = paragraph.length;
    estimatedLines += length === 0 ? 1 : Math.ceil(length / charsPerLine);
    if (estimatedLines > lineThreshold) return true;
  }
  return false;
}
