// Keep the first position and admission in the ordered status stream. While
// waiting, allow at most one replacement after the previous offer settles.
const POSITION_INTERVAL_MS = 150;

interface PendingPosition {
  ahead: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class QueuePositionUpdates {
  #last?: number;
  #pending?: PendingPosition;
  #published = Promise.resolve();
  #closed = false;

  constructor(private readonly publish: (ahead: number) => Promise<void>) {}

  readonly report = (ahead: number): void => {
    if (this.#closed || ahead === this.#last) return;
    const first = this.#last === undefined || this.#last === 0;
    this.#last = ahead;
    if (first || ahead === 0) {
      this.discardIntermediate();
      this.#published = this.publish(ahead);
      return;
    }
    if (this.#pending) {
      this.#pending.ahead = ahead;
      return;
    }
    const pending: PendingPosition = { ahead };
    this.#pending = pending;
    void this.#published.then(() => {
      if (this.#pending !== pending) return;
      pending.timer = setTimeout(() => {
        this.#pending = undefined;
        this.#published = this.publish(pending.ahead);
      }, POSITION_INTERVAL_MS);
      pending.timer.unref?.();
    });
  };

  discardIntermediate(): void {
    clearTimeout(this.#pending?.timer);
    this.#pending = undefined;
  }

  close(): void {
    this.#closed = true;
    this.discardIntermediate();
  }
}
