import { vi } from "vitest";
import { fakeTimerDelay } from "./agent/test-support/fake-timer-delay.js";

const FAKE_PROMISE_TIMERS_FLAG = "__lingerFakePromiseTimers" as const;

// Opt-in bridge from node:timers/promises setTimeout to Vitest's fake clock so
// suites that opt in work identically under isolate:false without affecting
// tests that intentionally use real Promise timers alongside fake clocks.
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...timers,
    setTimeout: ((...args: Parameters<typeof timers.setTimeout>) =>
      (globalThis as Record<string, unknown>)[FAKE_PROMISE_TIMERS_FLAG]
        ? fakeTimerDelay(args[0] as number, args[1], args[2])
        : timers.setTimeout(...args)) as typeof timers.setTimeout,
  };
});

// Vitest polls waitFor every 50 ms by default, so a condition that becomes
// true just after the first check costs a whole interval. Tests here wait on
// in-process events that settle within microtasks, so poll more often. The
// timeout stays the caller's; under fake timers each poll still advances the
// clock by the interval, keeping the total advanced time per real timeout.
const WAIT_FOR_INTERVAL_MS = 5;

type WaitForOptions = Parameters<typeof vi.waitFor>[1];

const waitFor = vi.waitFor.bind(vi);
vi.waitFor = ((
  callback: Parameters<typeof vi.waitFor>[0],
  options?: WaitForOptions,
) => waitFor(callback, withInterval(options))) as typeof vi.waitFor;
const waitUntil = vi.waitUntil.bind(vi);
vi.waitUntil = ((
  callback: Parameters<typeof vi.waitUntil>[0],
  options?: Parameters<typeof vi.waitUntil>[1],
) => waitUntil(callback, withInterval(options))) as typeof vi.waitUntil;

function withInterval(options: WaitForOptions): WaitForOptions {
  if (typeof options === "number") {
    return { timeout: options, interval: WAIT_FOR_INTERVAL_MS };
  }
  return { interval: WAIT_FOR_INTERVAL_MS, ...options };
}
