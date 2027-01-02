import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  isPlainRecord,
  safeFiniteNumber,
  safeString,
} from "@/lib/payload-records";

type ActivityEvent = components["schemas"]["NetworkActivityEvent"];
type ActivitySnapshotResponse =
  components["schemas"]["NetworkActivitySnapshot"];

function normalizeActivityEvent(value: unknown): ActivityEvent | null {
  if (!isPlainRecord(value)) return null;
  return {
    at: safeFiniteNumber(value.at, 0),
    boundary: safeString(value.boundary),
    estimated: value.estimated === true,
    id: safeString(value.id),
    kind: safeString(value.kind),
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    received: safeFiniteNumber(value.received, 0),
    ...(typeof value.room === "string" ? { room: value.room } : {}),
    sent: safeFiniteNumber(value.sent, 0),
    source: safeString(value.source),
    state: safeString(value.state),
    target: safeString(value.target),
    ...(typeof value.turn === "string" ? { turn: value.turn } : {}),
  };
}

export function normalizeNetworkActivitySnapshot(
  raw: unknown,
): ActivitySnapshotResponse {
  if (!isPlainRecord(raw)) {
    return { confirm: false, events: [], pending: [] };
  }
  const events = Array.isArray(raw.events)
    ? raw.events.flatMap((entry) => {
        const event = normalizeActivityEvent(entry);
        return event ? [event] : [];
      })
    : [];
  const pending = Array.isArray(raw.pending)
    ? raw.pending.flatMap((entry) => {
        const event = normalizeActivityEvent(entry);
        return event ? [event] : [];
      })
    : [];
  return {
    ...raw,
    confirm: raw.confirm === true,
    events,
    pending,
  };
}
