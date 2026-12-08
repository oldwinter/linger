import type { TeamHubSideChatSummary } from "@/features/teamhub/teamhub-types";

export const SIDE_CHAT_MENU_EDGE_MARGIN = 8;
export const DEFAULT_SIDE_CHAT_MENU_WIDTH = 212;

export interface SideChatMenuPosition {
  left: number;
  side: "bottom" | "top";
  top: number;
}

/**
 * Places a Side Chat context menu at the pointer point, flipping left/above
 * when space is tighter on the right/bottom and clamping inside the viewport.
 */
export function computeSideChatMenuPosition(
  point: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin: number = SIDE_CHAT_MENU_EDGE_MARGIN,
): SideChatMenuPosition {
  const width = size.width > 0 ? size.width : DEFAULT_SIDE_CHAT_MENU_WIDTH;
  const height = Math.max(0, size.height);
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const maxTop = Math.max(margin, viewport.height - height - margin);

  const preferredLeft =
    point.x + width > viewport.width - margin && point.x - width >= margin
      ? point.x - width
      : point.x;
  const preferredTop =
    height > 0 &&
    point.y + height > viewport.height - margin &&
    point.y - height >= margin
      ? point.y - height
      : point.y;

  const left = Math.max(margin, Math.min(preferredLeft, maxLeft));
  const top = Math.max(margin, Math.min(preferredTop, maxTop));
  return {
    left,
    side: top < point.y ? "top" : "bottom",
    top,
  };
}

/**
 * Determines which room to navigate to after closing (archiving) one or more
 * Side Chats. Returns null when the currently open room is unaffected.
 */
export function resolveNextRoomIdAfterClose(
  activeItems: readonly TeamHubSideChatSummary[],
  closingIds: ReadonlySet<string>,
  currentRoomId: string,
  directRoomId: string,
): string | null {
  if (!closingIds.has(currentRoomId)) {
    return null;
  }
  const currentIndex = activeItems.findIndex(
    (item) => item.id === currentRoomId,
  );
  if (currentIndex === -1) {
    const fallback = activeItems.find((item) => !closingIds.has(item.id));
    return fallback ? fallback.id : directRoomId;
  }
  for (let index = currentIndex + 1; index < activeItems.length; index += 1) {
    const candidate = activeItems[index];
    if (candidate && !closingIds.has(candidate.id)) {
      return candidate.id;
    }
  }
  for (let index = currentIndex - 1; index >= 0; index -= 1) {
    const candidate = activeItems[index];
    if (candidate && !closingIds.has(candidate.id)) {
      return candidate.id;
    }
  }
  return directRoomId;
}
