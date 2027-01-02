import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  isPlainRecord,
  safeFiniteNumber,
  safeString,
} from "@/lib/payload-records";

type ActivityEvent = components["schemas"]["NetworkActivityEvent"];
type ActivitySnapshotResponse =
  components["schemas"]["NetworkActivitySnapshot"];

function safeByteCount(value: unknown): number {
  const count = safeFiniteNumber(value, 0);
  return count > 0 ? count : 0;
}

export function normalizeActivityEvent(value: unknown): ActivityEvent | null {
  if (!isPlainRecord(value)) return null;
  return {
    at: safeFiniteNumber(value.at, 0),
    boundary: safeString(value.boundary),
    estimated: value.estimated === true,
    id: safeString(value.id),
    kind: safeString(value.kind),
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    received: safeByteCount(value.received),
    ...(typeof value.room === "string" ? { room: value.room } : {}),
    sent: safeByteCount(value.sent),
    source: safeString(value.source),
    state: safeString(value.state),
    target: safeString(value.target),
    ...(typeof value.turn === "string" ? { turn: value.turn } : {}),
  };
}

export function isValidNetworkActivitySnapshot(
  raw: unknown,
): raw is ActivitySnapshotResponse {
  return (
    isPlainRecord(raw) &&
    (Array.isArray(raw.events) ||
      Array.isArray(raw.pending) ||
      typeof raw.confirm === "boolean")
  );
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
