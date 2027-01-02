import { AdaptiveLimit, type ConcurrencyRange } from "./adaptive-limit.js";
import type { ModelEndpointView } from "./model-queue-health.js";

/** Maximum idle connected endpoint limits retained before LRU eviction. */
export const MAX_IDLE_MODEL_QUEUE_LIMITS = 256;
/** Idle connected endpoint limit retention horizon (30 minutes). */
export const IDLE_MODEL_QUEUE_LIMIT_TTL_MS = 30 * 60_000;
/** Bounded reconnect cache for adapted limits of recently disconnected computers. */
const MAX_DISCONNECTED_LEARNED_LIMITS = 64;
const DISCONNECTED_LEARNED_TTL_MS = 10 * 60_000;

interface DisconnectedLearnedEntry {
  readonly limit: AdaptiveLimit;
  readonly disconnectedAt: number;
}

function sameConcurrencyRange(
  a: ConcurrencyRange,
  b: ConcurrencyRange,
): boolean {
  return (
    a.initial === b.initial &&
    a.max === b.max &&
    Boolean(a.passthrough) === Boolean(b.passthrough) &&
    Boolean(a.fixed) === Boolean(b.fixed) &&
    Boolean(a.pinned) === Boolean(b.pinned) &&
    (a.strategy ?? "latency") === (b.strategy ?? "latency")
  );
}

/**
 * Bounded per-endpoint AdaptiveLimit, endpoint descriptor, and pause-flag
 * registry for ModelQueue. Keeps `limits`, `endpoints`, and `lastUsedAt`
 * strictly 1:1, never evicts protected (active/waiting/gated) or connected
 * paused keys, drops disconnected endpoints immediately, and retains a small
 * TTL-bounded cache of adapted limits across brief reconnects without
 * exposing dead lanes.
 */
export class ModelQueueLimitCache<TEndpoint extends ModelEndpointView> {
  readonly limits = new Map<string, AdaptiveLimit>();
  readonly endpoints = new Map<string, TEndpoint>();
  readonly paused = new Set<string>();
  readonly #lastUsedAt = new Map<string, number>();
  readonly #disconnectedLearned = new Map<string, DisconnectedLearnedEntry>();
  #nextIdleExpiryAt = Infinity;

  get(key: string): AdaptiveLimit | undefined {
    return this.limits.get(key);
  }

  has(key: string): boolean {
    return this.limits.has(key);
  }

  resolve(
    key: string,
    endpoint: TEndpoint,
    range: ConcurrencyRange,
    now: number,
    isProtected: (key: string) => boolean,
    protectedUpperBound: number,
  ): { readonly limit: AdaptiveLimit; readonly reset: boolean } {
    this.endpoints.set(key, endpoint);
    let limit = this.limits.get(key);
    let reset = false;
    if (!limit) {
      const cached = this.#disconnectedLearned.get(key);
      if (cached) {
        this.#disconnectedLearned.delete(key);
        if (
          now - cached.disconnectedAt <= DISCONNECTED_LEARNED_TTL_MS &&
          sameConcurrencyRange(cached.limit.range, range)
        ) {
          limit = cached.limit;
        }
      }
    }
    if (!limit || !sameConcurrencyRange(limit.range, range)) {
      limit = new AdaptiveLimit(range);
      reset = true;
      if (range.passthrough) this.paused.delete(key);
    }
    this.#touchEntry(key, limit, now);
    this.pruneIdle(now, isProtected, protectedUpperBound, key);
    return { limit, reset };
  }

  touch(
    key: string,
    now: number,
    isProtected: (key: string) => boolean,
    protectedUpperBound: number,
  ): void {
    const limit = this.limits.get(key);
    if (limit) {
      this.#touchEntry(key, limit, now);
    }
    this.pruneIdle(now, isProtected, protectedUpperBound);
  }

