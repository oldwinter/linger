import { describe, expect, it } from "vitest";
import { AdaptiveLimit } from "../../../src/agent/runner-gateway/adaptive-limit.js";

describe("AdaptiveLimit", () => {
  describe("fixed concurrency", () => {
    it.each([{ fixed: true }, { pinned: true }])(
      "holds the slot count with %o",
      (policy) => {
        const limit = new AdaptiveLimit({ initial: 4, max: 4, ...policy });
        expect(limit.value).toBe(4);
        expect(limit.canStartProbe(1_000)).toBe(false);
        expect(limit.canStartBatchProbe(1_000, "memory|m|low")).toBe(false);
        expect(limit.startProbe()).toBeUndefined();

        const overload = limit.observe(
          { type: "overload", reason: "rate_limit" },
          { concurrency: { mean: 4, peak: 4 }, saturated: true, now: 2_000 },
        );
        expect(overload.change).toBeUndefined();
        expect(limit.value).toBe(4);

        const latency = limit.observe(
          {
            type: "latency",
            source: "call",
            latencyMs: 4_000,
            endedMsAgo: 0,
            workTokens: 2_000,
          },
          { concurrency: { mean: 1, peak: 1 }, saturated: false, now: 3_000 },
        );
        expect(latency.change).toBeUndefined();
        expect(latency.latency?.perThousand).toBe(2_000);
        expect(limit.value).toBe(4);
      },
    );
  });

  describe("batch_tps strategy", () => {
    const batchKey = "memory|localmodels-byok/demo|low";

    it("never promotes a 1-slot serial server whose trial batch TPS does not improve", () => {
      const limit = new AdaptiveLimit({
        initial: 1,
        max: 4,
        strategy: "batch_tps",
      });
      expect(limit.canStartProbe(1_000)).toBe(false);
      expect(limit.canStartBatchProbe(1_000, batchKey)).toBe(false);

      // Baseline at L=1: 2 calls serialized, 200 output tokens in 2000ms => 100 tok/s.
      const base = limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now: 2_000,
      });
      expect(base.outcome).toBe("baseline_recorded");
      expect(limit.canStartBatchProbe(2_000, batchKey)).toBe(true);

      // Trial at L=2 on a 1-slot serial server: still takes 2000ms => 100 tok/s (ratio 1.0 < 1.10).
      expect(limit.startProbe()).toBe(2);
      const trial = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now: 4_000,
      });
      expect(trial.outcome).toBe("failed");
      expect(trial.probeFailure?.probing).toBe(2);
      expect(limit.value).toBe(1);
      expect(limit.ceiling).toBe(2);
      expect(limit.canStartBatchProbe(5_000, batchKey)).toBe(false);
    });

    it("promotes a 2-slot server even when per-call latency slows 1.6x after 2 comparable wins, capped at 4", () => {
      const limit = new AdaptiveLimit({
        initial: 1,
        max: 4,
        strategy: "batch_tps",
      });
      let now = 1_000;

      // Step 1 -> 2: baseline 200 tok / 2000ms = 100 tok/s; trial 1.6x slower per call => 200 tok / 1600ms = 125 tok/s (+25%).
      limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now,
      });
      now += 2_000;
      expect(limit.startProbe()).toBe(2);
      const win1 = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 1_600,
        now,
      });
      expect(win1.outcome).toBe("win_recorded");
      expect(limit.value).toBe(1);

      now += 2_000;
      expect(limit.canStartBatchProbe(now, batchKey)).toBe(true);
      expect(limit.startProbe()).toBe(2);
      const win2 = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 1_600,
        now,
      });
      expect(win2.outcome).toBe("promoted");
      expect(win2.change).toMatchObject({ from: 1, to: 2, reason: "faster" });
      expect(limit.value).toBe(2);

      // Promote 2 -> 3 and 3 -> 4, then cap at 4.
      for (const nextLevel of [3, 4]) {
        now += 2_000;
        limit.observeBatch({
          batchKey,
          concurrency: nextLevel - 1,
          sampleCount: nextLevel,
          totalInputTokens: 500 * nextLevel,
          totalOutputTokens: 100 * nextLevel,
          wallMs: 2_000,
          now,
        });
        for (let win = 0; win < 2; win += 1) {
          now += 2_000;
          expect(limit.startProbe()).toBe(nextLevel);
          limit.observeBatch({
            batchKey,
            concurrency: nextLevel,
            sampleCount: nextLevel,
            totalInputTokens: 500 * nextLevel,
            totalOutputTokens: 100 * nextLevel,
            wallMs: 1_500,
            now,
          });
        }
        expect(limit.value).toBe(nextLevel);
      }
      expect(limit.canStartBatchProbe(now + 1_000, batchKey)).toBe(false);
      expect(limit.startProbe()).toBeUndefined();
    });

    it("clears the stale baseline on an incomparable trial so the next batch refreshes it at L", () => {
      const limit = new AdaptiveLimit({
        initial: 1,
        max: 4,
        strategy: "batch_tps",
      });
      limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 200,
        wallMs: 2_000,
        now: 1_000,
      });
      expect(limit.hasBatchBaseline(batchKey)).toBe(true);
      expect(limit.startProbe()).toBe(2);
      // Average output is 500 vs baseline 100 (5x > 2x) -> incomparable.
      const decision = limit.observeBatch({
        batchKey,
        concurrency: 2,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 1_000,
        wallMs: 2_000,
        now: 3_000,
      });
      expect(decision.outcome).toBe("unknown");
      expect(limit.ceiling).toBeUndefined();
      expect(limit.probing).toBeUndefined();
      expect(limit.value).toBe(1);
      expect(limit.hasBatchBaseline(batchKey)).toBe(false);
      expect(limit.canStartBatchProbe(4_000, batchKey)).toBe(false);

      // Next batch at L=1 refreshes the baseline for the new output scale.
      const refreshed = limit.observeBatch({
        batchKey,
        concurrency: 1,
        sampleCount: 2,
        totalInputTokens: 1_000,
        totalOutputTokens: 1_000,
        wallMs: 4_000,
        now: 6_000,
      });
      expect(refreshed.outcome).toBe("baseline_recorded");
      expect(limit.hasBatchBaseline(batchKey)).toBe(true);
      expect(limit.canStartBatchProbe(6_000, batchKey)).toBe(true);
    });

    it("keeps L on rate_limit with probe cooldown and steps down after repeated transient overloads", () => {
      const limit = new AdaptiveLimit({
        initial: 3,
        max: 4,
        strategy: "batch_tps",
      });
      limit.observeBatch({
        batchKey,
        concurrency: 3,
        sampleCount: 4,
        totalInputTokens: 2_000,
        totalOutputTokens: 400,
        wallMs: 2_000,
        now: 1_000,
      });

      // rate_limit does not lower L, aborts an active probe without setting a ceiling,
      // and holds probing off for the overload cooldown window.
      expect(limit.startProbe()).toBe(4);
      const rateLimited = limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 4, peak: 4 }, saturated: false, now: 2_000 },
      );
      expect(rateLimited.change).toBeUndefined();
      expect(rateLimited.probeFailure).toBeUndefined();
      expect(limit.value).toBe(3);
      expect(limit.ceiling).toBeUndefined();
      expect(limit.canStartBatchProbe(30_000, batchKey)).toBe(false);
      expect(limit.canStartBatchProbe(65_000, batchKey)).toBe(true);

      // A single transient overload keeps L; two consecutive transient overloads step down by 1.
      const transient1 = limit.observe(
        { type: "overload", reason: "transient" },
        { concurrency: { mean: 3, peak: 3 }, saturated: true, now: 70_000 },
      );
      expect(transient1.change).toBeUndefined();
      expect(limit.value).toBe(3);

      const transient2 = limit.observe(
        { type: "overload", reason: "transient" },
        { concurrency: { mean: 3, peak: 3 }, saturated: true, now: 75_000 },
      );
      expect(transient2.change).toMatchObject({
        from: 3,
        to: 2,
        reason: "overload",
      });
      expect(limit.value).toBe(2);
    });
  });

  describe("latency strategy backoff and initial-capacity recovery", () => {
    it("ignores lone-request rate limits and debounces concurrent overload bursts to one drop per cooldown window", () => {
      const limit = new AdaptiveLimit({ initial: 10, max: 10 });
      let now = 10_000;

      // Lone-request rate_limit (e.g. exhausted account quota) must not collapse concurrency.
      const lone = limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 1, peak: 1 }, saturated: false, now },
      );
      expect(lone.change).toBeUndefined();
      expect(limit.value).toBe(10);
      expect(limit.ceiling).toBeUndefined();
      expect(limit.cooldownRemainingMs(now)).toBe(60_000);

      // A wave of concurrent 429 failures within one cooldown window drops 10 -> 5 only once.
      now += 70_000;
      const wave1 = limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 5, peak: 5 }, saturated: false, now },
      );
      expect(wave1.change).toMatchObject({
        from: 10,
        to: 5,
        reason: "overload",
      });
      expect(limit.value).toBe(5);
      expect(limit.ceiling).toBe(10);

      const wave2 = limit.observe(
        { type: "overload", reason: "rate_limit" },
        {
          concurrency: { mean: 4, peak: 4 },
          saturated: false,
          now: now + 3_000,
        },
      );
      const wave3 = limit.observe(
        { type: "overload", reason: "rate_limit" },
        {
          concurrency: { mean: 3, peak: 3 },
          saturated: false,
          now: now + 3_020,
        },
      );
      expect(wave2.change).toBeUndefined();
      expect(wave3.change).toBeUndefined();
      expect(limit.value).toBe(5);

      // Sustained concurrent overload after the 60s window still steps down 5 -> 2.
      now += 65_000;
      const sustained = limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 3, peak: 3 }, saturated: false, now },
      );
      expect(sustained.change).toMatchObject({
        from: 5,
        to: 2,
        reason: "overload",
      });
      expect(limit.value).toBe(2);
      expect(limit.ceiling).toBe(5);
    });

    it("recovers backed-off concurrency back toward range.initial with exponential retry backoff on repeated overload", () => {
      const limit = new AdaptiveLimit({ initial: 10, max: 10 });
      let now = 1_000;

      // Sustained concurrent overloads step down 10 -> 5 -> 2 -> 1.
      limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 5, peak: 5 }, saturated: false, now },
      );
      now += 65_000;
      limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 3, peak: 3 }, saturated: false, now },
      );
      now += 65_000;
      limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 2, peak: 2 }, saturated: false, now },
      );
      expect(limit.value).toBe(1);
      expect(limit.ceiling).toBe(2);
      const firstRetryAt = now + 5 * 60_000;
      expect(limit.nextRecoveryAt()).toBe(firstRetryAt);
      expect(limit.recover(firstRetryAt - 1)).toBeUndefined();

      // At 5m, recover steps 1 -> 2.
      now = firstRetryAt;
      expect(limit.recover(now)).toMatchObject({
        from: 1,
        to: 2,
        reason: "recovered",
      });
      expect(limit.value).toBe(2);
      expect(limit.nextRecoveryAt()).toBe(now + 60_000);

      // Immediate concurrent overload at 2 drops right back to 1 and doubles retry backoff to 10m.
      now += 10_000;
      const relapsed = limit.observe(
        { type: "overload", reason: "rate_limit" },
        { concurrency: { mean: 2, peak: 2 }, saturated: false, now },
      );
      expect(relapsed.change).toMatchObject({
        from: 2,
        to: 1,
        reason: "overload",
      });
      const secondRetryAt = now + 10 * 60_000;
      expect(limit.nextRecoveryAt()).toBe(secondRetryAt);

      // A lone-request rate limit before retry extends cooldown without dropping further;
      // once past retry + cooldown, recovery climbs 1 -> 2 -> 4 -> 8 -> 10.
      now = secondRetryAt;
      expect(limit.recover(now)).toMatchObject({
        from: 1,
        to: 2,
        reason: "recovered",
      });
      // A lone rate_limit while climbing defers the next recovery step past its 60s cooldown.
      limit.observe(
        { type: "overload", reason: "rate_limit" },
        {
          concurrency: { mean: 1, peak: 1 },
          saturated: false,
          now: now + 30_000,
        },
      );
      expect(limit.value).toBe(2);
      expect(limit.recover(now + 60_000)).toBeUndefined();

      now += 90_000;
      expect(limit.recover(now)).toMatchObject({
        from: 2,
        to: 4,
        reason: "recovered",
      });
      expect(limit.ceiling).toBeUndefined();

      now += 60_000;
      expect(limit.recover(now)).toMatchObject({
        from: 4,
        to: 8,
        reason: "recovered",
      });
      now += 60_000;
      expect(limit.recover(now)).toMatchObject({
        from: 8,
        to: 10,
        reason: "recovered",
      });
      expect(limit.value).toBe(10);
      expect(limit.nextRecoveryAt()).toBe(Infinity);
    });

    it("recovers after a latency slowdown drop below initial, and never auto-recovers initial=1 endpoints", () => {
      const sub = new AdaptiveLimit({ initial: 2, max: 2 });
      let now = 10_000;
      for (let i = 0; i < 3; i += 1) {
        now += 10_000;
        sub.observe(
          {
            type: "latency",
            source: "run",
            latencyMs: 500,
            endedMsAgo: 0,
            workTokens: 1_000,
          },
          { concurrency: { mean: 1, peak: 1 }, saturated: false, now },
        );
      }
      let lowered;
      for (let i = 0; i < 4; i += 1) {
        now += 10_000;
        lowered = sub.observe(
          {
            type: "latency",
            source: "run",
            latencyMs: 1_500,
            endedMsAgo: 0,
            workTokens: 1_000,
          },
          { concurrency: { mean: 2, peak: 2 }, saturated: false, now },
        );
      }
      expect(lowered?.change).toMatchObject({
        from: 2,
        to: 1,
        reason: "slower",
      });
      expect(sub.value).toBe(1);
      expect(sub.recover(now + 5 * 60_000 - 1)).toBeUndefined();
      expect(sub.recover(now + 5 * 60_000)).toMatchObject({
        from: 1,
        to: 2,
        reason: "recovered",
      });
      expect(sub.value).toBe(2);

      // Unknown API endpoint starting at initial=1 must keep relying on background probes.
      const api = new AdaptiveLimit({ initial: 1, max: 8 });
      expect(api.nextRecoveryAt()).toBe(Infinity);
      expect(api.recover(now + 60 * 60_000)).toBeUndefined();
      expect(api.value).toBe(1);
    });
  });
});
