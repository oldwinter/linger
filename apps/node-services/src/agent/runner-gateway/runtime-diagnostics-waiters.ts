import type { RunnerHello } from "@linger/wire-contracts/runner-gateway/types";

export interface AntigravityModelRecoveryBudget {
  consumed: boolean;
}

interface DiagnosticsWaiterEntry {
  readonly connectionEpoch: number;
  readonly wake: () => void;
  readonly fail: () => void;
}

/**
 * Tracks per-Computer waiters interested in subsequent
 * `runner.runtime_diagnostics` and `agent_runner.ready` pushes on a specific
 * connection epoch (for example recovering an Antigravity operation after a
 * local account switch refreshes a degraded model catalog).
 */
export class RuntimeDiagnosticsWaiterRegistry {
  readonly #waiters = new Map<string, Set<DiagnosticsWaiterEntry>>();

  notify(computerId: string, connectionEpoch: number): void {
    for (const entry of [...(this.#waiters.get(computerId) ?? [])]) {
      if (entry.connectionEpoch === connectionEpoch) {
        entry.wake();
      }
    }
  }

  disconnect(computerId: string, connectionEpoch: number): void {
    for (const entry of [...(this.#waiters.get(computerId) ?? [])]) {
      if (entry.connectionEpoch === connectionEpoch) {
        entry.fail();
      }
    }
  }

  close(): void {
    for (const waiters of [...this.#waiters.values()]) {
      for (const entry of [...waiters]) entry.fail();
    }
    this.#waiters.clear();
  }

  async waitForUpdate(
    computerId: string,
    connectionEpoch: number,
    isConnected: () => boolean,
    predicate: () => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!isConnected()) {
      return false;
    }
    if (predicate()) return true;
    if (timeoutMs <= 0) {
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
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        ownWaiters.delete(entry);
        if (ownWaiters.size === 0) {
          this.#waiters.delete(computerId);
        }
      };
      const onUpdate = (): void => {
        if (settled) return;
        if (!isConnected()) {
          finish();
          resolve(false);
          return;
        }
        if (predicate()) {
          finish();
          resolve(true);
        }
      };
      const onFail = (): void => {
        if (settled) return;
        finish();
        resolve(false);
      };
      const onTimeout = (): void => {
        if (settled) return;
        finish();
        resolve(isConnected() && predicate());
      };
      const onAbort = (): void => {
        if (settled) return;
        finish();
        reject(signal?.reason);
      };
      const entry: DiagnosticsWaiterEntry = {
        connectionEpoch,
        wake: onUpdate,
        fail: onFail,
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      ownWaiters.add(entry);
    });
  }
}

export function mergeRuntimeRegistrationDiagnostics(
  hello: Pick<RunnerHello, "runtimes" | "runtime_registrations">,
  runtimeDiagnostics: RunnerHello["runtime_diagnostics"],
  revision: number,
  owner: { readonly tenantId: string; readonly ownerActorId: string },
): RunnerHello["runtime_registrations"] {
  type Observation = RunnerHello["runtime_registrations"][number];
  const observe = (
    base: Pick<Observation, "tenant_id" | "owner_actor_id">,
    diagnostic: RunnerHello["runtime_diagnostics"][number],
    previousRevision = 0,
  ): Observation => {
    const available = hello.runtimes.includes(diagnostic.type);
    return {
      ...base,
      provider_type: diagnostic.type,
      status: available ? ("online" as const) : ("unavailable" as const),
      // Keep each registration observation's revision strictly ahead of its
      // previous value even when the Daemon's diagnostics counter is lower
      // than the clock-seeded revision sent in runner.hello.
      revision: Math.max(revision, previousRevision + 1),
      capabilities: available ? ["turn"] : [],
      runtime_diagnostics: structuredClone(
        diagnostic,
      ) as unknown as Observation["runtime_diagnostics"],
    };
  };
  const registrations = hello.runtime_registrations;
  const updated = registrations.map((observation) => {
    const diagnostic = runtimeDiagnostics.find(
      ({ type }) => type === observation.provider_type,
    );
    return diagnostic
      ? {
          ...observation,
          ...observe(observation, diagnostic, observation.revision),
        }
      : observation;
  });
  // A Computer leaves a Runtime that is not installed out of its hello, so a
  // Runtime that becomes available later gets the registration the hello would
  // have given it.
  for (const diagnostic of runtimeDiagnostics) {
    if (
      hello.runtimes.includes(diagnostic.type) &&
      !registrations.some(
        ({ provider_type }) => provider_type === diagnostic.type,
      )
    ) {
      updated.push(
        observe(
          {
            tenant_id: owner.tenantId,
            owner_actor_id: owner.ownerActorId,
          },
          diagnostic,
        ),
      );
    }
  }
  return updated;
}
