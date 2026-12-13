import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ModelQueue,
  type ModelEndpoint,
  type ModelWork,
} from "../../../src/agent/runner-gateway/model-queue.js";
import { runPriorities } from "../../../src/model-tasks.js";

const antigravity: ModelEndpoint = {
  computerId: "runner-local",
  runtimeType: "antigravity",
};

const done = { outcome: "operation.completed" };
const failed = { outcome: "operation.failed" };

const chatRun = (key: string): ModelWork => ({
  priority: runPriorities.chat,
  kind: "chat",
  key,
});

const flush = () => Promise.resolve().then(() => undefined);

const track = <T>(promise: Promise<T>) => {
  const result: { value?: T; error?: unknown } = {};
  void promise.then(
    (value) => {
      result.value = value;
    },
    (error: unknown) => {
      result.error = error;
    },
  );
  return result;
};

describe("ModelQueue subscription backoff and recovery", () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T04:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps subscription chats unblocked across burst/quota 429s and recovers queued chats without background calls", async () => {
    const queue = new ModelQueue(() => ({ initial: 10, max: 10 }));

    // A 3-run concurrent 429 burst within 3s halves 10 -> 5 only once (not 10 -> 5 -> 2 -> 1).
    const burst = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        queue.acquire(antigravity, chatRun(`burst-${i}`), signal),
      ),
    );
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    burst[0]!.release(failed);
    vi.advanceTimersByTime(3_000);
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    burst[1]!.release(failed);
    vi.advanceTimersByTime(20);
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    burst[2]!.release(failed);
    burst[3]!.release(done);
    burst[4]!.release(done);
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(5);

    // Lone-request quota exhaustion after cooldown must not collapse 5 -> 2 -> 1.
    vi.advanceTimersByTime(70_000);
    const lone = await queue.acquire(
      antigravity,
      chatRun("lone-quota"),
      signal,
    );
    vi.advanceTimersByTime(10_000);
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    lone.release(failed);
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(5);

    // Two concurrent chats still start immediately without queueing.
    const positionsA: number[] = [];
    const positionsB: number[] = [];
    const chatA = await queue.acquire(
      antigravity,
      chatRun("chat-a"),
      signal,
      (ahead) => positionsA.push(ahead),
    );
    const chatB = await queue.acquire(
      antigravity,
      chatRun("chat-b"),
      signal,
      (ahead) => positionsB.push(ahead),
    );
    expect(positionsA).toEqual([]);
    expect(positionsB).toEqual([]);

    // Even if sustained concurrent overloads (spaced >60s apart) drop 5 -> 2 -> 1,
    // a queued second chat wakes up and admits automatically once the retry window expires,
    // without needing any background model_invoke calls.
    vi.advanceTimersByTime(65_000);
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(2);
    vi.advanceTimersByTime(65_000);
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(1);
    chatB.release(done);

    const queuedPositions: number[] = [];
    const queuedChat = track(
      queue.acquire(antigravity, chatRun("chat-queued"), signal, (ahead) =>
        queuedPositions.push(ahead),
      ),
    );
    await flush();
    expect(queuedChat.value).toBeUndefined();
    expect(queuedPositions).toEqual([1]);

    // Before the 5-minute retry window expires, the second chat stays queued.
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(queuedChat.value).toBeUndefined();

    // At 5 minutes, recovery steps 1 -> 2 and wakes the queued chat while chatA is still running.
    await vi.advanceTimersByTimeAsync(1);
    expect(queuedChat.value).toBeDefined();
    expect(queuedPositions).toEqual([1, 0]);
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(2);

    chatA.release(done);
    queuedChat.value!.release(done);

    // After subsequent 60s windows, concurrency climbs back 2 -> 4 -> 8 -> 10.
    for (const expected of [4, 8, 10]) {
      vi.advanceTimersByTime(60_000);
      const probe = await queue.acquire(
        antigravity,
        chatRun(`climb-${expected}`),
        signal,
      );
      expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(expected);
      probe.release(done);
    }
  });

  it("still backs off when a concurrent peer finished moments before a rate_limit overload", async () => {
    const queue = new ModelQueue(() => ({ initial: 10, max: 10 }));
    const a = await queue.acquire(antigravity, chatRun("a"), signal);
    const b = await queue.acquire(antigravity, chatRun("b"), signal);
    vi.advanceTimersByTime(10_000);
    a.release(done);
    // 1 second after peer released, b fails with rate_limit -> 5s lookback still sees peak=2.
    vi.advanceTimersByTime(1_000);
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    b.release(failed);
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(5);
  });

  it("recovers while idle and admits concurrent chats immediately once the retry window has passed", async () => {
    const queue = new ModelQueue(() => ({ initial: 10, max: 10 }));
    const first = await queue.acquire(antigravity, chatRun("first"), signal);
    const second = await queue.acquire(antigravity, chatRun("second"), signal);
    queue.observe(antigravity, { type: "overload", reason: "rate_limit" });
    first.release(failed);
    second.release(done);
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(5);

    // Idle for 5+ minutes with zero background calls -> recovers 5 -> 10 on next acquire.
    vi.advanceTimersByTime(6 * 60_000);
    const leases = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        queue.acquire(antigravity, chatRun(`after-idle-${i}`), signal),
      ),
    );
    expect(queue.healthSummary().lanes[0]?.concurrency_limit).toBe(10);
    for (const lease of leases) lease.release(done);
  });
});