  disconnectKey(
    key: string,
    now: number,
    isProtected: (key: string) => boolean,
  ): boolean {
    if (isProtected(key)) return false;
    const limit = this.limits.get(key);
    this.#deleteEntry(key);
    if (limit?.hasAdaptedLimit()) {
      this.#stashDisconnectedLearned(key, limit, now);
    }
    return true;
  }

  disconnectComputer(
    computerId: string,
    now: number,
    isProtected: (key: string) => boolean,
  ): void {
    const prefix = `${computerId}\n`;
    for (const [key, endpoint] of [...this.endpoints.entries()]) {
      if (endpoint.computerId === computerId) {
        this.disconnectKey(key, now, isProtected);
      }
    }
    for (const key of [...this.paused]) {
      if (key.startsWith(prefix) && !isProtected(key)) {
        this.paused.delete(key);
      }
    }
    this.#pruneDisconnectedLearned(now);
  }

  pruneIdle(
    now: number,
    isProtected: (key: string) => boolean,
    protectedUpperBound: number,
    keepKey?: string,
  ): void {
    const needsTtlSweep = now >= this.#nextIdleExpiryAt;
    const maxTotal =
      protectedUpperBound + this.paused.size + MAX_IDLE_MODEL_QUEUE_LIMITS;
    if (!needsTtlSweep && this.limits.size <= maxTotal) return;

    if (needsTtlSweep) {
      let nextExpiry = Infinity;
      for (const [key, lastUsed] of [...this.#lastUsedAt.entries()]) {
        if (key === keepKey) {
          const expiresAt = lastUsed + IDLE_MODEL_QUEUE_LIMIT_TTL_MS;
          if (expiresAt < nextExpiry) nextExpiry = expiresAt;
          continue;
        }
        if (isProtected(key) || this.paused.has(key)) continue;
        const expiresAt = lastUsed + IDLE_MODEL_QUEUE_LIMIT_TTL_MS;
        if (now >= expiresAt) {
          this.#deleteEntry(key);
        } else if (expiresAt < nextExpiry) {
          nextExpiry = expiresAt;
        }
      }
      this.#nextIdleExpiryAt = nextExpiry;
    }

    if (this.limits.size > maxTotal) {
      let excess = this.limits.size - maxTotal;
      for (const key of [...this.limits.keys()]) {
        if (excess <= 0) break;
        if (key === keepKey || isProtected(key) || this.paused.has(key)) {
          continue;
        }
        this.#deleteEntry(key);
        excess -= 1;
      }
    }
  }

  #touchEntry(key: string, limit: AdaptiveLimit, now: number): void {
    this.limits.delete(key);
    this.limits.set(key, limit);
    this.#lastUsedAt.delete(key);
    this.#lastUsedAt.set(key, now);
    const expiresAt = now + IDLE_MODEL_QUEUE_LIMIT_TTL_MS;
    if (expiresAt < this.#nextIdleExpiryAt) {
      this.#nextIdleExpiryAt = expiresAt;
    }
  }

  #deleteEntry(key: string): void {
    this.limits.delete(key);
    this.endpoints.delete(key);
    this.#lastUsedAt.delete(key);
    this.paused.delete(key);
  }

  #stashDisconnectedLearned(
    key: string,
    limit: AdaptiveLimit,
    now: number,
  ): void {
    this.#disconnectedLearned.delete(key);
    this.#disconnectedLearned.set(key, { limit, disconnectedAt: now });
    this.#pruneDisconnectedLearned(now);
  }

  #pruneDisconnectedLearned(now: number): void {
    for (const [key, entry] of [...this.#disconnectedLearned.entries()]) {
      if (now - entry.disconnectedAt > DISCONNECTED_LEARNED_TTL_MS) {
        this.#disconnectedLearned.delete(key);
      } else {
        break;
      }
    }
    while (this.#disconnectedLearned.size > MAX_DISCONNECTED_LEARNED_LIMITS) {
      const oldestKey = this.#disconnectedLearned.keys().next().value;
      if (oldestKey === undefined) break;
      this.#disconnectedLearned.delete(oldestKey);
    }
  }
}
