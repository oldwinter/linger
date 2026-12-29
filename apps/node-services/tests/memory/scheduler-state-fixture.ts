import type {
  MemoryCalendarState,
  MemoryCalendarStore,
} from "../../src/memory/scheduler.js";
import {
  formatIsoTimestampMicros,
  parseIsoTimestampMicros,
  type PendingSessionTrigger,
  type SavePendingAcceptedInput,
  type SessionTriggerCursor,
  type SessionTriggerStore,
} from "../../src/memory/session-triggers.js";

/** An in-memory calendar row; pass the same store to a "restarted" scheduler. */
export class MemoryCalendarFixture implements MemoryCalendarStore {
  saved: MemoryCalendarState | undefined;
  saves = 0;

  async save(state: MemoryCalendarState): Promise<void> {
    // The database stores a copy; later in-place edits must not leak into it.
    this.saved = JSON.parse(JSON.stringify(state)) as MemoryCalendarState;
    this.saves += 1;
  }
}

/** In-memory Session trigger rows that survive a "restarted" monitor and model PG CAS + monotonic clock across replicas. */
export class SessionTriggerFixture implements SessionTriggerStore {
  cursor: SessionTriggerCursor | undefined;
  readonly pending = new Map<string, PendingSessionTrigger>();
  readonly lastAcceptedAtUs = new Map<string, bigint>();
  readonly manualRequestedAtByRecording = new Map<string, string>();

  async loadCursor() {
    return this.cursor && { ...this.cursor };
  }
  async saveCursor(cursor: SessionTriggerCursor) {
    this.cursor = { ...cursor };
  }
  async loadPending() {
    return [...this.pending.values()].map(
      (pending) => JSON.parse(JSON.stringify(pending)) as PendingSessionTrigger,
    );
  }
  async savePending(key: string, pending: PendingSessionTrigger) {
    const existing = this.pending.get(key);
    if (!pending.target.runToken && existing?.target.runToken) {
      return;
    }
    const copy = JSON.parse(JSON.stringify(pending)) as PendingSessionTrigger;
    this.pending.set(key, copy);
    const acceptedUs = copy.target.acceptedAt
      ? parseIsoTimestampMicros(copy.target.acceptedAt)
      : undefined;
    if (acceptedUs !== undefined) {
      const prev = this.lastAcceptedAtUs.get(key);
      if (prev === undefined || acceptedUs > prev) {
        this.lastAcceptedAtUs.set(key, acceptedUs);
      }
    }
  }
  async removePending(key: string) {
    this.pending.delete(key);
  }
  async savePendingAccepted(
    key: string,
    input: SavePendingAcceptedInput,
  ): Promise<{ acceptedAt: string; pending?: PendingSessionTrigger }> {
    const existing = this.pending.get(key);
    const recordingId =
      input.recordingId ??
      input.pending?.target.recordingId ??
      existing?.target.recordingId;
    const baseUs =
      (input.clockIso ? parseIsoTimestampMicros(input.clockIso) : undefined) ??
      BigInt(Date.now()) * 1000n;
    let minNextUs = baseUs;
    const bumpAbove = (iso: string | undefined) => {
      if (!iso) return;
      const parsed = parseIsoTimestampMicros(iso);
      if (parsed !== undefined && parsed + 1n > minNextUs) {
        minNextUs = parsed + 1n;
      }
    };
    const prevUs = this.lastAcceptedAtUs.get(key);
    if (prevUs !== undefined && prevUs + 1n > minNextUs) {
      minNextUs = prevUs + 1n;
    }
    bumpAbove(existing?.target.acceptedAt);
    if (recordingId) {
      bumpAbove(this.manualRequestedAtByRecording.get(recordingId));
    }
    this.lastAcceptedAtUs.set(key, minNextUs);
    const acceptedAt = formatIsoTimestampMicros(minNextUs);
    if (input.patchExisting && existing) {
      const patch = input.patchExisting;
      const nextAttemptMs = patch.preserveSchedule
        ? Math.max(
            Date.parse(existing.nextAttemptAt),
            Date.parse(patch.nextAttemptAt),
          )
        : Date.parse(patch.nextAttemptAt);
      const stored: PendingSessionTrigger = JSON.parse(
        JSON.stringify({
          target: {
            ...existing.target,
            acceptedAt,
            runToken: patch.runToken,
            ...(patch.summaryOptions
              ? { summaryOptions: patch.summaryOptions }
              : {}),
            ...(patch.forceRegenerate ? { forceRegenerate: true } : {}),
            ...(patch.deferredForQuickNotes
              ? { deferredForQuickNotes: true }
              : {}),
          },
          attempts: 0,
          nextAttemptAt: new Date(nextAttemptMs).toISOString(),
        }),
      ) as PendingSessionTrigger;
      this.pending.set(key, stored);
      return {
        acceptedAt,
        pending: JSON.parse(JSON.stringify(stored)) as PendingSessionTrigger,
      };
    }
    if (input.pending) {
      const stored: PendingSessionTrigger = JSON.parse(
        JSON.stringify({
          ...input.pending,
          target: { ...input.pending.target, acceptedAt },
        }),
      ) as PendingSessionTrigger;
      this.pending.set(key, stored);
      return {
        acceptedAt,
        pending: JSON.parse(JSON.stringify(stored)) as PendingSessionTrigger,
      };
    }
    return { acceptedAt };
  }
  async savePendingIfRunToken(
    key: string,
    expectedRunToken: string | undefined,
    pending: PendingSessionTrigger,
  ): Promise<boolean> {
    const existing = this.pending.get(key);
    if (!existing) return false;
    if ((existing.target.runToken ?? null) !== (expectedRunToken ?? null)) {
      return false;
    }
    await this.savePending(key, pending);
    return true;
  }
  async removePendingIfRunToken(
    key: string,
    expectedRunToken: string | undefined,
  ): Promise<boolean> {
    const existing = this.pending.get(key);
    if (!existing) return false;
    if ((existing.target.runToken ?? null) !== (expectedRunToken ?? null)) {
      return false;
    }
    await this.removePending(key);
    return true;
  }
}
