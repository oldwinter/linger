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

// A request may emit multiple byte deltas, even in the same millisecond.
// Drop only exact replays within this snapshot. Never retain sample keys.
export function* distinctSamples(
  events: readonly ActivityEvent[],
  selection?: Selection,
) {
  const seen = new Set<string>();
  for (const e of events) {
    if (selection && !inTurn(e, selection)) continue;
    const key = JSON.stringify([
      e.room,
      e.turn,
      e.id,
      e.at,
      e.source,
      e.kind,
      e.boundary,
      e.target,
      e.state,
      e.reason,
      e.sent,
      e.received,
      e.estimated,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    yield e;
  }
}

export function hasEstimatedBytes(e: ActivityEvent) {
  return e.estimated && (e.sent > 0 || e.received > 0);
}
