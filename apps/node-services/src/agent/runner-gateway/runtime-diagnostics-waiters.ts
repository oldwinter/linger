/**
 * Tracks per-Computer waiters interested in subsequent
 * `runner.runtime_diagnostics` pushes (for example recovering an Antigravity
 * operation after a local account switch refreshes a degraded model catalog).
 */
export class RuntimeDiagnosticsWaiterRegistry {
  readonly #waiters = new Map<string, Set<() => void>>();

  notify(computerId: string): void {
    for (const wake of [...(this.#waiters.get(computerId) ?? [])]) {
      wake();
    }
  }

  close(): void {
    for (const waiters of [...this.#waiters.values()]) {
      for (const wake of [...waiters]) wake();
    }
    this.#waiters.clear();
  }

  async waitForUpdate(
    computerId: string,
    isConnected: () => boolean,
    predicate: () => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (predicate()) return true;
    if (timeoutMs <= 0 || !isConnected()) {
      return false;
    }
    signal?.throwIfAborted();
    return await new Promise<boolean>((resolve, reject) => {
      let waiters = this.#waiters.get(computerId);
      if (waiters === undefined) {
        waiters = new Set();
        this.#waiters.set(computerId, waiters);
      }
      const ownWaiters = waiters;
      const finish = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        ownWaiters.delete(onUpdate);
        if (ownWaiters.size === 0) {
          this.#waiters.delete(computerId);
        }
      };
      const onUpdate = (): void => {
        if (predicate()) {
          finish();
          resolve(true);
          return;
        }
        if (!isConnected()) {
          finish();
          resolve(false);
        }
      };
      const onTimeout = (): void => {
        finish();
        resolve(predicate());
      };
      const onAbort = (): void => {
        finish();
        reject(signal?.reason);
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      ownWaiters.add(onUpdate);
    });
  }
}
