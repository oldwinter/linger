import { TeamHubRuntimeStateError } from "../executor/teamhub-runtime-state-client.js";
import { logAgentEvent } from "../observability/agent-log.js";

interface SnapshotQueue<TSnapshot> {
  readonly generation: number;
  next: TSnapshot | undefined;
  cancelled: boolean;
  /** Ends a retry delay early: a newer snapshot is written at once or the queue is cancelled/closed. */
  wake?: () => void;
}

// A snapshot TeamHub failed to store is written again after these delays.
const FIRST_RECORD_RETRY_MS = 1_000;
const MAX_RECORD_RETRY_MS = 60_000;

/**
 * Coalesces per-Computer snapshots so TeamHub receives one Computer's updates
 * one at a time, newest last, retrying retryable failures with backoff until
 * stored, superseded by a newer snapshot, cancelled, or closed.
 */
export class RunnerSnapshotRelay<TSnapshot> {
  readonly #queues = new Map<string, SnapshotQueue<TSnapshot>>();

  /**
   * Settles when the actual write currently in flight for a Computer finishes.
   * Never rejects. `cancel`/`close` never remove an entry: a queue that
   * replaces another one waits for the prior write to settle before writing,
   * so one Computer's writes never overlap within this relay.
   */
  readonly #inFlightWrites = new Map<string, Promise<void>>();

  #closed = false;

  #nextGeneration = 0;

  constructor(
    private readonly recordFailureEvent: string,
    private readonly record: (
      computerId: string,
      snapshot: TSnapshot,
    ) => Promise<void>,
  ) {}

  enqueue(computerId: string, snapshot: TSnapshot): void {
    if (this.#closed) return;
    const queue = this.#queues.get(computerId);
    if (queue && !queue.cancelled) {
      queue.next = snapshot;
      queue.wake?.();
      return;
    }
    const started: SnapshotQueue<TSnapshot> = {
      generation: ++this.#nextGeneration,
      next: snapshot,
      cancelled: false,
    };
    this.#queues.set(computerId, started);
    void this.#drain(computerId, started);
  }

  /** Cancels any pending snapshot or backoff retry for one Computer without affecting future enqueues. */
  cancel(computerId: string): void {
    const queue = this.#queues.get(computerId);
    if (!queue) return;
    this.#queues.delete(computerId);
    queue.cancelled = true;
    queue.next = undefined;
    const wake = queue.wake;
    queue.wake = undefined;
    wake?.();
  }

  /** Stops this relay permanently, clearing all pending snapshots and cancelling all retry timers. */
  close(): void {
    this.#closed = true;
    for (const [computerId, queue] of [...this.#queues.entries()]) {
      this.#queues.delete(computerId);
      queue.cancelled = true;
      queue.next = undefined;
      const wake = queue.wake;
      queue.wake = undefined;
      wake?.();
    }
  }

  #isQueueActive(computerId: string, queue: SnapshotQueue<TSnapshot>): boolean {
    const active = this.#queues.get(computerId);
    return (
      !this.#closed &&
      !queue.cancelled &&
      active === queue &&
      active.generation === queue.generation
    );
  }

  async #drain(
    computerId: string,
    queue: SnapshotQueue<TSnapshot>,
  ): Promise<void> {
    let retryMs = FIRST_RECORD_RETRY_MS;
    try {
      while (this.#isQueueActive(computerId, queue)) {
        // A queue this one replaced may still have a write in flight; wait
        // for it to settle so this Computer's writes never overlap.
        while (true) {
          if (this.#closed || this.#queues.get(computerId) !== queue) {
            return;
          }
          const prior = this.#inFlightWrites.get(computerId);
          if (!prior) {
            break;
          }
          await prior;
        }
        if (!this.#isQueueActive(computerId, queue)) break;
        const snapshot = queue.next;
        if (snapshot === undefined) break;
        queue.next = undefined;
        let resolveCompletion!: () => void;
        const completion = new Promise<void>((resolve) => {
          resolveCompletion = resolve;
        });
        this.#inFlightWrites.set(computerId, completion);
        try {
          await this.record(computerId, snapshot);
          if (!this.#isQueueActive(computerId, queue)) break;
          retryMs = FIRST_RECORD_RETRY_MS;
        } catch (error) {
          const retryable = !(
            error instanceof TeamHubRuntimeStateError && !error.retryable
          );
          logAgentEvent("warn", this.recordFailureEvent, {
            runnerId: computerId,
            retryable,
            error: error instanceof Error ? error.message : String(error),
          });
          if (!this.#isQueueActive(computerId, queue)) break;
          // The Computer reports again only when state changes, so the unsaved
          // snapshot is kept until TeamHub stores it; a newer one that arrives
          // meanwhile replaces it.
          if (!retryable || queue.next !== undefined) continue;
          queue.next = snapshot;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              queue.wake = undefined;
              resolve();
            }, retryMs);
            timer.unref();
            queue.wake = () => {
              clearTimeout(timer);
              queue.wake = undefined;
              resolve();
            };
          });
          if (!this.#isQueueActive(computerId, queue)) break;
          retryMs = Math.min(2 * retryMs, MAX_RECORD_RETRY_MS);
        } finally {
          resolveCompletion();
          if (this.#inFlightWrites.get(computerId) === completion) {
            this.#inFlightWrites.delete(computerId);
          }
        }
      }
    } finally {
      if (this.#queues.get(computerId) === queue) {
        this.#queues.delete(computerId);
      }
    }
  }
}
