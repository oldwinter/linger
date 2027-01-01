import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

export type MessageReadingMode = "direct-borderless" | "group-bubble";

/** Line threshold above which outgoing user prompts auto-fold with a gradient fade. */
export const USER_PROMPT_FOLD_LINE_THRESHOLD = 6;

/** Default line-height in pixels matching `.message-markdown` (22px). */
const DEFAULT_LINE_HEIGHT_PX = 22;

/** Vertical breathing room added above the exact line count before clamping. */
const FOLD_VERTICAL_BUFFER_PX = 12;

/** Default collapsed height budget matching six lines of 22px prose plus buffer. */
export const USER_PROMPT_FOLD_MAX_HEIGHT_PX =
  USER_PROMPT_FOLD_LINE_THRESHOLD * DEFAULT_LINE_HEIGHT_PX +
  FOLD_VERTICAL_BUFFER_PX;

/** Conservative single-line width estimate used when DOM layout metrics are absent (e.g. jsdom). */
export const USER_PROMPT_FOLD_ESTIMATED_CHARS_PER_LINE = 72;

/** Short messages below both bounds cannot exceed six lines even on narrow viewports. */
const FAST_PATH_SHORT_CHARS = 100;
const FAST_PATH_SHORT_NEWLINES = 5;

/**
 * Determines whether a message uses the 1:1 Direct Room borderless prose column
 * or preserves a distinct speaker bubble (multi-participant Group Rooms, own
 * messages, secondary/mentioned agents in a direct room, human peers, and
 * typed decision/delivery cards).
 */
export function resolveMessageReadingMode(input: {
  readonly authorId?: string;
  readonly authorKind: "agent" | "human";
  readonly directAgentPeer?: Pick<TeamHubActorRef, "id" | "kind">;
  readonly hasCard: boolean;
  readonly isOwn: boolean;
}): MessageReadingMode {
  const matchesDirectPeer =
    input.directAgentPeer?.kind === "agent" &&
    (!input.authorId || input.authorId === input.directAgentPeer.id);
  if (
    matchesDirectPeer &&
    input.authorKind === "agent" &&
    !input.isOwn &&
    !input.hasCard
  ) {
    return "direct-borderless";
  }
  return "group-bubble";
}

/**
 * Scales the collapsed prompt height threshold from the element's actual
 * computed `line-height` / `font-size` so larger accessibility text scales
 * still fold cleanly at ~6 rendered lines rather than cutting off mid-line.
 */
export function resolvePromptFoldHeightPx(
  node: HTMLElement,
  lineThreshold: number = USER_PROMPT_FOLD_LINE_THRESHOLD,
): number {
  if (
    typeof window === "undefined" ||
    typeof window.getComputedStyle !== "function"
  ) {
    return lineThreshold * DEFAULT_LINE_HEIGHT_PX + FOLD_VERTICAL_BUFFER_PX;
  }
  const style = window.getComputedStyle(node);
  const parsedLineHeight = Number.parseFloat(style.lineHeight);
  const parsedFontSize = Number.parseFloat(style.fontSize);
  const lineHeightPx =
    Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : Number.isFinite(parsedFontSize) && parsedFontSize > 0
        ? parsedFontSize * 1.5
        : DEFAULT_LINE_HEIGHT_PX;
  return Math.round(lineHeightPx * lineThreshold + FOLD_VERTICAL_BUFFER_PX);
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
