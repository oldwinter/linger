import { useSyncExternalStore } from "react";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type Briefing = components["schemas"]["CommuteBriefing"];

/**
 * Matches TeamHub's `ListBriefingRooms` eligibility for selectable source Rooms:
 * excludes departed Rooms (`participation === "left"`), Thread Rooms, and
 * stealth `/btw` Side Cabins.
 */
export function isBriefingSourceRoomEligible(room: {
  kind?: string;
  participation?: string;
  side_chat_kind?: string;
}): boolean {
  return (
    room.participation !== "left" &&
    room.kind !== "thread" &&
    room.side_chat_kind !== "btw"
  );
}

export type TearOffSource = { tenantId: string } & (
  | { widgetId: string }
  | { roomId: string; messageId: string; text: string }
);

interface Panel {
  source: TearOffSource;
  popup: Window | null;
}
let panel: Panel | null = null;
const listeners = new Set<() => void>();
function publish(next: Panel | null) {
  panel = next;
  for (const fn of listeners) fn();
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function useTearOff() {
  return useSyncExternalStore(subscribe, () => panel);
}

export function openTearOff(source: TearOffSource) {
  if (panel?.popup && !panel.popup.closed) panel.popup.close();
  let popup: Window | null = null;
  if (!window.matchMedia("(pointer: coarse)").matches) {
    try {
      popup = window.open(
        "",
        "linger-commute-card",
        "popup,width=430,height=670",
      );
    } catch {
      /* The in-page card also works when popups are unavailable. */
    }
  }
  const next = { source, popup };
  publish(next);
  popup?.addEventListener(
    "pagehide",
    () => {
      if (panel === next) publish(null);
    },
    { once: true },
  );
}
export function closeTearOff() {
  const popup = panel?.popup;
  publish(null);
  popup?.close();
}
