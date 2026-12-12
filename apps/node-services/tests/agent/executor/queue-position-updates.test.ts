import { afterEach, describe, expect, it, vi } from "vitest";
import { QueuePositionUpdates } from "../../../src/agent/executor/queue-position-updates.js";

describe("QueuePositionUpdates", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("offers the latest intermediate rank periodically and never after admission", async () => {
    vi.useFakeTimers();
    const publish = vi.fn(async (_ahead: number) => {});
    const positions = new QueuePositionUpdates(publish);
    positions.report(5);
    positions.report(4);
    positions.report(3);
    await vi.advanceTimersByTimeAsync(150);
    expect(publish.mock.calls).toEqual([[5], [3]]);
    positions.report(2);
    positions.report(0);
    positions.report(0);
    positions.close();
    positions.report(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(publish.mock.calls).toEqual([[5], [3], [0]]);
  });

  it("bounds work behind a slow publish and drops stale ranks on a stage change", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const publish = vi.fn(async (_ahead: number) => held);
    const positions = new QueuePositionUpdates(publish);
    for (let ahead = 50; ahead > 1; ahead--) {
      positions.report(ahead);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(publish).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(150);
    expect(publish.mock.calls).toEqual([[50], [2]]);
    positions.report(1);
    positions.discardIntermediate();
    await vi.advanceTimersByTimeAsync(500);
    positions.report(0);
    expect(publish.mock.calls).toEqual([[50], [2], [0]]);
  });
});
