import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CrystalObjects,
  CrystalStore,
  type Occurrence,
} from "@linger/service-kit/crystal-store";
import { scheduleCrystalExtraction } from "../../../../src/agent/agent-features/crystal-lingerx/extractor.js";

const scope = { accountId: "human", tenantId: "tenant" };

function makeTurn(n: number): Occurrence {
  return {
    anchorId: "anchor-" + n,
    roomId: "room-" + (n % 2),
    at: 10_000 + n,
    excerpt: "Northwind " + n,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("scheduleCrystalExtraction stop() latch and race guards", () => {
  let root: string;
  let store: CrystalStore;
  let api: CrystalObjects;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "crystal-stop-race-"));
    store = new CrystalStore(root, scope);
    api = new CrystalObjects(store);
    await store.locked(() => {
      api.putConfig({ passiveEnabled: true, semanticScanEnabled: true });
      api.createSeed("Orion");
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it("prevents clerk resurrection when accept() is in-flight during stop() followed by terminal() and timer elapse", async () => {
    const embedStarted = deferred();
    const releaseEmbed = deferred();
    const embedLocal = vi.fn(async () => {
      embedStarted.resolve();
      await releaseEmbed.promise;
      return [
        [1, 0],
        [0.9, 0.1],
      ];
    });
    let stopped = false;
    let clerkCallsAfterStop = 0;
    const clerk = vi.fn(async () => {
      if (stopped) clerkCallsAfterStop++;
      return '["Northwind"]';
    });

    const queue = scheduleCrystalExtraction(store, clerk, {
      loaded: true,
      embedLocal,
    });

    const acceptPromise = queue.accept([makeTurn(1)]);
    await embedStarted.promise;

    let stopSettled = false;
    const stopPromise = queue.stop().then(() => {
      stopSettled = true;
    });
    stopped = true;

    // stop() must wait for the in-flight accept() to drain before resolving.
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releaseEmbed.resolve();
    await Promise.all([acceptPromise, stopPromise]);
    expect(stopSettled).toBe(true);

    // Late terminal() and timer advancement must never resurrect clerk() or pending work.
    vi.useFakeTimers();
    queue.terminal();
    await vi.advanceTimersByTimeAsync(1_000);
    await queue.run();
    await queue.flush();

    expect(clerkCallsAfterStop).toBe(0);
    expect(clerk).not.toHaveBeenCalled();
    // Semantic match must also not have been persisted after stop() latched.
    expect(store.materials()).toEqual([]);
  });

  it("ignores accept(), terminal(), and run() called after stop() with zero store or clerk calls", async () => {
    const clerk = vi.fn(async () => '["Northwind"]');
    const lockedSpy = vi.spyOn(store, "locked");
    const configSpy = vi.spyOn(store, "config");

    const queue = scheduleCrystalExtraction(store, clerk);
    await queue.stop();
    lockedSpy.mockClear();
    configSpy.mockClear();

    vi.useFakeTimers();
    await queue.accept([makeTurn(2), makeTurn(3)]);
    queue.terminal();
    await vi.advanceTimersByTimeAsync(1_000);
    await queue.run();
    await queue.flush();

    expect(lockedSpy).not.toHaveBeenCalled();
    expect(configSpy).not.toHaveBeenCalled();
    expect(clerk).not.toHaveBeenCalled();
  });

  it("awaits in-flight run() in stop(), skips remaining batch items and post-stop persistence, and makes double stop() idempotent", async () => {
    const firstClerkStarted = deferred();
    const releaseFirstClerk = deferred();
    const clerk = vi.fn(async () => {
      firstClerkStarted.resolve();
      await releaseFirstClerk.promise;
      return '["Northwind"]';
    });

    const queue = scheduleCrystalExtraction(store, clerk);
    await queue.accept([makeTurn(10), makeTurn(11)]);

    const runPromise = queue.run();
    await firstClerkStarted.promise;

    let stopSettled = false;
    const stop1 = queue.stop().then(() => {
      stopSettled = true;
    });
    const stop2 = queue.stop();

    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releaseFirstClerk.resolve();
    await expect(
      Promise.all([runPromise, stop1, stop2]),
    ).resolves.toBeDefined();
    expect(stopSettled).toBe(true);

    // Only the already-started first clerk call ran; second turn was skipped and terms were not persisted post-stop.
    expect(clerk).toHaveBeenCalledTimes(1);
    expect(store.terms()).toEqual([]);

    // Calling stop() again after settling remains idempotent and never throws.
    await expect(queue.stop()).resolves.toBeUndefined();
  });
});
