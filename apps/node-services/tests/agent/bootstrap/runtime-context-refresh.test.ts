import { expect, it, vi } from "vitest";
import { createRuntimeContextRefresh } from "../../../src/agent/bootstrap/runtime-context-refresh.js";

it("backs off only failed keys, caps the delay and resets after recovery", async () => {
  vi.useFakeTimers();
  const refresh = vi
    .fn(async (_keys?: readonly string[]) => ["a"])
    .mockResolvedValueOnce(["a", "b"]);
  const scheduler = createRuntimeContextRefresh(refresh);
  try {
    scheduler.request();
    await vi.advanceTimersByTimeAsync(0);
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const calls = refresh.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(refresh).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(refresh).toHaveBeenCalledTimes(calls + 1);
      expect(refresh).toHaveBeenLastCalledWith(
        calls === 1 ? ["a", "b"] : ["a"],
      );
    }
    refresh.mockResolvedValueOnce([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(0);
    scheduler.request();
    expect(refresh).toHaveBeenLastCalledWith(undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenLastCalledWith(["a"]);
    await scheduler.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await scheduler.close();
    vi.useRealTimers();
  }
});

it("preserves a full scan requested during a failed pass or its backoff", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(async (_keys?: readonly string[]) => ["a"]);
  const scheduler = createRuntimeContextRefresh(refresh);
  try {
    scheduler.request();
    scheduler.request();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh.mock.calls).toEqual([[undefined], [undefined]]);
    scheduler.request();
    scheduler.request();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenLastCalledWith(undefined);
  } finally {
    await scheduler.close();
    vi.useRealTimers();
  }
});

it("drains the running refresh and discards pending work and retry timers on close", async () => {
  vi.useFakeTimers();
  let reject!: (error: Error) => void;
  const refresh = vi.fn(
    () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      }),
  );
  const scheduler = createRuntimeContextRefresh(refresh);
  try {
    scheduler.request();
    scheduler.request();
    let closed = false;
    const closing = scheduler.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    reject(new Error("shutdown"));
    await closing;
    scheduler.request();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledOnce();
  } finally {
    await scheduler.close();
    vi.useRealTimers();
  }
});
