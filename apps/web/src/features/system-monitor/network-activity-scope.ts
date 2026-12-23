import type { ActivityEvent } from "@/features/teamhub/network-observation";

export interface Selection {
  room?: string;
  turn?: string;
}

export function inTurn(e: ActivityEvent, selection: Selection) {
  return Boolean(
    selection.room &&
    selection.turn &&
    e.room === selection.room &&
    e.turn === selection.turn,
  );
}

export function stoppedBeforeSend(e: ActivityEvent) {
  return e.state === "blocked" && e.sent === 0 && e.received === 0;
}

// A local proxy identifies only the first hop, not the final destination.
export function offDevice(e: ActivityEvent) {
  return (
    !stoppedBeforeSend(e) && (e.boundary === "internet" || e.boundary === "lan")
  );
}
